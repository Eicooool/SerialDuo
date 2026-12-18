import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createInterface } from 'node:readline';
import { spawn, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

function checkTools(tools) {
  const manifest = JSON.parse(readFileSync('packaging/mcpb/manifest.json', 'utf8'));
  assert.equal(tools.length, 11);
  assert.deepEqual(tools.map(t => t.name).sort(), manifest.tools.map(t => t.name).sort());
  for (const {name, title, description, annotations, inputSchema, outputSchema} of tools) {
    assert.ok(title.trim() && description.trim(), name);
    const readOnly = ['list_ports', 'port_status', 'read_output', 'search_history'].includes(name);
    assert.equal(annotations.readOnlyHint, readOnly, name);
    if (!readOnly) {
      assert.equal(annotations.idempotentHint, ['lock_port', 'unlock_port'].includes(name), name);
      assert.equal(annotations.destructiveHint, true, name);
    }
    for (const [key, field] of Object.entries(inputSchema.properties)) {
      assert.ok(field.description?.trim(), name + '.' + key);
    }
    assert.equal(outputSchema.type, 'object', name);
    assert.ok(outputSchema.required.length && outputSchema.required.every(k => k in outputSchema.properties), name);
  }
  const schema = tools.find(tool => tool.name === 'execute').inputSchema;
  assert.equal(schema.properties.capture.type, 'boolean');
  assert.equal(schema.properties.capture.default, false);
  assert.equal(schema.required.includes('capture'), false);
}

test('portable and bundled MCP clients share one per-user daemon across restarts', {timeout: 25000}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'serialduo-'));
  const env = {...process.env, LOCALAPPDATA: join(root, 'local')};
  const shared = join(env.LOCALAPPDATA, 'SerialDuo');
  const endpoint = join(shared, 'runtime/service.json');
  const portable = join(root, 'portable');
  const bundled = join(root, 'mcpb/server');
  const exe = join(portable, 'SerialDuo.exe');
  const peers = [];
  async function session(dir) {
    const child = spawn(join(dir, 'SerialDuo.exe'), ['mcp'], {windowsHide: true, env});
    peers.push(child);
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    let id = 0;
    const peer = async (method, params = {}) => {
      child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: ++id, method, params}) + '\n');
      const reply = JSON.parse((await lines.next()).value);
      assert.equal(reply.id, id);
      return reply.result;
    };
    const init = await peer('initialize', {protocolVersion:'2025-11-25', capabilities:{}, clientInfo:{name:'test',version:'1'}});
    assert.equal(init.serverInfo.name, 'SerialDuo');
    const {tools} = await peer('tools/list');
    checkTools(tools);
    return peer;
  }
  async function closeSessions() {
    await Promise.all(peers.splice(0).map(async child => {
      if (child.exitCode !== null) return;
      const exit = once(child, 'exit');
      child.stdin.end();
      await exit;
    }));
  }
  function cli(command) {
    return JSON.parse(execFileSync(exe, [command], {windowsHide:true, timeout:5000, env}));
  }
  const invoke = (peer, name, args = {}) => peer('tools/call', {name, arguments: args});
  async function inventory(peer) {
    const result = await invoke(peer, 'list_ports');
    assert.equal(result.isError, false, result.content[0].text);
    return result.structuredContent;
  }
  try {
    mkdirSync(env.LOCALAPPDATA);
    for (const dir of [portable, bundled]) {
      mkdirSync(dir, {recursive:true});
      copyFileSync('portable/SerialDuo/SerialDuo.exe', join(dir, 'SerialDuo.exe'));
    }
    const [a,b] = await Promise.all([session(portable), session(bundled)]);
    assert.equal(existsSync(endpoint), false);
    const invalid = await invoke(a, 'execute', {port:'COM1', text:'cmd', expect:'>', capture:'true'});
    assert.equal(invalid.isError, true);
    assert.equal(existsSync(endpoint), false);
    const [info,second] = await Promise.all([inventory(a), inventory(b)]);
    assert.ok(info.instance_id);
    assert.equal(info.instance_id, second.instance_id);
    assert.equal((await inventory(b)).mcp_clients.length, 2);
    assert.deepEqual(second.open, []);
    assert.equal(info.log_directory, join(shared, 'logs'));
    assert.equal(info.log_capacity_mib, 8);
    assert.equal(second.log_directory, info.log_directory);
    assert.deepEqual((await invoke(a, 'search_history', {port:'COM1'})).structuredContent.lines, []);
    assert.equal((await invoke(b, 'lock_port', {port:'COM1', target:'gui'})).isError, true);
    assert.equal((await invoke(b, 'stop')).isError, true);

    const port = 'COM101';
    const rows = ['shared RX', ...Array.from({length:402}, (_, i) => `RX ${i}`)];
    const data = Buffer.from(rows.join('\n') + '\n');
    const event = {epoch:'test', time:new Date().toISOString(), kind:'rx', end:data.length, base64:data.toString('base64'), source:''};
    mkdirSync(join(info.log_directory, port));
    const log = join(info.log_directory, port, 'events.jsonl');
    writeFileSync(log, JSON.stringify(event) + '\n');
    const history = await invoke(b, 'search_history', {port, keyword:'shared'});
    assert.deepEqual(history.structuredContent.lines.map(row => row.text), ['shared RX']);

    // Page boundaries fall inside one RX event. New output must not shift the older pages.
    let before;
    for (let end = rows.length; end > 0; end -= 200) {
      const page = await invoke(a, 'search_history', {port, keyword:'RX', limit:200, before});
      assert.equal(page.isError, false, page.content[0].text);
      assert.deepEqual(page.structuredContent.lines.map(row => row.text), rows.slice(Math.max(0, end - 200), end));
      before = page.structuredContent.before;
      if (end > 200) assert.equal(typeof before, 'string');
      if (end === rows.length) {
        const next = Buffer.from('RX new\n');
        const appended = {...event, end:event.end + next.length, base64:next.toString('base64')};
        writeFileSync(log, JSON.stringify(appended) + '\n', {flag:'a'});
      }
    }
    assert.equal(before, null);

    const stale = readFileSync(endpoint);
    try {
      writeFileSync(endpoint, JSON.stringify({...JSON.parse(stale), protocol: 999}));
      const refused = await invoke(await session(bundled), 'list_ports');
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /Incompatible service protocol/);
      assert.equal((await inventory(a)).instance_id, info.instance_id);
    } finally {
      writeFileSync(endpoint, stale);
    }
    await closeSessions();
    assert.equal(cli('stop').stopped, true);
    assert.equal(existsSync(endpoint), false);
    mkdirSync(join(shared, 'config'), {recursive:true});
    writeFileSync(join(shared, 'config/logging.json'), JSON.stringify({directory:'', log_capacity_mib:37}));
    // Simulate an unclean shutdown that left the previous endpoint behind.
    writeFileSync(endpoint, stale);
    const restarted = await inventory(await session(bundled));
    assert.notEqual(restarted.instance_id, info.instance_id);
    assert.equal(restarted.log_capacity_mib, 37);
    assert.equal(JSON.parse(readFileSync(endpoint)).instance_id, restarted.instance_id);
    await closeSessions();
    assert.deepEqual(readdirSync(bundled), ['SerialDuo.exe']);
    rmSync(bundled, {recursive:true, maxRetries:10});
    assert.equal(cli('status').instance_id, restarted.instance_id);
    let previous = restarted.instance_id;
    for (let i = 0; i < 3; i++) {
      const peer = await session(portable);
      assert.equal(cli('stop').stopped, true);
      const next = await inventory(peer);
      assert.ok(next.instance_id);
      assert.notEqual(next.instance_id, previous);
      previous = next.instance_id;
      await closeSessions();
    }
    assert.equal(cli('stop').stopped, true);
    assert.equal(existsSync(endpoint), false);
  } finally {
    await closeSessions();
    if (existsSync(endpoint)) assert.equal(cli('stop').stopped, true);
    rmSync(root, {recursive:true, force:true, maxRetries:10});
  }
});

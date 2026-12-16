import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createInterface } from 'node:readline';
import { spawn, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

test('portable stdio sessions share a daemon and start with no open ports', {timeout: 25000}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'serialduo-'));
  const exe = join(root, 'SerialDuo.exe');
  const endpoint = join(root, 'runtime/service.json');
  copyFileSync('portable/SerialDuo/SerialDuo.exe', exe);
  const peers = [];
  function session() {
    const child = spawn(exe, ['mcp'], {windowsHide: true});
    peers.push(child);
    const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
    let id = 0;
    return async (method, params = {}) => {
      child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: ++id, method, params}) + '\n');
      const reply = JSON.parse((await lines.next()).value);
      assert.equal(reply.id, id);
      return reply.result;
    };
  }
  try {
    const [a,b] = [session(), session()];
    for (const peer of [a,b]) {
      const init = await peer('initialize', {protocolVersion:'2025-11-25', capabilities:{}, clientInfo:{name:'test',version:'1'}});
      assert.equal(init.serverInfo.name, 'SerialDuo');
      const {tools} = await peer('tools/list');
      assert.equal(tools.length, 11);
      const schema = tools.find(tool => tool.name === 'execute').inputSchema;
      assert.equal(schema.properties.capture.type, 'boolean');
      assert.equal(schema.properties.capture.default, false);
      assert.equal(schema.required.includes('capture'), false);
    }
    assert.equal(existsSync(endpoint), false);
    const invoke = (peer, name, args = {}) => peer('tools/call', {name, arguments: args});
    const invalid = await invoke(a, 'execute', {port:'COM1', text:'cmd', expect:'>', capture:'true'});
    assert.equal(invalid.isError, true);
    assert.equal(existsSync(endpoint), false);
    const info = (await invoke(a, 'list_ports')).structuredContent;
    const second = (await invoke(b, 'list_ports')).structuredContent;
    assert.equal(info.instance_id, second.instance_id);
    assert.equal(second.mcp_clients.length, 2);
    assert.deepEqual(second.open, []);
    assert.equal(second.log_directory, join(root, 'logs'));
    assert.deepEqual((await invoke(a, 'search_history', {port:'COM1'})).structuredContent.lines, []);
    assert.equal((await invoke(b, 'lock_port', {port:'COM1', target:'gui'})).isError, true);
    assert.equal((await invoke(b, 'stop')).isError, true);
  } finally {
    await Promise.all(peers.map(async child => {
      if (child.exitCode !== null) return;
      const exit = once(child, 'exit');
      child.stdin.end();
      await exit;
    }));
    if (existsSync(endpoint)) {
      const stopped = execFileSync(exe, ['stop'], {windowsHide:true, timeout:5000});
      assert.equal(JSON.parse(stopped).stopped, true);
    }
    rmSync(root, {recursive:true, force:true, maxRetries:10});
  }
});

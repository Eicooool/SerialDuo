import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('CLI and desktop share a service without starting it for status checks', () => {
  const cli = join('portable', 'serialduo-cli', 'serialduo-cli.exe');
  const desktop = join('src-tauri', 'target', 'release', 'SerialDuo.exe');
  const root = mkdtempSync(join(tmpdir(), 'serialduo-cli-'));
  const shared = join(root, 'SerialDuo');
  const endpoint = join(shared, 'runtime', 'service.json');
  const env = {...process.env, LOCALAPPDATA: root};
  const run = (exe, args, input) => execFileSync(exe, args, {
    env, input, encoding:'utf8', stdio:'pipe', windowsHide:true, timeout:8000,
  });
  const json = (exe, ...args) => JSON.parse(run(exe, args));
  const port = 'COM101';
  try {
    const {version} = JSON.parse(readFileSync('package.json'));
    const help = run(cli, []);
    assert.match(help, /serialduo-cli/);
    assert.doesNotMatch(help, /\bgui\b/i);
    assert.equal(run(cli, ['--version']).trim(), 'SerialDuo ' + version);
    assert.throws(() => run(cli, ['gui']), {status:1});

    const cold = json(cli, 'ports');
    assert.equal(cold.running, false);
    assert.deepEqual(cold.open, []);
    assert.ok(Array.isArray(cold.available));
    const status = json(cli, 'status');
    assert.equal(status.running, false);
    assert.deepEqual(status.open, []);
    assert.partialDeepStrictEqual(json(cli, 'status', port), {running:false, port, open:false});
    assert.equal(json(cli, 'stop').stopped, true);
    assert.equal(existsSync(endpoint), false);
    // Keep the negative write test off any enumerated device, even if auto-open regresses.
    const absent = 'COM65535';
    assert.ok(!cold.available.some(p => p.port === absent));
    for (const args of [['read', absent], ['send', absent, 'test']]) {
      assert.throws(() => run(cli, args), {status:1, stderr:/not open|未打开|未连接/i});
    }
    assert.equal(existsSync(endpoint), false);
    assert.equal(existsSync(join(shared, 'runtime', 'SerialDuo-service.exe')), false);

    // The service validates the baud rate before opening hardware.
    assert.throws(() => run(cli, ['open', absent, '--baudrate', '0']), {status:1, stderr:/baudrate/});
    assert.partialDeepStrictEqual(json(cli, 'status'), {running:true, open:[]});
    for (const args of [['read', absent], ['send', absent, 'test'], ['tail', absent], ['close', absent]]) {
      assert.throws(() => run(cli, args), {status:1, stderr:/not open/i});
    }
    assert.equal(json(cli, 'stop').stopped, true);

    for (const [first, second] of [[cli, desktop], [desktop, cli]]) {
      const {running, instance_id} = json(first, 'start');
      assert.ok(instance_id);
      assert.equal(running, true);
      for (const command of ['start', 'ports', 'status']) {
        assert.partialDeepStrictEqual(json(second, command), {running:true, instance_id});
      }
      assert.partialDeepStrictEqual(json(second, 'status', port), {running:true, port, open:false});
      assert.equal(json(second, 'stop').stopped, true);
      assert.equal(json(first, 'stop').stopped, true);
      assert.equal(existsSync(endpoint), false);
    }

    const data = Buffer.from('RX first\nother\nRX last\n');
    const event = {epoch:'test', time:new Date().toISOString(), kind:'rx', end:data.length, base64:data.toString('base64'), source:''};
    const logDir = join(shared, 'logs', port);
    mkdirSync(logDir, {recursive:true});
    writeFileSync(join(logDir, 'events.jsonl'), JSON.stringify(event) + '\n');
    const page = json(cli, 'search', port, 'RX', '--limit', '1');
    assert.deepEqual(page.lines.map(row => row.text), ['RX last']);
    assert.match(page.before, /^[A-Za-z0-9_-]+$/);
    const older = json(desktop, 'search', port, 'RX', '--limit', '1', '--before', page.before);
    assert.deepEqual(older.lines.map(row => row.text), ['RX first']);
    assert.equal(older.before, null);
    assert.equal(json(cli, 'stop').stopped, true);

    const mcp = requests => run(cli, ['mcp'], requests.map(({method, params}, i) =>
      JSON.stringify({jsonrpc:'2.0', id:i + 1, method, params}) + '\n'
    ).join('')).trim().split('\n').map(line => JSON.parse(line).result);
    const init = {method:'initialize', params:{protocolVersion:'2025-11-25', capabilities:{}, clientInfo:{name:'test', version:'1'}}};
    const [server, list] = mcp([init, {method:'tools/list'}]);
    assert.equal(server.serverInfo.version, version);
    assert.ok(list.tools.some(tool => tool.name === 'list_ports'));
    assert.equal(existsSync(endpoint), false);
    const [, result] = mcp([init, {method:'tools/call', params:{name:'list_ports', arguments:{}}}]);
    assert.equal(result.isError, false);
    const {instance_id} = result.structuredContent;
    assert.ok(instance_id);
    assert.equal(json(desktop, 'status').instance_id, instance_id);

    const original = readFileSync(endpoint);
    try {
      for (const override of [{protocol:999}, {secret:'incorrect'}, {port:0}]) {
        writeFileSync(endpoint, JSON.stringify({...JSON.parse(original), ...override}));
        for (const command of ['ports', 'status', 'start', 'stop']) {
          const stderr = override.protocol ? /Incompatible service protocol/ : /\S/;
          assert.throws(() => run(cli, [command]), {status:1, stderr});
        }
      }
    } finally {
      writeFileSync(endpoint, original);
    }
    assert.equal(json(cli, 'status').instance_id, instance_id);
  } finally {
    if (existsSync(endpoint)) assert.equal(json(cli, 'stop').stopped, true);
    rmSync(root, {recursive:true, maxRetries:10});
  }
});

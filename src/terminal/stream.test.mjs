import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Capture, command, readingView, renderLog, resume } from './stream.ts';
import { textFor } from '../ui/i18n.ts';

const frame = (input, lost = 0) => ({
  time: '10:12:14.000', lost, bytes: typeof input === 'string' ? new TextEncoder().encode(input) : input,
});

test('logs decode split characters, escapes, CRLF and remove shell controls without changing HEX', () => {
  const data = frame('中文\r\nmsh />au\b\b\t\x1b[31mERROR\x1b[0m\x00').bytes;
  const frames = Array.from(data, byte => frame(Uint8Array.of(byte)));
  assert.equal(renderLog(frames, null, 'utf-8', false, false, ''), '中文\nmsh />au    ERROR');
  assert.equal(renderLog(frames, null, 'utf-8', false, true, 'err'), '[10:12:14.000] msh />au    ERROR');
  const hex = renderLog(frames, null, 'utf-8', true, false, '');
  assert.equal(hex.split('\n')[0].length, 47);
  assert.deepEqual(Buffer.from(hex.replace(/\s/g, ''), 'hex'), Buffer.from(data));
  const history = { lines: [{ text: 'au\b\b\tFAIL', time: '' }] };
  assert.equal(renderLog([], history, 'utf-8', false, false, ''), 'au  FAIL\n');
});

test('logs retain the bounded tail, report gaps and accept legacy encodings', () => {
  const log = new Capture();
  for (let i = 0; i < 5; i++) log.add({ base64: btoa('x'.repeat(65536)), bytes_lost: 0 });
  assert.equal(log.size, 262144);
  assert.equal(log.frames.length, 4);
  const gb = [frame(Uint8Array.of(0xd6)), frame(Uint8Array.of(0xd0))];
  assert.equal(renderLog(gb, null, 'gb18030', false, false, ''), '中');
  const gap = [frame('a'), frame(Uint8Array.of(0xe9), 3)];
  assert.equal(renderLog(gap, null, 'latin-1', false, false, ''), 'a\n[实时缓冲区已覆盖 3 字节，按 Ctrl+F 后选择「搜索历史」]\né');
});

test('history can overlap the live buffer without duplicating lines when returning to live output', () => {
  const log = new Capture();
  const render = history => renderLog(log.frames, history, 'utf-8', false, false, '');
  log.add({ base64: btoa('ready\r\npar'), bytes_lost: 0 });
  const history = { lines: [{ text: 'older' }, { text: 'ready' }], truncated: false };
  log.add({ base64: btoa('tial\r\n'), bytes_lost: 0 });
  assert.equal(render(history), 'older\nready\n');
  assert.equal(render(null), 'ready\npartial\n');
});

test('history retains the oldest visible output beyond the live buffer limits', () => {
  const lines = Array.from({ length: 8300 }, (_, i) => ({ text: 'row ' + i + ' ' + 'x'.repeat(32) }));
  const text = renderLog([], { lines }, 'utf-8', false, false, '');
  assert.equal(text, lines.map(line => line.text + '\n').join(''));
});

test('history searches ignore timestamps but select the correct on-screen offsets', async t => {
  let result;
  globalThis.self = { postMessage: data => { result = data; } };
  t.after(() => { delete globalThis.self; });
  await import('./search.worker.ts');
  const text = '[12-17 12:00:00.000] first\n[12-17 12:00:00.000] RX 12\n';
  const data = { text, index: -1, history: true, timestamps: true, query: '^RX', regex: true };
  self.onmessage({ data });
  assert.deepEqual(result.hit, [text.indexOf('RX'), 2]);
  self.onmessage({ data: { ...data, query: '12', regex: false } });
  assert.equal(result.count, 1);
  assert.deepEqual(result.hit, [text.lastIndexOf('12'), 2]);
  self.onmessage({ data: { ...data, history: false, query: '12', regex: false } });
  assert.equal(result.count, 5);
});

test('manual reading accepts new rows but holds its position when the log rolls', () => {
  assert.equal(readingView('start\npar', 'start\npartial\n'), 'start\npartial\n');
  const lines = Array.from({ length: 8192 }, (_, i) => 'line ' + i + '\n').join('');
  const before = renderLog([frame(lines)], null, 'utf-8', false, false, '');
  const after = renderLog([frame(lines + 'last\n')], null, 'utf-8', false, false, '');
  assert.equal(readingView(before, after), before);
  assert.equal(readingView('', after), after);
  assert.ok(after.startsWith('line 1\n'));
});

test('language changes notices without translating device text or commands', () => {
  const t = textFor('en');
  const input = '设备已连接';
  assert.equal(renderLog([frame(input, 3)], null, 'utf-8', false, false, '', t),
    '[Live buffer overrun: 3 bytes lost. Press Ctrl+F and select Search history.]\n' + input);
  assert.deepEqual(command(input, false, '\n', 'utf-8', t), command(input, false, '\n', 'utf-8'));
  assert.throws(() => command('0', true, '', 'utf-8', t), /pairs of hex digits/);
  assert.throws(() => command('', false, '', 'utf-8', t), /65,536 bytes/);
});

test('clear only resumes the same epoch, never before the retained buffer', () => {
  assert.equal(resume('a:0', 'a:12'), 'a:12');
  for (const saved of [null, 'a:0', 'b:50', 'a:2:4', 'a:20:3', 'a:1e8']) assert.equal(resume('a:10', saved), 'a:10');
});

test('text and raw HEX commands preserve line endings, invalid input never becomes a write', () => {
  assert.deepEqual(command('a\nb', false, '\r\n', 'gb18030'), { text: 'a\r\nb\r\n', encoding: 'gb18030' });
  assert.deepEqual(command('00 Ff1a', true, '', 'utf-8'), { base64: btoa('\0\xff\x1a') });
  for (const input of ['00 F', 'A A', 'GG', '']) assert.throws(() => command(input, true, '', 'utf-8'));
  assert.throws(() => command('x'.repeat(65536), false, '\n', 'utf-8'));
});

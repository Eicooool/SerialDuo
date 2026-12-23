import assert from 'node:assert/strict';
import test from 'node:test';
import { afterDirectEcho, createDirectInputQueue, directCursor, nextDirectLine } from './directInput.ts';
import { StreamParser } from './parser.ts';

test('pause drops pending direct input and invalidates old pastes without reordering fresh input', async () => {
  const writes = [];
  let finish;
  const input = createDirectInputQueue(async text => {
    writes.push(text);
    if (text === 'first') await new Promise(resolve => { finish = resolve; });
  });
  input.writable = true;
  const readingClipboard = input.generation;
  const first = input.enqueue('first');
  await input.enqueue('queued');
  assert.equal(input.cancel(), true);
  await input.enqueue('paused');
  input.writable = true;
  assert.notEqual(input.generation, readingClipboard);
  await input.enqueue('new');
  assert.deepEqual(writes, ['first']);
  finish();
  await first;
  assert.deepEqual(writes, ['first', 'new']);
});

test('direct input keeps printable characters on one local line', () => {
  assert.equal(nextDirectLine('', 'audio_out_mode'), 'audio_out_mode');
  assert.equal(nextDirectLine('音频', '\tmode'), '音频\tmode');
});

test('direct input controls update or submit the local line', () => {
  assert.equal(nextDirectLine('abc', '\x7f'), 'ab');
  assert.equal(nextDirectLine('😀x', '\b'), '😀');
  assert.equal(nextDirectLine('pending', '\r'), '');
  assert.equal(nextDirectLine('pending', '\x03'), '');
  assert.equal(nextDirectLine('pending', '\x1b[A'), 'pending');
  assert.equal(nextDirectLine('pending', '\t'), 'pending');
});

test('only newly echoed input replaces the local preview, including split Unicode echoes', () => {
  const parser = new StreamParser();
  let pending = 'a😀b';
  parser.feedText('root@板子:a', 1);
  for (const [rx, expected] of [['\x1b[32m', 'a😀b'], ['a😀', 'b'], ['b\x1b[0m', '']]) {
    const start = parser.getCursorCol();
    const result = parser.feedText(rx, 2);
    pending = afterDirectEcho(pending, result, start, parser.getCursorCol());
    assert.equal(pending, expected);
    assert.equal(result.active.rawText + pending, 'root@板子:aa😀b');
  }
  const start = parser.getCursorCol();
  const result = parser.feedText('mode\r\nnext> ', 3);
  assert.equal(afterDirectEcho('mode', result, start, parser.getCursorCol()), '');
  assert.equal(afterDirectEcho('pending', result, start, parser.getCursorCol()), 'pending');
});

test('direct cursor tracks ANSI movement, backspace, erased cells and line breaks', () => {
  const parser = new StreamParser();
  function cursor(rx) {
    const { active } = parser.feedText(rx, 1);
    return directCursor(active?.rawText ?? '', parser.getCursorCol());
  }
  assert.deepEqual(cursor('板😀ab\x1b[2D'), { offset: 3, cell: 'a', gap: 0 });
  assert.deepEqual(cursor('\b'), { offset: 1, cell: '😀', gap: 0 });
  assert.deepEqual(cursor('\r'), { offset: 0, cell: '板', gap: 0 });
  assert.deepEqual(cursor('\x1b[6G\x1b[2K'), { offset: 0, cell: '', gap: 5 });
  assert.deepEqual(cursor('\r\n'), { offset: 0, cell: '', gap: 0 });
});

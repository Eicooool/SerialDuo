import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ANSI_16_VARS,
  StreamParser,
  ansi256ToColor,
  extractPlotSample,
} from './parser.ts';
import { LineRingBuffer, PlotSeriesBuffer } from './ringBuffer.ts';

const utf8 = text => new TextEncoder().encode(text);

test('StreamParser decodes split multi-byte UTF-8, GB18030, and Latin-1 byte-by-byte without corruption', () => {
  // UTF-8 multi-byte Chinese + 4-byte emoji split 1 byte per chunk
  const parser = new StreamParser({ encoding: 'utf-8' });
  const bytes = utf8('中文测试🚀\r\n第二行\n');
  const lines = [];
  for (let i = 0; i < bytes.length; i++) {
    const res = parser.feed(bytes.subarray(i, i + 1), 1000 + i);
    lines.push(...res.committed);
  }
  assert.equal(lines.length, 2);
  assert.equal(lines[0].rawText, '中文测试🚀');
  assert.equal(lines[0].ts_ms, 1000);
  assert.equal(lines[1].rawText, '第二行');

  // GB18030 split across chunk boundaries: "中文" = D6 D0 CE C4
  const gbParser = new StreamParser({ encoding: 'gb18030' });
  const gbChunks = [Uint8Array.of(0xd6), Uint8Array.of(0xd0, 0xce), Uint8Array.of(0xc4, 0x0a)];
  const gbLines = [];
  for (const chunk of gbChunks) {
    gbLines.push(...gbParser.feed(chunk, 2000).committed);
  }
  assert.equal(gbLines.length, 1);
  assert.equal(gbLines[0].rawText, '中文');

  // Latin-1 preserves raw 0x00..0xFF code points (0xE9 -> 'é')
  const latinParser = new StreamParser({ encoding: 'latin-1' });
  const latinRes = latinParser.feed(Uint8Array.of(0x63, 0x61, 0x66, 0xe9, 0x0a), 3000);
  assert.equal(latinRes.committed[0].rawText, 'café');
});

test('StreamParser parses ANSI SGR 16-color, 256-color, 24-bit TrueColor, styles, and split escapes', () => {
  const parser = new StreamParser();
  const payload =
    '\x1b[1;31mERR\x1b[0m ' +
    '\x1b[3;4;7;92mOK\x1b[23;24;27;39m ' +
    '\x1b[38;5;196;48;5;234m256\x1b[0m ' +
    '\x1b[38;2;10;20;30;48;2;255;128;0mRGB\x1b[0m\n';

  // Feed in tiny 3-byte chunks to verify escape sequences split across chunks work seamlessly
  const bytes = utf8(payload);
  const committed = [];
  for (let i = 0; i < bytes.length; i += 3) {
    committed.push(...parser.feed(bytes.subarray(i, i + 3), 5000).committed);
  }

  assert.equal(committed.length, 1);
  const line = committed[0];
  assert.equal(line.rawText, 'ERR OK 256 RGB');
  assert.deepEqual(line.spans, [
    { text: 'ERR', fg: ANSI_16_VARS[1], bold: true },
    { text: ' ' },
    { text: 'OK', fg: ANSI_16_VARS[10], italic: true, underline: true, inverse: true },
    { text: ' ' },
    { text: '256', fg: ansi256ToColor(196), bg: ansi256ToColor(234) },
    { text: ' ' },
    { text: 'RGB', fg: '#0a141e', bg: '#ff8000' },
  ]);
  assert.equal(ansi256ToColor(196), '#ff0000');
  assert.equal(ansi256ToColor(234), '#1c1c1c');
});

test('StreamParser handles cursorCol with \\b overwrite, standalone \\r progress bars, and CSI K / 2K erase', () => {
  const parser = new StreamParser();

  // Backspace overwrite: "abc\bX" -> "abX", "ab\b\b12" -> "12"
  let res = parser.feed(utf8('abc\bX\n'), 100);
  assert.equal(res.committed[0].rawText, 'abX');

  res = parser.feed(utf8('hello\b\b \b!\n'), 101);
  assert.equal(res.committed[0].rawText, 'hel!o');

  // Standalone \r progress-bar in-place overwrite
  res = parser.feed(utf8('Progress  10%'), 200);
  assert.equal(res.committed.length, 0);
  assert.equal(res.active?.rawText, 'Progress  10%');

  res = parser.feed(utf8('\rProgress  50%'), 210);
  assert.equal(res.committed.length, 0);
  assert.equal(res.active?.rawText, 'Progress  50%');
  assert.equal(res.active?.ts_ms, 200);

  // Shorter overwrite + \x1b[K clears remainder
  res = parser.feed(utf8('\rDone\x1b[K\n'), 220);
  assert.equal(res.committed.length, 1);
  assert.equal(res.committed[0].rawText, 'Done');
  assert.equal(res.active, null);

  // \x1b[2K erases whole active line
  res = parser.feed(utf8('stale progress'), 300);
  assert.equal(res.active?.rawText, 'stale progress');
  res = parser.feed(utf8('\x1b[2K\rfresh\n'), 310);
  assert.equal(res.committed[0].rawText, 'fresh');

  // \x1b[2K alone leaves empty active line
  parser.feed(utf8('to be erased'), 400);
  res = parser.feed(utf8('\x1b[2K'), 410);
  assert.equal(res.active, null);
  assert.equal(res.activeUpdated, true);
});

test('StreamParser detects AltScreen enter and exit sequences (?1049h/l, ?47h/l)', () => {
  const transitions = [];
  const parser = new StreamParser({
    onAltScreenChange: active => transitions.push(active),
  });

  assert.equal(parser.isAltScreen(), false);

  let res = parser.feed(utf8('normal\n\x1b[?1049hTUI'), 1000);
  assert.equal(res.altScreen, true);
  assert.equal(res.altScreenChanged, true);
  assert.equal(parser.isAltScreen(), true);

  res = parser.feed(utf8('\x1b[?1049lback\n'), 1010);
  assert.equal(res.altScreen, false);
  assert.equal(res.altScreenChanged, false);

  // Split ?47h across chunks
  res = parser.feed(utf8('\x1b[?4'), 1020);
  assert.equal(res.altScreen, false);
  res = parser.feed(utf8('7h'), 1021);
  assert.equal(res.altScreen, true);
  assert.equal(res.altScreenChanged, true);

  res = parser.feed(utf8('\x1b[?47l'), 1030);
  assert.equal(res.altScreen, false);
  assert.equal(res.altScreenChanged, false);

  assert.deepEqual(transitions, [true, false, true, false]);
});

test('StreamParser side-channel extracts PLOT: and bare key=value numeric samples', () => {
  const received = [];
  const parser = new StreamParser({
    onPlotSample: s => received.push(s),
  });

  const res = parser.feed(
    utf8(
      'PLOT:temp=23.5,hum=60.2\n' +
      '[INFO] PLOT: volt = 3.31, curr = -1.2e-1\n' +
      'pitch=12.5, roll=-4.25, yaw=180\n' +
      '[12.401] i2c_xfer error=-110\n' +
      'PLOT:1.5,2.5,3.5\n',
    ),
    9000,
  );

  assert.equal(res.plotSamples.length, 4);
  assert.deepEqual(res.plotSamples[0], { ts_ms: 9000, values: { temp: 23.5, hum: 60.2 } });
  assert.deepEqual(res.plotSamples[1], { ts_ms: 9000, values: { volt: 3.31, curr: -0.12 } });
  assert.deepEqual(res.plotSamples[2], { ts_ms: 9000, values: { pitch: 12.5, roll: -4.25, yaw: 180 } });
  assert.deepEqual(res.plotSamples[3], { ts_ms: 9000, values: { ch0: 1.5, ch1: 2.5, ch2: 3.5 } });
  assert.equal(received.length, 4);

  // Single key=val in prose must NOT false-positive
  assert.equal(extractPlotSample('i2c_xfer err=-110', 100), null);
  assert.equal(extractPlotSample('PLOT:bad=NaN,ok=42', 100)?.values.ok, 42);
});

test('StreamParser enforces 4096-char softWrap without splitting or losing characters', () => {
  const parser = new StreamParser();
  const longLine = 'A'.repeat(4096) + 'B'.repeat(4096) + 'CCC\n';
  const res = parser.feed(utf8(longLine), 7777);

  assert.equal(res.committed.length, 3);
  assert.equal(res.committed[0].rawText.length, 4096);
  assert.equal(res.committed[0].rawText, 'A'.repeat(4096));
  assert.equal(res.committed[0].softWrapped, true);

  assert.equal(res.committed[1].rawText.length, 4096);
  assert.equal(res.committed[1].rawText, 'B'.repeat(4096));
  assert.equal(res.committed[1].softWrapped, true);

  assert.equal(res.committed[2].rawText, 'CCC');
  assert.equal(res.committed[2].softWrapped, undefined);

  // Exact 4096 chars + newline produces 1 single unwrapped line
  const exact = parser.feed(utf8('Z'.repeat(4096) + '\n'), 7778);
  assert.equal(exact.committed.length, 1);
  assert.equal(exact.committed[0].rawText.length, 4096);
  assert.equal(exact.committed[0].softWrapped, undefined);
});

test('LineRingBuffer performs whole-row FIFO eviction with monotonic IDs and partial row updates', () => {
  const ring = new LineRingBuffer(5);
  assert.equal(ring.maxRows, 5);

  const ids = [];
  for (let i = 0; i < 8; i++) {
    const row = ring.push({
      seq: i,
      ts_ms: 1000 + i,
      boot_id: 1,
      kind: i === 2 ? 'tx' : i === 4 ? 'boot' : 'rx',
      rawText: `line-${i}`,
      spans: [{ text: `line-${i}` }],
    });
    ids.push(row.id);
  }

  assert.equal(ring.length, 5);
  assert.equal(ring.totalEvicted, 3);
  assert.deepEqual(ring.toArray().map(r => r.rawText), ['line-3', 'line-4', 'line-5', 'line-6', 'line-7']);

  // Evicted IDs return -1; retained IDs resolve via binary search
  assert.equal(ring.indexOfId(ids[0]), -1);
  assert.equal(ring.indexOfId(ids[2]), -1);
  assert.equal(ring.indexOfId(ids[3]), 0);
  assert.equal(ring.indexOfId(ids[7]), 4);
  assert.equal(ring.getById(ids[5])?.rawText, 'line-5');

  // Partial row upsert & commit preserve row.id
  const p1 = ring.upsertPartial({
    seq: 9,
    ts_ms: 2000,
    boot_id: 1,
    kind: 'rx',
    rawText: '10%',
    spans: [{ text: '10%' }],
  });
  const p2 = ring.upsertPartial({
    seq: 9,
    ts_ms: 2000,
    boot_id: 1,
    kind: 'rx',
    rawText: '50%',
    spans: [{ text: '50%' }],
  });
  assert.equal(p2.id, p1.id);
  assert.equal(ring.last()?.rawText, '50%');
  assert.equal(ring.last()?.partial, true);

  const committed = ring.commitPartial({
    seq: 9,
    ts_ms: 2000,
    boot_id: 1,
    kind: 'rx',
    rawText: '100%',
    spans: [{ text: '100%' }],
  });
  assert.equal(committed.id, p1.id);
  assert.equal(ring.last()?.partial, false);
  assert.equal(ring.last()?.rawText, '100%');
});

test('overview markers stay in sync with eviction, partial updates and erased lines', () => {
  const ring = new LineRingBuffer(3);
  const row = { kind: 'rx', rawText: '', spans: [], ts_ms: 0, seq: 0, boot_id: 1 };
  const first = ring.push({ ...row, kind: 'boot' });
  ring.upsertPartial({ ...row, severity: 'error' });
  assert.equal(ring.markedRows.size, 2);
  ring.commitPartial(row);
  assert.deepEqual([...ring.markedRows], [first]);
  ring.upsertPartial({ ...row, severity: 'warn' });
  assert(ring.removePartial());
  const last = ring.push({ ...row, kind: 'tx' });
  assert.equal(ring.indexOfId(last.id), 2);
  ring.push(row);
  assert.deepEqual([...ring.markedRows], [last]);
  assert.equal(ring.indexOfId(last.id), 1);
  ring.clear();
  assert.equal(ring.markedRows.size, 0);
});

test('PlotSeriesBuffer keeps bounded FIFO ring per series with accurate min/max/mean/last stats', () => {
  const plot = new PlotSeriesBuffer(4);
  const values = [10, 20, 5, 30, 15, 25];
  values.forEach((v, i) => {
    plot.pushSample({ ts_ms: 1000 + i * 10, values: { temp: v, dup: v * 2 } });
  });

  // Retained last 4 values for temp: [5, 30, 15, 25]
  const stats = plot.getStats('temp');
  assert.ok(stats);
  assert.equal(stats.count, 4);
  assert.equal(stats.min, 5);
  assert.equal(stats.max, 30);
  assert.equal(stats.mean, (5 + 30 + 15 + 25) / 4);
  assert.equal(stats.last, 25);

  // Evict min (5) and max (30) and verify stats recompute accurately
  plot.pushSample({ ts_ms: 2000, values: { temp: 18 } }); // [30, 15, 25, 18]
  assert.equal(plot.getStats('temp')?.min, 15);
  assert.equal(plot.getStats('temp')?.max, 30);

  plot.pushSample({ ts_ms: 2010, values: { temp: 22 } }); // [15, 25, 18, 22]
  assert.equal(plot.getStats('temp')?.min, 15);
  assert.equal(plot.getStats('temp')?.max, 25);
  assert.equal(plot.getStats('temp')?.mean, 20);
  assert.equal(plot.getStats('temp')?.last, 22);
});

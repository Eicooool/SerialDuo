import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SEND_BYTES,
  base64ToBytes,
  bytesToBase64,
  encodeCommand,
  encodedByteLength,
  formatBytes,
  formatHexAsciiRow,
  formatHexAsciiRows,
  hexToBase64,
  isGuiTxSource,
  isLineEndingOnly,
  parseHexString,
  resumeCursor,
  stamp,
  stripAnsi,
} from './stream.ts';

test('GUI TX source is hidden from live terminal presentation while external sources remain visible', () => {
  assert.equal(isGuiTxSource('gui'), true);
  assert.equal(isGuiTxSource('gui:desktop'), true);
  assert.equal(isGuiTxSource('mcp:codex'), false);
  assert.equal(isGuiTxSource('telnet:127.0.0.1'), false);
});

test('only standalone CR and LF sequences are hidden from live TX rows', () => {
  for (const text of ['\r', '\n', '\r\n', '\r\r', '\r\n\r\n']) {
    assert.equal(isLineEndingOnly(text), true);
    assert.equal(isLineEndingOnly(new TextEncoder().encode(text)), true);
  }
  for (const text of ['', 'audio_out_mode\r', ' \r', '\t', '\0\r', 'a\nb', '\\r']) {
    assert.equal(isLineEndingOnly(text), false);
    assert.equal(isLineEndingOnly(new TextEncoder().encode(text)), false);
  }
});

test('F14 fix: empty text with non-empty newline is allowed (wakes shell/U-Boot), empty+empty rejected', () => {
  const cr = encodeCommand('', false, '\r', 'utf-8');
  assert.deepEqual(cr, { kind: 'text', text: '', newline: '\r', encoding: 'utf-8', byteLength: 1 });

  const lf = encodeCommand('', false, '\n', 'utf-8');
  assert.deepEqual(lf, { kind: 'text', text: '', newline: '\n', encoding: 'utf-8', byteLength: 1 });

  const crlf = encodeCommand('', false, '\r\n', 'utf-8');
  assert.deepEqual(crlf, { kind: 'text', text: '', newline: '\r\n', encoding: 'utf-8', byteLength: 2 });

  // Empty text + empty newline is 0 bytes -> rejected
  assert.throws(() => encodeCommand('', false, '', 'utf-8'), /65536/);

  // English localization option
  assert.throws(
    () => encodeCommand('', false, '', 'utf-8', (_zh, en) => en),
    /65,536 bytes/,
  );
});

test('F14 fix: validates REAL encoded byte length for UTF-8 Chinese, GB18030, and Latin-1 against 1..=65536', () => {
  // UTF-8: each Chinese character is 3 bytes (not 1 UTF-16 code unit!)
  assert.equal(encodedByteLength('中文', 'utf-8'), 6);
  assert.equal(encodedByteLength('🚀', 'utf-8'), 4);

  // 21845 * 3 = 65535 + 1 ('\n') = 65536 -> exact upper bound ALLOWED
  const maxChinese = '中'.repeat(21845);
  const ok = encodeCommand(maxChinese, false, '\n', 'utf-8');
  assert.equal(ok.byteLength, MAX_SEND_BYTES);

  // 21845 * 3 + 2 ('\r\n') = 65537 > 65536 -> REJECTED (v2 falsely allowed up to 65534 Chinese chars!)
  assert.throws(() => encodeCommand(maxChinese, false, '\r\n', 'utf-8'), /65536/);

  // 21846 * 3 = 65538 > 65536 -> REJECTED
  assert.throws(() => encodeCommand('中'.repeat(21846), false, '', 'utf-8'), /65536/);

  // GB18030: standard CJK is 2 bytes, ASCII is 1 byte, emoji is 4 bytes
  assert.equal(encodedByteLength('中文A', 'gb18030'), 5);
  assert.equal(encodedByteLength('🚀', 'gb18030'), 4);
  assert.equal(encodeCommand('中'.repeat(32768), false, '', 'gb18030').byteLength, 65536);
  assert.throws(() => encodeCommand('中'.repeat(32768), false, '\r', 'gb18030'), /65536/);

  // Latin-1: 1 byte per code point
  assert.equal(encodedByteLength('café', 'latin-1'), 4);
  assert.equal(encodeCommand('a'.repeat(65536), false, '', 'latin-1').byteLength, 65536);
  assert.throws(() => encodeCommand('a'.repeat(65536), false, '\n', 'latin-1'), /65536/);
});

test('encodeCommand supports all 4 line endings (none, CR, LF, CRLF) and normalizes multiline text', () => {
  assert.deepEqual(encodeCommand('a\nb', false, '\r\n', 'utf-8'), {
    kind: 'text',
    text: 'a\r\nb',
    newline: '\r\n',
    encoding: 'utf-8',
    byteLength: 6,
  });
  assert.deepEqual(encodeCommand('a\nb', false, '\r', 'utf-8'), {
    kind: 'text',
    text: 'a\rb',
    newline: '\r',
    encoding: 'utf-8',
    byteLength: 4,
  });
  assert.deepEqual(encodeCommand('at', false, '\n', 'utf-8'), {
    kind: 'text',
    text: 'at',
    newline: '\n',
    encoding: 'utf-8',
    byteLength: 3,
  });
  assert.deepEqual(encodeCommand('raw', false, '', 'utf-8'), {
    kind: 'text',
    text: 'raw',
    newline: '',
    encoding: 'utf-8',
    byteLength: 3,
  });
});

test('HEX string parser handles AABB CC -> base64, appends optional endings, and rejects malformed HEX', () => {
  const bytes = parseHexString('AABB CC');
  assert.deepEqual(Array.from(bytes), [0xaa, 0xbb, 0xcc]);
  assert.equal(hexToBase64('AABB CC'), bytesToBase64(Uint8Array.of(0xaa, 0xbb, 0xcc)));

  const cmd = encodeCommand('00 Ff1a', true, '', 'utf-8');
  assert.equal(cmd.kind, 'bytes');
  assert.equal(cmd.byteLength, 3);
  assert.deepEqual(Array.from(base64ToBytes(cmd.base64)), [0x00, 0xff, 0x1a]);

  const cmdWithCr = encodeCommand('AA BB', true, '\r', 'utf-8');
  assert.equal(cmdWithCr.kind, 'bytes');
  assert.deepEqual(Array.from(cmdWithCr.bytes), [0xaa, 0xbb, 0x0d]);

  for (const invalid of ['00 F', 'A A', 'GG', '0x12']) {
    assert.throws(() => encodeCommand(invalid, true, '', 'utf-8'));
  }
  assert.throws(() => encodeCommand('', true, '', 'utf-8'));

  // 65536 raw bytes allowed, 65537 rejected
  const maxHex = 'AA'.repeat(65536);
  assert.equal(encodeCommand(maxHex, true, '', 'utf-8').byteLength, 65536);
  assert.throws(() => encodeCommand(maxHex, true, '\n', 'utf-8'));
});

test('stamp formats real UTC and local timestamps with and without date', () => {
  const ts = Date.UTC(2026, 11, 18, 9, 5, 7, 42); // 2026-12-18T09:05:07.042Z
  assert.equal(stamp(ts, false, true), '09:05:07.042');
  assert.equal(stamp(ts, true, true), '12-18 09:05:07.042');
  assert.match(stamp(ts, false, false), /^\d{2}:\d{2}:\d{2}\.042$/);
  assert.match(stamp(ts, true, false), /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.042$/);
  assert.equal(stamp(NaN), '—');
});

test('formatHexAsciiRow and utilities format dual-pane HEX/ASCII, binary units, ANSI stripping, and cursors', () => {
  const sample = Uint8Array.from([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x00, 0xff, 0x0a, 0x41]);
  const row = formatHexAsciiRow(sample, 16);
  assert.equal(row.offsetHex, '00000010');
  assert.deepEqual(row.hexCells, ['48', '65', '6C', '6C', '6F', '00', 'FF', '0A', '41']);
  assert.deepEqual(row.asciiCells, ['H', 'e', 'l', 'l', 'o', '.', '.', '.', 'A']);
  assert.equal(row.asciiText, 'Hello...A');
  assert.ok(row.formatted.startsWith('00000010  48 65 6C 6C 6F 00 FF 0A  41'));
  assert.ok(row.formatted.endsWith('|Hello...A|'));

  const multi = formatHexAsciiRows(new Uint8Array(35), 0, 16);
  assert.equal(multi.length, 3);
  assert.equal(multi[0].offsetHex, '00000000');
  assert.equal(multi[1].offsetHex, '00000010');
  assert.equal(multi[2].offsetHex, '00000020');
  assert.equal(multi[2].hexCells.length, 3);

  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KiB');
  assert.equal(formatBytes(1024 * 1024 * 2.5), '2.5 MiB');

  assert.equal(stripAnsi('\x1b[31;1mERR\x1b[0m\x1b]0;title\x07 ok'), 'ERR ok');

  assert.equal(resumeCursor('a:0', 'a:12'), 'a:12');
  for (const saved of [null, 'a:0', 'b:50', 'a:2:4', 'a:1e8']) {
    assert.equal(resumeCursor('a:10', saved), 'a:10');
  }
});

test('v2.3 GUI TX is always pushed to HEX frame buffer and echoed in unified view when showGuiTx is true', async () => {
  const { registerHooks } = await import('node:module');
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(?:ts|tsx|js|mjs|cjs|json)$/i.test(specifier)) {
          return nextResolve(`${specifier}.ts`, context);
        }
        throw err;
      }
    },
  });
  const { LineRingBuffer, PlotSeriesBuffer } = await import('./ringBuffer.ts');
  const { StreamParser } = await import('./parser.ts');
  const { compileHighlighter } = await import('./highlight.ts');
  const { getEngineExtras, processStreamEvent } = await import('./streamIngest.ts');

  const ring = new LineRingBuffer(100);
  const plot = new PlotSeriesBuffer();
  const parser = new StreamParser();
  const extras = getEngineExtras(ring);
  const hl = compileHighlighter();
  const txEvent = {
    seq: 1,
    ts_ms: 1000,
    boot_id: 1,
    kind: 'tx',
    source: 'gui',
    client_name: 'GUI',
    text: 'AT\r',
    base64: Buffer.from('AT\r', 'utf8').toString('base64'),
  };

  processStreamEvent(txEvent, ring, plot, parser, extras, 20, hl, z => z, null, { showGuiTx: false });
  assert.equal(extras.hexFrames.length, 1);
  assert.equal(extras.hexFrames[0].direction, 'tx');
  assert.equal(extras.hexFrames[0].source, 'gui');
  assert.equal(ring.length, 0);

  processStreamEvent({ ...txEvent, seq: 2, ts_ms: 2000 }, ring, plot, parser, extras, 20, hl, z => z, null, { showGuiTx: true });
  assert.equal(extras.hexFrames.length, 2);
  assert.equal(ring.length, 1);
  assert.equal(ring.get(0).rawText, 'AT');
});

test('v2.3 eventCaption formats lock_change policy and holder without exposing raw acquired_at_ms', async () => {
  const { eventCaption } = await import('./streamIngest.ts');
  const zh = (z, _e) => z;
  const en = (_z, e) => e;
  const lockedZh = eventCaption(
    {
      kind: 'lock_change',
      meta: { owner: 'gui', client_name: 'Desktop integration', permission_policy: 'exclusive', acquired_at_ms: 123456 },
    },
    zh,
  );
  assert.match(lockedZh, /Desktop integration/);
  assert.match(lockedZh, /独占写入/);
  assert.doesNotMatch(lockedZh, /acquired_at_ms/);

  const unlockedEn = eventCaption(
    {
      kind: 'lock_change',
      meta: { owner: null, permission_policy: 'shared', acquired_at_ms: 123456 },
    },
    en,
  );
  assert.match(unlockedEn, /Shared/);
  assert.match(unlockedEn, /unlocked/i);
  assert.doesNotMatch(unlockedEn, /acquired_at_ms/);

  const plainZh = eventCaption({ kind: 'lock_change', meta: { owner: null } }, zh);
  assert.equal(plainZh, '写锁已释放');
});

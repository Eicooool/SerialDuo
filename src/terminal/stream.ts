export type Encoding = 'utf-8' | 'gb18030' | 'latin-1';
export type LineEnding = '' | '\r' | '\n' | '\r\n';
export type TextTranslator = (zh: string, en: string) => string;

export const MAX_SEND_BYTES = 65536;
export const VALID_LINE_ENDINGS: readonly LineEnding[] = ['', '\r', '\n', '\r\n'];

export function isGuiTxSource(source?: string): boolean {
  return source === 'gui' || source?.startsWith('gui:') === true;
}

export function isLineEndingOnly(payload: Uint8Array | string): boolean {
  return typeof payload === 'string'
    ? /^[\r\n]+$/.test(payload)
    : payload.length > 0 && payload.every(byte => byte === 0x0d || byte === 0x0a);
}

export type EncodedCommand =
  | {
      kind: 'text';
      text: string;
      newline: LineEnding;
      encoding: Encoding;
      byteLength: number;
    }
  | {
      kind: 'bytes';
      base64: string;
      bytes: Uint8Array;
      byteLength: number;
    };

export interface HexAsciiRow {
  offset: number;
  offsetHex: string;
  hexCells: string[];
  asciiCells: string[];
  hexText: string;
  asciiText: string;
  formatted: string;
}

const HEX_BYTES = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).toUpperCase().padStart(2, '0'),
);

const utf8Encoder = new TextEncoder();

const pad2 = (n: number) => String(n).padStart(2, '0');
const pad3 = (n: number) => String(n).padStart(3, '0');

/**
 * Formats a Unix millisecond timestamp (or Date) into local or UTC display form:
 *  - includeDate = false: HH:MM:SS.mmm
 *  - includeDate = true:  MM-DD HH:MM:SS.mmm
 */
export function stamp(tsMs: number | Date, includeDate = false, utc = false): string {
  const date = tsMs instanceof Date ? tsMs : new Date(tsMs);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) return '—';

  const month = (utc ? date.getUTCMonth() : date.getMonth()) + 1;
  const day = utc ? date.getUTCDate() : date.getDate();
  const hours = utc ? date.getUTCHours() : date.getHours();
  const minutes = utc ? date.getUTCMinutes() : date.getMinutes();
  const seconds = utc ? date.getUTCSeconds() : date.getSeconds();
  const millis = utc ? date.getUTCMilliseconds() : date.getMilliseconds();

  const prefix = includeDate ? `${pad2(month)}-${pad2(day)} ` : '';
  return `${prefix}${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}.${pad3(millis)}`;
}

/**
 * Computes the encoded byte length of a string under the target serial encoding:
 *  - utf-8: exact byte length via TextEncoder
 *  - gb18030: 1B ASCII, 2B standard GBK/CJK BMP, 4B non-GBK BMP & supplementary planes
 *  - latin-1: 1B per Unicode scalar value
 */
export function encodedByteLength(text: string, encoding: Encoding): number {
  if (!text) return 0;

  if (encoding === 'utf-8') {
    return utf8Encoder.encode(text).byteLength;
  }

  if (encoding === 'latin-1') {
    let count = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i++;
      }
      count++;
    }
    return count;
  }

  // GB18030 byte-length estimator:
  // - U+0000..U+007F: 1 byte (exact)
  // - U+10000..U+10FFFF: 4 bytes (exact)
  // - Standard GBK 2-byte BMP blocks (CJK Unified Ideographs, CJK punct/kana,
  //   fullwidth ASCII, Greek/Cyrillic, box-drawing/symbols): 2 bytes
  // - Remaining BMP code points (e.g. CJK Ext A, rare symbols): conservative 4 bytes
  let total = 0;
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i)!;
    if (cp > 0xffff) {
      i++; // advance past low surrogate
      total += 4;
    } else if (cp <= 0x7f) {
      total += 1;
    } else if (isGbkTwoByteBmp(cp)) {
      total += 2;
    } else {
      total += 4;
    }
  }
  return total;
}

function isGbkTwoByteBmp(cp: number): boolean {
  if (cp >= 0x4e00 && cp <= 0x9fa5) return true; // CJK Unified Ideographs
  if (cp >= 0x3000 && cp <= 0x30ff) return true; // CJK Symbols, Hiragana, Katakana
  if (cp >= 0xff01 && cp <= 0xff5e) return true; // Fullwidth ASCII variants
  if (cp >= 0xfe30 && cp <= 0xfe6b) return true; // CJK Compatibility Forms / Small Forms
  if (cp >= 0x2010 && cp <= 0x2642) return true; // General Punctuation, Arrows, Math, Box Drawing
  if (cp >= 0x0391 && cp <= 0x0451) return true; // Greek & Cyrillic in GBK
  if (cp >= 0xf900 && cp <= 0xfa2d) return true; // CJK Compatibility Ideographs in GBK
  if (cp >= 0xe000 && cp <= 0xe765) return true; // GBK PUA range
  return false;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    const chunk = bytes.subarray(i, Math.min(i + 8192, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Parses a HEX byte string (e.g. "AABB CC", "00 ff 1a") into raw bytes.
 * Returns an empty Uint8Array if input is blank; throws on odd digit count or invalid chars.
 */
export function parseHexString(
  input: string,
  t: TextTranslator = zh => zh,
): Uint8Array {
  const trimmed = input.trim();
  if (!trimmed) return new Uint8Array(0);

  const tokens = trimmed.split(/\s+/);
  for (const part of tokens) {
    if (!/^(?:[0-9a-f]{2})+$/i.test(part)) {
      throw new Error(
        t(
          'HEX 请输入成对的十六进制数字，字节间可用空格分隔。',
          'Enter pairs of hex digits. Spaces between bytes are optional.',
        ),
      );
    }
  }

  const joined = tokens.join('');
  const bytes = new Uint8Array(joined.length / 2);
  for (let i = 0; i < joined.length; i += 2) {
    bytes[i / 2] = parseInt(joined.slice(i, i + 2), 16);
  }
  return bytes;
}

export function hexToBase64(
  input: string,
  newline: LineEnding = '',
  t: TextTranslator = zh => zh,
): string {
  const hexBytes = parseHexString(input, t);
  const endingBytes = newline ? utf8Encoder.encode(newline) : new Uint8Array(0);
  const total = hexBytes.length + endingBytes.length;
  if (total === 0 || total > MAX_SEND_BYTES) {
    throw new Error(
      t(
        '请输入指令，含换行符最多发送 65536 字节。',
        'Enter a command of up to 65,536 bytes including the line ending.',
      ),
    );
  }
  if (endingBytes.length === 0) return bytesToBase64(hexBytes);
  const combined = new Uint8Array(total);
  combined.set(hexBytes, 0);
  combined.set(endingBytes, hexBytes.length);
  return bytesToBase64(combined);
}

export function isValidLineEnding(value: string): value is LineEnding {
  return value === '' || value === '\r' || value === '\n' || value === '\r\n';
}

/**
 * Clean v3 command encoder fixing F14:
 *  - Allows empty text when newline is non-empty (e.g. bare Enter to wake shell/U-Boot)
 *  - Validates REAL encoded byte length (UTF-8 / GB18030 / Latin-1) in 1..=65536 bytes
 *  - Supports all 4 line endings: '' | '\r' | '\n' | '\r\n'
 *  - Parses HEX strings ("AABB CC") into base64
 */
export function encodeCommand(
  text: string,
  hex: boolean,
  newline: LineEnding,
  encoding: Encoding,
  t: TextTranslator = zh => zh,
): EncodedCommand {
  if (!isValidLineEnding(newline)) {
    throw new Error(t('不支持的换行符类型。', 'Unsupported line ending.'));
  }

  const invalidLength = t(
    '请输入指令，含换行符最多发送 65536 字节。',
    'Enter a command of up to 65,536 bytes including the line ending.',
  );

  if (!hex) {
    let normalized = text;
    if (newline === '\r\n') {
      normalized = normalized.replace(/\r?\n/g, '\r\n');
    } else if (newline === '\r') {
      normalized = normalized.replace(/\r?\n/g, '\r');
    }
    const byteLength = encodedByteLength(normalized + newline, encoding);
    if (byteLength < 1 || byteLength > MAX_SEND_BYTES) {
      throw new Error(invalidLength);
    }
    return {
      kind: 'text',
      text: normalized,
      newline,
      encoding,
      byteLength,
    };
  }

  const hexBytes = parseHexString(text, t);
  const endingBytes = newline ? utf8Encoder.encode(newline) : new Uint8Array(0);
  const byteLength = hexBytes.length + endingBytes.length;
  if (byteLength < 1 || byteLength > MAX_SEND_BYTES) {
    throw new Error(invalidLength);
  }

  const bytes = new Uint8Array(byteLength);
  bytes.set(hexBytes, 0);
  if (endingBytes.length > 0) {
    bytes.set(endingBytes, hexBytes.length);
  }

  return {
    kind: 'bytes',
    base64: bytesToBase64(bytes),
    bytes,
    byteLength,
  };
}

export const command = encodeCommand;

/**
 * Formats a single HEX + ASCII hexdump row (up to `columns` bytes, default 16).
 * Returns individual hex/ascii cells so UnifiedTerminal can highlight matching
 * HEX <-> ASCII byte pairs on hover.
 */
export function formatHexAsciiRow(
  bytes: Uint8Array,
  offset = 0,
  columns = 16,
): HexAsciiRow {
  const cols = Math.max(1, Math.floor(columns));
  const slice = bytes.length > cols ? bytes.subarray(0, cols) : bytes;
  const hexCells = new Array<string>(slice.length);
  const asciiCells = new Array<string>(slice.length);

  for (let i = 0; i < slice.length; i++) {
    const b = slice[i];
    hexCells[i] = HEX_BYTES[b];
    asciiCells[i] = b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';
  }

  const half = cols >= 8 ? Math.floor(cols / 2) : 0;
  let hexText = '';
  for (let i = 0; i < cols; i++) {
    if (i > 0) hexText += i === half ? '  ' : ' ';
    hexText += i < hexCells.length ? hexCells[i] : '  ';
  }

  const offsetHex = (offset >>> 0).toString(16).toUpperCase().padStart(8, '0');
  const asciiText = asciiCells.join('');
  const formatted = `${offsetHex}  ${hexText}  |${asciiText}|`;

  return {
    offset,
    offsetHex,
    hexCells,
    asciiCells,
    hexText,
    asciiText,
    formatted,
  };
}

export function formatHexAsciiRows(
  bytes: Uint8Array,
  baseOffset = 0,
  columns = 16,
): HexAsciiRow[] {
  const cols = Math.max(1, Math.floor(columns));
  const rows: HexAsciiRow[] = [];
  for (let i = 0; i < bytes.length; i += cols) {
    rows.push(formatHexAsciiRow(bytes.subarray(i, i + cols), baseOffset + i, cols));
  }
  return rows;
}

/**
 * Unified binary byte unit formatter (B / KiB / MiB / GiB) [F16].
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib.toFixed(1)} MiB`;
  const gib = mib / 1024;
  return `${gib.toFixed(2)} GiB`;
}

export function stripAnsi(text: string): string {
  return text.replace(
    /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Za-z0-9]|[@-Z\\-_])/g,
    '',
  );
}

export function createDecoder(encoding: Encoding): (data: Uint8Array) => string {
  if (encoding === 'latin-1') {
    return (data: Uint8Array) => {
      let value = '';
      for (let i = 0; i < data.length; i += 8192) {
        value += String.fromCharCode(...data.subarray(i, Math.min(i + 8192, data.length)));
      }
      return value;
    };
  }
  const stream = new TextDecoder(encoding);
  return (data: Uint8Array) => stream.decode(data, { stream: true });
}

export const decoder = createDecoder;

export function cursorOffset(cursor: string): number {
  const parts = cursor.split(':');
  return parts.length === 2 ? Number(parts[1]) : NaN;
}

export function resumeCursor(start: string, saved: string | null): string {
  if (
    saved &&
    /^[^:]+:[0-9]+$/.test(saved) &&
    saved.split(':')[0] === start.split(':')[0] &&
    Number.isSafeInteger(cursorOffset(saved)) &&
    cursorOffset(saved) > cursorOffset(start)
  ) {
    return saved;
  }
  return start;
}

export function gapMessage(lost: number, t: TextTranslator = zh => zh): string {
  return t(
    `[实时缓冲区已覆盖 ${lost} 字节，按 Ctrl+Shift+H 查看历史时间线]`,
    `[Live buffer overrun: ${lost} bytes lost. Press Ctrl+Shift+H to view history.]`,
  );
}

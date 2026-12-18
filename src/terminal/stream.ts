import type { Preferences } from '../bridge';
import type { Text } from '../ui/i18n';

export interface Frame {
  bytes: Uint8Array;
  lost: number;
  time: string;
}

export interface History {
  lines: {time: string; text: string}[];
  truncated: boolean;
  before?: string | null;
  incomplete?: boolean;
}

export interface ReadResult {
  cursor: string;
  base64: string;
  bytes_lost: number;
  has_more: boolean;
  connected: boolean;
}

const limit = 262144;
const hexBytes = Array.from({ length: 256 }, (_, i) => i.toString(16).toUpperCase().padStart(2, '0'));
const pad = (n: number) => String(n).padStart(2, '0');

export function stamp(date: Date, history = false) {
  if (Number.isNaN(date.getTime())) return '—';
  const day = history ? `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` : '';
  return day + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, '0')}`;
}

export function offset(cursor: string) {
  return Number(cursor.split(':')[1]);
}

export function resume(start: string, saved: string | null) {
  if (saved && /^[^:]+:[0-9]+$/.test(saved) && saved.split(':')[0] === start.split(':')[0] &&
      Number.isSafeInteger(offset(saved)) && offset(saved) > offset(start)) return saved;
  return start;
}

export function plain(text: string) {
  const value = text.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  if (!value.includes('\t')) return value;
  let extra = 0;
  return value.replace(/\t/g, (_, index) => {
    const spaces = 4 - (index + extra) % 4;
    extra += spaces - 1;
    return ' '.repeat(spaces);
  });
}

export function decoder(encoding: Preferences['encoding']) {
  if (encoding === 'latin-1') {
    return (data: Uint8Array) => {
      let value = '';
      for (let i = 0; i < data.length; i += 8192) value += String.fromCharCode(...data.subarray(i, i + 8192));
      return value;
    };
  }
  const stream = new TextDecoder(encoding);
  return (data: Uint8Array) => stream.decode(data, { stream: true });
}

export class Capture {
  frames: Frame[] = [];
  size = 0;

  add(result: ReadResult) {
    const bytes = Uint8Array.from(atob(result.base64), c => c.charCodeAt(0));
    const frame = { bytes, time: stamp(new Date()), lost: result.bytes_lost };
    this.frames.push(frame);
    this.size += bytes.length;
    while (this.size > limit || this.frames.length > 8192) {
      const old = this.frames[0];
      const excess = this.size - limit;
      if (this.frames.length <= 8192 && excess < old.bytes.length) {
        this.frames[0] = { ...old, bytes: old.bytes.slice(excess), lost: 0 };
        this.size = limit;
      } else {
        this.frames.shift();
        this.size -= old.bytes.length;
      }
    }
    return frame;
  }
}

export function gapMessage(lost: number, t: Text) {
  return t(`[实时缓冲区已覆盖 ${lost} 字节，按 Ctrl+F 后选择「搜索历史」]`, `[Live buffer overrun: ${lost} bytes lost. Press Ctrl+F and select Search history.]`);
}

export function renderLog(frames: Frame[], history: History | null, encoding: Preferences['encoding'],
                          hex: boolean, timestamps: boolean, filter: string, t: Text = zh => zh) {
  const rows: string[] = [];
  const needle = filter.toLowerCase();
  function row(time: string, text: string, tail = false) {
    const value = hex ? text : plain(text);
    if (needle && !value.toLowerCase().includes(needle)) return;
    rows.push((timestamps ? '[' + time + '] ' : '') + value + (tail ? '' : '\n'));
  }
  if (history) {
    for (const line of history.lines) row(stamp(new Date(line.time), true), line.text);
    return rows.join('');
  } else {
    let decode = decoder(encoding);
    let partial = '', started = '', cr = false;
    for (const { bytes, time, lost } of frames) {
      if (lost) {
        if (partial) row(started, partial);
        rows.push(gapMessage(lost, t) + '\n');
        partial = started = '';
        cr = false;
        decode = decoder(encoding);
      }
      if (!started) started = time;
      if (hex) {
        for (const byte of bytes) {
          partial += (partial ? ' ' : '') + hexBytes[byte];
          if (partial.length === 47) {
            row(started, partial);
            started = time;
            partial = '';
          }
        }
        if (!partial) started = '';
        continue;
      }
      let text = decode(bytes);
      if (!text) continue;
      if (cr && text.startsWith('\n')) text = text.slice(1);
      cr = text.endsWith('\r');
      const lines = text.split(/\r\n?|\n/);
      for (let i = 0; i < lines.length; i++) {
        partial += lines[i];
        while (partial.length > 4096) {
          row(started, partial.slice(0, 4096));
          partial = partial.slice(4096);
          started = time;
        }
        if (i < lines.length - 1) {
          row(started, partial);
          partial = '';
          started = time;
        }
      }
      if (!partial) started = '';
    }
    if (partial) row(started, partial, true);
  }
  return rows.slice(-8192).join('').slice(-limit);
}

// Keep the visible lines in place when the bounded buffer starts dropping its oldest rows.
export function readingView(previous: string, latest: string) {
  const end = previous.lastIndexOf('\n') + 1;
  return latest.startsWith(previous.slice(0, end)) ? latest : previous;
}

export function command(text: string, hex: boolean, ending: string, encoding: Preferences['encoding'], t: Text = zh => zh) {
  const invalid = t('请输入指令，含换行符最多发送 65536 字节。', 'Enter a command of up to 65,536 bytes including the line ending.');
  if (!hex) {
    if (ending === '\r\n') text = text.replace(/\r?\n/g, '\r\n');
    if (!text || text.length + ending.length > 65536) throw new Error(invalid);
    return { text: text + ending, encoding };
  }
  const pairs = text.trim().split(/\s+/);
  if (!pairs.every(part => /^(?:[0-9a-f]{2})+$/i.test(part))) {
    throw new Error(t('HEX 请输入成对的十六进制数字，字节间可用空格分隔。', 'Enter pairs of hex digits. Spaces between bytes are optional.'));
  }
  const data = pairs.join('');
  if (data.length / 2 + ending.length > 65536) throw new Error(invalid);
  let binary = '';
  for (let i = 0; i < data.length; i += 2) binary += String.fromCharCode(parseInt(data.slice(i, i + 2), 16));
  return { base64: btoa(binary + ending) };
}

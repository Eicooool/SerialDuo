export type Encoding = 'utf-8' | 'gb18030' | 'latin-1';

export interface StyledSpan {
  text: string;
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
}

export interface ParsedLine {
  rawText: string;
  spans: StyledSpan[];
  ts_ms: number;
  seq?: number;
  boot_id?: number;
  softWrapped?: boolean;
}

export interface PlotSample {
  ts_ms: number;
  values: Record<string, number>;
}

export interface ParseChunkResult {
  committed: ParsedLine[];
  active: ParsedLine | null;
  activeUpdated: boolean;
  plotSamples: PlotSample[];
  altScreen: boolean;
  altScreenChanged?: boolean;
}

export interface StreamParserOptions {
  encoding?: Encoding;
  softWrapLimit?: number;
  tabWidth?: number;
  allowBarePlotPairs?: boolean;
  onAltScreenChange?: (active: boolean) => void;
  onPlotSample?: (sample: PlotSample) => void;
}

export const DEFAULT_SOFT_WRAP_LIMIT = 4096;
export const DEFAULT_TAB_WIDTH = 4;

export const ANSI_16_VARS: readonly string[] = [
  'var(--ansi-black)',
  'var(--ansi-red)',
  'var(--ansi-green)',
  'var(--ansi-yellow)',
  'var(--ansi-blue)',
  'var(--ansi-magenta)',
  'var(--ansi-cyan)',
  'var(--ansi-white)',
  'var(--ansi-bright-black)',
  'var(--ansi-bright-red)',
  'var(--ansi-bright-green)',
  'var(--ansi-bright-yellow)',
  'var(--ansi-bright-blue)',
  'var(--ansi-bright-magenta)',
  'var(--ansi-bright-cyan)',
  'var(--ansi-bright-white)',
];

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255];

function toHexByte(n: number): string {
  const clamped = Math.max(0, Math.min(255, Math.round(n)));
  return clamped.toString(16).padStart(2, '0');
}

export function rgbToHex(r: number, g: number, b: number): string {
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
}

export function ansi256ToColor(index: number): string | undefined {
  if (!Number.isInteger(index) || index < 0 || index > 255) return undefined;
  if (index < 16) return ANSI_16_VARS[index];
  if (index < 232) {
    const c = index - 16;
    const r = CUBE_LEVELS[Math.floor(c / 36)];
    const g = CUBE_LEVELS[Math.floor((c % 36) / 6)];
    const b = CUBE_LEVELS[c % 6];
    return rgbToHex(r, g, b);
  }
  const gray = 8 + (index - 232) * 10;
  return rgbToHex(gray, gray, gray);
}

interface TextStyle {
  readonly fg?: string;
  readonly bg?: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly underline?: boolean;
  readonly inverse?: boolean;
}

const EMPTY_STYLE: TextStyle = Object.freeze({});

function styleEquals(a: TextStyle, b: TextStyle): boolean {
  if (a === b) return true;
  return (
    a.fg === b.fg &&
    a.bg === b.bg &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.inverse === b.inverse
  );
}

function freezeStyle(s: {
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
}): TextStyle {
  if (!s.fg && !s.bg && !s.bold && !s.italic && !s.underline && !s.inverse) {
    return EMPTY_STYLE;
  }
  const out: {
    fg?: string;
    bg?: string;
    bold?: boolean;
    italic?: boolean;
    underline?: boolean;
    inverse?: boolean;
  } = {};
  if (s.fg) out.fg = s.fg;
  if (s.bg) out.bg = s.bg;
  if (s.bold) out.bold = true;
  if (s.italic) out.italic = true;
  if (s.underline) out.underline = true;
  if (s.inverse) out.inverse = true;
  return Object.freeze(out);
}

function makeSpan(text: string, style: TextStyle): StyledSpan {
  const span: StyledSpan = { text };
  if (style.fg) span.fg = style.fg;
  if (style.bg) span.bg = style.bg;
  if (style.bold) span.bold = true;
  if (style.italic) span.italic = true;
  if (style.underline) span.underline = true;
  if (style.inverse) span.inverse = true;
  return span;
}

function createStreamDecoder(encoding: Encoding): (bytes: Uint8Array) => string {
  if (encoding === 'latin-1') {
    return (data: Uint8Array) => {
      if (data.length === 0) return '';
      let out = '';
      for (let i = 0; i < data.length; i += 8192) {
        const end = Math.min(i + 8192, data.length);
        const slice = data.subarray(i, end);
        out += String.fromCharCode(...slice);
      }
      return out;
    };
  }
  const decoder = new TextDecoder(encoding);
  return (data: Uint8Array) => {
    if (data.length === 0) return '';
    return decoder.decode(data, { stream: true });
  };
}

const PLOT_PREFIX_RE = /(?:^|[\s\]])PLOT:\s*(.+)$/i;
const KV_PAIR_RE = /^([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)$/;
const NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Extracts numeric plot channels from a committed line.
 * Supports:
 *  - Explicit prefix: `PLOT:k1=v1,k2=v2`, `PLOT: k1=v1, k2=v2`, `PLOT:1.0,2.5,-3.2`
 *  - Optional bare key-value line (when allowBarePairs=true): `k1=v1, k2=v2` (at least 2 pairs, whole line)
 */
export function extractPlotSample(
  rawText: string,
  ts_ms: number,
  allowBarePairs = true,
): PlotSample | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const prefixMatch = PLOT_PREFIX_RE.exec(trimmed);
  if (prefixMatch) {
    const body = prefixMatch[1].trim();
    if (!body) return null;
    const parts = body.split(/[,;\t]+/);
    const values: Record<string, number> = {};
    let count = 0;
    let unnamedIndex = 0;
    for (const rawPart of parts) {
      const part = rawPart.trim();
      if (!part) continue;
      const kv = KV_PAIR_RE.exec(part);
      if (kv) {
        const num = Number(kv[2]);
        if (Number.isFinite(num)) {
          values[kv[1]] = num;
          count++;
        }
        continue;
      }
      if (NUM_RE.test(part)) {
        const num = Number(part);
        if (Number.isFinite(num)) {
          values[`ch${unnamedIndex++}`] = num;
          count++;
        }
      }
    }
    return count > 0 ? { ts_ms, values } : null;
  }

  if (!allowBarePairs || !trimmed.includes('=')) return null;
  // Bare format must consist exclusively of 2+ comma-separated key=number pairs.
  const parts = trimmed.split(',');
  if (parts.length < 2) return null;
  const values: Record<string, number> = {};
  let count = 0;
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return null;
    const kv = KV_PAIR_RE.exec(part);
    if (!kv) return null;
    const num = Number(kv[2]);
    if (!Number.isFinite(num)) return null;
    values[kv[1]] = num;
    count++;
  }
  return count >= 2 ? { ts_ms, values } : null;
}

interface Cell {
  ch: string;
  style: TextStyle;
}

const STATE_NORMAL = 0;
const STATE_ESC = 1;
const STATE_CSI = 2;
const STATE_OSC = 3;
const STATE_OSC_ESC = 4;
const STATE_CHARSET = 5;

const MAX_CSI_LEN = 128;
const MAX_OSC_LEN = 1024;

export class StreamParser {
  private encoding: Encoding;
  private decode: (bytes: Uint8Array) => string;
  private softWrapLimit: number;
  private tabWidth: number;
  private allowBarePlotPairs: boolean;
  private onAltScreenChange?: (active: boolean) => void;
  private onPlotSample?: (sample: PlotSample) => void;

  private state = STATE_NORMAL;
  private csiBuf = '';
  private oscLen = 0;

  private style: TextStyle = EMPTY_STYLE;
  private cells: Cell[] = [];
  private cursorCol = 0;
  private activeTsMs = 0;
  private activeSeq?: number;
  private activeBootId?: number;
  private hasLineMeta = false;
  private altScreen = false;

  constructor(options: StreamParserOptions = {}) {
    this.encoding = options.encoding ?? 'utf-8';
    this.softWrapLimit = Math.max(16, options.softWrapLimit ?? DEFAULT_SOFT_WRAP_LIMIT);
    this.tabWidth = Math.max(1, options.tabWidth ?? DEFAULT_TAB_WIDTH);
    this.allowBarePlotPairs = options.allowBarePlotPairs ?? true;
    this.onAltScreenChange = options.onAltScreenChange;
    this.onPlotSample = options.onPlotSample;
    this.decode = createStreamDecoder(this.encoding);
  }

  getEncoding(): Encoding {
    return this.encoding;
  }

  setEncoding(encoding: Encoding): void {
    if (this.encoding === encoding) return;
    this.encoding = encoding;
    this.decode = createStreamDecoder(encoding);
  }

  isAltScreen(): boolean {
    return this.altScreen;
  }

  getCursorCol(): number {
    return this.cursorCol;
  }

  getActiveLine(): ParsedLine | null {
    if (this.cells.length === 0) return null;
    return this.buildLine(this.activeTsMs, false);
  }

  reset(): void {
    this.decode = createStreamDecoder(this.encoding);
    this.state = STATE_NORMAL;
    this.csiBuf = '';
    this.oscLen = 0;
    this.style = EMPTY_STYLE;
    this.cells = [];
    this.cursorCol = 0;
    this.activeTsMs = 0;
    this.activeSeq = undefined;
    this.activeBootId = undefined;
    this.hasLineMeta = false;
    this.altScreen = false;
  }

  flush(ts_ms?: number): ParsedLine | null {
    if (this.cells.length === 0) return null;
    const line = this.buildLine(this.hasLineMeta ? this.activeTsMs : (ts_ms ?? 0), false);
    this.clearActiveLine();
    return line;
  }

  feed(
    bytes: Uint8Array,
    ts_ms: number,
    meta?: { seq?: number; boot_id?: number },
  ): ParseChunkResult {
    const text = this.decode(bytes);
    if (bytes.length > 0 && text.length === 0 && !this.hasLineMeta) {
      // Preserve arrival timestamp of leading byte(s) of a split multi-byte character.
      this.ensureLineMeta(ts_ms, meta);
    }
    return this.feedText(text, ts_ms, meta);
  }

  feedText(
    text: string,
    ts_ms: number,
    meta?: { seq?: number; boot_id?: number },
  ): ParseChunkResult {
    const committed: ParsedLine[] = [];
    const plotSamples: PlotSample[] = [];
    let activeUpdated = false;
    let altScreenChanged: boolean | undefined;

    const prevAlt = this.altScreen;

    for (const ch of text) {
      const code = ch.charCodeAt(0);

      if (this.state === STATE_NORMAL) {
        if (code === 0x1b) {
          this.state = STATE_ESC;
          continue;
        }
        if (code === 0x0a) {
          // LF: commit active line
          const lineTs = this.hasLineMeta ? this.activeTsMs : ts_ms;
          if (!this.hasLineMeta) {
            this.activeSeq = meta?.seq;
            this.activeBootId = meta?.boot_id;
          }
          const line = this.buildLine(lineTs, false);
          committed.push(line);
          const sample = extractPlotSample(line.rawText, line.ts_ms, this.allowBarePlotPairs);
          if (sample) {
            plotSamples.push(sample);
            this.onPlotSample?.(sample);
          }
          this.clearActiveLine();
          activeUpdated = true;
          continue;
        }
        if (code === 0x0d) {
          // CR: return cursor to column 0 for in-place overwrite (or preceding LF)
          this.cursorCol = 0;
          continue;
        }
        if (code === 0x08) {
          // BS: move cursor back one column
          if (this.cursorCol > 0) this.cursorCol--;
          continue;
        }
        if (code === 0x09) {
          // HT: expand tab to next tab stop
          const spaces = this.tabWidth - (this.cursorCol % this.tabWidth);
          for (let s = 0; s < spaces; s++) {
            this.writePrintable(' ', ts_ms, meta, committed, plotSamples);
          }
          activeUpdated = true;
          continue;
        }
        // Ignore remaining C0 controls (0x00-0x1F) and DEL (0x7F) and C1 (0x80-0x9F)
        if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
          continue;
        }

        this.writePrintable(ch, ts_ms, meta, committed, plotSamples);
        activeUpdated = true;
        continue;
      }

      if (this.state === STATE_ESC) {
        if (ch === '[') {
          this.state = STATE_CSI;
          this.csiBuf = '';
        } else if (ch === ']') {
          this.state = STATE_OSC;
          this.oscLen = 0;
        } else if (ch === '(' || ch === ')' || ch === '*' || ch === '+') {
          this.state = STATE_CHARSET;
        } else {
          // Single-character ESC sequence (e.g. ESC 7, ESC 8, ESC c, ESC =)
          this.state = STATE_NORMAL;
        }
        continue;
      }

      if (this.state === STATE_CHARSET) {
        this.state = STATE_NORMAL;
        continue;
      }

      if (this.state === STATE_OSC) {
        if (code === 0x07) {
          this.state = STATE_NORMAL;
        } else if (code === 0x1b) {
          this.state = STATE_OSC_ESC;
        } else {
          this.oscLen++;
          if (this.oscLen > MAX_OSC_LEN) {
            this.state = STATE_NORMAL;
          }
        }
        continue;
      }

      if (this.state === STATE_OSC_ESC) {
        if (ch === '\\') {
          this.state = STATE_NORMAL;
        } else if (code === 0x1b) {
          // stay in OSC_ESC
        } else {
          this.state = STATE_OSC;
        }
        continue;
      }

      if (this.state === STATE_CSI) {
        if (code >= 0x40 && code <= 0x7e) {
          const mutated = this.handleCsi(this.csiBuf, ch);
          if (mutated) activeUpdated = true;
          this.csiBuf = '';
          this.state = STATE_NORMAL;
        } else if (this.csiBuf.length < MAX_CSI_LEN) {
          this.csiBuf += ch;
        } else {
          this.csiBuf = '';
          this.state = STATE_NORMAL;
        }
      }
    }

    if (this.altScreen !== prevAlt) {
      altScreenChanged = this.altScreen;
    }

    return {
      committed,
      active: this.getActiveLine(),
      activeUpdated,
      plotSamples,
      altScreen: this.altScreen,
      ...(altScreenChanged !== undefined ? { altScreenChanged } : {}),
    };
  }

  private ensureLineMeta(ts_ms: number, meta?: { seq?: number; boot_id?: number }): void {
    if (!this.hasLineMeta) {
      this.activeTsMs = ts_ms;
      this.activeSeq = meta?.seq;
      this.activeBootId = meta?.boot_id;
      this.hasLineMeta = true;
    }
  }

  private writePrintable(
    ch: string,
    ts_ms: number,
    meta: { seq?: number; boot_id?: number } | undefined,
    committed: ParsedLine[],
    plotSamples: PlotSample[],
  ): void {
    if (this.cursorCol >= this.softWrapLimit) {
      const lineTs = this.hasLineMeta ? this.activeTsMs : ts_ms;
      const wrapped = this.buildLine(lineTs, true);
      committed.push(wrapped);
      const sample = extractPlotSample(wrapped.rawText, wrapped.ts_ms, this.allowBarePlotPairs);
      if (sample) {
        plotSamples.push(sample);
        this.onPlotSample?.(sample);
      }
      this.clearActiveLine();
    }

    this.ensureLineMeta(ts_ms, meta);

    while (this.cells.length < this.cursorCol) {
      this.cells.push({ ch: ' ', style: EMPTY_STYLE });
    }

    const cell: Cell = { ch, style: this.style };
    if (this.cursorCol < this.cells.length) {
      this.cells[this.cursorCol] = cell;
    } else {
      this.cells.push(cell);
    }
    this.cursorCol++;
  }

  private clearActiveLine(): void {
    this.cells = [];
    this.cursorCol = 0;
    this.hasLineMeta = false;
    this.activeTsMs = 0;
    this.activeSeq = undefined;
    this.activeBootId = undefined;
  }

  private buildLine(ts_ms: number, softWrapped: boolean): ParsedLine {
    const len = this.cells.length;
    let rawText = '';
    const spans: StyledSpan[] = [];

    if (len > 0) {
      let currentStyle = this.cells[0].style;
      let run = this.cells[0].ch;
      rawText = run;

      for (let i = 1; i < len; i++) {
        const cell = this.cells[i];
        rawText += cell.ch;
        if (styleEquals(cell.style, currentStyle)) {
          run += cell.ch;
        } else {
          spans.push(makeSpan(run, currentStyle));
          currentStyle = cell.style;
          run = cell.ch;
        }
      }
      spans.push(makeSpan(run, currentStyle));
    }

    const line: ParsedLine = { rawText, spans, ts_ms };
    if (this.activeSeq !== undefined) line.seq = this.activeSeq;
    if (this.activeBootId !== undefined) line.boot_id = this.activeBootId;
    if (softWrapped) line.softWrapped = true;
    return line;
  }

  private handleCsi(params: string, finalChar: string): boolean {
    // Private DEC modes: e.g. ?1049h, ?47h, ?1049l, ?47l
    if (params.startsWith('?')) {
      if (finalChar === 'h' || finalChar === 'l') {
        const enable = finalChar === 'h';
        const modes = params.slice(1).split(';');
        for (const mode of modes) {
          if (mode === '1049' || mode === '47' || mode === '1047') {
            if (this.altScreen !== enable) {
              this.altScreen = enable;
              this.onAltScreenChange?.(enable);
            }
          }
        }
      }
      return false;
    }

    // SGR: Select Graphic Rendition
    if (finalChar === 'm') {
      this.applySgr(params);
      return false;
    }

    // EL: Erase in Line
    if (finalChar === 'K') {
      const mode = params === '' ? 0 : parseInt(params.split(';')[0] || '0', 10);
      if (mode === 0) {
        // Erase from cursor to end of line
        if (this.cursorCol < this.cells.length) {
          this.cells.length = this.cursorCol;
          return true;
        }
        return false;
      }
      if (mode === 1) {
        // Erase from start of line through cursor
        const end = Math.min(this.cells.length, this.cursorCol + 1);
        for (let i = 0; i < end; i++) {
          this.cells[i] = { ch: ' ', style: EMPTY_STYLE };
        }
        return end > 0;
      }
      if (mode === 2) {
        // Erase entire line
        const hadCells = this.cells.length > 0;
        this.cells = [];
        return hadCells;
      }
      return false;
    }

    // CHA: Cursor Horizontal Absolute (1-based)
    if (finalChar === 'G') {
      const col = parseInt(params.split(';')[0] || '1', 10);
      if (Number.isFinite(col)) {
        this.cursorCol = Math.max(0, Math.min(this.softWrapLimit, col - 1));
      }
      return false;
    }

    // CUF: Cursor Forward
    if (finalChar === 'C') {
      const n = parseInt(params.split(';')[0] || '1', 10);
      if (Number.isFinite(n) && n > 0) {
        this.cursorCol = Math.min(this.softWrapLimit, this.cursorCol + n);
      }
      return false;
    }

    // CUB: Cursor Back
    if (finalChar === 'D') {
      const n = parseInt(params.split(';')[0] || '1', 10);
      if (Number.isFinite(n) && n > 0) {
        this.cursorCol = Math.max(0, this.cursorCol - n);
      }
      return false;
    }

    return false;
  }

  private applySgr(rawParams: string): void {
    if (rawParams === '' || rawParams === '0') {
      this.style = EMPTY_STYLE;
      return;
    }

    const next = {
      fg: this.style.fg,
      bg: this.style.bg,
      bold: this.style.bold,
      italic: this.style.italic,
      underline: this.style.underline,
      inverse: this.style.inverse,
    };

    const tokens = rawParams.split(';');
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];

      // Handle ISO-8613-3 colon-separated extended color forms: 38:5:n, 38:2::r:g:b, 38:2:r:g:b
      if (token.includes(':')) {
        const sub = token.split(':').map(v => (v === '' ? NaN : parseInt(v, 10)));
        const code = sub[0];
        if (code === 38 || code === 48) {
          const isFg = code === 38;
          const mode = sub[1];
          let color: string | undefined;
          if (mode === 5 && sub.length >= 3) {
            color = ansi256ToColor(sub[2]);
          } else if (mode === 2) {
            if (sub.length >= 6 && Number.isNaN(sub[2])) {
              color = rgbToHex(sub[3] || 0, sub[4] || 0, sub[5] || 0);
            } else if (sub.length >= 5) {
              color = rgbToHex(sub[2] || 0, sub[3] || 0, sub[4] || 0);
            }
          }
          if (color) {
            if (isFg) next.fg = color;
            else next.bg = color;
          }
        }
        continue;
      }

      const code = token === '' ? 0 : parseInt(token, 10);
      if (Number.isNaN(code)) continue;

      if (code === 0) {
        next.fg = undefined;
        next.bg = undefined;
        next.bold = undefined;
        next.italic = undefined;
        next.underline = undefined;
        next.inverse = undefined;
      } else if (code === 1) {
        next.bold = true;
      } else if (code === 3) {
        next.italic = true;
      } else if (code === 4) {
        next.underline = true;
      } else if (code === 7) {
        next.inverse = true;
      } else if (code === 21 || code === 22) {
        next.bold = undefined;
      } else if (code === 23) {
        next.italic = undefined;
      } else if (code === 24) {
        next.underline = undefined;
      } else if (code === 27) {
        next.inverse = undefined;
      } else if (code >= 30 && code <= 37) {
        next.fg = ANSI_16_VARS[code - 30];
      } else if (code === 39) {
        next.fg = undefined;
      } else if (code >= 40 && code <= 47) {
        next.bg = ANSI_16_VARS[code - 40];
      } else if (code === 49) {
        next.bg = undefined;
      } else if (code >= 90 && code <= 97) {
        next.fg = ANSI_16_VARS[8 + (code - 90)];
      } else if (code >= 100 && code <= 107) {
        next.bg = ANSI_16_VARS[8 + (code - 100)];
      } else if (code === 38 || code === 48) {
        const isFg = code === 38;
        const mode = parseInt(tokens[i + 1] ?? '', 10);
        if (mode === 5 && i + 2 < tokens.length) {
          const idx = parseInt(tokens[i + 2], 10);
          const color = ansi256ToColor(idx);
          if (color) {
            if (isFg) next.fg = color;
            else next.bg = color;
          }
          i += 2;
        } else if (mode === 2 && i + 4 < tokens.length) {
          const r = parseInt(tokens[i + 2], 10);
          const g = parseInt(tokens[i + 3], 10);
          const b = parseInt(tokens[i + 4], 10);
          if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
            const color = rgbToHex(r, g, b);
            if (isFg) next.fg = color;
            else next.bg = color;
          }
          i += 4;
        }
      }
    }

    this.style = freezeStyle(next);
  }
}

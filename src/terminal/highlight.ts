import type { StyledSpan } from './parser';
import type { CustomHighlightRule } from '../bridge';

export type HighlightPreset = 'generic' | 'linux_kernel' | 'uboot' | 'esp_idf' | 'rt_thread' | 'at';

export type HighlightTokenKind =
  | 'error'
  | 'warning'
  | 'ok'
  | 'info'
  | 'module'
  | 'timestamp'
  | 'custom_red'
  | 'custom_amber'
  | 'custom_green'
  | 'custom_blue'
  | 'custom_purple'
  | 'custom_cyan';

export interface HighlightConfig {
  preset?: HighlightPreset;
  errorWords?: readonly string[];
  warningWords?: readonly string[];
  /** When true, custom errorWords/warningWords replace preset defaults instead of merging. */
  replacePresetWords?: boolean;
  /** Optional user-defined multi-color highlight rules (priority 5 > presets). */
  customRules?: readonly CustomHighlightRule[];
}

export interface HighlightSpan {
  start: number;
  end: number;
  kind: HighlightTokenKind;
}

export interface MatchOptions {
  regex?: boolean;
  sensitive?: boolean;
}

export interface MatchRange {
  start: number;
  length: number;
}

export interface CompiledMatcher {
  readonly query: string;
  readonly regex: boolean;
  readonly sensitive: boolean;
  readonly valid: boolean;
  readonly error?: string;
  test(text: string): boolean;
  findAll(text: string, maxMatches?: number): MatchRange[];
}

export interface RenderSegment {
  text: string;
  start: number;
  fg?: string;
  bg?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
  highlight?: HighlightTokenKind;
  isMatch?: boolean;
  isActiveMatch?: boolean;
}

interface ExtraRule {
  pattern: string;
  flags: string;
  kind: HighlightTokenKind;
  group?: number;
}

interface PresetDefinition {
  errorWords: readonly string[];
  warningWords: readonly string[];
  okWords: readonly string[];
  extraRules: readonly ExtraRule[];
}

const GENERIC_ERROR_WORDS: readonly string[] = [
  'error',
  'fail',
  'failed',
  'failure',
  'fatal',
  'panic',
  'fault',
  'exception',
  'crash',
  'assert',
  'abort',
  'timeout',
  'hardfault',
  'err',
];

const GENERIC_WARNING_WORDS: readonly string[] = [
  'warning',
  'warn',
  'retry',
  'deprecated',
  'overrun',
  'dropped',
  'busy',
];

const COMMON_TIMESTAMP_RULE: ExtraRule = {
  pattern: String.raw`^\[(?:\d\d-\d\d )?\d\d:\d\d:\d\d\.\d{3}\]`,
  flags: 'g',
  kind: 'timestamp',
};

// Strictly case-sensitive (NO 'i' flag!) so lowercase identifiers like `net_error:`
// or `i2c_warn:` are NEVER matched or swallowed as module tags.
const UPPERCASE_MODULE_RULE: ExtraRule = {
  pattern: String.raw`(?<=^|^\[(?:\d\d-\d\d )?\d\d:\d\d:\d\d\.\d{3}\] )(\[?[A-Z][A-Z0-9_+-]{1,14}\]?)(?=[ :\t])`,
  flags: 'g',
  kind: 'module',
  group: 1,
};

export const HIGHLIGHT_PRESETS: Readonly<Record<HighlightPreset, PresetDefinition>> = {
  generic: {
    errorWords: GENERIC_ERROR_WORDS,
    warningWords: GENERIC_WARNING_WORDS,
    okWords: ['OK', 'PASS', 'PASSED', 'READY', 'SUCCESS'],
    extraRules: [COMMON_TIMESTAMP_RULE, UPPERCASE_MODULE_RULE],
  },
  linux_kernel: {
    errorWords: [
      ...GENERIC_ERROR_WORDS,
      'kernel panic',
      'not syncing',
      'call trace',
      'unable to handle',
      'out of memory',
      'oom-killer',
      'soft lockup',
      'hard lockup',
      'hung_task',
      'segfault',
      'oops',
      'bug',
      'i/o error',
      'enoent',
      'etimedout',
      'eio',
    ],
    warningWords: [
      ...GENERIC_WARNING_WORDS,
      'cut here',
      'tainted',
      'throttled',
      'under-voltage',
      'rate limit',
    ],
    okWords: ['OK', 'READY', 'LINK UP'],
    extraRules: [
      COMMON_TIMESTAMP_RULE,
      { pattern: String.raw`^\[\s*\d+\.\d+\]`, flags: 'g', kind: 'timestamp' },
      { pattern: String.raw`---\[ cut here \]---`, flags: 'g', kind: 'warning' },
      UPPERCASE_MODULE_RULE,
    ],
  },
  uboot: {
    errorWords: [
      ...GENERIC_ERROR_WORDS,
      'bad magic',
      'bad crc',
      'checksum bad',
      'corrupt',
      'no such device',
      'not found',
      'resetting cpu',
      'data abort',
      'prefetch abort',
      'undefined instruction',
      'tftp error',
    ],
    warningWords: [
      ...GENERIC_WARNING_WORDS,
      'using default environment',
      'hit any key',
      'autoboot',
      'retry count exceeded',
    ],
    okWords: ['OK', 'DONE', 'PASS'],
    extraRules: [
      COMMON_TIMESTAMP_RULE,
      { pattern: String.raw`U-Boot\s+\d{4}\.\d{2}(?:\.\d+)?`, flags: 'g', kind: 'info' },
      { pattern: String.raw`^=>`, flags: 'g', kind: 'module' },
      UPPERCASE_MODULE_RULE,
    ],
  },
  esp_idf: {
    errorWords: [
      ...GENERIC_ERROR_WORDS,
      'guru meditation',
      'backtrace',
      'loadprohibited',
      'storeprohibited',
      'instrfetchprohibited',
      'task watchdog',
      'interrupt wdt',
      'brownout',
      'stack overflow',
      'abort()',
    ],
    warningWords: [
      ...GENERIC_WARNING_WORDS,
      'esp_err_timeout',
      'reconnecting',
      'disconnected',
      'low heap',
    ],
    okWords: ['OK', 'ESP_OK', 'GOT_IP', 'READY'],
    extraRules: [
      COMMON_TIMESTAMP_RULE,
      { pattern: String.raw`^E \(\d+\)`, flags: 'g', kind: 'error' },
      { pattern: String.raw`^W \(\d+\)`, flags: 'g', kind: 'warning' },
      { pattern: String.raw`^I \(\d+\)`, flags: 'g', kind: 'info' },
      { pattern: String.raw`^[DV] \(\d+\)`, flags: 'g', kind: 'module' },
      { pattern: String.raw`(?<=^[EWIDV] \(\d+\) )([A-Za-z0-9_.:-]+)(?=:)`, flags: 'g', kind: 'module', group: 1 },
      UPPERCASE_MODULE_RULE,
    ],
  },
  rt_thread: {
    errorWords: [
      ...GENERIC_ERROR_WORDS,
      'rt_assert',
      'hard fault',
      'bus fault',
      'usage fault',
      'mem manage',
      'stack overflow',
      'assertion failed',
    ],
    warningWords: [
      ...GENERIC_WARNING_WORDS,
      'rt_ebusy',
      'rt_etimeout',
      'rt_efull',
      'rt_eempty',
    ],
    okWords: ['OK', 'RT_EOK', 'PASS', 'READY'],
    extraRules: [
      COMMON_TIMESTAMP_RULE,
      { pattern: String.raw`\[E\/[^\]]+\]`, flags: 'g', kind: 'error' },
      { pattern: String.raw`\[W\/[^\]]+\]`, flags: 'g', kind: 'warning' },
      { pattern: String.raw`\[I\/[^\]]+\]`, flags: 'g', kind: 'info' },
      { pattern: String.raw`\[D\/[^\]]+\]`, flags: 'g', kind: 'module' },
      { pattern: String.raw`^msh\s+[^>]*>`, flags: 'g', kind: 'module' },
      UPPERCASE_MODULE_RULE,
    ],
  },
  at: {
    errorWords: [
      '+cme error',
      '+cms error',
      'no carrier',
      'no dialtone',
      'no answer',
      'error',
      'fail',
      'failed',
      'timeout',
      'reject',
    ],
    warningWords: ['busy', 'ring', 'warning', 'warn', 'retry', 'closed', 'disconnect'],
    okWords: ['SEND OK', 'OK', 'CONNECT', 'READY', 'DOWNLOAD'],
    extraRules: [
      COMMON_TIMESTAMP_RULE,
      { pattern: String.raw`^\+CM[ES] ERROR(?::\s*[^\r\n]+)?`, flags: 'g', kind: 'error' },
      { pattern: String.raw`^\+[A-Z0-9_]+:`, flags: 'g', kind: 'module' },
      { pattern: String.raw`^AT(?:[+&%A-Z0-9=?,-]*)`, flags: 'g', kind: 'info' },
    ],
  },
};

const KIND_PRIORITY: Readonly<Record<HighlightTokenKind, number>> = {
  custom_red: 5,
  custom_amber: 5,
  custom_green: 5,
  custom_blue: 5,
  custom_purple: 5,
  custom_cyan: 5,
  error: 4,
  warning: 3,
  ok: 2,
  info: 2,
  module: 1,
  timestamp: 1,
};

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isAsciiAlnum(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

/**
 * Builds a single keyword alternation regex sorted by descending length,
 * applying smart ASCII alphanumeric word boundaries (`(?<![A-Za-z0-9])` / `(?![A-Za-z0-9])`)
 * only on sides that start/end with an ASCII letter or digit.
 * Treating `_` as a separator ensures `net_error:` and `i2c_warn:` highlight `error`/`warn`,
 * while `deferred` / `override` / `socket` do NOT false-match `err` / `ok`.
 */
export function buildKeywordRegex(words: readonly string[], caseSensitive: boolean): RegExp | null {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of words) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const dedupKey = caseSensitive ? trimmed : trimmed.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    normalized.push(trimmed);
  }
  if (normalized.length === 0) return null;

  // Sort by descending length so longer phrases (e.g. "warning", "kernel panic") match before prefixes ("warn", "panic").
  normalized.sort((a, b) => b.length - a.length);

  const branches = normalized.map(word => {
    const escaped = escapeRegex(word);
    const left = isAsciiAlnum(word[0]) ? '(?<![A-Za-z0-9])' : '';
    const right = isAsciiAlnum(word[word.length - 1]) ? '(?![A-Za-z0-9])' : '';
    return left + escaped + right;
  });

  return new RegExp(branches.join('|'), caseSensitive ? 'g' : 'gi');
}

interface CompiledRule {
  regex: RegExp;
  kind: HighlightTokenKind;
  priority: number;
  group?: number;
}

interface CandidateHit {
  start: number;
  end: number;
  kind: HighlightTokenKind;
  priority: number;
}

export class CompiledHighlighter {
  readonly preset: HighlightPreset;
  private readonly rules: CompiledRule[];

  constructor(config: HighlightConfig = {}) {
    this.preset = config.preset ?? 'generic';
    const def = HIGHLIGHT_PRESETS[this.preset] ?? HIGHLIGHT_PRESETS.generic;

    const errorWords = config.replacePresetWords && config.errorWords
      ? config.errorWords
      : [...def.errorWords, ...(config.errorWords ?? [])];
    const warningWords = config.replacePresetWords && config.warningWords
      ? config.warningWords
      : [...def.warningWords, ...(config.warningWords ?? [])];

    const rules: CompiledRule[] = [];

    const errRe = buildKeywordRegex(errorWords, false);
    if (errRe) rules.push({ regex: errRe, kind: 'error', priority: KIND_PRIORITY.error });

    const warnRe = buildKeywordRegex(warningWords, false);
    if (warnRe) rules.push({ regex: warnRe, kind: 'warning', priority: KIND_PRIORITY.warning });

    const okRe = buildKeywordRegex(def.okWords, true);
    if (okRe) rules.push({ regex: okRe, kind: 'ok', priority: KIND_PRIORITY.ok });

    for (const extra of def.extraRules) {
      rules.push({
        regex: new RegExp(extra.pattern, extra.flags),
        kind: extra.kind,
        priority: KIND_PRIORITY[extra.kind],
        group: extra.group,
      });
    }

    if (config.customRules && config.customRules.length > 0) {
      for (const custom of config.customRules) {
        if (!custom.enabled || !custom.pattern) continue;
        try {
          const source = custom.regex ? custom.pattern : escapeRegex(custom.pattern);
          const flags = custom.case_sensitive ? 'g' : 'gi';
          const kind = `custom_${custom.color}` as HighlightTokenKind;
          rules.push({
            regex: new RegExp(source, flags),
            kind,
            priority: KIND_PRIORITY[kind] ?? 5,
          });
        } catch {
          // Skip invalid user regex gracefully without crashing terminal rendering.
        }
      }
    }

    this.rules = rules;
  }

  /**
   * Scans a single line of rawText and returns sorted, non-overlapping highlight spans.
   * Higher-priority tokens (error > warning > ok/info > module/timestamp) override
   * overlapping lower-priority spans instead of being swallowed by them.
   */
  scan(rawText: string): HighlightSpan[] {
    if (!rawText) return [];

    const candidates: CandidateHit[] = [];
    for (const rule of this.rules) {
      rule.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.regex.exec(rawText)) !== null) {
        if (match[0].length === 0) {
          rule.regex.lastIndex++;
          if (rule.regex.lastIndex > rawText.length) break;
          continue;
        }
        let start = match.index;
        let len = match[0].length;
        if (rule.group !== undefined && match[rule.group] !== undefined) {
          const groupText = match[rule.group];
          const rel = match[0].indexOf(groupText);
          if (rel >= 0) {
            start += rel;
            len = groupText.length;
          }
        }
        if (len > 0) {
          candidates.push({ start, end: start + len, kind: rule.kind, priority: rule.priority });
        }
      }
    }

    if (candidates.length === 0) return [];
    if (candidates.length === 1) {
      return [{ start: candidates[0].start, end: candidates[0].end, kind: candidates[0].kind }];
    }

    // Resolve overlaps in descending priority order; higher priority carves out lower priority.
    candidates.sort((a, b) =>
      b.priority - a.priority || a.start - b.start || (b.end - b.start) - (a.end - a.start),
    );

    const accepted: HighlightSpan[] = [];
    for (const cand of candidates) {
      let pieces: Array<[number, number]> = [[cand.start, cand.end]];
      for (const existing of accepted) {
        if (existing.end <= cand.start) continue;
        if (existing.start >= cand.end) break;
        const nextPieces: Array<[number, number]> = [];
        for (const [ps, pe] of pieces) {
          if (existing.end <= ps || existing.start >= pe) {
            nextPieces.push([ps, pe]);
          } else {
            if (ps < existing.start) nextPieces.push([ps, existing.start]);
            if (existing.end < pe) nextPieces.push([existing.end, pe]);
          }
        }
        pieces = nextPieces;
        if (pieces.length === 0) break;
      }
      for (const [ps, pe] of pieces) {
        insertSorted(accepted, { start: ps, end: pe, kind: cand.kind });
      }
    }

    return accepted;
  }

  classifySeverity(rawText: string): 'error' | 'warn' | undefined {
    const spans = this.scan(rawText);
    let hasWarn = false;
    for (const s of spans) {
      if (s.kind === 'error') return 'error';
      if (s.kind === 'warning') hasWarn = true;
    }
    return hasWarn ? 'warn' : undefined;
  }
}

function insertSorted(list: HighlightSpan[], item: HighlightSpan): void {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid].start < item.start) lo = mid + 1;
    else hi = mid;
  }
  list.splice(lo, 0, item);
}

export function compileHighlighter(config: HighlightConfig = {}): CompiledHighlighter {
  return new CompiledHighlighter(config);
}

/**
 * Compiles a query matcher shared by both live search and live filter [F5].
 * Never throws on invalid regex; safely skips zero-width matches without hanging.
 */
export function compileMatcher(query: string, options: MatchOptions = {}): CompiledMatcher {
  const regex = Boolean(options.regex);
  const sensitive = Boolean(options.sensitive);

  if (!query) {
    return {
      query: '',
      regex,
      sensitive,
      valid: true,
      test: () => false,
      findAll: () => [],
    };
  }

  let re: RegExp;
  try {
    const source = regex ? query : escapeRegex(query);
    re = new RegExp(source, sensitive ? 'g' : 'gi');
  } catch (err) {
    return {
      query,
      regex,
      sensitive,
      valid: false,
      error: err instanceof Error ? err.message : String(err),
      test: () => false,
      findAll: () => [],
    };
  }

  function findAll(text: string, maxMatches = 10_000): MatchRange[] {
    if (!text) return [];
    const results: MatchRange[] = [];
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++;
        if (re.lastIndex > text.length) break;
        continue;
      }
      results.push({ start: m.index, length: m[0].length });
      if (results.length >= maxMatches) break;
    }
    return results;
  }

  function test(text: string): boolean {
    if (!text) return false;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length > 0) return true;
      re.lastIndex++;
      if (re.lastIndex > text.length) break;
    }
    return false;
  }

  return {
    query,
    regex,
    sensitive,
    valid: true,
    test,
    findAll,
  };
}

function isCompiledHighlighter(
  value: HighlightConfig | CompiledHighlighter,
): value is CompiledHighlighter {
  return value instanceof CompiledHighlighter;
}

function isCompiledMatcher(
  value: CompiledMatcher | readonly MatchRange[],
): value is CompiledMatcher {
  return !Array.isArray(value) && typeof (value as CompiledMatcher).findAll === 'function';
}

/**
 * Merges three independent layers — ANSI SGR spans, lexical highlight spans, and
 * search matches (including an optional active match) — into flat non-overlapping
 * renderable segments in O(S + H + M) time.
 */
export function splitHighlightsAndMatches(
  spans: readonly StyledSpan[],
  rawText: string,
  highlight?: HighlightConfig | CompiledHighlighter | null,
  search?: CompiledMatcher | readonly MatchRange[] | null,
  activeMatch?: MatchRange | null,
): RenderSegment[] {
  const len = rawText.length;
  if (len === 0) return [];

  // Normalize ANSI spans so they cover [0, len)
  const effectiveSpans: readonly StyledSpan[] =
    spans.length > 0 ? spans : [{ text: rawText }];
  const spanStarts = new Array<number>(effectiveSpans.length);
  const spanEnds = new Array<number>(effectiveSpans.length);
  let cursor = 0;
  for (let i = 0; i < effectiveSpans.length; i++) {
    spanStarts[i] = cursor;
    cursor += effectiveSpans[i].text.length;
    spanEnds[i] = cursor;
  }

  const highlighter = highlight
    ? isCompiledHighlighter(highlight)
      ? highlight
      : compileHighlighter(highlight)
    : null;
  const highlights = highlighter ? highlighter.scan(rawText) : [];

  const matches: readonly MatchRange[] = !search
    ? []
    : isCompiledMatcher(search)
      ? search.findAll(rawText)
      : search;

  const activeStart = activeMatch && activeMatch.length > 0 ? activeMatch.start : -1;
  const activeEnd = activeStart >= 0 ? activeStart + activeMatch!.length : -1;

  const segments: RenderSegment[] = [];
  let pos = 0;
  let si = 0;
  let hi = 0;
  let mi = 0;

  while (pos < len) {
    while (si < effectiveSpans.length && spanEnds[si] <= pos) si++;
    while (hi < highlights.length && highlights[hi].end <= pos) hi++;
    while (mi < matches.length && matches[mi].start + matches[mi].length <= pos) mi++;

    let next = len;
    if (si < effectiveSpans.length) {
      if (spanStarts[si] > pos) next = Math.min(next, spanStarts[si]);
      else next = Math.min(next, spanEnds[si]);
    }
    if (hi < highlights.length) {
      if (highlights[hi].start > pos) next = Math.min(next, highlights[hi].start);
      else next = Math.min(next, highlights[hi].end);
    }
    if (mi < matches.length) {
      const ms = matches[mi].start;
      const me = ms + matches[mi].length;
      if (ms > pos) next = Math.min(next, ms);
      else next = Math.min(next, me);
    }
    if (activeStart >= 0) {
      if (activeStart > pos) next = Math.min(next, activeStart);
      else if (activeEnd > pos) next = Math.min(next, activeEnd);
    }

    if (next <= pos) break;

    const seg: RenderSegment = {
      text: rawText.slice(pos, next),
      start: pos,
    };

    if (si < effectiveSpans.length && spanStarts[si] <= pos && spanEnds[si] >= next) {
      const sp = effectiveSpans[si];
      if (sp.fg) seg.fg = sp.fg;
      if (sp.bg) seg.bg = sp.bg;
      if (sp.bold) seg.bold = true;
      if (sp.italic) seg.italic = true;
      if (sp.underline) seg.underline = true;
      if (sp.inverse) seg.inverse = true;
    }

    if (hi < highlights.length && highlights[hi].start <= pos && highlights[hi].end >= next) {
      seg.highlight = highlights[hi].kind;
    }

    if (
      mi < matches.length &&
      matches[mi].start <= pos &&
      matches[mi].start + matches[mi].length >= next
    ) {
      seg.isMatch = true;
    }

    if (activeStart >= 0 && activeStart <= pos && activeEnd >= next) {
      seg.isMatch = true;
      seg.isActiveMatch = true;
    }

    segments.push(seg);
    pos = next;
  }

  return segments;
}

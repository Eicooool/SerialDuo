import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HIGHLIGHT_PRESETS,
  compileHighlighter,
  compileMatcher,
  splitHighlightsAndMatches,
} from './highlight.ts';
import { executeSearch } from './search.worker.ts';
import { SearchClient, stepMatchIndex } from './searchClient.ts';

test('F4 fix: lowercase module-like prefixes net_error: and i2c_warn: highlight error/warn without being swallowed', () => {
  const hl = compileHighlighter({ preset: 'generic' });

  // Case 1: net_error: failed
  const line1 = 'net_error: failed';
  const spans1 = hl.scan(line1);
  const tokens1 = spans1.map(s => [line1.slice(s.start, s.end), s.kind]);
  assert.deepEqual(tokens1, [
    ['error', 'error'],
    ['failed', 'error'],
  ]);

  // Case 2: [12:00:00.000] i2c_warn: timeout
  const line2 = '[12:00:00.000] i2c_warn: timeout';
  const spans2 = hl.scan(line2);
  const tokens2 = spans2.map(s => [line2.slice(s.start, s.end), s.kind]);
  assert.deepEqual(tokens2, [
    ['[12:00:00.000]', 'timestamp'],
    ['warn', 'warning'],
    ['timeout', 'error'],
  ]);

  // Case 3: Uppercase module tag containing an error keyword does NOT swallow the inner error keyword
  const line3 = 'NET_ERROR: link down';
  const spans3 = hl.scan(line3);
  const tokens3 = spans3.map(s => [line3.slice(s.start, s.end), s.kind]);
  assert.deepEqual(tokens3, [
    ['NET_', 'module'],
    ['ERROR', 'error'],
  ]);

  // Case 4: Genuine uppercase module tag still highlights cleanly
  const line4 = '[WIFI] connected OK';
  const spans4 = hl.scan(line4);
  const tokens4 = spans4.map(s => [line4.slice(s.start, s.end), s.kind]);
  assert.deepEqual(tokens4, [
    ['[WIFI]', 'module'],
    ['OK', 'ok'],
  ]);
});

test('smart ASCII word boundaries prevent false positives while descending length matches longest keyword', () => {
  const hl = compileHighlighter({
    preset: 'generic',
    errorWords: ['err', 'error'],
    warningWords: ['warn', 'warning'],
    replacePresetWords: true,
  });

  // Substrings inside larger English words must NOT match
  assert.deepEqual(hl.scan('deferred override terrible socket book ok'), []);

  // Descending length: "warning" matches as one span, not "warn" + "ing"
  const line = 'warning: warn, error vs err';
  const tokens = hl.scan(line).map(s => [line.slice(s.start, s.end), s.kind]);
  assert.deepEqual(tokens, [
    ['warning', 'warning'],
    ['warn', 'warning'],
    ['error', 'error'],
    ['err', 'error'],
  ]);
});

test('all 6 built-in highlight presets classify domain-specific embedded logs accurately', () => {
  assert.deepEqual(Object.keys(HIGHLIGHT_PRESETS).sort(), [
    'at',
    'esp_idf',
    'generic',
    'linux_kernel',
    'rt_thread',
    'uboot',
  ]);

  // linux_kernel
  const linux = compileHighlighter({ preset: 'linux_kernel' });
  assert.equal(linux.classifySeverity('[  12.401] Kernel panic - not syncing'), 'error');
  const kLine = '[  12.401] rk-pcie: LINK UP';
  assert.ok(linux.scan(kLine).some(s => s.kind === 'timestamp'));
  assert.ok(linux.scan(kLine).some(s => s.kind === 'ok' && kLine.slice(s.start, s.end) === 'LINK UP'));

  // uboot
  const uboot = compileHighlighter({ preset: 'uboot' });
  assert.equal(uboot.classifySeverity('Bad Magic Number, resetting CPU'), 'error');
  assert.ok(uboot.scan('=> bootm 0x40000000').some(s => s.kind === 'module'));

  // esp_idf
  const esp = compileHighlighter({ preset: 'esp_idf' });
  assert.equal(esp.classifySeverity('E (1234) i2c: NACK'), 'error');
  assert.equal(esp.classifySeverity('W (1235) wifi: low heap'), 'warn');
  assert.ok(esp.scan('I (1236) app_main: ESP_OK').some(s => s.kind === 'ok'));

  // rt_thread
  const rtt = compileHighlighter({ preset: 'rt_thread' });
  assert.equal(rtt.classifySeverity('[E/drv.i2c] bus fault'), 'error');
  assert.equal(rtt.classifySeverity('[W/finsh] RT_EBUSY'), 'warn');
  assert.ok(rtt.scan('msh />RT_EOK').some(s => s.kind === 'module'));

  // at
  const at = compileHighlighter({ preset: 'at' });
  assert.equal(at.classifySeverity('+CME ERROR: SIM not inserted'), 'error');
  assert.equal(at.classifySeverity('RING'), 'warn');
  assert.ok(at.scan('SEND OK').some(s => s.kind === 'ok' && 'SEND OK'.slice(s.start, s.end) === 'SEND OK'));
});

test('compileMatcher handles plain, regex, case sensitivity, invalid regex, and zero-width patterns safely', () => {
  const plainInsensitive = compileMatcher('i2c.err', { regex: false, sensitive: false });
  assert.equal(plainInsensitive.valid, true);
  assert.equal(plainInsensitive.test('I2C.ERR'), true);
  assert.equal(plainInsensitive.test('I2CXERR'), false);

  const sensitive = compileMatcher('ERR', { regex: false, sensitive: true });
  assert.equal(sensitive.test('err'), false);
  assert.equal(sensitive.test('ERR'), true);

  const re = compileMatcher('err\\d+', { regex: true, sensitive: false });
  assert.deepEqual(re.findAll('ERR1 and err22'), [
    { start: 0, length: 4 },
    { start: 9, length: 5 },
  ]);

  // Invalid regex never throws
  const bad = compileMatcher('[unclosed(', { regex: true });
  assert.equal(bad.valid, false);
  assert.ok(bad.error);
  assert.equal(bad.test('anything'), false);
  assert.deepEqual(bad.findAll('anything'), []);

  // Zero-width regex never infinite-loops
  const zero = compileMatcher('a*', { regex: true });
  assert.equal(zero.valid, true);
  assert.deepEqual(zero.findAll('bbb'), []);
  assert.deepEqual(zero.findAll('baab'), [{ start: 1, length: 2 }]);
});

test('splitHighlightsAndMatches merges ANSI SGR spans, lexical highlights, and search marks', () => {
  const rawText = 'net_error: failed';
  const ansiSpans = [
    { text: 'net_error', bold: true },
    { text: ': failed', fg: 'var(--ansi-red)' },
  ];
  const matcher = compileMatcher('err|fail', { regex: true, sensitive: false });
  const activeMatch = { start: 11, length: 4 }; // "fail"

  const segments = splitHighlightsAndMatches(
    ansiSpans,
    rawText,
    { preset: 'generic' },
    matcher,
    activeMatch,
  );

  // Reconstructed text must match rawText identically
  assert.equal(segments.map(s => s.text).join(''), rawText);

  const errSeg = segments.find(s => s.text === 'err');
  assert.ok(errSeg);
  assert.equal(errSeg.bold, true);
  assert.equal(errSeg.highlight, 'error');
  assert.equal(errSeg.isMatch, true);
  assert.equal(errSeg.isActiveMatch, undefined);

  const failSeg = segments.find(s => s.text === 'fail');
  assert.ok(failSeg);
  assert.equal(failSeg.fg, 'var(--ansi-red)');
  assert.equal(failSeg.highlight, 'error');
  assert.equal(failSeg.isMatch, true);
  assert.equal(failSeg.isActiveMatch, true);
});

test('search.worker searches ONLY rawText (never timestamps) and handles edge cases cleanly', () => {
  const rows = [
    { rowId: 10, rawText: 'boot ok' },
    { rowId: 11, rawText: 'RX 12 and 12' },
    { rowId: 12, rawText: 'error: timeout' },
  ];

  // Searching "12" finds only rawText matches, never external timestamps
  const res = executeSearch({
    requestId: 1,
    rows,
    query: '12',
    regex: false,
    sensitive: false,
    currentIndex: 1,
  });
  assert.equal(res.total, 2);
  assert.equal(res.currentIndex, 1);
  assert.deepEqual(res.matches, [
    { rowId: 11, start: 3, length: 2 },
    { rowId: 11, start: 10, length: 2 },
  ]);

  // 0 matches
  const none = executeSearch({ requestId: 2, rows, query: 'missing', regex: false, sensitive: false });
  assert.equal(none.total, 0);
  assert.equal(none.currentIndex, -1);

  // Invalid regex
  const invalid = executeSearch({ requestId: 3, rows, query: '(unclosed', regex: true, sensitive: false });
  assert.ok(invalid.error);
  assert.equal(invalid.total, 0);

  // Zero-width regex completes safely
  const zw = executeSearch({ requestId: 4, rows, query: '^', regex: true, sensitive: false });
  assert.equal(zw.total, 0);
  assert.equal(zw.error, undefined);

  assert.equal(stepMatchIndex(0, 3, true), 2);
  assert.equal(stepMatchIndex(2, 3, false), 0);
  assert.equal(stepMatchIndex(-1, 0, false), -1);
});

test('SearchClient reuses persistent singleton worker and terminates + lazily respawns on ReDoS timeout', async () => {
  let terminated = 0;
  let hangNext = false;

  const client = new SearchClient({
    timeoutMs: 40,
    workerFactory() {
      const w = {
        onmessage: null,
        onerror: null,
        postMessage(req) {
          if (hangNext) {
            hangNext = false;
            return; // simulate catastrophic backtracking hang
          }
          queueMicrotask(() => {
            w.onmessage?.({ data: executeSearch(req) });
          });
        },
        terminate() {
          terminated++;
        },
      };
      return w;
    },
  });

  const rows = [{ rowId: 1, rawText: 'hello world hello' }];

  // Multiple searches reuse the exact same worker (spawnCount remains 1)
  const r1 = await client.search({ rows, query: 'hello' });
  const r2 = await client.search({ rows, query: 'world' });
  assert.equal(r1.total, 2);
  assert.equal(r2.total, 1);
  assert.equal(client.spawnCount, 1);
  assert.equal(terminated, 0);

  // Simulate ReDoS timeout: worker is terminated automatically
  hangNext = true;
  const r3 = await client.search({ rows, query: '(a+)+$', regex: true });
  assert.equal(r3.timedOut, true);
  assert.equal(terminated, 1);
  assert.equal(client.isWorkerAlive, false);

  // Next search lazily respawns a clean worker
  const r4 = await client.search({ rows, query: 'hello' });
  assert.equal(r4.total, 2);
  assert.equal(client.spawnCount, 2);
  assert.equal(client.isWorkerAlive, true);

  client.dispose();
  assert.equal(terminated, 2);
});

test('v2.3 replacePresetWords blanks highlighting and customRules apply 6 colors safely', async () => {
  const { compileHighlighter } = await import('./highlight.ts');
  const { applySyncMessage, clearCachedPort, executeSearch } = await import('./search.worker.ts');

  const disabled = compileHighlighter({
    preset: 'linux_kernel',
    errorWords: [],
    warningWords: [],
    replacePresetWords: true,
  });
  assert.equal(disabled.scan('Kernel panic ERROR WARN').some(s => s.kind === 'error' || s.kind === 'warning'), false);

  const custom = compileHighlighter({
    preset: 'generic',
    customRules: [
      { id: 'c1', name: 'bad', pattern: '[unclosed', regex: true, case_sensitive: false, color: 'red', enabled: true },
      { id: 'c2', name: 'i2c', pattern: 'NACK_0x[0-9A-F]+', regex: true, case_sensitive: false, color: 'purple', enabled: true },
    ],
  });
  const spans = custom.scan('bus error NACK_0x3C');
  assert.ok(spans.some(s => s.kind === 'custom_purple'));

  // Incremental worker cache + matchedRowIds for off-main-thread Live Filter
  applySyncMessage({ type: 'sync', portKey: 'live:T1', reset: true, rows: [{ rowId: 1, rawText: 'alpha' }, { rowId: 2, rawText: 'beta error' }] });
  applySyncMessage({ type: 'sync', portKey: 'live:T1', rows: [{ rowId: 2, rawText: 'beta fatal' }, { rowId: 3, rawText: 'gamma' }] });
  const res = executeSearch({ requestId: 9, portKey: 'live:T1', query: 'fatal', regex: false, sensitive: false });
  assert.deepEqual(res.matchedRowIds, [2]);
  clearCachedPort('live:T1');
});

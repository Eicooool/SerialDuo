import { registerHooks } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pkg from '../../package.json' with { type: 'json' };

// Resolve extensionless relative TypeScript imports under Node --experimental-strip-types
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

const bridge = await import('../bridge.ts');
const { mockDaemon } = await import('../bridge.mock.ts');
const { createHubStore } = await import('./hubStore.ts');
const { createSessionPool, migrateLegacyStorage } = await import('./sessionPool.ts');
const { broadcastTargets, createLayoutStore, portConfigKey } = await import('./layoutStore.ts');
const { createNoticeStore } = await import('./noticeStore.ts');
const { textFor } = await import('../ui/i18n.ts');

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() { return map.size; },
    key(i) { return [...map.keys()][i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

test('bridge mock mode and normalizeError handle all transport error shapes', async () => {
  assert.equal(bridge.isMockMode(), true);
  assert.equal(bridge.normalizeError('connect ECONNREFUSED').code, 'SERVICE_OFFLINE');
  assert.equal(bridge.normalizeError('[PORT_BUSY] locked').code, 'PORT_BUSY');
  assert.equal(bridge.normalizeError(JSON.stringify({ code: 'HWID_MISMATCH', message: 'diff', retryable: false })).code, 'HWID_MISMATCH');
  assert.equal(bridge.epoch({ epoch: 'ep_1', cursor_end: 'ep_1:42' }), 'ep_1');
  assert.equal(bridge.epoch({ epoch: '', cursor_end: 'ep_2:99' }), 'ep_2');
});

test('mockDaemon exposes 4 realistic devices and handles all IPC operations', async () => {
  mockDaemon.reset();
  const inv = await bridge.ipcCall('list_ports');
  assert.equal(inv.protocol, 2);
  assert.equal(inv.version, pkg.version);
  assert.equal(inv.available.length, 4);
  assert.deepEqual(inv.available.map(d => d.port).sort(), ['COM3', 'COM4', 'COM6', 'COM9']);

  const com6 = inv.open.find(p => p.port === 'COM6');
  const com9 = inv.open.find(p => p.port === 'COM9');
  const com4 = inv.open.find(p => p.port === 'COM4');
  assert.equal(com6.config.baudrate, 1500000);
  assert.equal(com6.boot_id, 3);
  assert.equal(com6.connected, true);
  assert.equal(com6.clients.find(c => c.role === 'gui')?.version, pkg.version);
  assert.ok(com6.clients.some(c => c.role === 'mcp' && c.name === 'Codex'));
  assert.equal(com9.connected, true);
  assert.equal(com4.suspended, true);
  assert.equal(com4.suspend_reason, 'flashing');

  // Open idle COM3
  const opened = await bridge.ipcCall('open_port', { port: 'COM3', config: { baudrate: 9600 } });
  assert.equal(opened.port, 'COM3');
  assert.equal(opened.config.baudrate, 9600);
  assert.equal(opened.connected, true);

  // Send empty Enter + text
  const sent = await bridge.ipcCall('send', { port: 'COM6', text: '', newline: '\r' });
  assert.equal(sent.written, 1);

  // Reconfigure keeps epoch
  const reconf = await bridge.ipcCall('reconfigure_port', { port: 'COM3', baudrate: 115200 });
  assert.equal(reconf.config.baudrate, 115200);
  const status3 = await bridge.ipcCall('port_status', { port: 'COM3' });
  assert.equal(status3.epoch, opened.epoch);

  // control_lines reset bumps boot_id
  const ctl = await bridge.ipcCall('control_lines', { port: 'COM9', preset: 'esp32_reset' });
  assert.equal(ctl.boot_id, com9.boot_id + 1);

  // send_break bumps boot_id
  const brk = await bridge.ipcCall('send_break', { port: 'COM9', duration_ms: 250 });
  assert.equal(brk.boot_id, ctl.boot_id + 1);

  // Resume suspended COM4 & suspend again
  const resumed = await bridge.ipcCall('resume_port', { port: 'COM4' });
  assert.equal(resumed.suspended, false);
  assert.equal(resumed.connected, true);
  const suspended = await bridge.ipcCall('suspend_port', { port: 'COM4', reason: 'ota' });
  assert.equal(suspended.suspended, true);

  // Marker + incident bundle
  const marker = await bridge.ipcCall('add_marker', { port: 'COM6', label: 'repro', create_incident: true });
  assert.ok(marker.incident_id);
  assert.match(marker.incident_resource_uri, /^serialduo:\/\/incidents\//);

  // Search history with URL-safe v2 cursor pagination
  const page1 = await bridge.ipcCall('search_history', { port: 'COM6', kinds: ['all'], limit: 3 });
  assert.equal(page1.lines.length, 3);
  assert.equal(page1.truncated, true);
  assert.match(page1.before, /^v2:[A-Za-z0-9_-]+$/);
  const page2 = await bridge.ipcCall('search_history', { port: 'COM6', kinds: ['all'], limit: 3, before: page1.before });
  assert.ok(page2.lines.length > 0);
  assert.ok(page2.lines[page2.lines.length - 1].seq < page1.lines[0].seq);

  // Close COM3
  const closed = await bridge.ipcCall('close_port', { port: 'COM3' });
  assert.equal(closed.closed, 'COM3');
});

test('history pagination uses the submitted query per port and keyword errors stay inline', async () => {
  mockDaemon.reset();
  const pool = createSessionPool();
  const notices = createNoticeStore();
  const hub = createHubStore({ sessionPool: pool, noticeStore: notices });
  const port = 'COM6';
  const query = { keyword: 'Booting Linux', regex: false, sensitive: true };
  pool.updateView(port, { historyDraft: query, historySearch: query });
  const first = await hub.searchHistory({ port, ...pool.get(port).view.historySearch, limit: 1 });
  assert.ok(first.before);
  pool.updateView(port, { historyDraft: { ...query, keyword: '[', regex: true } });
  const { historySearch, historyDraft } = pool.get(port).view;
  const older = await hub.searchHistory({ port, ...historySearch, before: first.before, limit: 1 });
  assert.match(older.lines[0].text, /Booting Linux/);
  assert.ok(older.lines[0].seq < first.lines[0].seq);
  assert.equal(pool.get('COM9').view.historyDraft.keyword, '');
  await assert.rejects(hub.searchHistory({ port, ...historyDraft }), { code: 'INVALID_PARAMS' });
  assert.equal(notices.getSnapshot().items.length, 0);
  await assert.rejects(hub.searchHistory({ port, before: 'bad' }), { code: 'INVALID_CURSOR' });
  assert.equal(notices.getSnapshot().items[0].code, 'INVALID_CURSOR');
});

test('mock direct input replies once per submitted command and keeps ports separate', async () => {
  mockDaemon.reset();
  const send = (port, text) => bridge.ipcCall('send', { port, text, newline: '' });
  const before = await bridge.ipcCall('port_status', { port: 'COM6' });
  await send('COM6', 'helx');
  await send('COM9', 'other');
  await send('COM6', '\x7fp');
  const typing = await bridge.ipcCall('port_status', { port: 'COM6' });
  assert.equal(typing.rx_bytes, before.rx_bytes);
  assert.equal(typing.tx_bytes, before.tx_bytes + 6);
  await send('COM6', '\r');
  const history = await bridge.ipcCall('search_history', { port: 'COM6', kinds: ['rx'], limit: 1 });
  assert.match(history.lines[0].text, /^help\r\nAvailable mock commands/);
});

test('terminal zoom survives reopening and respects explicit font changes without per-wheel IPC', async () => {
  const storage = createMemoryStorage();
  const layoutStore = createLayoutStore(storage);
  const saves = [];
  const hub = createHubStore({ layoutStore, saveSettings: async settings => saves.push(settings.font_size) });
  const saved = hub.getSnapshot().settings.font_size;
  hub.adjustTerminalFontSize(1);
  assert.equal(hub.getSnapshot().terminalFontSize, saved + 1);
  const reopened = createHubStore({
    layoutStore: createLayoutStore(storage), sessionPool: createSessionPool(), noticeStore: createNoticeStore(),
    healthIntervalMs: 0,
    getConfigBundle: async () => ({ settings: bridge.DEFAULT_GLOBAL_SETTINGS, profiles: [], commands: [], logging: bridge.DEFAULT_LOGGING_CONFIG }),
  });
  const dispose = await reopened.init();
  try {
    assert.equal(reopened.getSnapshot().terminalFontSize, saved + 1);
  } finally {
    dispose();
  }
  for (let i = 0; i < 30; i++) hub.adjustTerminalFontSize(-1);
  assert.equal(hub.getSnapshot().terminalFontSize, 10);
  for (let i = 0; i < 30; i++) hub.adjustTerminalFontSize(1);
  assert.equal(hub.getSnapshot().terminalFontSize, 24);
  assert.equal(hub.getSnapshot().settings.font_size, saved);
  assert.deepEqual(saves, []);
  await hub.saveSettings(prev => ({ ...prev, language: 'en' }));
  assert.equal(hub.getSnapshot().terminalFontSize, 24);
  assert.equal(createLayoutStore(storage).savedTerminalFontSize(saved), 24);
  await hub.saveSettings(hub.getSnapshot().settings);
  assert.equal(hub.getSnapshot().terminalFontSize, saved);
  assert.equal(createLayoutStore(storage).savedTerminalFontSize(saved), saved);
  await hub.saveSettings(prev => ({ ...prev, font_size: 16 }));
  assert.equal(hub.getSnapshot().terminalFontSize, 16);
  assert.deepEqual(saves, [saved, saved, 16]);
});

test('stale or invalid zoom cannot override the configured size', () => {
  const storage = createMemoryStorage();
  const layout = createLayoutStore(storage);
  layout.rememberTerminalFontSize(13, 18);
  const key = storage.key(0);
  assert.equal(layout.savedTerminalFontSize(14), 14);
  assert.equal(layout.savedTerminalFontSize(13), 13);
  for (const value of ['{', 'null', ...[9, 25, 12.5, '14'].map(size => JSON.stringify({ base: 13, size }))]) {
    storage.setItem(key, value);
    assert.equal(layout.savedTerminalFontSize(13), 13);
  }
});

test('zoom during a pending settings save is remembered against the new default', async () => {
  const storage = createMemoryStorage();
  const pending = Promise.withResolvers();
  const hub = createHubStore({ layoutStore: createLayoutStore(storage), saveSettings: () => pending.promise });
  const current = hub.getSnapshot().terminalFontSize;
  const saving = hub.saveSettings(prev => ({ ...prev, font_size: 18 }));
  await Promise.resolve();
  hub.adjustTerminalFontSize(1);
  pending.resolve();
  await saving;
  assert.equal(hub.getSnapshot().terminalFontSize, current + 1);
  assert.equal(createLayoutStore(storage).savedTerminalFontSize(18), current + 1);
});

test('baud selection survives restart without changing other serial settings or devices', () => {
  const storage = createMemoryStorage();
  const key = portConfigKey('COM10', 'USB A');
  const base = { ...bridge.DEFAULT_PORT_CONFIG, parity: 'E', baudrate: 9600 };
  createLayoutStore(storage).rememberBaudrate(key, 1234567);
  const reopened = createLayoutStore(storage);
  assert.deepEqual(reopened.withSavedBaudrate(key, base), { ...base, baudrate: 1234567 });
  assert.equal(base.baudrate, 9600);
  assert.equal(reopened.withSavedBaudrate(portConfigKey('COM9', 'USB A'), base), base);
  assert.equal(reopened.withSavedBaudrate(portConfigKey('COM10', 'USB B'), base), base);
  for (const invalid of ['oops', '49', '4000001', '1e5', '9600.1']) {
    storage.setItem(storage.key(0), invalid);
    assert.equal(reopened.withSavedBaudrate(key, base), base);
  }
});

test('only a confirmed online baud change for the same session replaces the saved rate', async () => {
  const storage = createMemoryStorage();
  const layoutStore = createLayoutStore(storage);
  const config = { ...bridge.DEFAULT_PORT_CONFIG, baudrate: 921600 };
  const key = portConfigKey('COM10', 'USB A');
  const hub = createHubStore({
    layoutStore, sessionPool: createSessionPool(), noticeStore: createNoticeStore(),
    ipcCall: async (_op, args) => {
      if (args.baudrate === 9600) throw new Error('Device rejected the change');
      return { config: { ...config, baudrate: args.baudrate } };
    },
  });
  const inventory = epoch => hub.applyInventory({
    available: [{ port: 'COM10', hwid: 'USB A' }], mcp_clients: [],
    open: [{ port: 'COM10', epoch, connected: true, config, cursor_end: epoch + ':0' }],
  });
  inventory('a');
  await hub.reconfigurePort('COM10', { baudrate: 1500000 });
  await assert.rejects(hub.reconfigurePort('COM10', { baudrate: 9600 }));
  const stale = hub.reconfigurePort('COM10', { baudrate: 57600 });
  inventory('b');
  await stale;
  assert.equal(createLayoutStore(storage).withSavedBaudrate(key, config).baudrate, 1500000);
});

test('closing tabs keeps the other pane, never disconnects idle ports and allows an empty workspace', async () => {
  mockDaemon.reset();
  const storage = createMemoryStorage();
  const layout = createLayoutStore(storage);
  const hub = createHubStore({ layoutStore: layout, sessionPool: createSessionPool(), noticeStore: createNoticeStore() });
  await hub.refresh();
  layout.selectPort('COM6');
  layout.openSplit('COM3');
  await hub.closeTab('COM3');
  assert.deepEqual(layout.getSnapshot().panes, ['COM6']);
  assert.equal(hub.getSnapshot().openPorts.size, 3);

  assert.equal(layout.getSnapshot().skipTabCloseConfirm, false);
  layout.skipTabCloseConfirmation();
  await hub.closeTab('COM4');
  assert.equal(layout.activePort(), 'COM6');
  layout.openSplit('COM9');
  layout.setBroadcast(true);
  await hub.closeTab('COM6');
  assert.deepEqual(layout.getSnapshot().panes, ['COM9']);
  assert.equal(layout.getSnapshot().broadcast, false);
  assert.equal(createLayoutStore(storage).getSnapshot().skipTabCloseConfirm, true);

  layout.selectPort('COM3');
  await hub.closeTab('COM3');
  assert.equal(layout.activePort(), 'COM9');
  await hub.closeTab('COM9');
  assert.equal(layout.activePort(), '');
  assert.equal(hub.getSnapshot().openPorts.size, 0);
});

test('a rejected close or a new session on the same port keeps the tab selected', async () => {
  mockDaemon.reset();
  const layout = createLayoutStore(createMemoryStorage());
  const hub = createHubStore({ layoutStore: layout, sessionPool: createSessionPool(), noticeStore: createNoticeStore() });
  await hub.refresh();
  layout.selectPort('COM6');
  await hub.lockPort('COM6', { target: 'mcp:codex:a1b2c3d4' });
  await assert.rejects(hub.closeTab('COM6'), { code: 'PORT_BUSY' });
  assert.equal(layout.activePort(), 'COM6');
  const inv = await bridge.ipcCall('list_ports');
  const closing = hub.closeTab('COM6', true);
  inv.open.find(p => p.port === 'COM6').epoch = 'new-session';
  hub.applyInventory(inv);
  await closing;
  assert.equal(hub.getSnapshot().openPorts.get('COM6').epoch, 'new-session');
  assert.equal(layout.activePort(), 'COM6');
});

test('hubStore NEVER auto-closes disconnected ports [F1] and isolates portBusy per port [F2]', async () => {
  mockDaemon.reset();
  const pool = createSessionPool();
  const notices = createNoticeStore();
  const layout = createLayoutStore(createMemoryStorage());

  // Wrap ipcCall to track close_port invocations and allow deferred reconfigure on COM6
  let closeCalls = 0;
  let releaseCom6Reconfig;
  const hub = createHubStore({
    sessionPool: pool,
    noticeStore: notices,
    layoutStore: layout,
    healthIntervalMs: 0,
    ipcCall: async (op, args) => {
      if (op === 'close_port') closeCalls += 1;
      if (op === 'reconfigure_port' && args?.port === 'COM6') {
        await new Promise(resolve => { releaseCom6Reconfig = resolve; });
      }
      return bridge.ipcCall(op, args);
    },
  });

  const dispose = await hub.init();
  try {
    // [F1]: Simulate physical USB disconnect on COM6
    mockDaemon.simulateDisconnect('COM6', 'Device unplugged');
    await hub.refresh();

    const snap = hub.getSnapshot().openPorts.get('COM6');
    assert.ok(snap, 'Disconnected port MUST remain open in hubStore');
    assert.equal(snap.connected, false);
    assert.equal(snap.error?.code, 'PORT_DISCONNECTED');
    assert.equal(closeCalls, 0, 'hubStore must NEVER auto-call close_port on disconnect');

    // Re-connect COM6 for busy isolation test
    await hub.connectPort('COM6');

    // [F2]: Start slow reconfigure on COM6 -> COM9 and serviceBusy remain unaffected
    const pendingReconfig = hub.reconfigurePort('COM6', { baudrate: 921600 });
    assert.equal(hub.getSnapshot().portBusy.COM6, 'reconfigure');
    assert.equal(hub.getSnapshot().portBusy.COM9, undefined);
    assert.equal(hub.getSnapshot().serviceBusy, false);

    // Concurrent action on COM9 succeeds while COM6 is busy
    await hub.setPermissionPolicy('COM9', 'read_only');
    assert.equal(hub.getSnapshot().openPorts.get('COM9')?.permission_policy, 'read_only');

    releaseCom6Reconfig();
    await pendingReconfig;
    assert.equal(hub.getSnapshot().portBusy.COM6, undefined);
    assert.equal(hub.getSnapshot().openPorts.get('COM6')?.config.baudrate, 921600);

    // Approval flow: trigger -> pending -> resolve -> cleared
    const req = await hub.triggerDemoApproval('COM6');
    assert.equal(hub.getSnapshot().pendingApprovals.length, 1);
    assert.equal(hub.getSnapshot().pendingApprovals[0].approval_id, req.approval_id);

    await hub.resolveApproval({ approval_id: req.approval_id, decision: 'allow_once' });
    assert.equal(hub.getSnapshot().pendingApprovals.length, 0);

    // Lock takeover -> emits lock_revoked notice, unlock restores shared
    await hub.lockPort('COM6', { target: 'mcp:codex:a1b2c3d4' });
    assert.equal(hub.getSnapshot().openPorts.get('COM6')?.write_lock, 'mcp:codex:a1b2c3d4');
    await hub.lockPort('COM6', { force_takeover: true });
    assert.equal(hub.getSnapshot().openPorts.get('COM6')?.write_lock, 'gui');
    assert.equal(hub.getSnapshot().openPorts.get('COM6')?.permission_policy, 'exclusive');
    assert.ok(notices.getSnapshot().items.some(n => n.code === 'LOCK_REVOKED'));
    await hub.unlockPort('COM6');
    assert.equal(hub.getSnapshot().openPorts.get('COM6')?.write_lock, null);

    // Config mutations (settings, profile, commands, logging)
    await hub.saveSettings(prev => ({ ...prev, language: 'en', font_size: 14 }));
    assert.equal(hub.getSnapshot().settings.language, 'en');
    assert.equal(hub.getSnapshot().settings.font_size, 14);
    await hub.upsertProfile(bridge.createDefaultProfile({ id: 'prof_custom', alias: 'Custom MCU' }));
    assert.equal(hub.getSnapshot().profiles.get('prof_custom')?.alias, 'Custom MCU');
    await hub.saveCommands(prev => [...prev, { id: 'cmd_ping', name: 'Ping', profile_id: null, payload: 'ping', format: 'text', newline: '\r', send_immediately: true, delay_ms: 0, tags: [] }]);
    assert.ok(hub.getSnapshot().commands.some(c => c.id === 'cmd_ping'));
    await hub.saveLogging(prev => ({ ...prev, log_capacity_mib: 64 }));
    assert.equal(hub.getSnapshot().logging.log_capacity_mib, 64);

    // [F9]: serviceAction('stop') takes service offline cleanly without throwing
    await hub.serviceAction('stop');
    assert.equal(hub.getSnapshot().serviceOnline, false);
    assert.equal(hub.getSnapshot().openPorts.size, 0);
  } finally {
    dispose();
  }
});

test('command fill keeps HEX and text endings independent per port', () => {
  const pool = createSessionPool();
  pool.updateSender('COM6', { hexEnding: '\r\n' });
  pool.updateSender('COM9', { open: false, hexEnding: '\n', repeatEnabled: true });
  pool.fillCommand('COM9', { format: 'hex', payload: 'AA 55 01 00 56', newline: '' });
  const hex = pool.get('COM9').sender;
  assert.equal(hex.hexEnding, '');
  assert.equal(hex.open && hex.hexMode, true);
  assert.equal(hex.repeatEnabled, false);
  assert.equal(hex.fillRevision, 1);
  assert.equal(hex.lastTextEnding, '\r');
  assert.equal(pool.get('COM6').sender.hexEnding, '\r\n');
  pool.fillCommand('COM6', { format: 'text', payload: 'free\nuptime', newline: '\n' });
  const text = pool.get('COM6').sender;
  assert.equal(text.hexMode, false);
  assert.equal(text.multi, true);
  assert.equal(text.lastTextEnding, '\n');
  assert.equal(text.hexEnding, '\r\n');
});

test('sessionPool persists per-port state across switches [F8], keeps clear live-only [F6], and migrates localStorage [F16]', () => {
  const pool = createSessionPool();
  const s6 = pool.get('COM6');
  assert.equal(s6.view.surface, 'unified');
  assert.equal(s6.view.directInput, true);
  assert.equal(s6.view.directLine, '');
  assert.equal(s6.view.hexFrameGapMs, 20);
  assert.equal(s6.sender.open, true);
  assert.equal(s6.sender.lastTextEnding, '\r');

  // Attach opaque ring/plot/parser handles
  let ringCleared = 0;
  let parserReset = 0;
  const ring = pool.getOrCreateRing('COM6', () => ({ clear: () => { ringCleared += 1; }, length: 42 }));
  const plot = pool.getOrCreatePlot('COM6', () => ({ clear: () => {} }));
  const parser = pool.getOrCreateParser('COM6', () => ({ reset: () => { parserReset += 1; } }));
  assert.equal(pool.get('COM6').ring, ring);
  assert.equal(pool.get('COM6').plot, plot);
  assert.equal(pool.get('COM6').parser, parser);

  // Mutate COM6 view & sender, then switch to COM9 and back
  pool.updateView('COM6', {
    directInput: true,
    timestamps: true,
    wrapLines: true,
    query: 'i2c',
    filter: true,
    scrollTop: 420,
    follow: false,
    unseenCount: 12,
    historyAfter: 1766043000000,
  });
  pool.updateSender('COM6', { open: true, draft: 'dmesg', lastTextEnding: '\r\n' });
  pool.pushSendHistory('COM6', 'uname -a');
  pool.pushSendHistory('COM6', 'dmesg');

  // Touch COM9
  pool.updateView('COM9', { surface: 'hex' });
  assert.equal(pool.get('COM9').view.wrapLines, false);
  assert.equal(pool.get('COM9').sender.open, true);
  pool.updateSender('COM9', { open: false });
  assert.equal(pool.get('COM9').sender.open, false);

  // COM6 state completely preserved!
  const persisted6 = pool.get('COM6');
  assert.equal(persisted6.view.directInput, true);
  assert.equal(persisted6.view.wrapLines, true);
  assert.equal(persisted6.view.scrollTop, 420);
  assert.equal(persisted6.sender.open, true);
  assert.equal(persisted6.sender.draft, 'dmesg');
  assert.equal(persisted6.sender.lastTextEnding, '\r\n');
  assert.deepEqual(persisted6.sender.history, ['dmesg', 'uname -a']);

  // Live clear [F6] clears ring & parser & unseenCount, NEVER touches historyAfter
  pool.clearLiveBuffer('COM6');
  assert.equal(ringCleared, 1);
  assert.equal(parserReset, 1);
  assert.equal(pool.get('COM6').view.unseenCount, 0);
  assert.equal(pool.get('COM6').view.follow, true);
  assert.equal(pool.get('COM6').view.historyAfter, 1766043000000);

  // Background batch queuing & unread count
  pool.ingestBatch(
    {
      port: 'COM9',
      epoch: 'ep_9',
      cursor: 'ep_9:10',
      lost_bytes: 0,
      events: [{ seq: 1, ts_ms: 1000, boot_id: 1, kind: 'tx_error', text: 'partial' }],
    },
    new Set(['COM6']),
  );
  assert.equal(pool.get('COM9').unreadErrors, 1);
  assert.equal(pool.drainPendingBatches('COM9').length, 1);
  pool.clearUnread('COM9');
  assert.equal(pool.get('COM9').unreadErrors, 0);

  // localStorage migration [F6, F16]
  const storage = createMemoryStorage({
    'andi:live:COM6': 'ep_6:123',
    'andi:history:COM6': '2026-01-01T00:00:00Z',
    'andi:history:COM9': '2026-01-01T00:00:00Z',
    'andi:misc': 'legacy',
  });
  const res = migrateLegacyStorage(storage);
  assert.deepEqual(res.migratedLiveKeys, ['serialduo:v3:live:COM6']);
  assert.equal(res.droppedHistoryKeys.length, 2);
  assert.equal(storage.getItem('serialduo:v3:live:COM6'), 'ep_6:123');
  assert.equal(storage.getItem('andi:live:COM6'), null);
  assert.equal(storage.getItem('andi:history:COM6'), null);
  assert.equal(storage.getItem('andi:misc'), null);
});

test('collapsing the port sidebar preserves the split and persists across launches', () => {
  const storage = createMemoryStorage();
  const layout = createLayoutStore(storage);
  assert.equal(layout.getSnapshot().railCollapsed, true);
  assert.equal(layout.getSnapshot().railWidth, 180);
  layout.selectPort('COM6');
  layout.openSplit('COM9');
  layout.setRailWidth(215.8);
  const before = layout.getSnapshot();
  layout.setRailCollapsed(false);
  assert.deepEqual(layout.getSnapshot(), { ...before, railCollapsed: false });

  const reopened = createLayoutStore(storage);
  assert.equal(reopened.getSnapshot().railCollapsed, false);
  reopened.setRailCollapsed(true);
  assert.equal(createLayoutStore(storage).getSnapshot().railCollapsed, true);
  assert.equal(createLayoutStore(storage).getSnapshot().railWidth, 216);
});

test('inspectorOpen/inspectorTab persist across launches and commandPaletteOpen stays ephemeral', () => {
  const storage = createMemoryStorage();
  const layout = createLayoutStore(storage);
  assert.equal(layout.getSnapshot().inspectorOpen, true);
  assert.equal(layout.getSnapshot().inspectorTab, 'diagnostics');
  assert.equal(layout.getSnapshot().commandPaletteOpen, false);
  layout.openInspector('hardware');
  layout.setCommandPaletteOpen(true);
  assert.equal(layout.getSnapshot().inspectorTab, 'hardware');
  assert.equal(layout.getSnapshot().commandPaletteOpen, true);
  const reopened = createLayoutStore(storage);
  assert.equal(reopened.getSnapshot().inspectorOpen, true);
  assert.equal(reopened.getSnapshot().inspectorTab, 'hardware');
  assert.equal(reopened.getSnapshot().commandPaletteOpen, false);
  reopened.toggleInspector('hardware');
  assert.equal(createLayoutStore(storage).getSnapshot().inspectorOpen, false);
});

test('sidebar limits apply to both dragged and restored widths', () => {
  const storage = createMemoryStorage();
  const layout = createLayoutStore(storage);
  layout.setRailWidth(10);
  assert.equal(layout.getSnapshot().railWidth, 148);
  layout.setRailWidth(500);
  assert.equal(layout.getSnapshot().railWidth, 300);
  for (const [railWidth, expected] of [[-1, 148], [9999, 300], ['240', 180], [undefined, 180]]) {
    storage.setItem('serialduo:v3:layout', JSON.stringify({ railWidth, railCollapsed: true }));
    const restored = createLayoutStore(storage).getSnapshot();
    assert.equal(restored.railWidth, expected);
    assert.equal(restored.railCollapsed, true);
  }
});

test('maximizing a split keeps both ports, restores on hidden port selection and never persists', () => {
  const storage = createMemoryStorage();
  const layout = createLayoutStore(storage);
  layout.selectPort('COM6');
  layout.openSplit('COM9', 'vertical');
  layout.togglePaneMaximized(0);
  assert.equal(layout.getSnapshot().paneMaximized, true);
  assert.equal(layout.activePort(), 'COM6');
  assert.deepEqual(layout.getSnapshot().panes, ['COM6', 'COM9']);
  assert.deepEqual(layout.visiblePorts(), ['COM6']);
  assert.equal(createLayoutStore(storage).getSnapshot().paneMaximized, false);
  layout.selectPort('COM9');
  assert.equal(layout.activePort(), 'COM9');
  assert.equal(layout.getSnapshot().paneMaximized, false);
  assert.deepEqual(layout.visiblePorts(), ['COM6', 'COM9']);
  layout.togglePaneMaximized(1);
  assert.deepEqual(layout.visiblePorts(), ['COM9']);
  layout.togglePaneMaximized(1);
  assert.equal(layout.getSnapshot().paneMaximized, false);
  assert.equal(layout.getSnapshot().splitDirection, 'vertical');
});

test('maximizing requires a populated split pane and is mutually exclusive with broadcast', () => {
  const layout = createLayoutStore(createMemoryStorage());
  layout.selectPort('COM6');
  layout.togglePaneMaximized(0);
  assert.equal(layout.getSnapshot().paneMaximized, false);
  layout.openSplit();
  layout.togglePaneMaximized(1);
  assert.equal(layout.getSnapshot().paneMaximized, false);
  layout.setPanePort(1, 'COM9');
  layout.setBroadcast(true);
  layout.togglePaneMaximized(0);
  assert.equal(layout.getSnapshot().paneMaximized, false);
  layout.setBroadcast(false);
  layout.togglePaneMaximized(0);
  layout.setBroadcast(true);
  assert.equal(layout.getSnapshot().broadcast, false);
  layout.setSplitDirection('vertical');
  assert.equal(layout.getSnapshot().paneMaximized, false);
  layout.togglePaneMaximized(0);
  layout.setPanePort(0, '');
  assert.equal(layout.getSnapshot().paneMaximized, false);
  layout.togglePaneMaximized(1);
  layout.closeSplit(1);
  assert.equal(layout.getSnapshot().paneMaximized, false);
  assert.deepEqual(layout.visiblePorts(), ['COM9']);
});

test('split selectors focus existing ports and changing targets disarms broadcast', () => {
  const layout = createLayoutStore(createMemoryStorage());
  layout.selectPort('COM6');
  layout.openSplit('COM6');
  assert.deepEqual(layout.getSnapshot().panes, ['COM6', '']);
  layout.setBroadcast(true);
  assert.equal(layout.getSnapshot().broadcast, false);

  layout.setPanePort(1, 'COM9');
  layout.setBroadcast(true);
  layout.setPanePort(0, 'COM9');
  assert.equal(layout.getSnapshot().activePane, 1);
  layout.setPanePort(1, 'COM6');
  assert.equal(layout.getSnapshot().activePane, 0);
  assert.deepEqual(layout.getSnapshot().panes, ['COM6', 'COM9']);
  assert.equal(layout.getSnapshot().broadcast, true);
  layout.selectPort('COM3');
  assert.deepEqual(layout.getSnapshot().panes, ['COM3', 'COM9']);
  assert.equal(layout.getSnapshot().broadcast, false);
});

test('broadcast requires two distinct writable ports and never falls back to one', () => {
  const ready = { connected: true, permission_policy: 'shared', write_lock: null };
  const ports = new Map([['COM6', ready], ['COM9', ready]]);
  const pair = ['COM6', 'COM9'];
  assert.deepEqual(broadcastTargets(pair, ports), pair);
  for (const panes of [['COM6'], ['COM6', ''], ['COM6', 'COM6'], ['COM6', 'COM3']]) {
    assert.deepEqual(broadcastTargets(panes, ports), []);
  }
  for (const change of [{ connected: false }, { suspended: true }, { write_lock: 'mcp:codex' }, { permission_policy: 'exclusive' }]) {
    ports.set('COM9', { ...ready, ...change });
    assert.deepEqual(broadcastTargets(pair, ports), []);
    assert.deepEqual(broadcastTargets(['COM9', 'COM6'], ports), []);
  }
});

test('layoutStore manages split panes, broadcast safety, and drawers', () => {
  const storage = createMemoryStorage();
  const layout = createLayoutStore(storage);

  layout.selectPort('COM6');
  assert.deepEqual(layout.getSnapshot().panes, ['COM6']);

  // Broadcast rejected when not split
  layout.setBroadcast(true);
  assert.equal(layout.getSnapshot().broadcast, false);

  // Open split -> broadcast permitted -> closeSplit disables broadcast
  layout.openSplit('COM9', 'vertical');
  assert.deepEqual(layout.getSnapshot().panes, ['COM6', 'COM9']);
  assert.equal(layout.getSnapshot().splitDirection, 'vertical');
  layout.setBroadcast(true);
  assert.equal(layout.getSnapshot().broadcast, true);

  // Selecting already-visible port in other pane focuses it instead of duplicating
  layout.setActivePane(0);
  layout.selectPort('COM9');
  assert.equal(layout.getSnapshot().activePane, 1);
  assert.deepEqual(layout.getSnapshot().panes, ['COM6', 'COM9']);

  layout.closeSplit(0);
  assert.deepEqual(layout.getSnapshot().panes, ['COM6']);
  assert.equal(layout.getSnapshot().broadcast, false);

  layout.openInspector('commands');
  layout.toggleNoticeDrawer();
  assert.equal(layout.getSnapshot().inspectorTab, 'commands');
  assert.equal(layout.getSnapshot().inspectorOpen, true);
  layout.toggleInspector('commands');
  assert.equal(layout.getSnapshot().inspectorOpen, false);
  assert.equal(layout.getSnapshot().noticeDrawerOpen, true);
});

test('noticeStore deduplicates within 5s window [F10], keeps history after toast dismiss, and pauses on hover', () => {
  const notices = createNoticeStore();
  const t = textFor('en');

  const id1 = notices.push({ code: 'WRITE_LOCKED', port: 'COM6', level: 'warn', title: 'Locked', now: 10_000, autoHideMs: 0 });
  const id2 = notices.push({ code: 'WRITE_LOCKED', port: 'COM6', level: 'warn', title: 'Locked', now: 14_500, autoHideMs: 0 });
  assert.equal(id1, id2);
  assert.equal(notices.getSnapshot().items.length, 1);
  assert.equal(notices.getSnapshot().items[0].count, 2);

  // Different port does not dedupe
  const idOther = notices.push({ code: 'WRITE_LOCKED', port: 'COM9', level: 'warn', title: 'Locked', now: 14_800, autoHideMs: 0 });
  assert.notEqual(idOther, id1);
  assert.equal(notices.getSnapshot().items.length, 2);

  // Beyond 5s window creates a new entry
  const id3 = notices.push({ code: 'WRITE_LOCKED', port: 'COM6', level: 'warn', title: 'Locked', now: 20_000, autoHideMs: 0 });
  assert.notEqual(id3, id1);
  assert.equal(notices.getSnapshot().items.length, 3);

  // Dismiss toast keeps item in drawer history
  notices.pauseToast(id3);
  assert.equal(notices.getSnapshot().toasts.find(n => n.id === id3)?.paused, true);
  notices.dismissToast(id3);
  assert.equal(notices.getSnapshot().toasts.some(n => n.id === id3), false);
  assert.equal(notices.getSnapshot().items.some(n => n.id === id3), true);

  // pushError formats & tracks unread
  notices.pushError({ code: 'PARTIAL_WRITE', message: 'half', retryable: false, details: { bytes_written: 10, total_bytes: 20 } }, t, 'COM6', 30_000);
  assert.ok(notices.getSnapshot().unreadCount > 0);
  notices.markAllRead();
  assert.equal(notices.getSnapshot().unreadCount, 0);
});

test('AI settings silence findings and badges without suppressing device alerts', async () => {
  mockDaemon.reset();
  const pool = createSessionPool();
  const notices = createNoticeStore();
  const layout = createLayoutStore(createMemoryStorage());
  layout.selectPort('COM6');
  let stream;
  const hub = createHubStore({
    sessionPool: pool, noticeStore: notices, layoutStore: layout, healthIntervalMs: 0,
    onStreamBatch: async cb => { stream = cb; return () => {}; },
  });
  const dispose = await hub.init();
  try {
    notices.clearHistory();
    const marker = { kind: 'marker', source: 'mcp:test', meta: { ai_kind: 'finding', label: 'No link', severity: 'error' } };
    const emit = (...events) => stream({ port: 'COM9', epoch: 'test', cursor: 'test:0', lost_bytes: 0, events });
    emit(marker);
    assert.equal(notices.getSnapshot().toasts[0].code, 'AI_FINDING');
    notices.push({ code: 'DEVICE', title: 'Device fault', level: 'error' });
    await hub.saveSettings(prev => ({ ...prev, ai_findings: false }));
    assert.deepEqual(notices.getSnapshot().toasts.map(item => item.code), ['DEVICE']);
    pool.clearUnread('COM9');
    emit(marker, { ...marker, source: 'trigger' });
    assert.equal(pool.get('COM9').unreadErrors, 1);
    assert.equal(notices.getSnapshot().items.find(item => item.code === 'AI_FINDING').count, 1);
    const args = { port: 'COM9', label: 'Link', note: 'Down' };
    await assert.rejects(bridge.ipcCall('report_finding', args), { code: 'PERMISSION_DENIED' });
    await bridge.ipcCall('report_activity', { port: 'COM9', message: 'Checking' });
    await hub.saveSettings(prev => ({ ...prev, ai_activity: false, ai_annotations: false }));
    assert.deepEqual((await bridge.ipcCall('port_status', args)).ai_activities, []);
    await assert.rejects(bridge.ipcCall('annotate_log', args), { code: 'PERMISSION_DENIED' });
    await assert.rejects(bridge.ipcCall('report_activity', args), { code: 'PERMISSION_DENIED' });
    await bridge.ipcCall('report_activity', { port: 'COM9', done: true });
    await bridge.ipcCall('add_marker', args);
  } finally {
    dispose();
    mockDaemon.reset();
  }
});

test('background alerts update badges, coalesce repeats and only pop up for errors', async () => {
  mockDaemon.reset();
  const pool = createSessionPool();
  const notices = createNoticeStore();
  const layout = createLayoutStore(createMemoryStorage());
  layout.selectPort('COM6');
  let trigger;
  const hub = createHubStore({
    sessionPool: pool, noticeStore: notices, layoutStore: layout, healthIntervalMs: 0,
    onTriggerHit: async cb => { trigger = cb; return () => {}; },
  });
  const dispose = await hub.init();
  try {
    notices.clearHistory();
    const hit = { port: 'COM9', rule_id: 'timeout', rule_name: 'Timeout', matched_line: 'timeout' };
    trigger({ ...hit, severity: 'warn' });
    trigger({ ...hit, severity: 'warn' });
    assert.equal(notices.getSnapshot().toasts.length, 0);
    assert.equal(notices.getSnapshot().unreadCount, 1);
    assert.equal(notices.getSnapshot().items[0].count, 2);
    assert.equal(pool.getSnapshot().unreadByPort.COM9.warnings, 2);
    trigger({ ...hit, severity: 'error' });
    const id = notices.getSnapshot().toasts[0].id;
    notices.pauseToast(id);
    trigger({ ...hit, severity: 'error' });
    assert.equal(notices.getSnapshot().toasts[0].paused, true);
    notices.dismissToast(id);
    trigger({ ...hit, severity: 'error' });
    assert.equal(notices.getSnapshot().toasts.length, 0);
    assert.equal(notices.getSnapshot().items[0].count, 3);
  } finally {
    dispose();
  }
});

test('timed mute hides current pop-ups, records new alerts and resumes without replay', ctx => {
  ctx.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const notices = createNoticeStore();
  const hit = { level: 'error', title: 'Timeout', code: 'TRIGGER_timeout' };
  notices.push(hit);
  notices.muteFor(1000);
  assert.equal(notices.getSnapshot().toasts.length, 0);
  notices.clearHistory();
  ctx.mock.timers.tick(999);
  notices.push(hit);
  assert.equal(notices.getSnapshot().unreadCount, 1);
  assert.equal(notices.getSnapshot().toasts.length, 0);
  ctx.mock.timers.tick(1);
  assert.equal(notices.getSnapshot().mutedUntil, 0);
  assert.equal(notices.getSnapshot().toasts.length, 0);
  notices.push(hit);
  assert.equal(notices.getSnapshot().toasts.length, 1);
  notices.muteFor(1000);
  notices.muteFor(0);
  notices.push({ ...hit, title: 'New failure' });
  assert.equal(notices.getSnapshot().toasts.length, 1);
});

test('StrictMode remount ignores stale channels, late health probes and old cleanup', async () => {
  const pending = Promise.withResolvers();
  const callbacks = [];
  let listening = 0;
  const onInventory = async fn => {
    listening++;
    callbacks.push(fn);
    if (callbacks.length === 1) await pending.promise;
    return () => { listening--; };
  };
  const base = { open: [], available: [], mcp_clients: [], version: pkg.version, instance_id: 'live' };
  const hub = createHubStore({
    onInventory, healthIntervalMs: 0,
    ipcCall: async () => base,
    getConfigBundle: async () => ({ settings: bridge.DEFAULT_GLOBAL_SETTINGS, profiles: [], commands: [], logging: bridge.DEFAULT_LOGGING_CONFIG }),
    sessionPool: createSessionPool(), noticeStore: createNoticeStore(),
  });
  const first = hub.init();
  hub.dispose();
  const dispose = await hub.init();
  try {
    assert.equal(hub.getSnapshot().instanceId, 'live');
    pending.resolve();
    (await first)();
    assert.equal(listening, 1);
    callbacks[0]({ ...base, instance_id: 'stale' });
    assert.equal(hub.getSnapshot().instanceId, 'live');
    const probe = hub.refresh();
    callbacks[1]({ ...base, instance_id: 'newer' });
    await probe;
    assert.equal(hub.getSnapshot().instanceId, 'newer');
  } finally {
    dispose();
  }
  assert.equal(listening, 0);
});

test('reconnecting to another service reloads settings and stale operations cannot update the new epoch', async () => {
  const port = 'COM65535';
  const pending = Promise.withResolvers();
  let online = true, instance = 'a';
  const hub = createHubStore({
    healthIntervalMs: 0,
    sessionPool: createSessionPool(), noticeStore: createNoticeStore(),
    ipcCall: async op => {
      if (op === 'suspend_port') return pending.promise;
      if (!online) throw { code: 'SERVICE_STOPPING', message: 'offline', retryable: true };
      return { version: pkg.version, instance_id: instance, available: [], mcp_clients: [],
        open: [{ port, epoch: instance, cursor_end: instance + ':0', connected: true, suspended: false }] };
    },
    getConfigBundle: async () => ({ settings: { ...bridge.DEFAULT_GLOBAL_SETTINGS, font_size: instance === 'a' ? 12 : 17 },
      profiles: [], commands: [], logging: bridge.DEFAULT_LOGGING_CONFIG }),
  });
  const dispose = await hub.init();
  try {
    assert.equal(hub.getSnapshot().settings.font_size, 12);
    hub.adjustTerminalFontSize(-1);
    assert.equal(hub.getSnapshot().terminalFontSize, 11);
    const suspended = hub.suspendPort(port);
    online = false;
    await hub.refresh({ silent: true });
    assert.equal(hub.getSnapshot().openPorts.size, 0);
    instance = 'b';
    online = true;
    await hub.refresh();
    pending.resolve();
    await suspended;
    assert.equal(hub.getSnapshot().settings.font_size, 17);
    assert.equal(hub.getSnapshot().terminalFontSize, 17);
    assert.equal(hub.getSnapshot().openPorts.get(port).suspended, false);
  } finally {
    dispose();
  }
});

test('a background terminal reports overflow even after the gap moves out of its queue', () => {
  const pool = createSessionPool();
  for (let n = 1; n <= 300; n++) {
    pool.ingestBatch({ port: 'COM1', epoch: 'a', cursor: 'a:' + n, events: [{ kind: 'rx' }],
      lost_bytes: n === 1 ? 4 : 0 });
  }
  const batches = pool.drainPendingBatches('COM1');
  assert.equal(batches.length, 256);
  assert.equal(batches[0].overflow_dropped_chunks, 44);
  assert.equal(batches[0].lost_bytes, 4);
});

test('stream counters never double-count snapshots, late TX or an earlier epoch', () => {
  const pool = createSessionPool();
  const port = 'COM65535';
  const snap = { port, epoch: 'a', cursor_end: 'a:3', write_sequence: 1, tx_bytes: 3 };
  pool.syncSnapshot(snap);
  const event = { kind: 'tx_error', meta: { write_sequence: 2, bytes_written: 7 } };
  const batch = { port, epoch: 'a', cursor: 'a:10', lost_bytes: 0, events: [event] };
  pool.ingestBatch(batch);
  pool.ingestBatch(batch);
  pool.syncSnapshot(snap);
  assert.equal(pool.get(port).cursor, 'a:10');
  assert.equal(pool.get(port).txBytes, 10);
  assert.equal(pool.get(port).writeSequence, 2);
  pool.syncSnapshot({ ...snap, epoch: 'b', cursor_end: 'b:0', write_sequence: 0, tx_bytes: 0 });
  assert.equal(pool.get(port).txBytes, 0);
  assert.equal(pool.get(port).cursor, 'b:0');
});

test('a replacement device never inherits scheduled transmissions from the previous session', () => {
  const pool = createSessionPool();
  const port = 'COM1';
  const snap = { port, epoch: 'a', cursor_end: 'a:0', write_sequence: 0, tx_bytes: 0, connected: true };
  pool.syncSnapshot(snap);
  pool.updateSender(port, { repeatEnabled: true, draft: 'test' });
  pool.syncSnapshot(snap);
  assert(pool.get(port).sender.repeatEnabled);
  pool.ingestBatch({ port, epoch: 'b', cursor: 'b:0', events: [{ kind: 'open' }], lost_bytes: 0 });
  assert.equal(pool.get(port).sender.repeatEnabled, false);
  pool.updateSender(port, { repeatEnabled: true });
  pool.syncSnapshot({ ...snap, epoch: 'c', cursor_end: 'c:0' });
  assert.equal(pool.get(port).sender.repeatEnabled, false);
  assert.equal(pool.get(port).sender.draft, 'test');
});

test('exclusive policy without a current GUI lock cannot send or reset', () => {
  const snap = { connected: true, permission_policy: 'exclusive', write_lock: null };
  assert.equal(bridge.canWrite(snap), false);
  assert.equal(bridge.canWrite({ ...snap, write_lock: 'gui' }), true);
  assert.equal(bridge.canWrite({ ...snap, write_lock: 'mcp:codex' }), false);
  assert.equal(bridge.canWrite({ ...snap, permission_policy: 'read_only' }), true);
  assert.equal(bridge.canWrite({ ...snap, write_lock: 'gui', suspended: true }), false);
});

test('abort cancels only the selected execution, then retries a busy writer in the same epoch', async () => {
  mockDaemon.reset();
  const inv = await bridge.ipcCall('list_ports');
  const snap = inv.open.find(p => p.port === 'COM6');
  snap.active_executions = [{ exec_id: 'one' }, { exec_id: 'two' }];
  const calls = [];
  let busy = 2;
  const hub = createHubStore({
    sessionPool: createSessionPool(), noticeStore: createNoticeStore(),
    ipcCall: async (op, args) => {
      calls.push(op);
      assert.equal(args.expected_epoch, snap.epoch);
      if (op === 'cancel_execution') return { cancelled: args.exec_id === 'one' ? 1 : 0 };
      if (busy-- > 0) throw { code: 'PORT_BUSY' };
      return { input_mode: 'locked', write_lock: 'gui' };
    },
  });
  hub.applyInventory(inv);
  assert.equal(await hub.abortExecution('COM6', 'one', { forceTakeover: true }), 1);
  assert.deepEqual(calls, ['lock_port', 'cancel_execution', 'lock_port', 'lock_port']);
  assert.equal(hub.getSnapshot().openPorts.get('COM6').write_lock, 'gui');
  assert.equal(await hub.abortExecution('COM6', 'two'), 0);
  assert.deepEqual(hub.getSnapshot().openPorts.get('COM6').active_executions, [{ exec_id: 'two' }]);
  assert.equal(hub.getSnapshot().portBusy.COM6, undefined);
});

test('a replacement session cannot inherit a pending takeover', async () => {
  mockDaemon.reset();
  const inv = await bridge.ipcCall('list_ports');
  const snap = inv.open.find(p => p.port === 'COM6');
  const calls = [];
  const hub = createHubStore({
    sessionPool: createSessionPool(), noticeStore: createNoticeStore(),
    ipcCall: async op => {
      calls.push(op);
      if (op === 'lock_port') throw { code: 'PORT_BUSY' };
      hub.applyInventory({ ...inv, open: [{ ...snap, epoch: 'replacement', write_lock: null }] });
      return { cancelled: 1 };
    },
  });
  hub.applyInventory(inv);
  await assert.rejects(hub.abortExecution('COM6', 'one', { forceTakeover: true }));
  assert.deepEqual(calls, ['lock_port', 'cancel_execution']);
  assert.equal(hub.getSnapshot().openPorts.get('COM6').write_lock, null);
});

test('v2.3 setPermissionPolicy auto-grants GUI lock on exclusive and releases on exit', async () => {
  mockDaemon.reset();
  const hub = createHubStore({ sessionPool: createSessionPool(), noticeStore: createNoticeStore(), layoutStore: createLayoutStore(createMemoryStorage()), healthIntervalMs: 0 });
  await hub.refresh();
  await hub.setPermissionPolicy('COM6', 'exclusive');
  const excl = hub.getSnapshot().openPorts.get('COM6');
  assert.equal(excl.permission_policy, 'exclusive');
  assert.equal(excl.write_lock, 'gui');
  assert.equal(bridge.canWrite(excl), true);
  await hub.setPermissionPolicy('COM6', 'shared');
  const shared = hub.getSnapshot().openPorts.get('COM6');
  assert.equal(shared.permission_policy, 'shared');
  assert.equal(shared.write_lock, null);
});

test('v2.3 reconnect allows empty HWID when device is present and rejects mismatched HWID', async () => {
  mockDaemon.reset();
  const baseInv = await bridge.ipcCall('list_ports');
  const calls = [];
  const hub = createHubStore({
    sessionPool: createSessionPool(),
    noticeStore: createNoticeStore(),
    layoutStore: createLayoutStore(createMemoryStorage()),
    healthIntervalMs: 0,
    ipcCall: async (op, args) => {
      calls.push({ op, args });
      if (op === 'close_port') return { closed: args.port };
      if (op === 'open_port') {
        return { ...baseInv.open[0], port: args.port, hwid: args.hwid ?? '', epoch: 'ep_com12_2', connected: true, suspended: false, error: null };
      }
      return baseInv;
    },
  });
  hub.applyInventory({
    ...baseInv,
    available: [...baseInv.available, { port: 'COM12', description: 'Generic UART', hwid: '', profile: null }],
    open: [
      ...baseInv.open,
      {
        ...baseInv.open[0],
        port: 'COM12',
        hwid: '',
        epoch: 'ep_com12_1',
        connected: false,
        suspended: false,
        error: { code: 'PORT_DISCONNECTED', message: 'unplugged', retryable: false },
      },
    ],
  });
  const reopened = await hub.connectPort('COM12');
  assert.equal(reopened.connected, true);
  assert.deepEqual(calls.map(c => c.op), ['close_port', 'open_port']);

  // Different HWID must still throw HWID_MISMATCH
  hub.applyInventory({
    ...baseInv,
    available: [{ port: 'COM13', description: 'Other', hwid: 'USB VID:PID=1234:5678 SER=OTHER', profile: null }],
    open: [{ ...baseInv.open[0], port: 'COM13', hwid: 'USB VID:PID=1234:5678 SER=ORIG', epoch: 'ep_com13_1', connected: false, suspended: false }],
  });
  await assert.rejects(hub.connectPort('COM13'), { code: 'HWID_MISMATCH' });
});

test('v2.3 deleteProfile atomically unlinks or deletes linked commands and mock diagnostics RPCs work', async () => {
  mockDaemon.reset();
  const pool = createSessionPool();
  const notices = createNoticeStore();
  const layout = createLayoutStore(createMemoryStorage());
  const hub = createHubStore({ sessionPool: pool, noticeStore: notices, layoutStore: layout, healthIntervalMs: 0 });
  const dispose = await hub.init();
  try {
    const linkedBefore = hub.getSnapshot().commands.filter(c => c.profile_id === 'prof_rk3576').length;
    assert.ok(linkedBefore > 0);
    const del = await hub.deleteProfile('prof_rk3576', 'unlink_to_global');
    assert.equal(del.deleted, 'prof_rk3576');
    assert.equal(del.affected_commands, linkedBefore);
    assert.equal(hub.getSnapshot().profiles.has('prof_rk3576'), false);
    assert.equal(hub.getSnapshot().commands.filter(c => c.profile_id === 'prof_rk3576').length, 0);

    // Offline incident bundle creation + list/read/delete
    const offInc = await bridge.ipcCall('create_incident_bundle', { port: 'COM99', label: 'offline_test', severity: 'warn' });
    assert.equal(offInc.port, 'COM99');
    const incList = await bridge.listIncidents({ port: 'COM99' });
    assert.equal(incList.incidents.length, 1);
    const incRead = await bridge.readIncident(offInc.incident_id);
    assert.equal(incRead.label, 'offline_test');
    await bridge.deleteIncident('COM99', offInc.incident_id);
    assert.equal((await bridge.listIncidents({ port: 'COM99' })).incidents.length, 0);

    // Captures list/read/search/prune
    const caps = await bridge.listCaptures('COM6');
    assert.ok(caps.captures.length >= 2);
    const page = await bridge.readCapture({ port: 'COM6', capture_id: caps.captures[0].capture_id, max_bytes: 128 });
    assert.ok(page.text.length > 0);
    const srch = await bridge.searchCapture({ port: 'COM6', capture_id: caps.captures[0].capture_id, keyword: 'i2c_xfer' });
    assert.ok(srch.total_matches >= 1);
    const pruned = await bridge.pruneCaptures({ port: 'COM6', keep: 1 });
    assert.equal(pruned.removed.length, 1);

    // Boot diff, plot stats, list_commands, run_sequence
    const diff = await bridge.diffBoots({ port: 'COM6', boot_a: 2, boot_b: 3 });
    assert.equal(diff.boot_a, 2);
    assert.equal(diff.boot_b, 3);
    const plot = await bridge.getPlotStats('COM6');
    assert.ok(plot.series.length > 0);
    const cmds = await bridge.listCommands();
    assert.ok(cmds.commands.length > 0);
    const seqRes = await bridge.runSequence({ port: 'COM6', steps: [{ op: 'send', text: 'uname -a', newline: '\r' }] });
    assert.equal(seqRes.completed, true);

    // Layout persistence for splitRatio & plotHeight
    layout.setSplitRatio(35);
    layout.setPlotHeight(280);
    assert.equal(layout.getSnapshot().splitRatio, 35);
    assert.equal(layout.getSnapshot().plotHeight, 280);
    layout.openDiagnostics('COM6', 'diff');
    assert.equal(layout.getSnapshot().diagnosticsOpen, true);
    assert.equal(layout.getSnapshot().diagnosticsTab, 'diff');
    layout.closeDiagnostics();
    assert.equal(layout.getSnapshot().diagnosticsOpen, false);
  } finally {
    dispose();
  }
});

test('v2.3 journal_overflow notice pushes JOURNAL_OVERFLOW warning', async () => {
  mockDaemon.reset();
  const pool = createSessionPool();
  const notices = createNoticeStore();
  const layout = createLayoutStore(createMemoryStorage());
  let emitNotice;
  const hub = createHubStore({
    sessionPool: pool,
    noticeStore: notices,
    layoutStore: layout,
    healthIntervalMs: 0,
    onServiceNotice: async cb => {
      emitNotice = cb;
      return () => {};
    },
  });
  const dispose = await hub.init();
  try {
    assert.ok(emitNotice);
    emitNotice({
      event: 'journal_overflow',
      ts_ms: Date.now(),
      port: 'COM6',
      data: { journal_dropped_events: 17 },
    });
    const entry = notices.getSnapshot().items.find(i => i.code === 'JOURNAL_OVERFLOW');
    assert.ok(entry);
    assert.equal(entry.level, 'warn');
    assert.equal(entry.port, 'COM6');
    assert.ok(entry.detail.includes('17'));
  } finally {
    dispose();
  }
});

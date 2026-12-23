import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  comparePortNames,
  disconnectReason,
  formatBytes,
  offlinePortsWithLogs,
  orderedPorts,
  resolveDeviceProfile,
  searchTarget,
} from './ports.ts';
import { textFor } from './i18n.ts';

test('natural sorting handles both Windows COMn and POSIX serial device paths [F15]', () => {
  const win = ['COM10', 'COM2', 'COM1', 'COM11', 'COM3'].sort(comparePortNames);
  assert.deepEqual(win, ['COM1', 'COM2', 'COM3', 'COM10', 'COM11']);

  const posix = [
    '/dev/ttyUSB10',
    '/dev/ttyUSB2',
    '/dev/ttyUSB0',
    '/dev/ttyACM1',
    '/dev/ttyACM0',
    '/dev/cu.usbserial-1410',
    '/dev/cu.usbserial-210',
  ].sort(comparePortNames);
  assert.deepEqual(posix, [
    '/dev/cu.usbserial-210',
    '/dev/cu.usbserial-1410',
    '/dev/ttyACM0',
    '/dev/ttyACM1',
    '/dev/ttyUSB0',
    '/dev/ttyUSB2',
    '/dev/ttyUSB10',
  ]);
});

test('single pinned ordering survives offline state and supports offline-with-logs toggle [R-02]', () => {
  const pinned = ['COM10', 'COM6'];
  const offlineLogged = ['COM12', 'COM2', 'COM6'];

  assert.deepEqual(orderedPorts([], { pinned }), ['COM10', 'COM6']);
  assert.deepEqual(
    orderedPorts(['COM11', 'COM10', 'COM6', 'COM2', 'COM10'], { pinned }),
    ['COM10', 'COM6', 'COM2', 'COM11'],
  );

  // Offline-with-logs off vs on
  assert.deepEqual(
    orderedPorts(['COM3'], { pinned, offlineWithLogs: offlineLogged, showOfflineWithLogs: false }),
    ['COM10', 'COM6', 'COM3'],
  );
  assert.deepEqual(
    orderedPorts(['COM3'], { pinned, offlineWithLogs: offlineLogged, showOfflineWithLogs: true }),
    ['COM10', 'COM6', 'COM2', 'COM3', 'COM12'],
  );

  assert.deepEqual(
    offlinePortsWithLogs([{ port: 'COM3' }], [{ port: 'COM4' }], ['COM10', 'COM3', 'COM4', 'COM12', 'COM2'], ['COM10']),
    ['COM2', 'COM12'],
  );
});

test('4-level HWID profile resolution matches exact HWID, VID:PID disambiguation, then port_fallback', () => {
  const mkProfile = (id, match, lastSeen = null) => ({
    id,
    alias: id,
    notes: '',
    match: { hwid_exact: null, vid_pid: null, port_fallback: null, ...match },
    last_seen_port: lastSeen,
  });

  const profiles = [
    mkProfile('p_exact', { hwid_exact: 'USB VID:PID=10C4:EA60 SER=BOARD_A', vid_pid: '10C4:EA60' }),
    mkProfile('p_ch340_1', { vid_pid: '1A86:7523', port_fallback: 'COM5' }, 'COM5'),
    mkProfile('p_ch340_2', { vid_pid: '1A86:7523', port_fallback: 'COM8' }, 'COM8'),
    mkProfile('p_unique_vid', { vid_pid: '303A:1001' }),
    mkProfile('p_fallback', { port_fallback: 'COM12' }),
    mkProfile('p_bound_fallback', { vid_pid: '0483:374B', port_fallback: 'COM15' }),
  ];

  // Priority 1: hwid_exact
  assert.equal(resolveDeviceProfile('COM99', 'USB VID:PID=10C4:EA60 SER=BOARD_A', profiles)?.id, 'p_exact');

  // Priority 2: single VID:PID match
  assert.equal(resolveDeviceProfile('COM7', 'USB VID:PID=303A:1001 SER=NONE', profiles)?.id, 'p_unique_vid');

  // Priority 2: multiple same VID:PID disambiguated by last_seen_port / port_fallback
  assert.equal(resolveDeviceProfile('COM8', 'USB VID:PID=1A86:7523', profiles)?.id, 'p_ch340_2');
  assert.equal(resolveDeviceProfile('COM5', 'USB VID:PID=1A86:7523', profiles)?.id, 'p_ch340_1');

  // Priority 3: port_fallback only when hwid_exact and vid_pid are unset
  assert.equal(resolveDeviceProfile('COM12', 'USB VID:PID=9999:0001', profiles)?.id, 'p_fallback');
  assert.equal(resolveDeviceProfile('COM15', 'USB VID:PID=9999:0001', profiles), null);

  const generic = 'USB VID:PID=1A86:7523';
  const duplicate = [mkProfile('a', { hwid_exact: generic, vid_pid: '1A86:7523' }, 'COM2'),
    mkProfile('b', { hwid_exact: generic, vid_pid: '1A86:7523' }, 'COM3')];
  assert.equal(resolveDeviceProfile('COM3', generic, duplicate)?.id, 'b');
  assert.equal(resolveDeviceProfile('COM4', generic, duplicate), null);

  // Priority 4: none
  assert.equal(resolveDeviceProfile('COM99', 'USB VID:PID=FFFF:FFFF', profiles), null);
});

test('searchTarget prioritizes exact case-insensitive match over prefix match', () => {
  const visible = ['COM10', 'COM1', 'COM11', '/dev/ttyUSB0'];
  assert.equal(searchTarget(visible, ' com1 ', 'COM6'), 'COM1');
  assert.equal(searchTarget(visible, '/DEV/TTYUSB0', 'COM1'), '/dev/ttyUSB0');
  assert.equal(searchTarget(visible, '', 'COM11'), 'COM11');
  assert.equal(searchTarget(['COM6'], 'board', 'COM10'), 'COM6');
  assert.equal(searchTarget([], 'missing', 'COM10'), undefined);
});

test('formatBytes uses IEC binary units B / KiB / MiB / GiB [F16]', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(-5), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1.0 KiB');
  assert.equal(formatBytes(1536), '1.5 KiB');
  assert.equal(formatBytes(1024 * 1024), '1.0 MiB');
  assert.equal(formatBytes(2.5 * 1024 * 1024), '2.5 MiB');
  assert.equal(formatBytes(1024 ** 3), '1.00 GiB');
});

test('disconnectReason checks v3 ActiveExecution[] and external blockers while permitting GUI write lock', () => {
  for (const language of ['zh-CN', 'en']) {
    const t = textFor(language);
    assert.match(disconnectReason({ terminal_clients: 1 }, t), /Telnet/);
    assert.match(
      disconnectReason({ active_executions: [{ exec_id: 'e1', owner: 'mcp:codex:1', client_name: 'Codex', command_preview: 'ls', started_at_ms: 0 }] }, t),
      language === 'en' ? /executing/ : /执行/,
    );
    assert.match(disconnectReason({ pending_writes: 1 }, t), language === 'en' ? /writes/ : /写入/);
    assert.match(disconnectReason({ write_in_progress: true }, t), language === 'en' ? /writes/ : /写入/);
    assert.match(disconnectReason({ write_lock: 'mcp:codex:1' }, t), language === 'en' ? /write lock/ : /独占/);
    assert.equal(disconnectReason({ write_lock: 'gui', active_executions: [] }, t), '');
    assert.equal(disconnectReason({ write_lock: null, active_executions: [] }, t), '');
  }
});

test('v2.3 usb_location disambiguates serial-less adapters with identical VID:PID', () => {
  const profiles = [
    {
      id: 'board_left',
      alias: 'Left',
      match: { hwid_exact: null, usb_location: 'Port_#0001.Hub_#0002', vid_pid: '1A86:7523', port_fallback: null },
      last_seen_port: null,
    },
    {
      id: 'board_right',
      alias: 'Right',
      match: { hwid_exact: null, usb_location: 'Port_#0002.Hub_#0002', vid_pid: '1A86:7523', port_fallback: null },
      last_seen_port: null,
    },
  ];
  assert.equal(resolveDeviceProfile('COM20', 'USB VID:PID=1A86:7523', profiles, 'Port_#0001.Hub_#0002')?.id, 'board_left');
  assert.equal(resolveDeviceProfile('COM21', 'USB VID:PID=1A86:7523', profiles, 'Port_#0002.Hub_#0002')?.id, 'board_right');
});

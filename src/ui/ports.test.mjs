import { test } from 'node:test';
import assert from 'node:assert/strict';
import { disconnectReason, orderedPorts, searchTarget } from './ports.ts';
import { textFor } from './i18n.ts';

test('pinned ports survive offline startup, reconnection and independent retention changes', () => {
  const prefs = { top: ['COM10', 'COM6'], pins: ['COM6', 'COM3'] };
  assert.deepEqual(orderedPorts([], prefs), ['COM10', 'COM6', 'COM3']);
  assert.deepEqual(orderedPorts(['COM11', 'COM10', 'COM6', 'COM2', 'COM10'], prefs),
    ['COM10', 'COM6', 'COM2', 'COM3', 'COM11']);
  assert.deepEqual(orderedPorts([], { ...prefs, top: [] }), ['COM3', 'COM6']);
});

test('search selects an exact port on confirmation even when a pinned prefix match comes first', () => {
  const visible = ['COM10', 'COM1', 'COM11'];
  assert.equal(searchTarget(visible, ' com1 ', 'COM6'), 'COM1');
  assert.equal(searchTarget(visible, '', 'COM11'), 'COM11');
  assert.equal(searchTarget(['COM6'], 'board', 'COM10'), 'COM6');
  assert.equal(searchTarget([], 'missing', 'COM10'), undefined);
});

test('disconnect hints follow the backend checks and allow our own write lock', () => {
  for (const language of ['zh-CN', 'en']) {
    const t = textFor(language);
    assert.match(disconnectReason({ terminal_clients: 1 }, t), /Telnet/);
    assert.match(disconnectReason({ active_executions: 1 }, t), language === 'en' ? /command/ : /执行/);
    assert.match(disconnectReason({ pending_writes: 1 }, t), language === 'en' ? /writes/ : /写入/);
    assert.match(disconnectReason({ write_in_progress: true }, t), language === 'en' ? /writes/ : /写入/);
    assert.match(disconnectReason({ write_lock: 'mcp:1' }, t), language === 'en' ? /write lock/ : /独占/);
    assert.equal(disconnectReason({ write_lock: 'gui' }, t), '');
    assert.equal(disconnectReason({ write_lock: null }, t), '');
  }
});

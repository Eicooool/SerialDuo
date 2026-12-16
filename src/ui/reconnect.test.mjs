import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconnectPlan } from './reconnect.ts';

const owner = { epoch: 'abc', hwid: 'board-a' };
const device = { port: 'COM3', hwid: 'board-a' };
const session = { port: 'COM3', cursor_end: 'abc:100', connected: true };
const disconnected = { ...session, connected: false };
const waiting = { ...owner, retryAt: 0 };

test('only a confirmed disconnect of a manually opened session can arm a retry', () => {
  assert.equal(reconnectPlan(owner, session, undefined, true), 'connected');
  assert.equal(reconnectPlan(owner, disconnected, undefined, true), 'retry');
  assert.equal(reconnectPlan(waiting, undefined, device, true), 'retry');
  assert.equal(reconnectPlan(owner, undefined, device, true), 'forget');
  assert.equal(reconnectPlan(owner, disconnected, device, false), 'forget');
  assert.equal(reconnectPlan(waiting, undefined, device, false), 'forget');
});

test('a replacement device or session never inherits the old retry', () => {
  const different = { ...device, hwid: 'board-b' };
  assert.equal(reconnectPlan(owner, disconnected, different, true), 'changed');
  assert.equal(reconnectPlan(waiting, undefined, different, true), 'changed');
  assert.equal(reconnectPlan(waiting, { ...session, cursor_end: 'abcd:0' }, device, true), 'forget');
  assert.equal(reconnectPlan(owner, { ...disconnected, cursor_end: 'def:0' }, device, true), 'forget');
});

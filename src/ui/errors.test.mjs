import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ERROR_CODES, formatError, isKnownErrorCode } from './errors.ts';
import { textFor } from './i18n.ts';

const EXPECTED_26_CODES = [
  'PROTOCOL_INCOMPATIBLE',
  'AUTH_FAILED',
  'GUI_ALREADY_CONNECTED',
  'TOO_MANY_CLIENTS',
  'INVALID_PARAMS',
  'PORT_NOT_OPEN',
  'PORT_ALREADY_OPEN_CONFLICT',
  'PORT_DISCONNECTED',
  'PORT_SUSPENDED',
  'PORT_BUSY',
  'HWID_MISMATCH',
  'EPOCH_MISMATCH',
  'WRITE_LOCKED',
  'PERMISSION_DENIED',
  'APPROVAL_DENIED',
  'APPROVAL_TIMEOUT',
  'WRITE_QUEUE_FULL',
  'PARTIAL_WRITE',
  'DEVICE_IO_ERROR',
  'INVALID_CURSOR',
  'HISTORY_CHANGED',
  'CAPTURE_NOT_FOUND',
  'CAPTURE_QUOTA_EXCEEDED',
  'OPERATION_CANCELLED',
  'SERVICE_STOPPING',
  'SERVICE_OFFLINE',
];

test('all 26 ErrorCodes have distinct, non-empty bilingual zh-CN and en mappings', () => {
  assert.equal(ERROR_CODES.length, 26);
  for (const code of EXPECTED_26_CODES) {
    assert.equal(isKnownErrorCode(code), true, `Missing error code ${code}`);
    const payload = { code, message: `raw technical message for ${code}`, retryable: false };
    const zh = formatError(payload, textFor('zh-CN'));
    const en = formatError(payload, textFor('en'));

    assert.equal(zh.code, code);
    assert.equal(en.code, code);
    assert.ok(zh.title.length > 0, `Empty zh title for ${code}`);
    assert.ok(en.title.length > 0, `Empty en title for ${code}`);
    assert.ok(zh.detail.length > 0, `Empty zh detail for ${code}`);
    assert.ok(en.detail.length > 0, `Empty en detail for ${code}`);
    assert.notEqual(zh.title, en.title, `zh and en titles should differ for ${code}`);
    assert.equal(zh.raw, payload.message);
    assert.equal(en.raw, payload.message);
  }
});

test('details fields interpolate accurately into user-facing bilingual copy', () => {
  const tZh = textFor('zh-CN');
  const tEn = textFor('en');

  const partial = formatError(
    {
      code: 'PARTIAL_WRITE',
      message: 'write interrupted',
      retryable: false,
      details: { bytes_written: 128, total_bytes: 512 },
    },
    tEn,
  );
  assert.match(partial.detail, /128/);
  assert.match(partial.detail, /512/);
  assert.equal(partial.retryable, false);

  const locked = formatError(
    {
      code: 'WRITE_LOCKED',
      message: 'locked by codex',
      retryable: true,
      details: { holder_name: 'Codex', port: 'COM6' },
    },
    tZh,
  );
  assert.match(locked.detail, /Codex/);
  assert.equal(locked.retryable, true);

  const noGui = formatError(
    {
      code: 'APPROVAL_DENIED',
      message: 'fail-closed',
      retryable: false,
      details: { reason: 'no_gui' },
    },
    tEn,
  );
  assert.match(noGui.detail, /fail-closed/i);

  const busy = formatError(
    {
      code: 'PORT_BUSY',
      message: 'busy',
      retryable: true,
      details: { blockers: ['telnet', 'execute'] },
    },
    tZh,
  );
  assert.match(busy.detail, /telnet, execute/);
});

test('formatError handles raw strings, JSON-encoded ErrorPayloads, bracketed codes, and offline transport errors', () => {
  const tEn = textFor('en');

  const offline = formatError(new Error('connect ECONNREFUSED 127.0.0.1:54321'), tEn);
  assert.equal(offline.code, 'SERVICE_OFFLINE');
  assert.equal(offline.retryable, true);

  const bracketed = formatError('[PORT_SUSPENDED] COM4 is flashing', tEn);
  assert.equal(bracketed.code, 'PORT_SUSPENDED');
  assert.equal(bracketed.raw, 'COM4 is flashing');

  const jsonWrapped = formatError(
    JSON.stringify({ error: { code: 'HWID_MISMATCH', message: 'changed', retryable: false, details: { expected_hwid: 'A', actual_hwid: 'B' } } }),
    tEn,
  );
  assert.equal(jsonWrapped.code, 'HWID_MISMATCH');
  assert.match(jsonWrapped.detail, /expected A/);
});

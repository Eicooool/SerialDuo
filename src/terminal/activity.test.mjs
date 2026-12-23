import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityLabel, selectAiActivity } from './activity.ts';
import { textFor } from '../ui/i18n.ts';

const owner = 'mcp:codex:1';
const execution = {
  exec_id: 'a', owner, client_name: 'Codex', op: 'execute', started_at_ms: 100,
  command_preview: 'getprop', purpose: '查看版本', expected_result: '版本号', expect_summary: '#',
};
const report = { owner, client_name: 'Codex', message: '正在检查版本', expires_at_ms: 200 };

test('neither an idle MCP client, a write lock nor a CLI execution implies AI activity', () => {
  assert.deepEqual(selectAiActivity(undefined, 100).clients, []);
  const snapshot = {
    clients: [{ id: owner, role: 'mcp', name: 'Codex' }], write_lock: owner,
    active_executions: [{ ...execution, owner: 'cli:codex:2' }],
  };
  assert.deepEqual(selectAiActivity(snapshot, 100), { clients: [], nextExpiry: undefined });
});

test('group by owner, preserve parallel requests and keep client reports distinct from command intent', () => {
  const wait = { ...execution, exec_id: 'b', op: 'wait_for', command_preview: '', started_at_ms: 120 };
  const snapshot = {
    active_executions: [execution, wait],
    ai_activities: [{ ...report, owner: 'mcp:codex:2', message: '分析日志' }, report],
  };
  const { clients } = selectAiActivity(snapshot, 150);
  assert.deepEqual(clients, [
    { owner, name: 'Codex', executions: [wait, execution], message: report.message },
    { owner: 'mcp:codex:2', name: 'Codex', executions: [], message: '分析日志' },
  ]);
  assert.deepEqual(snapshot.active_executions, [execution, wait]);
});

test('expire each report at its deadline, including on a quiet port, without ending active requests', () => {
  const snapshot = {
    active_executions: [execution],
    ai_activities: [report, { ...report, owner: 'mcp:other:2', expires_at_ms: 300 }],
  };
  assert.equal(selectAiActivity(snapshot, 199).nextExpiry, 200);
  const atDeadline = selectAiActivity(snapshot, 200);
  assert.equal(atDeadline.clients[0].message, undefined);
  assert.equal(atDeadline.nextExpiry, 300);
  assert.deepEqual(selectAiActivity(snapshot, 300), {
    clients: [{ owner, name: 'Codex', executions: [execution] }], nextExpiry: undefined,
  });
  assert.deepEqual(selectAiActivity({ ...snapshot, active_executions: [] }, 300).clients, []);
});

test('execute can be awaiting approval, and a missing op does not establish that a command was sent', () => {
  const zh = textFor('zh-CN');
  const en = textFor('en');
  assert.equal(activityLabel(execution, zh), '执行请求');
  assert.equal(activityLabel(execution, en), 'Command request');
  assert.equal(activityLabel({ ...execution, op: 'wait_for' }, zh), '等待输出');
  assert.equal(activityLabel({ ...execution, op: 'wait_for' }, en), 'Waiting for output');
  assert.equal(activityLabel({ ...execution, op: 'run_sequence' }, zh), '执行序列');
  assert.equal(activityLabel({ ...execution, op: 'run_sequence' }, en), 'Sequence request');
  assert.equal(activityLabel({ ...execution, op: undefined }, en), 'Operation request');
});

test('observed reads stay distinct from reported status and never imply a command', () => {
  const read = { owner, client_name: 'Codex', op: 'read_output' };
  const { clients } = selectAiActivity({
    active_executions: [], ai_activities: [report],
    ai_reads: [read, read, { ...read, op: 'search_history' }, { ...read, owner: 'gui' }],
  }, 100);
  assert.equal(clients.length, 1);
  assert.deepEqual([...clients[0].reads], ['read_output', 'search_history']);
  assert.deepEqual(clients[0].executions, []);
  assert.equal(clients[0].message, report.message);
});

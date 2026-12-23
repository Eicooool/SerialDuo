import type { ActiveExecution, PortSnapshot } from '../bridge';
import type { Text } from '../ui/i18n';

export interface ClientActivity {
  owner: string;
  name: string;
  executions: ActiveExecution[];
  reads?: Set<'read_output' | 'search_history'>;
  message?: string;
}

/** Reports describe a client, not a particular execution. A connection alone says nothing. */
export function selectAiActivity(snapshot: PortSnapshot | undefined, now: number) {
  const clients = new Map<string, ClientActivity>();
  let nextExpiry: number | undefined;

  function client(owner: string, name: string): ClientActivity {
    let entry = clients.get(owner);
    if (!entry) {
      entry = { owner, name: name || owner, executions: [] };
      clients.set(owner, entry);
    }
    return entry;
  }

  const executions = snapshot?.active_executions.filter(ex => ex.owner.startsWith('mcp:')) ?? [];
  // The service returns a map's values. Keep the most recent request first across refreshes.
  executions.sort((a, b) => b.started_at_ms - a.started_at_ms || a.exec_id.localeCompare(b.exec_id));
  for (const ex of executions) client(ex.owner, ex.client_name).executions.push(ex);
  for (const read of snapshot?.ai_reads ?? []) {
    if (!read.owner.startsWith('mcp:')) continue;
    const entry = client(read.owner, read.client_name);
    (entry.reads ??= new Set()).add(read.op);
  }
  for (const report of snapshot?.ai_activities ?? []) {
    if (!report.owner.startsWith('mcp:') || !(report.expires_at_ms > now) || !report.message.trim()) continue;
    client(report.owner, report.client_name).message = report.message.trim();
    nextExpiry = Math.min(nextExpiry ?? report.expires_at_ms, report.expires_at_ms);
  }
  return { clients: [...clients.values()], nextExpiry };
}

export function activityLabel(ex: ActiveExecution, t: Text) {
  // execute enters the snapshot before the write is approved or sent.
  if (ex.op === 'execute') return t('执行请求', 'Command request');
  if (ex.op === 'wait_for') return t('等待输出', 'Waiting for output');
  if (ex.op === 'run_sequence') return t('执行序列', 'Sequence request');
  return t('操作请求', 'Operation request');
}

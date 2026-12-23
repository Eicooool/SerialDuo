import { useEffect, useId, useReducer, useState } from 'react';
import { ChevronDown, Square } from 'lucide-react';
import type { PortSnapshot } from '../bridge';
import { hubStore, runHubAction, useHubStore } from '../store/hubStore';
import { useText } from '../ui/i18n';
import { activityLabel, selectAiActivity, type ClientActivity } from './activity';
import './AiActivity.css';

function ClientStatus({ client }: { client: ClientActivity }) {
  const t = useText();
  const showIntent = useHubStore(s => s.settings.ai_command_intent);
  return (
    <>
      {client.executions.map(ex => (
        <span key={ex.exec_id} className="term-ai-operation">
          {activityLabel(ex, t)}
          {ex.op !== 'wait_for' && ex.command_preview && <> <code><bdi>{ex.command_preview}</bdi></code></>}
          {ex.expect_summary && <> · {t('匹配条件：', 'Match: ')}<code><bdi>{ex.expect_summary}</bdi></code></>}
          {showIntent && (ex.purpose || ex.expected_result) && (
            <>
              {' · '}{t('客户端自述', 'Client supplied')}
              {ex.purpose && <> · {t('目的：', 'Purpose: ')}<bdi>{ex.purpose}</bdi></>}
              {ex.expected_result && <> · {t('预期结果：', 'Expected result: ')}<bdi>{ex.expected_result}</bdi></>}
            </>
          )}
        </span>
      ))}
      {client.reads?.has('read_output') && <span className="term-ai-operation">{t('正在读取串口输出', 'Reading serial output')}</span>}
      {client.reads?.has('search_history') && <span className="term-ai-operation">{t('正在检索历史日志', 'Searching history')}</span>}
      {client.message && (
        <span className="term-ai-message">{t('客户端报告：', 'Client report: ')}<bdi>{client.message}</bdi></span>
      )}
    </>
  );
}

export function useAiActivity(snapshot: PortSnapshot | undefined) {
  const [tick, refresh] = useReducer(value => value + 1, 0);
  const { clients, nextExpiry } = selectAiActivity(snapshot, Date.now());

  // Expire reports even on a quiet port without polling the service.
  useEffect(() => {
    if (nextExpiry == null) return;
    const timer = window.setTimeout(refresh, Math.max(0, nextExpiry - Date.now()));
    return () => window.clearTimeout(timer);
  }, [nextExpiry, tick]);

  return clients;
}

export function AiActivity({ snapshot, clients, busy }: {
  snapshot: PortSnapshot;
  clients: ClientActivity[];
  busy: boolean;
}) {
  const t = useText();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const client = clients[0];
  const open = Boolean(client && expanded);
  const executions = snapshot.active_executions;
  const activeExec = client?.executions[0] ?? executions[0];
  const headerClient = open && (!activeExec || activeExec.owner === client.owner) ? client : undefined;
  const name = activeExec ? activeExec.client_name || activeExec.owner : client.name;
  const status = activeExec
    ? activityLabel(activeExec, t)
    : client.message || (client.reads?.has('read_output') ? t('正在读取输出', 'Reading output') : t('正在检索历史', 'Searching history'));
  const text = `${name} · ${status}`;
  const total = clients.reduce((sum, c) => sum + Math.max(1, c.executions.length), 0);
  const forceTakeover = executions.length === 1 && activeExec?.owner !== 'gui';
  const abortLabel = forceTakeover
    ? t(`中止 ${text} 并接管写锁`, `Abort ${text} and take over`)
    : t(`中止 ${text}`, `Abort ${text}`);

  const summary = (
    <>
      <span className="sd-activity-dot" aria-hidden="true" />
      <span className="sd-activity-text" role="status">
        <strong><bdi>{headerClient?.name ?? name}</bdi></strong>
        {!headerClient && <> <bdi>{status}</bdi></>}
      </span>
    </>
  );

  return (
    <div className="sd-activity-capsule" data-expanded={open || undefined}>
      <div className="sd-activity-head" title={text}>
        {client ? (
          <button
            type="button"
            className="sd-activity-toggle"
            aria-expanded={open}
            aria-controls={detailsId}
            onClick={() => setExpanded(open => !open)}
          >
            {summary}
            {total > 1 && <span>+{total - 1}</span>}
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        ) : summary}
        {activeExec && (
          <button
            type="button"
            className="sd-activity-stop hub-abort-btn"
            disabled={busy}
            aria-label={abortLabel}
            title={abortLabel}
            onClick={() => runHubAction(hubStore.abortExecution(snapshot.port, activeExec.exec_id, { forceTakeover }))}
          >
            <Square size={10} fill="currentColor" aria-hidden="true" />
          </button>
        )}
      </div>
      {client && (
        <ul className="term-ai-activity" id={detailsId} hidden={!open}>
          {clients.map(c => (
            <li key={c.owner}>
              {c !== headerClient && <strong><bdi>{c.name}</bdi></strong>}
              <ClientStatus client={c} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

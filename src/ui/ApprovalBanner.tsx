import { useEffect, useImperativeHandle, useState, type Ref } from 'react';
import { AlertTriangle, Check, Clock, ShieldAlert, X } from 'lucide-react';
import type { ApprovalDecision, ApprovalRequest } from '../bridge';
import { hubStore, useHubStore } from '../store/hubStore';
import { useText } from './i18n';

export type ApprovalShortcut = (action: 'approve_allow' | 'approve_deny') => void;

export interface ApprovalBannerProps {
  ref?: Ref<ApprovalShortcut>;
  /** Optional preferred port to surface first when multiple approvals are queued. */
  activePort?: string;
}

const OP_LABELS: Record<ApprovalRequest['op'], [string, string]> = {
  send: ['发送文本', 'send text'],
  send_bytes: ['发送字节', 'send bytes'],
  execute: ['执行命令', 'execute'],
  control_lines: ['控制 DTR/RTS 线', 'control DTR/RTS'],
  send_break: ['发送 Break', 'send break'],
  reconfigure_port: ['重配串口参数', 'reconfigure port'],
  suspend_port: ['暂放 COM 口', 'suspend port'],
  run_sequence: ['执行自动化序列', 'run sequence'],
};

/**
 * Non-modal AI/external write approval banner [Ch 8.4 / 8.5].
 * CRITICAL: Never steals keyboard focus when appearing or updating!
 */
export function ApprovalBanner({ activePort, ref }: ApprovalBannerProps) {
  const t = useText();
  const pendingApprovals = useHubStore(s => s.pendingApprovals);
  const showIntent = useHubStore(s => s.settings.ai_command_intent);
  const [now, setNow] = useState(() => Date.now());
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  const hasPending = pendingApprovals.length > 0;

  useEffect(() => {
    if (!hasPending) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [hasPending]);

  // Prioritize active port if multiple approvals are pending; otherwise earliest deadline.
  const current =
    (activePort ? pendingApprovals.find(a => a.port === activePort) : undefined) ??
    pendingApprovals[0];

  // Bind shortcuts to the committed banner, even when the queue changes during a render.
  useImperativeHandle(ref, () => action => {
    if (current) void decide(action === 'approve_allow' ? 'allow_once' : 'deny');
  });

  if (!current) return null;

  const remainingSec = Math.max(0, Math.ceil((current.expires_at_ms - now) / 1000));
  const opPair = OP_LABELS[current.op] ?? [current.op, current.op];
  const purpose = current.purpose?.trim();
  const expected = current.expected_result?.trim();
  const disabled = resolvingId === current.approval_id || remainingSec === 0;

  async function decide(decision: ApprovalDecision['decision']) {
    if (disabled || current.expires_at_ms <= Date.now()) return;
    if (!hubStore.getSnapshot().pendingApprovals.some(a => a.approval_id === current.approval_id)) return;
    setResolvingId(current.approval_id);
    try {
      await hubStore.resolveApproval({
        approval_id: current.approval_id,
        decision,
        ...(decision === 'allow_session' ? { grant_minutes: 10 } : {}),
      });
    } catch {
      // hubStore pushes formatted error notice
    } finally {
      setResolvingId(prev => (prev === current.approval_id ? null : prev));
    }
  }

  return (
    <div
      className="approval-banner"
      role="region"
      aria-label={t('AI 写入审批请求', 'AI write approval request')}
      aria-live="assertive"
      data-danger={Boolean(current.matched_danger_rule) || undefined}
    >
      <div className="approval-main">
        <div className="approval-headline">
          <span className="approval-pill">
            <ShieldAlert size={14} aria-hidden="true" />
            {t('写入审批', 'Approval')}
          </span>
          <span className="approval-port">{current.port}</span>
          {pendingApprovals.length > 1 && (
            <span className="approval-queue" title={t('待处理审批队列数', 'Pending approval queue')}>
              1 / {pendingApprovals.length}
            </span>
          )}
          <span className="approval-who">
            <strong>{current.client_name}</strong>{' '}
            {t(`请求${opPair[0]}：`, `requests to ${opPair[1]}:`)}
          </span>
          <code className="approval-cmd" title={current.summary}>
            {current.summary}
          </code>
          <span className="approval-bytes">{current.byte_len} B</span>
          {current.matched_danger_rule && (
            <span
              className="approval-danger-tag"
              title={t(`命中高危规则：${current.matched_danger_rule}`, `Matched danger rule: ${current.matched_danger_rule}`)}
            >
              <AlertTriangle size={12} aria-hidden="true" />
              {t('高危规则命中', 'Danger rule')}
            </span>
          )}
        </div>

        {showIntent && (purpose || expected) && (
          <div className="approval-intent" key={current.approval_id}>
            <strong>{t('客户端自述', 'Client supplied')}</strong>
            <div>
              {purpose && <span>{t('目的：', 'Purpose: ')}<bdi>{purpose}</bdi></span>}
              {expected && <span>{t('预期结果：', 'Expected result: ')}<bdi>{expected}</bdi></span>}
            </div>
          </div>
        )}

        {current.profile_notes && (
          <div className="approval-notes">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>
              {t('设备安全提示：', 'Device note: ')}
              {current.profile_notes}
            </span>
          </div>
        )}
      </div>

      <div key={current.approval_id} className="approval-actions">
        <span
          className="approval-countdown"
          data-urgent={remainingSec <= 5 || undefined}
          aria-label={t(`剩余 ${remainingSec} 秒`, `${remainingSec} seconds remaining`)}
        >
          <Clock size={13} aria-hidden="true" />
          {remainingSec}s
        </span>
        <button
          type="button"
          className="approval-btn allow"
          disabled={disabled}
          onClick={() => void decide('allow_once')}
        >
          <Check size={14} aria-hidden="true" />
          {t('允许一次 (Alt+Y)', 'Allow once (Alt+Y)')}
        </button>
        <button
          type="button"
          className="approval-btn session"
          disabled={disabled}
          onClick={() => void decide('allow_session')}
        >
          {t('放行 10 分钟', 'Allow 10m')}
        </button>
        <button
          type="button"
          className="approval-btn deny"
          disabled={disabled}
          onClick={() => void decide('deny')}
        >
          <X size={14} aria-hidden="true" />
          {t('拒绝 (Alt+N)', 'Deny (Alt+N)')}
        </button>
      </div>
    </div>
  );
}

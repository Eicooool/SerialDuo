import { useEffect, useState } from 'react';
import {
  Copy,
  Eye,
  LockKeyhole,
  LockKeyholeOpen,
  ShieldAlert,
  ShieldCheck,
  Unplug,
  Users,
  Zap,
} from 'lucide-react';
import {
  copyText,
  type ClientInfo,
  type PermissionPolicy,
  type PortSnapshot,
} from '../bridge';
import { hubStore, runHubAction } from '../store/hubStore';
import { noticeStore } from '../store/noticeStore';
import { Popup } from './Popup';
import { useText } from './i18n';

export interface PermissionPopoverProps {
  anchor: HTMLElement;
  snapshot: PortSnapshot;
  mcpClients: ClientInfo[];
  busy?: boolean;
  onClose: () => void;
}

const ROLE_ORDER: Record<ClientInfo['role'], number> = {
  gui: 0,
  mcp: 1,
  cli: 2,
  telnet: 3,
  raw_tcp: 4,
};

export function PermissionPopover({
  anchor,
  snapshot,
  mcpClients,
  busy,
  onClose,
}: PermissionPopoverProps) {
  const t = useText();
  const [confirmDisconnectId, setConfirmDisconnectId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const hasLockExpiry = Boolean(snapshot.write_lock && snapshot.write_lock_expires_at_ms);

  useEffect(() => {
    if (!hasLockExpiry) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasLockExpiry]);

  const policies: Array<{
    id: PermissionPolicy;
    icon: typeof Eye;
    label: string;
    desc: string;
  }> = [
    {
      id: 'read_only',
      icon: Eye,
      label: t('只读观测', 'Read-only'),
      desc: t('外部会话仅可读，拒绝一切写入', 'External clients can only read'),
    },
    {
      id: 'approve_write',
      icon: ShieldCheck,
      label: t('写入审批', 'Approve write'),
      desc: t('每次外部写入均弹顶部审批横幅', 'Every external write requires approval'),
    },
    {
      id: 'shared',
      icon: Users,
      label: t('共享写入', 'Shared'),
      desc: t('默认共享，命中高危规则自动审批', 'Shared writes; danger rules require approval'),
    },
    {
      id: 'exclusive',
      icon: LockKeyhole,
      label: t('独占写入', 'Exclusive'),
      desc: t('仅写锁持有者可写入，其他端只读', 'Only lock holder can write'),
    },
  ];

  // Merge port-local clients with global MCP clients (deduplicated by client id)
  const mergedMap = new Map<string, ClientInfo>();
  for (const c of snapshot.clients) {
    mergedMap.set(c.id, c);
  }
  for (const m of mcpClients) {
    if (!mergedMap.has(m.id)) mergedMap.set(m.id, m);
  }
  if (!mergedMap.has('gui')) {
    mergedMap.set('gui', { id: 'gui', role: 'gui', name: 'SerialDuo Desktop' });
  }
  const clients = [...mergedMap.values()].sort(
    (a, b) => (ROLE_ORDER[a.role] ?? 9) - (ROLE_ORDER[b.role] ?? 9),
  );

  function formatClientLabel(client: ClientInfo): string {
    if (client.role === 'gui') return t('本窗口 (GUI)', 'This window (GUI)');
    if (client.role === 'mcp') {
      return `MCP · ${client.name}${client.version ? ` v${client.version}` : ''}`;
    }
    if (client.role === 'telnet') return `Telnet · ${client.address || client.name}`;
    if (client.role === 'raw_tcp') return `Raw TCP · ${client.address || client.name}`;
    return `CLI · ${client.name}`;
  }

  async function copyEndpoint(kind: string, address: string) {
    try {
      await copyText(address);
      noticeStore.push({
        level: 'success',
        port: snapshot.port,
        title: t(`已复制 ${snapshot.port} 的 ${kind} 地址`, `Copied ${kind} endpoint for ${snapshot.port}`),
        detail: address,
      });
    } catch (err) {
      noticeStore.pushError(err, t, snapshot.port);
    }
  }

  const lockHolderName =
    snapshot.write_lock === 'gui'
      ? t('本窗口 (GUI)', 'This window (GUI)')
      : snapshot.write_lock_name || snapshot.write_lock || '';

  const remainingLockSec =
    snapshot.write_lock_expires_at_ms != null
      ? Math.max(0, Math.ceil((snapshot.write_lock_expires_at_ms - now) / 1000))
      : null;

  return (
    <Popup
      anchor={anchor}
      width={384}
      role="dialog"
      className="perm-popover"
      ariaLabel={t('权限策略与客户端管理', 'Permissions & Connected Clients')}
      onClose={onClose}
    >
      <div className="pop-section">
        <div className="pop-title">
          <span>{t('写入权限策略', 'Write Permission Policy')}</span>
          <small>{snapshot.port}</small>
        </div>
        <div className="policy-grid" role="radiogroup" aria-label={t('4 档权限策略', '4-tier permission policy')}>
          {policies.map(item => {
            const Icon = item.icon;
            const active = snapshot.permission_policy === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={active}
                className="policy-card"
                data-policy={item.id}
                disabled={busy}
                title={item.desc}
                onClick={() => runHubAction(hubStore.setPermissionPolicy(snapshot.port, item.id))}
              >
                <Icon size={15} aria-hidden="true" />
                <strong>{item.label}</strong>
              </button>
            );
          })}
        </div>
        <p className="pop-hint">
          {policies.find(p => p.id === snapshot.permission_policy)?.desc}
        </p>
      </div>

      <hr />

      <div className="pop-section">
        <div className="pop-title">
          <span>{t('写锁与原子接管', 'Write Lock & Atomic Takeover')}</span>
          {snapshot.write_lock ? (
            <span className="pop-badge locked">
              <LockKeyhole size={12} aria-hidden="true" />
              {lockHolderName}
              {remainingLockSec !== null && ` · ${remainingLockSec}s`}
            </span>
          ) : (
            <span className="pop-badge">{t('未锁定', 'Unlocked')}</span>
          )}
        </div>
        <div className="pop-action-row">
          {snapshot.write_lock !== 'gui' && (
            <button
              type="button"
              className="pop-btn accent"
              disabled={busy}
              onClick={() =>
                runHubAction(hubStore.lockPort(snapshot.port, { force_takeover: true }))
              }
            >
              <Zap size={14} aria-hidden="true" />
              {snapshot.write_lock
                ? t('强制接管写锁', 'Take Over Write Lock')
                : t('本窗口独占写入', 'Take Exclusive Control')}
            </button>
          )}
          {snapshot.write_lock && (
            <button
              type="button"
              className="pop-btn"
              disabled={busy}
              onClick={() => runHubAction(hubStore.unlockPort(snapshot.port))}
            >
              <LockKeyholeOpen size={14} aria-hidden="true" />
              {t('撤销写锁', 'Revoke Lock')}
            </button>
          )}
        </div>
      </div>

      <hr />

      <div className="pop-section">
        <div className="pop-title">
          <span>{t('本地接入端点', 'Local Endpoints')}</span>
        </div>
        <div className="endpoint-list">
          <div className="endpoint-row">
            <span className="endpoint-kind">Telnet</span>
            <code className="endpoint-addr">
              {snapshot.telnet ?? t('未开启', 'Disabled')}
            </code>
            {snapshot.telnet && (
              <button
                type="button"
                className="pop-mini-btn"
                aria-label={t('复制 Telnet 地址', 'Copy Telnet address')}
                onClick={() => void copyEndpoint('Telnet', snapshot.telnet!)}
              >
                <Copy size={13} aria-hidden="true" />
                {t('复制', 'Copy')}
              </button>
            )}
          </div>
          <div className="endpoint-row">
            <span className="endpoint-kind">Raw TCP</span>
            <code className="endpoint-addr">
              {snapshot.raw_tcp ?? t('未开启', 'Disabled')}
            </code>
            {snapshot.raw_tcp && (
              <button
                type="button"
                className="pop-mini-btn"
                aria-label={t('复制 Raw TCP 地址', 'Copy Raw TCP address')}
                onClick={() => void copyEndpoint('Raw TCP', snapshot.raw_tcp!)}
              >
                <Copy size={13} aria-hidden="true" />
                {t('复制', 'Copy')}
              </button>
            )}
          </div>
        </div>
      </div>

      <hr />

      <div className="pop-section">
        <div className="pop-title">
          <span>{t('在线客户端', 'Connected Clients')}</span>
          <small>{clients.length}</small>
        </div>
        <div className="client-list">
          {clients.map(client => {
            const isLockHolder = snapshot.write_lock === client.id;
            const canDisconnect = client.role === 'telnet' || client.role === 'raw_tcp';
            const confirming = confirmDisconnectId === client.id;
            const label = formatClientLabel(client);
            return (
              <div key={client.id} className="client-row">
                <div className="client-info">
                  <span className="client-name" title={label}>
                    {label}
                  </span>
                  {isLockHolder && (
                    <span className="client-lock-pill">
                      <ShieldAlert size={11} aria-hidden="true" />
                      {t('写锁', 'Lock')}
                    </span>
                  )}
                </div>
                <div className="client-ops">
                  {isLockHolder && (
                    <button
                      type="button"
                      className="pop-mini-btn"
                      disabled={busy}
                      onClick={() => runHubAction(hubStore.unlockPort(snapshot.port))}
                    >
                      {t('撤锁', 'Unlock')}
                    </button>
                  )}
                  {canDisconnect &&
                    (confirming ? (
                      <>
                        <button
                          type="button"
                          className="pop-mini-btn danger"
                          disabled={busy}
                          onClick={() => {
                            setConfirmDisconnectId(null);
                            runHubAction(hubStore.disconnectClient(snapshot.port, client.id));
                          }}
                        >
                          {t('确认断开', 'Confirm')}
                        </button>
                        <button
                          type="button"
                          className="pop-mini-btn"
                          onClick={() => setConfirmDisconnectId(null)}
                        >
                          {t('取消', 'Cancel')}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="pop-mini-btn danger"
                        disabled={busy}
                        aria-label={t(`断开 ${label}`, `Disconnect ${label}`)}
                        onClick={() => setConfirmDisconnectId(client.id)}
                      >
                        <Unplug size={12} aria-hidden="true" />
                        {t('断开', 'Disconnect')}
                      </button>
                    ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </Popup>
  );
}

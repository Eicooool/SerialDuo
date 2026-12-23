import { useState } from 'react';
import { AlertTriangle, Plug, Power, ShieldAlert, Unplug } from 'lucide-react';
import type { PortSnapshot } from '../../bridge';
import { Dialog } from '../Popup';
import { useText } from '../i18n';

export function DisconnectDialog({
  port,
  snapshot,
  blockedReason,
  busy,
  closeTab,
  onOpenPermissions,
  onConfirm,
  onClose,
}: {
  port: string;
  snapshot: PortSnapshot;
  blockedReason: string;
  busy: boolean;
  closeTab: boolean;
  onOpenPermissions?: () => void;
  onConfirm: (force: boolean, skipConfirmation: boolean) => void;
  onClose: () => void;
}) {
  const t = useText();
  const [forceChecked, setForceChecked] = useState(false);
  const [skipConfirmation, setSkipConfirmation] = useState(false);
  return (
    <Dialog title={t(`断开 ${port}`, `Disconnect ${port}`)} onClose={onClose}>
      <section className="disconnect-body" aria-live="polite">
        {blockedReason ? (
          <>
            <div className="dialog-warn-box">
              <AlertTriangle size={18} aria-hidden="true" />
              <div>
                <strong>{t(`${port} 当前存在活跃占用`, `${port} has active blockers`)}</strong>
                <p>{blockedReason}</p>
              </div>
            </div>
            <label className="force-confirm-check">
              <input
                type="checkbox"
                checked={forceChecked}
                onChange={e => setForceChecked(e.currentTarget.checked)}
              />
              <span>
                {t(
                  '确认强制断开（将立即中断外部客户端连接与在途执行）',
                  'Confirm force disconnect (aborts active executions and drops attached clients)',
                )}
              </span>
            </label>
          </>
        ) : !snapshot.connected && !snapshot.suspended ? (
          <p>
            {t(
              `${port} 物理连接已中断。关闭会话将释放该端口条目，历史日志保留在磁盘中。`,
              `${port} is physically disconnected. Closing releases the session while keeping logs on disk.`,
            )}
          </p>
        ) : (
          <p>
            {t(
              `确定停止 ${port} 的串口采集并关闭其本地 Telnet / Raw TCP 入口吗？`,
              `Stop capturing ${port} and close its local Telnet / Raw TCP endpoints?`,
            )}
          </p>
        )}
        {closeTab && !blockedReason && (
          <label className="force-confirm-check">
            <input
              type="checkbox"
              checked={skipConfirmation}
              onChange={e => setSkipConfirmation(e.currentTarget.checked)}
            />
            <span>{t('关闭串口标签页时不再提示', "Don't ask again when closing port tabs")}</span>
          </label>
        )}
      </section>
      <footer>
        <button type="button" onClick={onClose}>
          {t('取消', 'Cancel')}
        </button>
        {blockedReason && snapshot.connected && onOpenPermissions && (
          <button type="button" onClick={onOpenPermissions}>
            {t('权限与客户端', 'Permissions')}
          </button>
        )}
        <button
          type="button"
          className="danger"
          disabled={busy || (Boolean(blockedReason) && !forceChecked)}
          onClick={() => onConfirm(Boolean(blockedReason) && forceChecked, !blockedReason && skipConfirmation)}
        >
          <Unplug size={15} aria-hidden="true" />
          {blockedReason ? t('强制断开', 'Force Disconnect') : t('断开连接', 'Disconnect')}
        </button>
      </footer>
    </Dialog>
  );
}

export function StopServiceDialog({
  openPortNames,
  busy,
  onConfirm,
  onClose,
}: {
  openPortNames: string[];
  busy: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const t = useText();
  return (
    <Dialog title={t('停止后台服务', 'Stop Background Service')} onClose={onClose}>
      <section>
        <p>
          {t(
            `当前仍有 ${openPortNames.length} 个打开的串口会话（${openPortNames.join(', ')}）。强制停止后台将关闭这些串口及外部客户端连接，桌面窗口将保持打开并进入离线态。`,
            `${openPortNames.length} port session(s) are currently open (${openPortNames.join(', ')}). Force-stopping the daemon closes those ports while keeping this window open offline.`,
          )}
        </p>
      </section>
      <footer>
        <button type="button" onClick={onClose}>
          {t('取消', 'Cancel')}
        </button>
        <button type="button" className="danger" disabled={busy} onClick={onConfirm}>
          <Power size={15} aria-hidden="true" />
          {t('停止后台（保留窗口）', 'Stop Service (Keep Window)')}
        </button>
      </footer>
    </Dialog>
  );
}

export function LegacyServiceDialog({
  legacyPorts,
  version,
  busy,
  onAction,
  onClose,
}: {
  legacyPorts: string | null;
  version: string;
  busy: boolean;
  onAction: () => void;
  onClose: () => void;
}) {
  const t = useText();
  return (
    <Dialog title={t('检测到旧版 SerialDuo 后台', 'Legacy SerialDuo Service Detected')} onClose={onClose}>
      <section>
        <div className="dialog-warn-box">
          <ShieldAlert size={18} aria-hidden="true" />
          <div>
            <strong>{t('协议版本不兼容 (v1 → v2)', 'Protocol mismatch (v1 → v2)')}</strong>
            <p>
              {legacyPorts === null
                ? t('无法确认旧后台占用情况。请在旧版中关闭串口并停止后台。', 'Could not check the old service. Close its ports and stop it in the old app.')
                : legacyPorts
                  ? t(`旧后台正在使用 ${legacyPorts}。请先在旧版中关闭这些串口，再刷新。`, `Close ${legacyPorts} in the old app, then refresh.`)
                  : t('旧后台没有打开的串口，可以停止并启动新版。', 'No ports are open. You can stop the old service and start the new one.')}
            </p>
          </div>
        </div>
      </section>
      <footer>
        <button type="button" onClick={onClose}>
          {t('稍后处理', 'Later')}
        </button>
        <button type="button" className="accent" disabled={busy} onClick={onAction}>
          <Plug size={15} aria-hidden="true" />
          {legacyPorts === ''
            ? t(`停止旧后台并启动 v${version}`, `Stop Legacy & Start v${version}`)
            : t('刷新', 'Refresh')}
        </button>
      </footer>
    </Dialog>
  );
}

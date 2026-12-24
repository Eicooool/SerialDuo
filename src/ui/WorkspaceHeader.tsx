import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  Eye,
  LockKeyhole,
  Minus,
  PanelRight,
  Plug,
  Play,
  Radio,
  Settings,
  ShieldCheck,
  SplitSquareHorizontal,
  SplitSquareVertical,
  Square,
  Copy,
  Unplug,
  Users,
  X,
} from 'lucide-react';
import {
  hasTauriRuntime,
  canWrite,
  type ClientInfo,
  type Device,
  type DeviceProfile,
  type PermissionPolicy,
  type PortConfig,
  type PortSnapshot,
} from '../bridge';
import { hubStore, runHubAction, useHubSelector } from '../store/hubStore';
import type { SplitDirection } from '../store/layoutStore';
import { Parameters } from './Parameters';
import { PermissionPopover } from './PermissionPopover';
import { useText } from './i18n';
import { portAlias } from './ports';

export interface WorkspaceHeaderTab {
  port: string;
  label: string;
  state: 'connected' | 'suspended' | 'disconnected' | 'idle' | 'offline';
}

export interface WorkspaceHeaderProps {
  layoutControls: ReactNode;
  portPicker: ReactNode;
  port: string;
  tabs?: WorkspaceHeaderTab[];
  device?: Device;
  snapshot?: PortSnapshot;
  profile?: DeviceProfile | null;
  config: PortConfig;
  mcpClients: ClientInfo[];
  portBusy: Record<string, string | undefined>;
  serviceOnline: boolean;
  splitOpen: boolean;
  splitDirection: SplitDirection;
  broadcast: boolean;
  canBroadcast: boolean;
  inspectorOpen: boolean;
  onSelectTab?: (port: string) => void;
  onCloseTab: (port: string) => void;
  onDraftChange: (port: string, cfg: PortConfig) => void;
  onConnect: (port: string) => void;
  onRequestDisconnect: (port: string) => void;
  onResume: (port: string) => void;
  onToggleSplit: () => void;
  onToggleSplitDirection: () => void;
  onToggleBroadcast: () => void;
  onToggleInspector: () => void;
  onOpenSettings: () => void;
  onEditProfile: (port: string) => void;
  permissionOpenSignal?: number;
}

export function WindowControls() {
  const t = useText();
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    if (!hasTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void import('@tauri-apps/api/window').then(async ({ getCurrentWindow }) => {
      const win = getCurrentWindow();
      const sync = async () => {
        try {
          const val = await win.isMaximized();
          if (active) setMaximized(val);
        } catch {
          // Ignore in restricted window capability contexts.
        }
      };
      await sync();
      if (!active) return;
      try {
        const off = await win.onResized(() => void sync());
        if (active) unlisten = off;
        else off();
      } catch {
        // Ignore resize listener errors.
      }
    }).catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  async function winAction(kind: 'minimize' | 'toggleMaximize' | 'close') {
    if (!hasTauriRuntime()) return;
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();
      if (kind === 'minimize') await win.minimize();
      else if (kind === 'toggleMaximize') await win.toggleMaximize();
      else await win.close();
    } catch {
      // Ignore in test/restricted environments
    }
  }

  if (!hasTauriRuntime()) return null;
  return (
    <div className="sd-win-controls">
      <button
        type="button"
        className="sd-win-btn"
        aria-label={t('最小化', 'Minimize')}
        onClick={() => void winAction('minimize')}
      >
        <Minus size={13} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="sd-win-btn"
        aria-label={maximized ? t('还原窗口', 'Restore') : t('最大化', 'Maximize')}
        onClick={() => void winAction('toggleMaximize')}
      >
        {maximized ? <Copy size={11} aria-hidden="true" /> : <Square size={11} aria-hidden="true" />}
      </button>
      <button
        type="button"
        className="sd-win-btn is-close"
        aria-label={t('关闭窗口', 'Close window')}
        onClick={() => void winAction('close')}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}

export function WorkspaceHeader({
  layoutControls,
  portPicker,
  port,
  tabs = [],
  device,
  snapshot,
  profile,
  config,
  mcpClients,
  portBusy,
  serviceOnline,
  splitOpen,
  splitDirection,
  broadcast,
  canBroadcast,
  inspectorOpen,
  onSelectTab,
  onCloseTab,
  onDraftChange,
  onConnect,
  onRequestDisconnect,
  onResume,
  onToggleSplit,
  onToggleSplitDirection,
  onToggleBroadcast,
  onToggleInspector,
  onOpenSettings,
  permissionOpenSignal = 0,
}: WorkspaceHeaderProps) {
  const t = useText();
  const [permAnchor, setPermAnchor] = useState<HTMLElement | null>(null);
  const permBtnRef = useRef<HTMLButtonElement>(null);

  const approvalId = useHubSelector(s => s.pendingApprovals[0]?.approval_id);

  useEffect(() => {
    setPermAnchor(null);
  }, [port, approvalId]);

  useEffect(() => {
    if (permissionOpenSignal > 0 && permBtnRef.current) {
      setPermAnchor(permBtnRef.current);
    }
  }, [permissionOpenSignal]);

  const tabsRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const tabs = tabsRef.current;
    if (!tabs) return;
    const reveal = () => tabs.querySelector('.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(tabs);
    return () => observer.disconnect();
  }, [port, tabs.length]);

  const isBusy = !serviceOnline || Boolean(portBusy[port]);
  const isConnected = Boolean(snapshot?.connected && !snapshot.suspended);
  const isSuspended = Boolean(snapshot?.suspended);
  const isDisconnected = Boolean(snapshot && !snapshot.connected && !snapshot.suspended);
  const canEditDraft = Boolean(device && !snapshot && serviceOnline && !isBusy);

  const policyMeta: Record<PermissionPolicy, { icon: typeof Eye; label: string }> = {
    read_only: { icon: Eye, label: t('只读', 'Read-only') },
    approve_write: { icon: ShieldCheck, label: t('审批', 'Approve') },
    shared: { icon: Users, label: t('共享', 'Shared') },
    exclusive: { icon: LockKeyhole, label: t('独占', 'Exclusive') },
  };
  const policy = snapshot?.permission_policy ?? 'shared';
  const PolicyIcon = policyMeta[policy].icon;

  const mcpIdSet = new Set<string>();
  if (snapshot) {
    for (const c of snapshot.clients) {
      if (c.role === 'mcp') mcpIdSet.add(c.id);
    }
  }
  for (const m of mcpClients) {
    if (m.role === 'mcp') mcpIdSet.add(m.id);
  }
  const mcpCount = mcpIdSet.size;
  const telnetCount = snapshot?.clients.filter(c => c.role === 'telnet').length ?? 0;
  const rawCount = snapshot?.clients.filter(c => c.role === 'raw_tcp').length ?? 0;
  const terminalCounts = [
    (telnetCount || !rawCount) && `Telnet ${telnetCount}`,
    rawCount && `Raw TCP ${rawCount}`,
  ].filter(Boolean).join(' · ');
  const externalClientsCount = mcpCount + telnetCount + rawCount;
  const clientCountsLabel = [
    mcpCount > 0 && `MCP ${mcpCount}`,
    (telnetCount + rawCount) > 0 && `T ${telnetCount + rawCount}`,
  ].filter(Boolean).join(' · ');

  const displayTabs: WorkspaceHeaderTab[] = tabs.length > 0
    ? tabs
    : port
      ? [{
          port,
          label: portAlias(port, profile, device, snapshot) || port,
          state: isConnected ? 'connected' : isSuspended ? 'suspended' : isDisconnected ? 'disconnected' : device ? 'idle' : 'offline',
        }]
      : [];

  return (
    <header className="hub-header sd-topbar" data-tauri-drag-region>
      <div className="sd-topbar-left">
        <div ref={tabsRef} className="sd-tabs" role="tablist" aria-label={t('已打开串口标签', 'Open serial port tabs')}>
          {displayTabs.map(tab => {
            const active = tab.port === port;
            return (
              <div key={tab.port} className={`sd-tab${active ? ' is-active' : ''}`}>
                <button
                  type="button"
                  role="tab"
                  className="sd-tab-select"
                  aria-selected={active}
                  title={`${tab.label}${tab.label !== tab.port ? ` · ${tab.port}` : ''}`}
                  onClick={() => onSelectTab?.(tab.port)}
                >
                  <span className="sd-tab-dot" data-state={tab.state} aria-hidden="true" />
                  {tab.label !== tab.port && <span className="sd-tab-alias">{tab.label} · </span>}
                  <span className="sd-tab-port">{tab.port}</span>
                </button>
                <button
                  type="button"
                  className="sd-tab-close"
                  disabled={Boolean(portBusy[tab.port])}
                  aria-label={t(`关闭 ${tab.port} 标签页`, `Close ${tab.port} tab`)}
                  title={t('关闭标签页', 'Close tab')}
                  onClick={() => onCloseTab(tab.port)}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>
        {portPicker}
      </div>

      <div className="sd-topbar-drag" data-tauri-drag-region />

      <div className="sd-topbar-right">
        {port && isSuspended ? (
          <div className="hub-connect-group" style={{ display: 'inline-flex', gap: 4 }}>
            <button
              type="button"
              className="hub-connect resume"
              disabled={isBusy}
              onClick={() => onResume(port)}
            >
              <Play size={13} aria-hidden="true" />
              {t('恢复连接', 'Resume')}
            </button>
            <button
              type="button"
              className="hub-connect-close"
              disabled={isBusy}
              aria-label={t('关闭串口会话', 'Close port session')}
              onClick={() => onRequestDisconnect(port)}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        ) : port && isDisconnected ? (
          <div className="hub-connect-group" style={{ display: 'inline-flex', gap: 4 }}>
            {device && (
              <button
                type="button"
                className="hub-connect"
                disabled={isBusy || !serviceOnline}
                onClick={() => onConnect(port)}
              >
                <Plug size={13} aria-hidden="true" />
                {t('重新连接', 'Reconnect')}
              </button>
            )}
            <button
              type="button"
              className="hub-connect disconnect"
              disabled={isBusy}
              onClick={() => onRequestDisconnect(port)}
            >
              <Unplug size={13} aria-hidden="true" />
              {t('关闭会话', 'Close')}
            </button>
          </div>
        ) : port && !snapshot ? (
          <button
            type="button"
            className="hub-connect"
            disabled={isBusy || !device || !serviceOnline}
            onClick={() => onConnect(port)}
          >
            <Plug size={13} aria-hidden="true" />
            {t('连接串口', 'Connect')}
          </button>
        ) : null}
        {port && (
          <Parameters
            key={`${port}:${snapshot?.epoch ?? 'draft'}:${approvalId ?? ''}`}
            config={config}
            compactBaudOnly
            disabled={!canEditDraft}
            busy={isBusy}
            onChange={next => onDraftChange(port, next)}
            onReconfigure={isConnected && canWrite(snapshot)
              ? patch => runHubAction('dtr' in patch || 'rts' in patch
                ? hubStore.controlLines(port, patch)
                : hubStore.reconfigurePort(port, patch))
              : undefined}
          />
        )}

        {snapshot && (
          <button
            ref={permBtnRef}
            type="button"
            className="perm-capsule"
            data-policy={policy}
            data-locked={Boolean(snapshot.write_lock) || undefined}
            aria-haspopup="dialog"
            aria-expanded={Boolean(permAnchor)}
            aria-label={t(
              `写入权限：${policyMeta[policy].label}，MCP ${mcpCount}，${terminalCounts}`,
              `Permission policy: ${policyMeta[policy].label}, MCP ${mcpCount}, ${terminalCounts}`,
            )}
            title={`${policyMeta[policy].label} · MCP ${mcpCount} · ${terminalCounts}`}
            onClick={e => setPermAnchor(permAnchor ? null : e.currentTarget)}
          >
            <PolicyIcon size={13} aria-hidden="true" />
            <span>{policyMeta[policy].label}</span>
            {externalClientsCount > 0 && (
              <span className="perm-client-counts" style={{ borderLeft: 0, marginLeft: 0, paddingLeft: 0 }}>
                {`· ${clientCountsLabel}`}
              </span>
            )}
          </button>
        )}

        {splitOpen && (
          <>
            <button
              type="button"
              className="sd-icon-btn"
              title={
                splitDirection === 'horizontal'
                  ? t('切换为上下分屏', 'Switch to vertical split')
                  : t('切换为左右分屏', 'Switch to horizontal split')
              }
              aria-label={t('切换分屏方向', 'Toggle split orientation')}
              onClick={onToggleSplitDirection}
            >
              {splitDirection === 'horizontal' ? (
                <SplitSquareVertical size={15} aria-hidden="true" />
              ) : (
                <SplitSquareHorizontal size={15} aria-hidden="true" />
              )}
            </button>
            {canBroadcast && (
              <button
                type="button"
                className="hub-broadcast-btn"
                aria-pressed={broadcast}
                aria-label={t('双口广播', 'Broadcast')}
                title={t('将发送栏和命令库的指令同时发往两个串口', 'Broadcast commands to both ports')}
                onClick={onToggleBroadcast}
              >
                <Radio size={15} aria-hidden="true" />
              </button>
            )}
          </>
        )}

        <button
          type="button"
          className="hub-split-btn"
          aria-pressed={splitOpen}
          aria-label={t('双口分屏 (Ctrl+\\)', 'Split view (Ctrl+\\)')}
          title={t('双口分屏 (Ctrl+\\)', 'Split view (Ctrl+\\)')}
          onClick={onToggleSplit}
        >
          <SplitSquareHorizontal size={15} aria-hidden="true" />
        </button>

        {layoutControls}
        <button
          type="button"
          className="sd-icon-btn sd-inspector-toggle"
          aria-pressed={inspectorOpen}
          aria-label={t('切换右侧检视器', 'Toggle right inspector')}
          title={t('切换右侧检视器（协作 / 硬件 / 诊断 / 序列）', 'Toggle right inspector')}
          onClick={onToggleInspector}
        >
          <PanelRight size={15} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="sd-icon-btn sd-settings-btn"
          aria-label={t('全局设置 (Ctrl+,)', 'Settings (Ctrl+,)')}
          title={t('全局设置 (Ctrl+,)', 'Settings (Ctrl+,)')}
          onClick={onOpenSettings}
        >
          <Settings size={15} aria-hidden="true" />
        </button>

        <WindowControls />
      </div>

      {permAnchor && snapshot && (
        <PermissionPopover
          anchor={permAnchor}
          snapshot={snapshot}
          mcpClients={mcpClients}
          busy={isBusy}
          onClose={() => setPermAnchor(null)}
        />
      )}
    </header>
  );
}

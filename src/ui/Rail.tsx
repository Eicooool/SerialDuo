import { useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type RefObject } from 'react';
import {
  Archive,
  Bell,
  BellOff,
  Copy,
  Download,
  Ellipsis,
  Folder,
  FolderSearch,
  History,
  PanelLeft,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plug,
  Power,
  RefreshCw,
  RotateCw,
  Search,
  Settings,
  ShieldAlert,
  Sliders,
  Unplug,
  X,
} from 'lucide-react';
import {
  copyText,
  isMockMode,
  type Device,
  type DeviceProfile,
  type PortSnapshot,
} from '../bridge';
import { hubStore, runHubAction, useHubSelector, useHubStore } from '../store/hubStore';
import { layoutStore, useLayoutStore } from '../store/layoutStore';
import { noticeStore, useNoticeStore } from '../store/noticeStore';
import { sessionPool, useSessionPoolSnapshot } from '../store/sessionPool';
import { Logo, MenuItem, Popup } from './Popup';
import { ResizeHandle } from './SplitView';
import { useText } from './i18n';
import { resolveDeviceProfile, searchTarget } from './ports';
import { appShortcutPrefix } from './shortcuts';
import { RAIL_WIDTH, clampRailWidth } from './split';

export type PortVisualState = 'connected' | 'suspended' | 'disconnected' | 'idle' | 'offline';

export function RailToggle({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const t = useText();
  const online = useHubStore(s => s.serviceOnline);
  const openPorts = useHubStore(s => s.openPorts);
  const { unreadByPort } = useSessionPoolSnapshot();
  const { unreadCount, mutedUntil } = useNoticeStore();
  const label = collapsed ? t('展开串口侧栏', 'Expand sidebar') : t('收起串口侧栏', 'Collapse sidebar');
  const alerts: string[] = [];
  if (collapsed) {
    for (const [port, snap] of openPorts) {
      if (!snap.connected && !snap.suspended) alerts.push(t(`${port} 已断开`, `${port} disconnected`));
      if (snap.journal_error || snap.journal_dropped_events) alerts.push(t(`${port} 日志异常`, `${port} log error`));
    }
    for (const [port, { errors, warnings }] of Object.entries(unreadByPort)) {
      alerts.push(t(`${port} 有 ${errors + warnings} 条未读异常`, `${port} has ${errors + warnings} unread alerts`));
    }
  }
  const status = [
    online ? t('后台在线', 'Service online') : t('后台离线', 'Service offline'),
    ...alerts,
    t(`${unreadCount} 条未读通知`, `${unreadCount} unread notifications`),
    mutedUntil ? t('免打扰中', 'Notifications muted') : '',
  ].filter(Boolean).join('\n');

  return (
    <button
      type="button"
      className="icon-button hub-rail-toggle"
      aria-controls={collapsed ? undefined : 'port-sidebar'}
      aria-expanded={!collapsed}
      aria-label={label}
      aria-description={collapsed ? status : undefined}
      title={collapsed ? `${label}\n${status}` : label}
      onClick={onToggle}
    >
      <PanelLeft size={15} aria-hidden="true" />
      {collapsed && (!online || alerts.length > 0 || unreadCount > 0) && (
        <span
          className="rail-indicator"
          data-state={!online ? 'offline' : alerts.length ? 'alert' : 'unread'}
          aria-hidden="true"
        >
          {!online ? '!' : null}
        </span>
      )}
    </button>
  );
}

export interface RailProps {
  picker?: { anchor: HTMLButtonElement; onClose: () => void };
  orderedPorts: string[];
  pinnedSet: ReadonlySet<string>;
  offlineCount: number;
  activePort: string;
  splitPanes: [string, string?];
  query: string;
  searchRef: RefObject<HTMLInputElement | null>;
  onQueryChange: (next: string) => void;
  onSelectPort: (port: string) => void;
  onOpenPort: (port: string) => void;
  onConnectPort: (port: string) => void;
  onRequestDisconnect: (port: string) => void;
  onResumePort: (port: string) => void;
  onEditProfile: (port: string) => void;
  onTogglePin: (port: string) => void;
  onSearchHistory: (port: string) => void;
  onOpenExport: (port: string) => void;
  onRefresh: () => void;
  onOpenSettings: () => void;
  onRequestStopService: () => void;
  onOpenLegacyDialog?: () => void;
}

export function Rail({
  picker,
  orderedPorts,
  pinnedSet,
  offlineCount,
  activePort,
  splitPanes,
  query,
  searchRef,
  onQueryChange,
  onSelectPort,
  onOpenPort,
  onConnectPort,
  onRequestDisconnect,
  onResumePort,
  onEditProfile,
  onTogglePin,
  onSearchHistory,
  onOpenExport,
  onRefresh,
  onOpenSettings,
  onRequestStopService,
  onOpenLegacyDialog,
}: RailProps) {
  const t = useText();
  const hub = useHubSelector(s => ({
    devices: s.devices,
    openPorts: s.openPorts,
    profiles: s.profiles,
    portBusy: s.portBusy,
    serviceOnline: s.serviceOnline,
    serviceBusy: s.serviceBusy,
    serviceError: s.serviceError,
    legacyServiceDetected: s.legacyServiceDetected,
    shortcut_scheme: s.settings.shortcut_scheme,
    ai_activity: s.settings.ai_activity,
  }));
  const layout = useLayoutStore();
  const [dragWidth, setDragWidth] = useState<number>();
  const width = dragWidth ?? layout.railWidth;
  const noticeState = useNoticeStore();
  const BellIcon = noticeState.mutedUntil ? BellOff : Bell;
  const poolSnap = useSessionPoolSnapshot();
  const shortcut = useSyncExternalStore(
    listener => sessionPool.subscribePort(activePort, listener),
    () => appShortcutPrefix(activePort ? sessionPool.get(activePort).view : undefined, hub.shortcut_scheme),
  );
  const refreshKey = shortcut === 'Ctrl+' ? 'F5' : undefined;
  const refreshLabel = t('刷新串口', 'Refresh ports') + (refreshKey ? ` (${refreshKey})` : '');
  const settingsLabel = `${t('全局设置', 'Settings')} (${shortcut},)`;

  const listRef = useRef<HTMLDivElement>(null);
  const confirming = useRef<string | undefined>(undefined);
  const [contextMenu, setContextMenu] = useState<{ port: string; x: number; y: number } | null>(null);
  const [serviceAnchor, setServiceAnchor] = useState<HTMLButtonElement | null>(null);

  const mock = isMockMode();
  const devicesMap = new Map<string, Device>(hub.devices.map(d => [d.port, d]));

  function getProfile(port: string): DeviceProfile | null {
    const dev = devicesMap.get(port);
    return resolveDeviceProfile(port, dev?.hwid, hub.profiles.values(), dev?.usb_location);
  }

  function getAlias(port: string): string {
    return (
      getProfile(port)?.alias ||
      hub.openPorts.get(port)?.profile_alias ||
      devicesMap.get(port)?.profile?.alias ||
      ''
    );
  }

  function getState(port: string): PortVisualState {
    const snap = hub.openPorts.get(port);
    if (snap?.suspended) return 'suspended';
    if (snap?.connected) return 'connected';
    if (snap) return 'disconnected';
    if (devicesMap.has(port)) return 'idle';
    return 'offline';
  }

  const stateLabels: Record<PortVisualState, string> = {
    connected: t('在线', 'Online'),
    suspended: t('挂起中', 'Suspended'),
    disconnected: t('已断开', 'Dropped'),
    idle: t('未连接', 'Idle'),
    offline: t('离线', 'Offline'),
  };

  const needle = query.trim().toLowerCase();
  const visible = orderedPorts.filter(port => {
    if (!needle) return true;
    const dev = devicesMap.get(port);
    const alias = getAlias(port);
    return [port, alias, dev?.description, dev?.hwid].join(' ').toLowerCase().includes(needle);
  });

  const candidate = searchTarget(visible, query, activePort);
  const isSplit = splitPanes.length > 1 && splitPanes[1] !== undefined;

  function openPort(port: string) {
    picker?.onClose();
    onOpenPort(port);
  }

  function clearFilter() {
    onQueryChange('');
    searchRef.current?.focus();
  }

  function openPortMenu(port: string, e: MouseEvent<HTMLButtonElement>) {
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    const rect = e.currentTarget.getBoundingClientRect();
    setContextMenu({
      port,
      x: e.clientX || rect.right - 8,
      y: e.clientY || rect.top + 19,
    });
  }

  function navigateList(e: KeyboardEvent<HTMLDivElement>) {
    if (!(e.target instanceof HTMLButtonElement)) return;
    const portValue = e.target.value;
    if (!picker && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) {
      const rect = e.target.getBoundingClientRect();
      e.preventDefault();
      setContextMenu({ port: portValue, x: rect.right - 8, y: rect.top + 19 });
      return;
    }
    if (e.key === 'Escape' && query) {
      e.preventDefault();
      clearFilter();
      return;
    }
    const index = visible.indexOf(portValue);
    const positions: Record<string, number> = {
      ArrowDown: index + 1,
      ArrowUp: index - 1,
      Home: 0,
      End: visible.length - 1,
      PageDown: index + 7,
      PageUp: index - 7,
    };
    if (!(e.key in positions)) return;
    e.preventDefault();
    const next = Math.max(0, Math.min(positions[e.key], visible.length - 1));
    if (!picker && !query && visible[next]) onSelectPort(visible[next]);
    listRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')[next]?.focus();
  }

  function renderPortMenu(port: string, x: number, y: number) {
    const snap: PortSnapshot | undefined = hub.openPorts.get(port);
    const dev = devicesMap.get(port);
    const busy = Boolean(hub.portBusy[port]);
    const isPinned = pinnedSet.has(port);
    const telnet = snap?.connected ? snap.telnet : null;

    function run(cb: () => void) {
      return () => {
        setContextMenu(null);
        cb();
      };
    }

    return (
      <Popup x={x} y={y} width={224} onClose={() => setContextMenu(null)}>
        {snap?.suspended ? (
          <MenuItem icon={Play} disabled={busy} onClick={run(() => onResumePort(port))}>
            {t('恢复串口连接', 'Resume port')}
          </MenuItem>
        ) : snap ? (
          <MenuItem icon={Unplug} disabled={busy} onClick={run(() => onRequestDisconnect(port))}>
            {t('断开连接', 'Disconnect')}
          </MenuItem>
        ) : (
          <MenuItem
            icon={Plug}
            disabled={busy || !dev || !hub.serviceOnline}
            onClick={run(() => onConnectPort(port))}
          >
            {t('连接串口', 'Connect')}
          </MenuItem>
        )}
        <MenuItem icon={Pencil} shortcut={sessionPool.peek(activePort)?.view.directInput ? undefined : 'F2'} onClick={run(() => onEditProfile(port))}>
          {t('重命名 / 设备画像', 'Rename / Edit Profile')}
        </MenuItem>
        <MenuItem icon={isPinned ? PinOff : Pin} onClick={run(() => onTogglePin(port))}>
          {isPinned ? t('取消固定收藏', 'Unpin') : t('固定收藏', 'Pin to top')}
        </MenuItem>
        <hr />
        <MenuItem
          icon={Copy}
          disabled={!telnet}
          onClick={run(() => {
            if (!telnet) return;
            void copyText(telnet).then(() =>
              noticeStore.push({
                level: 'success',
                port,
                title: t(`已复制 ${port} 的 Telnet 地址`, `Copied Telnet address for ${port}`),
                detail: telnet,
              }),
            );
          })}
        >
          {t('复制 Telnet 地址', 'Copy Telnet address')}
        </MenuItem>
        <MenuItem icon={History} disabled={!hub.serviceOnline} onClick={run(() => onSearchHistory(port))}>
          {t('搜索历史时间线', 'Search history')}
        </MenuItem>
        <MenuItem icon={FolderSearch} disabled={!hub.serviceOnline} onClick={run(() => layoutStore.openDiagnostics(port, 'incidents'))}>
          {t('故障现场与采集...', 'Incidents & Captures...')}
        </MenuItem>
        <MenuItem icon={Download} disabled={!hub.serviceOnline} onClick={run(() => onOpenExport(port))}>
          {t('导出日志...', 'Export log...')}
        </MenuItem>
      </Popup>
    );
  }

  function handleServiceStatusClick() {
    if (hub.legacyServiceDetected && onOpenLegacyDialog) {
      onOpenLegacyDialog();
      return;
    }
    layoutStore.setNoticeDrawerOpen(true);
  }

  const serviceStatusText = hub.legacyServiceDetected
    ? t('检测到旧版后台', 'Legacy daemon')
    : hub.serviceOnline
      ? t('后台在线', 'Online')
      : hub.serviceBusy
        ? t('正在连接', 'Connecting')
        : t('后台离线', 'Offline');

  const ports = (
    <>
      <label className="search-box">
        <Search size={16} aria-hidden="true" />
        <input
          ref={searchRef}
          placeholder={t('搜索串口', 'Find port')}
          title={`${t('搜索串口', 'Find port')} (${shortcut}K)`}
          aria-label={t('搜索串口', 'Find port')}
          value={query}
          onChange={e => onQueryChange(e.currentTarget.value)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') {
              e.stopPropagation();
              clearFilter();
            }
            if (candidate && (e.key === 'Enter' || e.key === 'ArrowDown')) {
              e.preventDefault();
              if (e.key === 'Enter') openPort(candidate);
              listRef.current
                ?.querySelectorAll<HTMLButtonElement>('[role="option"]')
                [visible.indexOf(candidate)]?.focus();
            }
          }}
        />
        {query && (
          <button
            type="button"
            className="icon-button"
            aria-label={t('清除筛选', 'Clear filter')}
            onClick={clearFilter}
          >
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </label>

      <div className="hub-count">
        <span className="hub-count-title">{t('本机串口', 'Ports')}</span>
        <span className="hub-count-num">{orderedPorts.length}</span>
        <div className="hub-count-actions">
          <button
            type="button"
            className="icon-button"
            aria-pressed={layout.showOfflineWithLogs}
            aria-label={t('显示有日志的离线口', 'Show offline ports with logs')}
            title={
              layout.showOfflineWithLogs
                ? t('隐藏有日志的离线串口', 'Hide offline ports with logs')
                : t(
                    `显示有日志的离线串口${offlineCount > 0 ? ` (${offlineCount})` : ''}`,
                    `Show offline ports with logs${offlineCount > 0 ? ` (${offlineCount})` : ''}`,
                  )
            }
            onClick={() => layoutStore.toggleShowOfflineWithLogs()}
          >
            <Archive size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label={refreshLabel}
            title={refreshLabel}
            disabled={hub.serviceBusy}
            onClick={onRefresh}
          >
            <RefreshCw size={16} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div
        className="hub-list"
        role="listbox"
        aria-label={t('串口列表', 'Serial port list')}
        ref={listRef}
        onKeyDown={navigateList}
      >
        {visible.map(name => {
          const snap = hub.openPorts.get(name);
          const dev = devicesMap.get(name);
          const alias = getAlias(name);
          const isPinned = pinnedSet.has(name);
          const visualState = getState(name);
          const aiActive = hub.ai_activity && Boolean(snap && snap.active_executions.length > 0);
          const unread = poolSnap.unreadByPort[name];
          const unreadAlerts = unread ? unread.errors + unread.warnings : 0;
          const paneTag = isSplit
            ? splitPanes[0] === name
              ? '1'
              : splitPanes[1] === name
                ? '2'
                : null
            : null;
          const isSelected = activePort === name;

          return (
            <button
              key={name}
              type="button"
              value={name}
              role="option"
              aria-selected={isSelected}
              tabIndex={name === candidate ? 0 : -1}
              data-long={name.length > 6 || undefined}
              data-menu={contextMenu?.port === name || undefined}
              data-pane-visible={paneTag ? 'true' : undefined}
              title={[name, alias, stateLabels[visualState], dev?.description, dev?.hwid].filter(Boolean).join(' · ')}
              onClick={() => openPort(name)}
              onContextMenu={picker ? undefined : e => openPortMenu(name, e)}
            >
              <span className="port-item-icon" data-state={visualState}>
                <i aria-hidden="true" />
              </span>
              <div className="port-item-main">
                <div className="port-item-top">
                  <b>
                    <span>{name}</span>
                    {isPinned && <Pin size={12} aria-hidden="true" className="port-pin-icon" />}
                  </b>
                  <div className="port-item-badges">
                    {paneTag && (
                      <span className="port-pane-tag" title={t(`分屏面板 #${paneTag}`, `Split pane #${paneTag}`)}>
                        #{paneTag}
                      </span>
                    )}
                    {aiActive && (
                      <span
                        className="port-ai-badge"
                        title={t('AI 助手正在此串口执行命令', 'AI agent executing on this port')}
                      >
                        AI
                      </span>
                    )}
                    {unreadAlerts > 0 && (
                      <span
                        className="port-unread-badge"
                        data-warning={!unread?.errors || undefined}
                        aria-label={t(`${unreadAlerts} 条未读异常`, `${unreadAlerts} unread alerts`)}
                        title={t(`${unreadAlerts} 条未读异常`, `${unreadAlerts} unread alerts`)}
                      >
                        {unreadAlerts > 99 ? '99+' : unreadAlerts}
                      </span>
                    )}
                    <span className="port-state-text" data-state={visualState}>
                      {stateLabels[visualState]}
                    </span>
                  </div>
                </div>
                {alias && <small className="port-item-alias">{alias}</small>}
              </div>
            </button>
          );
        })}
        {visible.length === 0 && (
          <p className="hub-list-empty">
            {query ? t('没有匹配的串口', 'No matching ports') : t('未发现可用串口', 'No serial ports found')}
          </p>
        )}
      </div>
    </>
  );

  if (picker) {
    return (
      <Popup
        anchor={picker.anchor}
        width={300}
        role="dialog"
        ariaLabel={t('切换串口', 'Switch port')}
        className="hub-port-popup"
        onClose={picker.onClose}
      >
        <div
          onKeyDownCapture={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.ctrlKey && e.key.toLowerCase() === 'v') e.stopPropagation();
            if (e.key !== 'Enter') return;
            const port = e.target === searchRef.current ? candidate
              : e.target instanceof HTMLButtonElement && e.target.getAttribute('role') === 'option'
                ? e.target.value : undefined;
            if (!port) return;
            // Wait for release so a held Enter cannot type into the newly focused terminal.
            e.preventDefault();
            e.stopPropagation();
            if (!e.repeat) confirming.current = port;
          }}
          onKeyUp={e => {
            if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
            const port = confirming.current;
            confirming.current = undefined;
            if (port && visible.includes(port)) openPort(port);
          }}
          onBlur={e => {
            confirming.current = undefined;
            if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget) && e.relatedTarget !== picker.anchor) picker.onClose();
          }}
        >
          {ports}
        </div>
      </Popup>
    );
  }

  return (
    <aside id="port-sidebar" className="hub-rail" style={{ width }} aria-label={t('串口侧栏', 'Serial ports sidebar')}>
      <div className="hub-brand">
        <Logo />
        <span className="hub-brand-name">SerialDuo</span>
      </div>

      {ports}

      {mock && (
        <button
          type="button"
          className="hub-demo-trigger"
          disabled={!hub.serviceOnline || hub.openPorts.size === 0}
          title={t('模拟 Codex 发送高危命令以预览顶部写入审批横幅', 'Simulate a dangerous command to preview the approval banner')}
          onClick={() => void hubStore.triggerDemoApproval(activePort || undefined)}
        >
          <ShieldAlert size={14} aria-hidden="true" />
          {t('DEMO · AI 审批', 'DEMO · Approval')}
        </button>
      )}

      <div className="hub-service">
        <button
          type="button"
          className="hub-service-status"
          aria-label={t(serviceStatusText, `Service: ${serviceStatusText}`)}
          data-online={hub.serviceOnline}
          data-error={Boolean(hub.serviceError || hub.legacyServiceDetected) || undefined}
          onClick={handleServiceStatusClick}
          title={
            hub.serviceError
              ? t('点击查看服务异常详情与诊断记录', 'Click to view service error details & notice drawer')
              : t('查看服务状态与通知记录', 'View service status & notification drawer')
          }
        >
          <i data-online={hub.serviceOnline} aria-hidden="true" />
          <span>{serviceStatusText}</span>
        </button>

        <button
          type="button"
          className="icon-button hub-bell-btn"
          aria-label={t('通知与诊断抽屉', 'Notifications & diagnostics')}
          aria-expanded={layout.noticeDrawerOpen}
          title={noticeState.mutedUntil ? t('通知与诊断记录（免打扰中）', 'Notifications & diagnostics (muted)') : t('通知与诊断记录', 'Notifications & diagnostics')}
          onClick={() => layoutStore.toggleNoticeDrawer()}
        >
          <BellIcon size={17} aria-hidden="true" />
          {noticeState.unreadCount > 0 && (
            <span className="hub-bell-badge" aria-hidden="true">
              {noticeState.unreadCount > 99 ? '99+' : noticeState.unreadCount}
            </span>
          )}
        </button>

        <button
          type="button"
          className="icon-button"
          aria-label={settingsLabel}
          title={settingsLabel}
          onClick={onOpenSettings}
        >
          <Settings size={17} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="icon-button"
          aria-label={t('后台服务菜单', 'Background service menu')}
          title={t('后台服务', 'Background service')}
          aria-haspopup="menu"
          aria-expanded={Boolean(serviceAnchor)}
          onClick={e => setServiceAnchor(serviceAnchor ? null : e.currentTarget)}
        >
          <Ellipsis size={18} aria-hidden="true" />
        </button>
      </div>

      {contextMenu && renderPortMenu(contextMenu.port, contextMenu.x, contextMenu.y)}

      {serviceAnchor && (
        <Popup
          above
          anchor={serviceAnchor}
          width={216}
          onClose={() => setServiceAnchor(null)}
        >
          <MenuItem
            icon={RefreshCw}
            shortcut={refreshKey}
            disabled={hub.serviceBusy}
            onClick={() => {
              setServiceAnchor(null);
              onRefresh();
            }}
          >
            {t('刷新串口', 'Refresh ports')}
          </MenuItem>

          {hub.serviceOnline ? (
            <MenuItem
              icon={RotateCw}
              disabled={hub.serviceBusy}
              onClick={() => {
                setServiceAnchor(null);
                runHubAction(hubStore.serviceAction('restart'));
              }}
            >
              {t('重启后台服务', 'Restart service')}
            </MenuItem>
          ) : (
            <MenuItem
              icon={Power}
              disabled={hub.serviceBusy}
              onClick={() => {
                setServiceAnchor(null);
                runHubAction(hubStore.serviceAction('start'));
              }}
            >
              {t('启动后台服务', 'Start service')}
            </MenuItem>
          )}

          <MenuItem
            icon={RefreshCw}
            disabled={!hub.serviceOnline || hub.serviceBusy}
            onClick={() => {
              setServiceAnchor(null);
              runHubAction(hubStore.serviceAction('reload').then(() => {
                noticeStore.push({
                  level: 'success',
                  title: t('已热重载共享配置与日志策略', 'Configuration and logging hot-reloaded'),
                });
              }));
            }}
          >
            {t('热重载配置', 'Reload config')}
          </MenuItem>

          <MenuItem
            icon={Folder}
            onClick={() => {
              setServiceAnchor(null);
              runHubAction(hubStore.openLogs());
            }}
          >
            {t('打开日志目录', 'Open log folder')}
          </MenuItem>

          <hr />

          <MenuItem
            icon={Sliders}
            shortcut="Ctrl+Shift+P"
            onClick={() => {
              setServiceAnchor(null);
              layoutStore.openProfileManager(activePort || null);
            }}
          >
            {t('设备画像管理中心', 'Profile Manager')}
          </MenuItem>

          <MenuItem
            icon={FolderSearch}
            shortcut="Ctrl+Shift+O"
            disabled={!hub.serviceOnline}
            onClick={() => {
              setServiceAnchor(null);
              layoutStore.openDiagnostics(activePort || orderedPorts[0] || '', 'incidents');
            }}
          >
            {t('诊断中心', 'Diagnostics')}
          </MenuItem>

          <hr />

          <MenuItem
            icon={Power}
            danger
            disabled={!hub.serviceOnline || hub.serviceBusy}
            onClick={() => {
              setServiceAnchor(null);
              onRequestStopService();
            }}
          >
            {t('停止后台服务', 'Stop service')}
          </MenuItem>
        </Popup>
      )}
      <ResizeHandle
        target="rail"
        value={width}
        min={RAIL_WIDTH.min}
        max={RAIL_WIDTH.max}
        onResize={(next, dragging) => {
          setDragWidth(dragging ? clampRailWidth(next) : undefined);
          if (!dragging) layoutStore.setRailWidth(next);
        }}
      />
    </aside>
  );
}

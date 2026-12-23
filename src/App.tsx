import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from 'react';
import {
  Maximize2,
  Minimize2,
  Plus,
  Radio,
  SplitSquareHorizontal,
  X,
} from 'lucide-react';
import {
  canWrite,
  copyText,
  createDefaultProfile,
  hasTauriRuntime,
  saveFileDialog,
  type CommandPresetItem,
  type Device,
  type ExportLogArgs,
  type PortConfig,
} from './bridge';
import { hubStore, runHubAction, useHubStore } from './store/hubStore';
import { broadcastTargets, layoutStore, portConfigKey, useLayoutStore } from './store/layoutStore';
import { noticeStore } from './store/noticeStore';
import { sessionPool, useSessionPoolSnapshot } from './store/sessionPool';
import { IncidentModal } from './terminal/IncidentModal';
import { UnifiedTerminal, dispatchTerminalAction } from './terminal/UnifiedTerminal';
import { ApprovalBanner, type ApprovalShortcut } from './ui/ApprovalBanner';
import { CommandPalette } from './ui/CommandPalette';
import { NoticeDrawer, NoticeToasts } from './ui/NoticeDrawer';
import { Logo } from './ui/Popup';
import { SelectMenu } from './ui/SelectMenu';
import { Rail, RailToggle } from './ui/Rail';
import { SplitView } from './ui/SplitView';
import { StudioInspector } from './ui/StudioInspector';
import { WindowControls, WorkspaceHeader, type WorkspaceHeaderTab } from './ui/WorkspaceHeader';
import { DisconnectDialog, LegacyServiceDialog, StopServiceDialog } from './ui/dialogs/SessionDialogs';
import type { ExportDraft } from './ui/dialogs/ExportLogDialog';
import { TextContext, textFor } from './ui/i18n';
import {
  disconnectReason,
  profileMatch,
  offlinePortsWithLogs,
  orderedPorts,
  resolveDeviceProfile,
} from './ui/ports';
import { appShortcutPrefix, useShortcuts, type ShortcutAction } from './ui/shortcuts';
import { applyThemeToDocument, useTheme } from './ui/theme';
import './app.css';

const PreferencesDialog = lazy(() => import('./ui/PreferencesDialog'));
const ProfileManagerDialog = lazy(() => import('./ui/dialogs/ProfileManagerDialog'));
const DiagnosticsDialog = lazy(() => import('./ui/dialogs/DiagnosticsDialog'));
const ExportLogDialog = lazy(() => import('./ui/dialogs/ExportLogDialog'));

interface IncidentDraft {
  port: string;
  initialLabel?: string;
  initialNote?: string;
}

function makeProfileId(port: string): string {
  const slug = port.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'port';
  const suffix = Date.now().toString(36).slice(-5);
  return `prof_${slug}_${suffix}`.slice(0, 48);
}

function useRepeatEnabled(port: string) {
  return useSyncExternalStore(
    listener => sessionPool.subscribePort(port, listener),
    () => Boolean(port && sessionPool.peek(port)?.sender.repeatEnabled),
  );
}

function App() {
  const hub = useHubStore();
  const layout = useLayoutStore();
  const poolSnap = useSessionPoolSnapshot();

  const t = textFor(hub.settings.language);
  const resolvedTheme = useTheme(hub.settings.theme);

  const searchRef = useRef<HTMLInputElement>(null);
  const pickerRef = useRef<HTMLButtonElement>(null);
  const pickerSearchRef = useRef<HTMLInputElement>(null);
  const [pickerAnchor, setPickerAnchor] = useState<HTMLButtonElement | null>(null);
  const [pickerQuery, setPickerQuery] = useState('');
  const approvalRef = useRef<ApprovalShortcut>(null);

  const [query, setQuery] = useState('');
  const { railCollapsed } = layout;
  useEffect(() => {
    setPickerAnchor(null);
  }, [railCollapsed, hub.pendingApprovals[0]?.approval_id]);
  const [drafts, setDrafts] = useState<Record<string, PortConfig>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [disconnect, setDisconnect] = useState<{ port: string; epoch: string; closeTab: boolean } | null>(null);
  const [exportDraft, setExportDraft] = useState<ExportDraft | null>(null);
  const [exporting, setExporting] = useState(false);
  const [incidentDraft, setIncidentDraft] = useState<IncidentDraft | null>(null);
  const [stopServiceConfirm, setStopServiceConfirm] = useState(false);
  const [legacyDismissed, setLegacyDismissed] = useState(false);
  const [permissionOpenSignal, setPermissionOpenSignal] = useState(0);
  const legacyOpen = hub.serviceError?.details?.open;
  const legacyPorts = Array.isArray(legacyOpen) && legacyOpen.every(p => typeof p?.port === 'string' && p.port)
    ? legacyOpen.map(p => p.port).join(', ') : null;

  // Initialize HubStore once
  useEffect(() => {
    void hubStore.init();
    return () => {
      hubStore.dispose();
    };
  }, []);

  // Apply theme & document lang
  useLayoutEffect(() => {
    applyThemeToDocument(resolvedTheme);
    document.documentElement.lang = hub.settings.language;
  }, [resolvedTheme, hub.settings.language]);

  // Reset legacy dialog dismissal if legacy service comes back
  useEffect(() => {
    if (!hub.legacyServiceDetected) setLegacyDismissed(false);
  }, [hub.legacyServiceDetected]);

  const devicesMap = useMemo(
    () => new Map<string, Device>(hub.devices.map(d => [d.port, d])),
    [hub.devices],
  );

  // Compute single `pinned` list + offline ports with logs [R-02]
  const { ordered, pinnedSet, offlineList } = useMemo(() => {
    const profileList = [...hub.profiles.values()];
    const profileToActivePort = new Map<string, string>();
    for (const dev of hub.devices) {
      const matched = resolveDeviceProfile(dev.port, dev.hwid, profileList, dev.usb_location);
      if (matched) profileToActivePort.set(matched.id, dev.port);
    }

    const pinnedList: string[] = [];
    const loggedCandidates = new Set<string>();

    for (const prof of profileList) {
      const resolvedPort =
        profileToActivePort.get(prof.id) ?? prof.last_seen_port ?? prof.match.port_fallback ?? '';
      if (resolvedPort) {
        loggedCandidates.add(resolvedPort);
        if (prof.pinned) pinnedList.push(resolvedPort);
      }
    }
    for (const p of poolSnap.ports) {
      if (p && p !== '__empty__') loggedCandidates.add(p);
    }

    const offline = offlinePortsWithLogs(
      hub.devices,
      hub.openPorts.values(),
      loggedCandidates,
      pinnedList,
    );

    const activeNames = [...hub.devices.map(d => d.port), ...hub.openPorts.keys()];
    const allOrdered = orderedPorts(activeNames, {
      pinned: pinnedList,
      offlineWithLogs: offline,
      showOfflineWithLogs: layout.showOfflineWithLogs,
    });

    return {
      ordered: allOrdered,
      pinnedSet: new Set(pinnedList),
      offlineList: offline,
    };
  }, [hub.devices, hub.openPorts, hub.profiles, poolSnap.ports, layout.showOfflineWithLogs]);

  const isSplit = layout.panes.length > 1 && layout.panes[1] !== undefined;
  const pane0 = layout.panes[0] || '';
  const pane1 = isSplit ? (layout.panes[1] ?? '') : '';
  const repeating0 = useRepeatEnabled(isSplit ? pane0 : '');
  const repeating1 = useRepeatEnabled(pane1);
  const activePort = layout.panes[layout.activePane] || pane0 || pane1;

  // After the last tab is closed, inventory refreshes must leave the workspace empty.
  const initialSelectionDone = useRef(false);
  useEffect(() => {
    if (initialSelectionDone.current || !ordered.length) return;
    initialSelectionDone.current = true;
    if (isSplit || pane0) return;
    const preferred = ordered.find(p => hub.openPorts.get(p)?.connected) ?? ordered[0];
    layoutStore.setPanePort(0, preferred);
  }, [ordered, pane0, isSplit, hub.openPorts]);

  // Clear unread error dots for visible ports
  useEffect(() => {
    for (const port of layoutStore.visiblePorts()) sessionPool.clearUnread(port);
  }, [layout.panes, layout.paneMaximized]);

  const canBroadcast = !layout.paneMaximized && hub.serviceOnline && broadcastTargets(layout.panes, hub.openPorts).length === 2;
  useEffect(() => {
    if (layout.broadcast && !canBroadcast) {
      layoutStore.setBroadcast(false);
    }
  }, [layout.broadcast, canBroadcast]);

  const activeDevice = activePort ? devicesMap.get(activePort) : undefined;
  const activeSnapshot = activePort ? hub.openPorts.get(activePort) : undefined;
  const activeProfile = activePort
    ? resolveDeviceProfile(activePort, activeDevice?.hwid, hub.profiles.values(), activeDevice?.usb_location)
    : null;
  const activeLabel =
    activeProfile?.alias ||
    activeSnapshot?.profile_alias ||
    activeDevice?.profile?.alias ||
    activePort;

  // The daemon can be a compatible version different from the desktop binary.
  const [appVersion, setAppVersion] = useState('');
  useEffect(() => {
    if (hasTauriRuntime()) {
      void import('@tauri-apps/api/app').then(app => app.getVersion()).then(setAppVersion);
    }
  }, []);
  useEffect(() => {
    const version = appVersion || hub.version;
    const nextTitle = `SerialDuo v${version}${activeLabel ? ` — ${activeLabel}` : ''}`;
    document.title = nextTitle;
    if (hasTauriRuntime()) {
      void import('@tauri-apps/api/window')
        .then(mod => mod.getCurrentWindow().setTitle(nextTitle))
        .catch(() => {});
    }
  }, [appVersion, hub.version, activeLabel]);

  const resolvePortConfig = useCallback(
    (port: string): PortConfig => {
      const snap = hub.openPorts.get(port);
      if (snap) return snap.config;
      const dev = devicesMap.get(port);
      const key = portConfigKey(port, dev?.hwid);
      if (drafts[key]) return drafts[key];
      const prof = resolveDeviceProfile(port, dev?.hwid, hub.profiles.values(), dev?.usb_location);
      return layoutStore.withSavedBaudrate(key, prof?.serial ?? hub.settings.defaults);
    },
    [hub.openPorts, drafts, devicesMap, hub.profiles, hub.settings.defaults],
  );

  const handleSelectPort = useCallback((port: string, pane = layoutStore.getSnapshot().activePane) => {
    layoutStore.setPanePort(pane, port);
    if (port) sessionPool.clearUnread(port);
  }, []);

  const handleConnectPort = useCallback(
    async (port: string) => {
      const dev = devicesMap.get(port);
      const { serviceOnline, serviceBusy, portBusy } = hubStore.getSnapshot();
      if (!dev || !serviceOnline || serviceBusy || portBusy[port]) return;
      const cfg = resolvePortConfig(port);
      const prof = resolveDeviceProfile(port, dev.hwid, hub.profiles.values(), dev.usb_location);
      try {
        await hubStore.connectPort(dev, cfg, {
          ...(prof?.id ? { profile: prof.id } : {}),
          ...(prof?.permission_policy ? { permission_policy: prof.permission_policy } : {}),
          ...(prof?.telnet_mode ? { telnet_mode: prof.telnet_mode } : {}),
          ...(typeof prof?.raw_tcp === 'boolean' ? { raw_tcp: prof.raw_tcp } : {}),
        });
        // Clear stale draft upon successful connection [F15]
        const key = portConfigKey(port, dev.hwid);
        setDrafts(prev => {
          if (!(key in prev)) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      } catch {
        // hubStore logs notice
      }
    },
    [devicesMap, resolvePortConfig, hub.profiles],
  );

  const handleOpenPort = useCallback((port: string, pane?: 0 | 1) => {
    handleSelectPort(port, pane);
    // Suspended and physically disconnected sessions require an explicit resume or reconnect.
    if (port && !hubStore.getSnapshot().openPorts.has(port)) void handleConnectPort(port);
  }, [handleSelectPort, handleConnectPort]);

  const handleResumePort = useCallback(async (port: string) => {
    try {
      await hubStore.resumePort(port, { verify_hwid: true });
      noticeStore.push({
        level: 'success',
        port,
        title: t(`${port} 已恢复连接`, `${port} resumed`),
      });
    } catch {
      // hubStore logs notice
    }
  }, [t]);

  const handleRequestDisconnect = useCallback((port: string, closeTab = false) => {
    const snap = hubStore.getSnapshot().openPorts.get(port);
    if (!snap) {
      if (closeTab) runHubAction(hubStore.closeTab(port));
      return;
    }
    const dropped = !snap.connected && !snap.suspended;
    if (closeTab && (dropped || layout.skipTabCloseConfirm) && !disconnectReason(snap, t)) {
      runHubAction(hubStore.closeTab(port));
      return;
    }
    setDisconnect({ port, epoch: snap.epoch, closeTab });
  }, [layout.skipTabCloseConfirm, t]);

  const openProfileEditor = useCallback((port: string) => {
    layoutStore.openProfileManager(port || null);
  }, []);

  const handleTogglePin = useCallback(
    async (port: string) => {
      const dev = devicesMap.get(port);
      const existing =
        resolveDeviceProfile(port, dev?.hwid, hub.profiles.values(), dev?.usb_location) ??
        [...hub.profiles.values()].find(
          p => p.last_seen_port === port || p.match.port_fallback === port,
        ) ??
        null;

      if (existing) {
        await hubStore.upsertProfile({
          ...existing,
          pinned: !existing.pinned,
          last_seen_port: existing.last_seen_port ?? port,
        });
        return;
      }

      const hwid = dev?.hwid?.trim() || null;
      const created = createDefaultProfile({
        id: makeProfileId(port),
        alias: port,
        pinned: true,
        last_seen_port: port,
        serial: { ...resolvePortConfig(port) },
        match: profileMatch(port, hwid, dev?.usb_location),
      });
      await hubStore.upsertProfile(created);
    },
    [devicesMap, hub.profiles, resolvePortConfig],
  );

  const handleToggleSplit = useCallback(() => {
    if (layoutStore.isSplit()) {
      layoutStore.closeSplit(layoutStore.getSnapshot().activePane);
      return;
    }
    if (!layoutStore.activePort() && ordered.length) layoutStore.selectPort(ordered[0]);
    const current = layoutStore.activePort();
    const second =
      ordered.find(p => p !== current && hub.openPorts.get(p)?.connected) ??
      ordered.find(p => p !== current) ??
      '';
    layoutStore.openSplit(second);
  }, [ordered, hub.openPorts]);

  const handleRefresh = useCallback(() => {
    if (hub.serviceOnline) void hubStore.refresh();
    else runHubAction(hubStore.serviceAction('start'));
  }, [hub.serviceOnline]);

  const handleRequestStopService = useCallback(() => {
    if (hub.openPorts.size > 0) {
      setStopServiceConfirm(true);
      return;
    }
    runHubAction(hubStore.serviceAction('stop').then(() => {
      noticeStore.push({
        level: 'info',
        title: t('后台服务已停止，桌面窗口保持打开', 'Background service stopped; window stays open'),
      });
    }));
  }, [hub.openPorts.size, t]);

  const handleOpenExport = useCallback(
    (port: string) => {
      setExportDraft({
        port,
        format: 'log',
        encoding: hub.settings.encoding,
        include_timestamps: true,
        include_tx: true,
        include_lifecycle: false,
        strip_ansi: true,
        boot_id: null,
        after: '',
        before_time: '',
      });
    },
    [hub.settings.encoding],
  );

  const handleSearchHistory = useCallback((port: string) => {
    layoutStore.selectPort(port);
    sessionPool.clearUnread(port);
    window.setTimeout(() => {
      dispatchTerminalAction(port, 'history');
    }, 0);
  }, []);

  const handleFillCommandDraft = useCallback(
    (cmd: CommandPresetItem) => {
      sessionPool.fillCommand(activePort, cmd);
    },
    [activePort],
  );

  function expandRail() {
    layoutStore.setRailCollapsed(false);
  }

  // Single-mount context-aware global keyboard shortcut dispatcher [F7 / F13 / Ch 8.5]
  useShortcuts(
    () => {
      const snapHub = hubStore.getSnapshot();
      const snapLayout = layoutStore.getSnapshot();
      const port = snapLayout.panes[snapLayout.activePane] ?? snapLayout.panes[0] ?? '';
      const session = port ? sessionPool.peek(port) : undefined;
      const activeEl = document.activeElement;
      const selectionText = typeof window !== 'undefined' ? window.getSelection()?.toString() ?? '' : '';

      return {
        canFocusTerminal: Boolean(
          session && (session.view.tuiActive || (session.view.directInput && session.view.surface === 'unified')) &&
          snapHub.serviceOnline && canWrite(snapHub.openPorts.get(port)),
        ),
        scheme: snapHub.settings.shortcut_scheme,
        approvalActive: snapHub.pendingApprovals.length > 0,
        hasSelection: selectionText.length > 0,
        senderOpen: Boolean(session?.sender.open),
        focusInTerminal: Boolean(
          activeEl instanceof HTMLElement && activeEl.closest('.term-panel'),
        ),
        focusInRail: Boolean(
          activeEl instanceof HTMLElement && activeEl.closest('.hub-rail'),
        ),
      };
    },
    handleShortcut,
  );

  function handleShortcut(action: ShortcutAction) {
    const snapHub = hubStore.getSnapshot();
    const snapLayout = layoutStore.getSnapshot();
    const currentPort = snapLayout.panes[snapLayout.activePane] ?? snapLayout.panes[0] ?? '';

    const view = sessionPool.peek(currentPort)?.view;

    switch (action) {
      case 'approve_allow':
      case 'approve_deny':
        approvalRef.current?.(action);
        break;
      case 'focus_terminal':
        if (currentPort) dispatchTerminalAction(currentPort, 'scrollToBottom');
        break;
      case 'find':
        if (currentPort) dispatchTerminalAction(currentPort, 'find');
        break;
      case 'history':
        if (currentPort && (snapHub.serviceOnline || view?.surface === 'history')) dispatchTerminalAction(currentPort, 'history');
        break;
      case 'clear':
        if (currentPort && view?.surface !== 'history') dispatchTerminalAction(currentPort, 'clear');
        break;
      case 'search_ports': {
        layoutStore.toggleCommandPalette();
        break;
      }
      case 'toggle_direct_input':
        if (currentPort) dispatchTerminalAction(currentPort, 'toggleDirect');
        break;
      case 'toggle_sender':
        if (currentPort) dispatchTerminalAction(currentPort, 'toggleSender');
        break;
      case 'select_all':
        if (currentPort) dispatchTerminalAction(currentPort, 'selectAll');
        break;
      case 'create_incident':
        if (currentPort && snapHub.serviceOnline) setIncidentDraft({ port: currentPort });
        break;
      case 'force_takeover':
        if (snapHub.serviceOnline && !snapHub.portBusy[currentPort] && snapHub.openPorts.get(currentPort)?.connected) {
          const snap = snapHub.openPorts.get(currentPort)!;
          if (snap.active_executions.length > 0) {
            runHubAction(hubStore.abortExecution(currentPort, undefined, { forceTakeover: true }));
          } else {
            runHubAction(hubStore.lockPort(currentPort, { force_takeover: true }));
          }
        }
        break;
      case 'toggle_split':
        handleToggleSplit();
        break;
      case 'focus_pane_1':
        if (snapLayout.panes.length > 1) layoutStore.setActivePane(0);
        break;
      case 'focus_pane_2':
        if (snapLayout.panes.length > 1 && snapLayout.panes[1] !== undefined) layoutStore.setActivePane(1);
        break;
      case 'toggle_hex':
        if (currentPort) {
          sessionPool.updateView(currentPort, prev => ({
            surface: prev.surface === 'hex' ? 'unified' : 'hex',
            tuiActive: false,
          }));
        }
        break;
      case 'toggle_timestamps':
        if (currentPort && !view?.tuiActive) sessionPool.updateView(currentPort, prev => ({ timestamps: !prev.timestamps }));
        break;
      case 'toggle_wrap':
        if (currentPort && !view?.tuiActive && view?.surface !== 'hex') sessionPool.updateView(currentPort, prev => ({ wrapLines: !prev.wrapLines }));
        break;
      case 'toggle_plot':
        if (currentPort) sessionPool.updateView(currentPort, prev => ({ plotOpen: !prev.plotOpen }));
        break;
      case 'open_diagnostics':
        if (snapHub.serviceOnline) layoutStore.openDiagnostics(currentPort, 'incidents');
        break;
      case 'open_profiles':
        layoutStore.openProfileManager(currentPort || null);
        break;
      case 'open_settings':
        setSettingsOpen(true);
        break;
      case 'rename': {
        const activeEl = document.activeElement;
        const targetPort =
          activeEl instanceof HTMLButtonElement && activeEl.closest('.hub-list') && activeEl.value
            ? activeEl.value
            : currentPort;
        if (targetPort) openProfileEditor(targetPort);
        break;
      }
      case 'refresh':
        handleRefresh();
        break;
      case 'copy': {
        const sel = window.getSelection();
        const selected = sel?.toString() ?? '';
        if (selected) {
          void copyText(selected);
          sel?.removeAllRanges();
        }
        break;
      }
      case 'paste':
      case 'paste_draft':
        if (currentPort) dispatchTerminalAction(currentPort, action);
        break;
      case 'escape':
        if (snapLayout.noticeDrawerOpen) {
          layoutStore.setNoticeDrawerOpen(false);
        } else if (snapLayout.inspectorOpen && snapLayout.inspectorTab === 'commands') {
          layoutStore.setInspectorOpen(false);
        } else if (query && document.activeElement === searchRef.current) {
          setQuery('');
        }
        break;
    }
  }

  async function submitExport(e: FormEvent) {
    e.preventDefault();
    if (!exportDraft || exporting) return;
    const ext = exportDraft.format;
    const filterMap: Record<NonNullable<ExportLogArgs['format']>, string> = {
      log: t('日志文件', 'Log file'),
      txt: t('纯文本', 'Text file'),
      jsonl: 'JSON Lines',
      md: 'Markdown',
    };
    const destination = await saveFileDialog({
      title: t(`导出 ${exportDraft.port} 日志`, `Export ${exportDraft.port} log`),
      defaultPath: `${exportDraft.port}.${ext}`,
      filters: [{ name: filterMap[ext], extensions: [ext] }],
    });
    if (!destination) return;

    const toMs = (raw: string) => {
      if (!raw) return null;
      const ms = Date.parse(raw);
      return Number.isNaN(ms) ? null : ms;
    };

    setExporting(true);
    try {
      await hubStore.exportLog({
        port: exportDraft.port,
        destination,
        format: exportDraft.format,
        encoding: exportDraft.encoding,
        include_timestamps: exportDraft.include_timestamps,
        include_tx: exportDraft.include_tx,
        include_lifecycle: exportDraft.include_lifecycle,
        strip_ansi: exportDraft.strip_ansi,
        boot_id: exportDraft.boot_id,
        after: toMs(exportDraft.after),
        before_time: toMs(exportDraft.before_time),
      });
      setExportDraft(null);
      noticeStore.push({
        level: 'success',
        port: exportDraft.port,
        title: t(`${exportDraft.port} 日志导出完成`, `${exportDraft.port} log exported`),
        detail: destination,
      });
    } catch {
      // hubStore logs error
    } finally {
      setExporting(false);
    }
  }

  const headerTabs = useMemo<WorkspaceHeaderTab[]>(() => {
    const names = new Set<string>();
    for (const p of hub.openPorts.keys()) names.add(p);
    if (pane0) names.add(pane0);
    if (pane1) names.add(pane1);
    if (activePort) names.add(activePort);
    return [...names].map(p => {
      const snap = hub.openPorts.get(p);
      const dev = devicesMap.get(p);
      const prof = resolveDeviceProfile(p, dev?.hwid, hub.profiles.values(), dev?.usb_location);
      const label = prof?.alias || snap?.profile_alias || dev?.profile?.alias || p;
      const state: WorkspaceHeaderTab['state'] = snap?.suspended
        ? 'suspended'
        : snap?.connected
          ? 'connected'
          : snap
            ? 'disconnected'
            : dev
              ? 'idle'
              : 'offline';
      return { port: p, label, state };
    });
  }, [hub.openPorts, hub.profiles, devicesMap, pane0, pane1, activePort]);

  if (!hub.initialized) {
    return (
      <TextContext value={t}>
        <div className="hub-loading">
          <div className="sd-loading-bar" data-tauri-drag-region>
            <WindowControls />
          </div>
          <Logo />
          <span>SerialDuo</span>
        </div>
      </TextContext>
    );
  }

  const disconnectSnap = disconnect ? hub.openPorts.get(disconnect.port) : undefined;
  const disconnectBlocked = disconnectSnap ? disconnectReason(disconnectSnap, t) : '';

  const panePorts = isSplit ? ['', ...ordered].map(value => {
    if (!value) return { value, label: t('选择串口…', 'Select port…') };
    const device = devicesMap.get(value);
    const profile = resolveDeviceProfile(value, device?.hwid, hub.profiles.values(), device?.usb_location);
    const alias = profile?.alias || hub.openPorts.get(value)?.profile_alias;
    return { value, label: alias && alias !== value ? `${value} · ${alias}` : value };
  }) : [];

  function renderPane(paneIndex: 0 | 1, port: string) {
    const isActive = layout.activePane === paneIndex;
    const hidden = layout.paneMaximized && !isActive;
    const otherPort = paneIndex === 0 ? pane1 : pane0;
    const otherRepeating = paneIndex === 0 ? repeating1 : repeating0;
    const maximizeLabel = layout.paneMaximized
      ? t('恢复双屏', 'Restore split view')
      : t('最大化此面板', 'Maximize this pane');
    const MaximizeIcon = layout.paneMaximized ? Minimize2 : Maximize2;
    const blocked = layout.paneMaximized ? '' : !port
      ? t('请先选择串口', 'Select a port first')
      : layout.broadcast
        ? t('请先关闭广播，再最大化面板', 'Turn off broadcast before maximizing a pane')
        : otherRepeating
          ? t(`请先停止 ${otherPort} 的定时发送，再最大化面板`, `Stop repeat on ${otherPort} before maximizing this pane`)
          : '';

    function toggleMaximize() {
      if (blocked) {
        noticeStore.push({ level: 'warn', title: blocked });
        return;
      }
      layoutStore.togglePaneMaximized(paneIndex);
    }

    const snap = port ? hub.openPorts.get(port) : undefined;
    const dev = port ? devicesMap.get(port) : undefined;
    const prof = port ? resolveDeviceProfile(port, dev?.hwid, hub.profiles.values(), dev?.usb_location) : null;
    const label = prof?.alias || snap?.profile_alias || port || t('未选择串口', 'No port');
    const state = snap?.suspended
      ? 'suspended'
      : snap?.connected
        ? 'connected'
        : snap
          ? 'disconnected'
          : dev
            ? 'idle'
            : 'offline';

    const selector = isSplit && (
      <div className="hub-pane-bar" title={label}>
        <span className="pane-index-pill">#{paneIndex + 1}</span>
        <span className="pane-state-dot" data-state={state} aria-hidden="true" />
        <SelectMenu
          className="pane-port-select"
          aria-label={t(`分屏面板 #${paneIndex + 1} 串口选择`, `Split pane #${paneIndex + 1} port`)}
          value={port}
          displayValue={port || undefined}
          options={panePorts}
          menuWidth={236}
          title={label}
          onChange={name => handleOpenPort(name, paneIndex)}
        />
        {port && (
          <span className="pane-mini-meta">
            {resolvePortConfig(port).baudrate}
            {snap ? ` · ${snap.permission_policy === 'exclusive' ? 'EX' : snap.permission_policy === 'read_only' ? 'RO' : snap.permission_policy === 'approve_write' ? 'AP' : 'SH'}` : ''}
          </span>
        )}
      </div>
    );
    const actions = isSplit && (
      <>
        <button
          type="button"
          className="icon-button pane-maximize-btn"
          aria-label={maximizeLabel}
          title={blocked || maximizeLabel}
          disabled={Boolean(blocked)}
          onClick={toggleMaximize}
        >
          <MaximizeIcon size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="icon-button pane-close-btn"
          aria-label={t('关闭此分屏面板', 'Close this split pane')}
          title={t('关闭分屏', 'Close split')}
          onClick={() => layoutStore.closeSplit(paneIndex === 0 ? 1 : 0)}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </>
    );

    return (
      <section
        key={paneIndex}
        id={`hub-pane-${paneIndex}`}
        className="hub-pane"
        hidden={hidden}
        inert={hidden}
        data-active={isActive || undefined}
        onMouseDown={() => {
          if (!isActive) layoutStore.setActivePane(paneIndex);
        }}
      >
        {isSplit && !port && (
          <div className="hub-empty-toolbar">{selector}{actions}</div>
        )}

        {port ? (
          <UnifiedTerminal
            port={port}
            targetBaudrate={resolvePortConfig(port).baudrate}
            paneIndex={paneIndex}
            paneSelector={selector}
            paneActions={actions}
            onToggleMaximize={isSplit ? toggleMaximize : undefined}
            activePane={isActive}
            onFocusPane={() => layoutStore.setActivePane(paneIndex)}
            onOpenIncident={(initialLabel, selectedText) =>
              setIncidentDraft({ port, initialLabel, initialNote: selectedText })
            }
            onOpenPermission={() => {
              layoutStore.setActivePane(paneIndex);
              setPermissionOpenSignal(n => n + 1);
            }}
            onToggleCommandDrawer={() => layoutStore.toggleInspector('commands')}
            onOpenCommandPalette={() => layoutStore.setCommandPaletteOpen(true)}
            onRefresh={handleRefresh}
            onOpenSettings={() => setSettingsOpen(true)}
            onRequestStopService={handleRequestStopService}
            onOpenLegacyDialog={() => setLegacyDismissed(false)}
            onConnect={() => void handleConnectPort(port)}
            onRequestDisconnect={handleRequestDisconnect}
          />
        ) : (
          <div className="hub-empty-pane">
            <SplitSquareHorizontal size={32} aria-hidden="true" />
            <strong>{t('未选择串口', 'No serial port selected')}</strong>
            <p>
              {ordered.length > 0
                ? t('请在左侧串口栏或上方下拉框选择要查看的串口。', 'Pick a port from the sidebar or pane selector above.')
                : t('当前未检测到可用串口，接入 USB 转串口设备后点击刷新。', 'No ports detected. Connect a serial adapter and refresh.')}
            </p>
          </div>
        )}
      </section>
    );
  }

  const portPicker = (
    <button
      type="button"
      ref={pickerRef}
      className="sd-icon-btn hub-port-picker"
      aria-haspopup="dialog"
      aria-expanded={!!pickerAnchor}
      aria-label={t('快速添加或切换串口', 'Quick add or switch port')}
      title={t('快速添加 / 切换串口', 'Quick add / switch port')}
      onClick={e => {
        setPickerQuery('');
        setPickerAnchor(pickerAnchor ? null : e.currentTarget);
      }}
    >
      <Plus size={15} aria-hidden="true" />
    </button>
  );
  const layoutControls = (
    <div className="hub-layout-controls">
      <RailToggle collapsed={railCollapsed} onToggle={railCollapsed ? expandRail : () => layoutStore.setRailCollapsed(true)} />
    </div>
  );

  const railProps = {
    orderedPorts: ordered,
    pinnedSet,
    offlineCount: offlineList.length,
    activePort,
    splitPanes: layout.panes,
    onSelectPort: handleSelectPort,
    onOpenPort: handleOpenPort,
    onConnectPort: handleConnectPort,
    onRequestDisconnect: handleRequestDisconnect,
    onResumePort: handleResumePort,
    onEditProfile: openProfileEditor,
    onTogglePin: handleTogglePin,
    onSearchHistory: handleSearchHistory,
    onOpenExport: handleOpenExport,
    onRefresh: handleRefresh,
    onOpenSettings: () => setSettingsOpen(true),
    onRequestStopService: handleRequestStopService,
    onOpenLegacyDialog: () => setLegacyDismissed(false),
  };

  return (
    <TextContext value={t}>
      <div className="hub-window">
        {!railCollapsed && (
          <Rail {...railProps} searchRef={searchRef} query={query} onQueryChange={setQuery} />
        )}
        {pickerAnchor && (
          <Rail
            {...railProps}
            picker={{ anchor: pickerAnchor, onClose: () => setPickerAnchor(null) }}
            searchRef={pickerSearchRef}
            query={pickerQuery}
            onQueryChange={setPickerQuery}
          />
        )}

        <main className="hub-workspace">
          <WorkspaceHeader
            layoutControls={layoutControls}
            portPicker={portPicker}
            port={activePort}
            tabs={headerTabs}
            device={activeDevice}
            snapshot={activeSnapshot}
            profile={activeProfile}
            config={activePort ? resolvePortConfig(activePort) : hub.settings.defaults}
            mcpClients={hub.mcpClients}
            portBusy={hub.portBusy}
            serviceOnline={hub.serviceOnline}
            splitOpen={isSplit}
            splitDirection={layout.splitDirection}
            broadcast={layout.broadcast}
            canBroadcast={canBroadcast}
            inspectorOpen={layout.inspectorOpen}
            onSelectTab={handleSelectPort}
            onCloseTab={port => handleRequestDisconnect(port, true)}
            onDraftChange={(port, cfg) => {
              const key = portConfigKey(port, devicesMap.get(port)?.hwid);
              if (cfg.baudrate !== resolvePortConfig(port).baudrate) {
                layoutStore.rememberBaudrate(key, cfg.baudrate);
              }
              setDrafts(prev => ({ ...prev, [key]: cfg }));
            }}
            onConnect={p => void handleConnectPort(p)}
            onRequestDisconnect={handleRequestDisconnect}
            onResume={p => void handleResumePort(p)}
            onToggleSplit={handleToggleSplit}
            onToggleSplitDirection={() =>
              layoutStore.setSplitDirection(
                layout.splitDirection === 'horizontal' ? 'vertical' : 'horizontal',
              )
            }
            onToggleBroadcast={() => layoutStore.toggleBroadcast()}
            onToggleInspector={() => layoutStore.toggleInspector()}
            onOpenSettings={() => setSettingsOpen(true)}
            onEditProfile={openProfileEditor}
            permissionOpenSignal={permissionOpenSignal}
          />

          <ApprovalBanner activePort={activePort} ref={approvalRef} />

          {layout.broadcast && canBroadcast && (
            <div className="hub-broadcast-banner" role="alert">
              <Radio size={15} aria-hidden="true" />
              <span>
                {t(
                  `发送栏和命令库将向 ${pane0} 和 ${pane1} 广播。键盘直输仅写入当前串口。`,
                  `Sender and library commands go to both ${pane0} and ${pane1}. Direct input goes to the active port only.`,
                )}
              </span>
              <button
                type="button"
                className="broadcast-off-btn"
                onClick={() => layoutStore.setBroadcast(false)}
              >
                {t('关闭广播', 'Disable Broadcast')}
              </button>
            </div>
          )}

          <div className="hub-main-row">
            <SplitView
              direction={isSplit ? layout.splitDirection : undefined}
              maximized={layout.paneMaximized}
              ratio={layout.splitRatio}
              onRatioChange={r => layoutStore.setSplitRatio(r)}
              first={renderPane(0, pane0)}
              second={isSplit && renderPane(1, pane1)}
            />

            <StudioInspector
              port={activePort}
              open={layout.inspectorOpen}
              tab={layout.inspectorTab}
              device={activeDevice}
              snapshot={activeSnapshot}
              profile={activeProfile}
              config={activePort ? resolvePortConfig(activePort) : hub.settings.defaults}
              onTabChange={next => layoutStore.setInspectorTab(next)}
              onConnect={p => void handleConnectPort(p)}
              onRequestDisconnect={handleRequestDisconnect}
              onResume={p => void handleResumePort(p)}
              onEditProfile={openProfileEditor}
              onOpenIncident={p => setIncidentDraft({ port: p })}
            />
          </div>
        </main>

        {layout.commandPaletteOpen && <CommandPalette
          shortcut={appShortcutPrefix(sessionPool.peek(activePort)?.view, hub.settings.shortcut_scheme)}
          ports={ordered}
          devices={hub.devices}
          commands={hub.commands.filter(cmd => cmd.profile_id === null || cmd.profile_id === activeProfile?.id)}
          serviceOnline={hub.serviceOnline}
          onClose={() => layoutStore.setCommandPaletteOpen(false)}
          onSelectPort={handleOpenPort}
          onRunCommand={handleFillCommandDraft}
          onAction={id => {
            switch (id) {
              case 'toggle_rail': layoutStore.setRailCollapsed(!railCollapsed); break;
              case 'toggle_inspector': layoutStore.toggleInspector(); break;
              case 'toggle_sender':
              case 'toggle_split':
              case 'toggle_hex':
              case 'toggle_timestamps':
              case 'toggle_wrap':
              case 'toggle_plot':
              case 'find':
              case 'history':
              case 'clear':
              case 'refresh': handleShortcut(id); break;
              case 'incident': handleShortcut('create_incident'); break;
              case 'diagnostics': handleShortcut('open_diagnostics'); break;
              case 'profiles': handleShortcut('open_profiles'); break;
              case 'settings': handleShortcut('open_settings'); break;
              case 'reload': runHubAction(hubStore.serviceAction('reload')); break;
              case 'open_logs': runHubAction(hubStore.openLogs()); break;
              case 'restart_service': runHubAction(hubStore.serviceAction('restart')); break;
              case 'start_service': runHubAction(hubStore.serviceAction('start')); break;
              case 'stop_service': handleRequestStopService(); break;
            }
          }}
        />}

        {/* Global Preferences Dialog (lazy) */}
        {settingsOpen && (
          <Suspense fallback={null}>
            <PreferencesDialog
              settings={{ ...hub.settings, font_size: hub.terminalFontSize }}
              logging={hub.logging}
              defaultLogDirectory={hub.defaultLogDirectory || hub.logDirectory}
              onClose={() => setSettingsOpen(false)}
              onSave={async (nextSettings, nextLogging) => {
                await hubStore.saveConfigBundle({ settings: nextSettings, logging: nextLogging });
                setSettingsOpen(false);
                noticeStore.push({
                  level: 'success',
                  title: textFor(nextSettings.language)(
                    '设置已保存并热生效',
                    'Settings saved and applied',
                  ),
                });
              }}
            />
          </Suspense>
        )}

        {/* Full Device Profile Manager Dialog (lazy) */}
        {layout.profileManagerOpen && (
          <Suspense fallback={null}>
            <ProfileManagerDialog
              initialPort={layout.profileManagerPort}
              onClose={() => layoutStore.closeProfileManager()}
            />
          </Suspense>
        )}

        {/* Diagnostics Workbench Dialog (Incidents / Captures / Boot Diff, lazy) */}
        {layout.diagnosticsOpen && (
          <Suspense fallback={null}>
            <DiagnosticsDialog
              port={layout.diagnosticsPort || activePort || ordered[0] || ''}
              initialTab={layout.diagnosticsTab}
              availablePorts={[...new Set([...ordered, ...offlineList])]}
              onClose={() => layoutStore.closeDiagnostics()}
            />
          </Suspense>
        )}

        {/* Force-Disconnect Dialog [R-08] */}
        {disconnect && disconnectSnap?.epoch === disconnect.epoch && (
          <DisconnectDialog
            port={disconnect.port}
            snapshot={disconnectSnap}
            blockedReason={disconnectBlocked}
            busy={Boolean(hub.portBusy[disconnect.port])}
            closeTab={disconnect.closeTab}
            onOpenPermissions={() => {
              setDisconnect(null);
              if (disconnect.port === activePort) setPermissionOpenSignal(n => n + 1);
            }}
            onConfirm={(force, skipConfirmation) => {
              setDisconnect(null);
              if (skipConfirmation) layoutStore.skipTabCloseConfirmation();
              runHubAction(disconnect.closeTab
                ? hubStore.closeTab(disconnect.port, force)
                : hubStore.disconnectPort(disconnect.port, { force }));
            }}
            onClose={() => setDisconnect(null)}
          />
        )}

        {/* Export Log v2 Dialog (lazy) */}
        {exportDraft && (
          <Suspense fallback={null}>
            <ExportLogDialog
              draft={exportDraft}
              exporting={exporting}
              onChange={setExportDraft}
              onSubmit={e => void submitExport(e)}
              onClose={() => setExportDraft(null)}
            />
          </Suspense>
        )}

        {/* Incident Modal (supports offline logged ports too) */}
        {incidentDraft && (
          <IncidentModal
            port={incidentDraft.port}
            initialLabel={incidentDraft.initialLabel}
            initialNote={incidentDraft.initialNote}
            onOpenDiagnostics={() => layoutStore.openDiagnostics(incidentDraft.port, 'incidents')}
            onClose={() => setIncidentDraft(null)}
          />
        )}

        {/* Stop Service Confirmation when active ports exist [F9 / BC-08] */}
        {stopServiceConfirm && (
          <StopServiceDialog
            openPortNames={[...hub.openPorts.keys()]}
            busy={hub.serviceBusy}
            onConfirm={() => {
              setStopServiceConfirm(false);
              runHubAction(hubStore.serviceAction('stop', { force: true }));
            }}
            onClose={() => setStopServiceConfirm(false)}
          />
        )}

        {/* Legacy IPC v1 daemon upgrade guidance [Ch 3.3] */}
        {hub.legacyServiceDetected && !legacyDismissed && (
          <LegacyServiceDialog
            legacyPorts={legacyPorts}
            version={appVersion || hub.version}
            busy={hub.serviceBusy}
            onAction={() => {
              if (legacyPorts !== '') {
                void hubStore.refresh();
                return;
              }
              void hubStore.serviceAction('stop_legacy')
                .then(() => hubStore.serviceAction('start'))
                .catch(() => hubStore.refresh());
            }}
            onClose={() => setLegacyDismissed(true)}
          />
        )}

        <NoticeToasts />
        <NoticeDrawer />
      </div>
    </TextContext>
  );
}

export default App;

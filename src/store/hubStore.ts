import { useRef, useSyncExternalStore } from 'react';
import pkg from '../../package.json' with { type: 'json' };
import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_LOGGING_CONFIG,
  DEFAULT_PORT_CONFIG,
  deleteIncident as bridgeDeleteIncident,
  deleteProfileRpc as bridgeDeleteProfileRpc,
  diffBoots as bridgeDiffBoots,
  epoch as extractEpoch,
  exportLog as bridgeExportLog,
  getConfigBundle as bridgeGetConfigBundle,
  ipcCall as bridgeIpcCall,
  listCaptures as bridgeListCaptures,
  listIncidents as bridgeListIncidents,
  normalizeError,
  onApproval as bridgeOnApproval,
  onInventory as bridgeOnInventory,
  onServiceNotice as bridgeOnServiceNotice,
  onStreamBatch as bridgeOnStreamBatch,
  onTriggerHit as bridgeOnTriggerHit,
  openLogs as bridgeOpenLogs,
  pruneCaptures as bridgePruneCaptures,
  readCapture as bridgeReadCapture,
  readIncident as bridgeReadIncident,
  saveCommands as bridgeSaveCommands,
  saveConfigBundle as bridgeSaveConfigBundle,
  saveLogging as bridgeSaveLogging,
  saveProfiles as bridgeSaveProfiles,
  saveSettings as bridgeSaveSettings,
  searchCapture as bridgeSearchCapture,
  serviceAction as bridgeServiceAction,
  type ApprovalDecision,
  type ApprovalEvent,
  type ApprovalRequest,
  type BootDiffArgs,
  type BootDiffResponse,
  type CaptureEntry,
  type ClientInfo,
  type CommandPresetItem,
  type ConfigBundle,
  type Device,
  type DeviceProfile,
  type Encoding,
  type ErrorPayload,
  type ExportLogArgs,
  type GlobalSettings,
  type IncidentBundle,
  type IncidentSummary,
  type Inventory,
  type LineEnding,
  type LoggingConfig,
  type PermissionPolicy,
  type PortConfig,
  type PortSnapshot,
  type PruneCapturesArgs,
  type ReadCaptureArgs,
  type ReadCaptureResponse,
  type ResetPreset,
  type SearchCaptureArgs,
  type SearchCaptureResponse,
  type SearchHistoryArgs,
  type SearchHistoryResponse,
  type ServiceActionKind,
  type ServiceNoticeEvent,
  type StreamBatch,
  type TriggerHit,
  type UnlistenFn,
} from '../bridge';
import { textFor } from '../ui/i18n';
import { aiNote } from '../terminal/aiNotes';
import { profilesByPort } from '../ui/ports';
import { layoutStore, portConfigKey, type LayoutStore } from './layoutStore';
import { noticeStore, type NoticeStore } from './noticeStore';
import { migrateLegacyStorage, sessionPool, type PortSessionPool } from './sessionPool';

// Only for UI actions whose store method already reports failures to noticeStore.
export function runHubAction(task: Promise<unknown>): void {
  void task.catch(() => {});
}

export interface HubState {
  initialized: boolean;
  serviceOnline: boolean;
  serviceBusy: boolean;
  serviceError: ErrorPayload | null;
  legacyServiceDetected: boolean;
  instanceId: string;
  version: string;
  versionWarning: string | null;
  logDirectory: string;
  defaultLogDirectory: string;
  /** Per-port isolated busy operation name [F2] - never blocks other ports! */
  portBusy: Record<string, string | undefined>;
  devices: Device[];
  openPorts: Map<string, PortSnapshot>;
  mcpClients: ClientInfo[];
  profiles: Map<string, DeviceProfile>;
  portProfiles: Map<string, DeviceProfile>;
  settings: GlobalSettings;
  terminalFontSize: number;
  logging: LoggingConfig;
  commands: CommandPresetItem[];
  pendingApprovals: ApprovalRequest[];
}

export interface HubBridgeDeps {
  ipcCall: typeof bridgeIpcCall;
  getConfigBundle: typeof bridgeGetConfigBundle;
  saveSettings: typeof bridgeSaveSettings;
  saveProfiles: typeof bridgeSaveProfiles;
  saveCommands: typeof bridgeSaveCommands;
  saveLogging: typeof bridgeSaveLogging;
  saveConfigBundle: typeof bridgeSaveConfigBundle;
  deleteProfileRpc: typeof bridgeDeleteProfileRpc;
  serviceAction: typeof bridgeServiceAction;
  openLogs: typeof bridgeOpenLogs;
  exportLog: typeof bridgeExportLog;
  onInventory: typeof bridgeOnInventory;
  onStreamBatch: typeof bridgeOnStreamBatch;
  onApproval: typeof bridgeOnApproval;
  onTriggerHit: typeof bridgeOnTriggerHit;
  onServiceNotice: typeof bridgeOnServiceNotice;
  sessionPool: PortSessionPool;
  noticeStore: NoticeStore;
  layoutStore: LayoutStore;
  healthIntervalMs?: number;
}

const DEFAULT_HEALTH_INTERVAL_MS = 15_000;

function createInitialState(): HubState {
  return {
    initialized: false,
    serviceOnline: false,
    serviceBusy: false,
    serviceError: null,
    legacyServiceDetected: false,
    instanceId: '',
    version: pkg.version,
    versionWarning: null,
    logDirectory: '',
    defaultLogDirectory: '',
    portBusy: {},
    devices: [],
    openPorts: new Map(),
    mcpClients: [],
    profiles: new Map(),
    portProfiles: new Map(),
    settings: { ...DEFAULT_GLOBAL_SETTINGS, defaults: { ...DEFAULT_PORT_CONFIG } },
    terminalFontSize: DEFAULT_GLOBAL_SETTINGS.font_size,
    logging: { ...DEFAULT_LOGGING_CONFIG },
    commands: [],
    pendingApprovals: [],
  };
}

export class HubStore {
  private state: HubState = createInitialState();
  private listeners = new Set<() => void>();
  private deps: HubBridgeDeps;
  private unlisteners: UnlistenFn[] = [];
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private configSaveChain: Promise<void> = Promise.resolve();
  private initPromise: Promise<() => void> | null = null;
  private generation = 0;
  private inventoryRequest = 0;
  private stopped = false;

  constructor(deps?: Partial<HubBridgeDeps>) {
    this.deps = {
      ipcCall: bridgeIpcCall,
      getConfigBundle: bridgeGetConfigBundle,
      saveSettings: bridgeSaveSettings,
      saveProfiles: bridgeSaveProfiles,
      saveCommands: bridgeSaveCommands,
      saveLogging: bridgeSaveLogging,
      saveConfigBundle: bridgeSaveConfigBundle,
      deleteProfileRpc: bridgeDeleteProfileRpc,
      serviceAction: bridgeServiceAction,
      openLogs: bridgeOpenLogs,
      exportLog: bridgeExportLog,
      onInventory: bridgeOnInventory,
      onStreamBatch: bridgeOnStreamBatch,
      onApproval: bridgeOnApproval,
      onTriggerHit: bridgeOnTriggerHit,
      onServiceNotice: bridgeOnServiceNotice,
      sessionPool,
      noticeStore,
      layoutStore,
      healthIntervalMs: DEFAULT_HEALTH_INTERVAL_MS,
      ...deps,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): HubState => this.state;

  private setState(patch: Partial<HubState>): void {
    this.state = { ...this.state, ...patch };
    if (patch.devices || patch.profiles) {
      this.state.portProfiles = profilesByPort(this.state.devices, this.state.profiles.values());
    }
    for (const listener of this.listeners) listener();
  }

  private t() {
    return textFor(this.state.settings.language);
  }

  private setPortBusy(port: string, op: string | undefined): void {
    if (this.state.portBusy[port] === op) return;
    const nextBusy = { ...this.state.portBusy };
    if (op === undefined) {
      delete nextBusy[port];
    } else {
      nextBusy[port] = op;
    }
    this.setState({ portBusy: nextBusy });
  }

  private async withPortBusy<T>(port: string, op: string, task: () => Promise<T>): Promise<T> {
    this.setPortBusy(port, op);
    try {
      return await task();
    } catch (err) {
      const normalized = normalizeError(err);
      this.deps.noticeStore.pushError(normalized, this.t(), port);
      throw normalized;
    } finally {
      this.setPortBusy(port, undefined);
    }
  }

  private enqueueConfigSave<T>(task: () => Promise<T>): Promise<T> {
    const next = this.configSaveChain.then(task);
    this.configSaveChain = next.then(() => {}, () => {});
    return next;
  }

  /**
   * Applies an Inventory snapshot from `serialduo://inventory` or `list_ports`.
   * CRITICAL [F1]: NEVER auto-closes disconnected ports; preserves `connected: false`
   * and `item.error` so users and AI agents can inspect crash tail logs and errors.
   */
  applyInventory(inv: Inventory): void {
    this.inventoryRequest++;
    const nextOpen = new Map<string, PortSnapshot>();
    for (const snap of inv.open) {
      nextOpen.set(snap.port, snap);
      this.deps.sessionPool.syncSnapshot(snap);
    }
    const prevInstance = this.state.instanceId;
    const recovered = this.state.initialized && !this.state.serviceBusy &&
      (!this.state.serviceOnline || prevInstance !== inv.instance_id);
    if (inv.version_warning && inv.instance_id !== prevInstance) {
      this.deps.noticeStore.push({
        code: 'VERSION_WARNING',
        level: 'warn',
        toast: false,
        title: this.t()('版本差异提示', 'Version mismatch notice'),
        detail: inv.version_warning,
      });
    }
    this.setState({
      serviceOnline: true,
      serviceError: null,
      legacyServiceDetected: false,
      pendingApprovals: prevInstance && inv.instance_id !== prevInstance ? [] : this.state.pendingApprovals,
      instanceId: inv.instance_id,
      version: inv.version,
      versionWarning: inv.version_warning ?? null,
      logDirectory: inv.log_directory,
      defaultLogDirectory: inv.default_log_directory,
      devices: inv.available,
      openPorts: nextOpen,
      mcpClients: inv.mcp_clients,
    });
    if (recovered) {
      void this.loadConfig(this.generation).catch(err => this.deps.noticeStore.pushError(normalizeError(err), this.t()));
    }
  }

  private handleStreamBatch = (batch: StreamBatch): void => {
    const visible = new Set(this.deps.layoutStore.visiblePorts());
    this.deps.sessionPool.ingestBatch(batch, visible, this.state.settings);
    if (!this.state.settings.ai_findings) return;
    for (const event of batch.events) {
      if (event.kind !== 'marker') continue;
      const entry = aiNote(event);
      if (entry?.kind !== 'finding') continue;
      const t = this.t();
      this.deps.noticeStore.push({
        port: batch.port, code: 'AI_FINDING', level: entry.severity,
        toast: entry.severity === 'error',
        title: `[${batch.port}] ${t('AI 发现', 'AI finding')} · ${entry.client} · ${entry.label}`,
        detail: entry.note,
      });
    }
  };

  private handleApprovalEvent = (ev: ApprovalEvent): void => {
    if ('resolved' in ev && ev.resolved) {
      const next = this.state.pendingApprovals.filter(a => a.approval_id !== ev.approval_id);
      if (next.length !== this.state.pendingApprovals.length) {
        this.setState({ pendingApprovals: next });
      }
      return;
    }
    const req = ev as ApprovalRequest;
    const filtered = this.state.pendingApprovals.filter(a => a.approval_id !== req.approval_id);
    const next = [...filtered, req].sort((a, b) => a.expires_at_ms - b.expires_at_ms);
    this.setState({ pendingApprovals: next });
  };

  private handleTriggerHit = (hit: TriggerHit): void => {
    const visible = new Set(this.deps.layoutStore.visiblePorts());
    if (!visible.has(hit.port)) {
      this.deps.sessionPool.addUnread(hit.port, {
        errors: hit.severity === 'error' ? 1 : 0,
        warnings: hit.severity === 'warn' ? 1 : 0,
      });
    }
    if (hit.severity === 'error' || hit.severity === 'warn') {
      const t = this.t();
      this.deps.noticeStore.push({
        code: `TRIGGER_${hit.rule_id}`,
        port: hit.port,
        level: hit.severity,
        toast: hit.severity === 'error',
        title: t(`[${hit.port}] 命中规则：${hit.rule_name}`, `[${hit.port}] Trigger matched: ${hit.rule_name}`),
        detail: hit.matched_line,
      });
    }
  };

  private handleServiceNotice = (notice: ServiceNoticeEvent): void => {
    const t = this.t();
    if (notice.event === 'lock_revoked') {
      this.deps.noticeStore.push({
        code: 'LOCK_REVOKED',
        port: notice.port,
        level: 'warn',
        title: t(`[${notice.port}] 写锁已被接管`, `[${notice.port}] Write lock revoked`),
        detail: t(
          `${notice.data.new_holder} 已接管原 ${notice.data.previous_holder} 的写锁。`,
          `${notice.data.new_holder} took over write lock from ${notice.data.previous_holder}.`,
        ),
      });
    } else if (notice.event === 'suspend_timeout_warning') {
      this.deps.noticeStore.push({
        code: 'SUSPEND_TIMEOUT_WARNING',
        port: notice.port,
        level: 'warn',
        toast: false,
        title: t(`[${notice.port}] 烧录暂放时间较长`, `[${notice.port}] Port suspended for a long time`),
        detail: t(
          `原因：${notice.data.reason}。烧录完成后请记得点击「恢复连接」。`,
          `Reason: ${notice.data.reason}. Remember to resume the port once flashing finishes.`,
        ),
      });
    } else if (notice.event === 'security_reject') {
      this.deps.noticeStore.push({
        code: 'SECURITY_REJECT',
        port: notice.port,
        level: 'error',
        title: t(`[${notice.port}] 拦截可疑跨协议连接`, `[${notice.port}] Blocked suspicious cross-protocol request`),
        detail: `${notice.data.protocol} (${notice.data.peer}): ${notice.data.reason}`,
      });
    } else if (notice.event === 'auto_reconnected') {
      const label = notice.data.alias ? `${notice.port} (${notice.data.alias})` : notice.port;
      this.deps.noticeStore.push({
        code: 'AUTO_RECONNECTED',
        port: notice.port,
        level: 'success',
        title: t(`[${label}] 已自动重连`, `[${label}] Reconnected automatically`),
        detail: t('原设备已重新插入并恢复采集会话。', 'Original device re-attached and capture resumed.'),
      });
    } else if (notice.event === 'devices_changed') {
      if (!this.stopped && !this.state.serviceBusy) {
        void this.refresh({ silent: true });
      }
    } else if (notice.event === 'journal_overflow') {
      const dropped = notice.data.journal_dropped_events;
      this.deps.noticeStore.push({
        code: 'JOURNAL_OVERFLOW',
        port: notice.port,
        level: 'warn',
        title: t(`[${notice.port}] 日志写入队列饱和`, `[${notice.port}] Log write queue saturated`),
        detail: t(
          `已丢弃 ${dropped} 条日志记录以保持串口收发畅通。`,
          `Dropped ${dropped} log record(s) to keep serial I/O responsive.`,
        ),
      });
    }
  };

  private async loadConfig(generation: number): Promise<void> {
    const instance = this.state.instanceId;
    const bundle: ConfigBundle = await this.deps.getConfigBundle();
    if (this.generation !== generation || this.state.instanceId !== instance || !this.state.serviceOnline) return;
    const mergedSettings: GlobalSettings = {
      ...DEFAULT_GLOBAL_SETTINGS,
      ...bundle.settings,
      defaults: { ...DEFAULT_PORT_CONFIG, ...(bundle.settings.defaults ?? {}) },
      custom_highlights: Array.isArray(bundle.settings.custom_highlights) ? bundle.settings.custom_highlights : [],
    };
    this.setState({
      settings: mergedSettings,
      terminalFontSize: this.deps.layoutStore.savedTerminalFontSize(mergedSettings.font_size || DEFAULT_GLOBAL_SETTINGS.font_size),
      logging: { ...DEFAULT_LOGGING_CONFIG, ...bundle.logging },
      commands: bundle.commands,
      profiles: new Map(bundle.profiles.map(p => [p.id, p])),
    });
  }

  async init(): Promise<() => void> {
    if (this.initPromise) return this.initPromise;
    const generation = ++this.generation;
    const active = () => generation === this.generation;
    const dispose = () => { if (active()) this.dispose(); };
    this.initPromise = (async () => {
      migrateLegacyStorage();
      // Subscribe before opening the IPC connection, including during StrictMode remounts.
      const live = <T,>(fn: (event: T) => void) => (event: T) => {
        if (active() && !this.stopped) fn(event);
      };
      const channels = await Promise.allSettled([
        this.deps.onInventory(live(inv => this.applyInventory(inv))),
        this.deps.onStreamBatch(live(this.handleStreamBatch)),
        this.deps.onApproval(live(this.handleApprovalEvent)),
        this.deps.onTriggerHit(live(this.handleTriggerHit)),
        this.deps.onServiceNotice(live(this.handleServiceNotice)),
      ]);
      const unsubs = channels.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
      const failure = channels.find(r => r.status === 'rejected');
      if (!active() || failure) {
        for (const unsub of unsubs) unsub();
        if (active() && failure) {
          const serviceError = normalizeError(failure.reason);
          this.setState({ initialized: true, serviceError });
          this.deps.noticeStore.pushError(serviceError, this.t());
        }
        return dispose;
      }
      this.unlisteners = unsubs;
      const inv = await this.refresh();
      if (!active()) return dispose;
      if (inv) {
        try {
          await this.loadConfig(generation);
        } catch (err) {
          if (active()) this.deps.noticeStore.pushError(normalizeError(err), this.t());
        }
      }
      if (!active()) return dispose;
      this.setState({ initialized: true });
      const intervalMs = this.deps.healthIntervalMs ?? DEFAULT_HEALTH_INTERVAL_MS;
      if (intervalMs > 0) {
        this.healthTimer = setInterval(() => {
          if (active() && !this.stopped && !this.state.serviceBusy) {
            void this.refresh({ silent: true });
          }
        }, intervalMs);
      }
      return dispose;
    })();
    return this.initPromise;
  }

  dispose(): void {
    this.generation++;
    this.inventoryRequest++;
    this.initPromise = null;
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    for (const unsub of this.unlisteners) {
      try {
        unsub();
      } catch {
        // Ignore teardown errors.
      }
    }
    this.unlisteners = [];
  }

  async refresh(options: { silent?: boolean } = {}): Promise<Inventory | null> {
    const request = ++this.inventoryRequest;
    try {
      const inv = await this.deps.ipcCall<Inventory>('list_ports');
      if (request === this.inventoryRequest && !this.stopped) this.applyInventory(inv);
      return inv;
    } catch (err) {
      const normalized = normalizeError(err);
      if (request === this.inventoryRequest && !this.stopped) {
        this.setState({
          serviceOnline: false,
          serviceError: normalized,
          openPorts: new Map(),
          mcpClients: [],
          pendingApprovals: [],
          legacyServiceDetected: normalized.code === 'PROTOCOL_INCOMPATIBLE' && normalized.details?.service_protocol === 1,
        });
        if (!options.silent) {
          this.deps.noticeStore.pushError(normalized, this.t());
        }
      }
      return null;
    }
  }

  getProfileForPort(port: string): DeviceProfile | null {
    return this.state.portProfiles.get(port) ?? null;
  }

  async connectPort(
    portOrDevice: string | Device,
    config?: Partial<PortConfig>,
    options: {
      profile?: string;
      permission_policy?: PermissionPolicy;
      telnet_mode?: 'disabled' | 'read_only' | 'shared';
      raw_tcp?: boolean;
    } = {},
  ): Promise<PortSnapshot> {
    const port = typeof portOrDevice === 'string' ? portOrDevice : portOrDevice.port;
    const matchedDev =
      typeof portOrDevice === 'string'
        ? this.state.devices.find(d => d.port === port)
        : portOrDevice;
    const hwid = matchedDev?.hwid ?? '';

    return this.withPortBusy(port, 'connect', async () => {
      const previous = this.state.openPorts.get(port);
      if (previous && !previous.connected && !previous.suspended) {
        if (!matchedDev) {
          throw normalizeError({
            code: 'PORT_DISCONNECTED',
            message: 'Reconnect requires the device to be plugged in',
            details: { port },
          });
        }
        // Reject only when the original device had a known HWID and the replacement differs.
        if (previous.hwid && hwid !== previous.hwid) {
          throw normalizeError({
            code: 'HWID_MISMATCH',
            message: 'Reconnect requires the original device',
            details: { port, expected_hwid: previous.hwid, actual_hwid: hwid },
          });
        }
        // Only an explicit reconnect may retire a disconnected epoch. Inventory never closes it.
        await this.deps.ipcCall('close_port', { port, expected_epoch: previous.epoch, force: false });
      }
      const snap = await this.deps.ipcCall<PortSnapshot>('open_port', {
        port,
        ...(hwid ? { hwid } : {}),
        ...(config ? { config } : {}),
        ...(options.profile ? { profile: options.profile } : {}),
        ...(options.permission_policy ? { permission_policy: options.permission_policy } : {}),
        ...(options.telnet_mode ? { telnet_mode: options.telnet_mode } : {}),
        ...(typeof options.raw_tcp === 'boolean' ? { raw_tcp: options.raw_tcp } : {}),
      });
      const nextOpen = new Map(this.state.openPorts);
      nextOpen.set(snap.port, snap);
      this.deps.sessionPool.syncSnapshot(snap);
      this.setState({ openPorts: nextOpen, serviceOnline: true, serviceError: null });
      return snap;
    });
  }

  async closeTab(port: string, force = false): Promise<void> {
    if (this.state.openPorts.has(port)) await this.disconnectPort(port, { force });
    // The session or the selected pane may have changed while the close was pending.
    const layout = this.deps.layoutStore;
    const { panes } = layout.getSnapshot();
    if (this.state.openPorts.has(port) || !panes.includes(port)) return;
    if (layout.isSplit()) {
      layout.closeSplit(panes[0] === port ? 1 : 0);
      if (layout.activePort()) return;
    }
    layout.selectPort(this.state.openPorts.keys().next().value ?? '');
  }

  async disconnectPort(port: string, options: { force?: boolean } = {}): Promise<void> {
    const existing = this.state.openPorts.get(port);
    return this.withPortBusy(port, 'disconnect', async () => {
      await this.deps.ipcCall('close_port', {
        port,
        expected_epoch: extractEpoch(existing),
        force: options.force ?? false,
      });
      if (this.state.openPorts.get(port)?.epoch !== existing?.epoch) return;
      const nextOpen = new Map(this.state.openPorts);
      nextOpen.delete(port);
      this.setState({ openPorts: nextOpen });
    });
  }

  async reconfigurePort(port: string, patch: Partial<PortConfig>): Promise<void> {
    const existing = this.state.openPorts.get(port);
    const hwid = existing?.hwid ?? this.state.devices.find(d => d.port === port)?.hwid;
    return this.withPortBusy(port, 'reconfigure', async () => {
      const res = await this.deps.ipcCall<{ config?: PortConfig }>('reconfigure_port', {
        port,
        expected_epoch: extractEpoch(existing),
        ...patch,
      });
      const current = this.state.openPorts.get(port);
      if (current && current.epoch === existing?.epoch && res?.config) {
        if (patch.baudrate !== undefined) {
          this.deps.layoutStore.rememberBaudrate(portConfigKey(port, hwid), res.config.baudrate);
        }
        const nextOpen = new Map(this.state.openPorts);
        nextOpen.set(port, { ...current, config: res.config });
        this.setState({ openPorts: nextOpen });
      }
    });
  }

  async controlLines(
    port: string,
    args: {
      dtr?: boolean;
      rts?: boolean;
      preset?: Exclude<ResetPreset, 'none'>;
      steps?: { dtr: boolean; rts: boolean; hold_ms: number }[];
    },
  ): Promise<{ port: string; dtr: boolean; rts: boolean; boot_id: number; cursor_end: string }> {
    const existing = this.state.openPorts.get(port);
    return this.withPortBusy(port, 'control_lines', async () => {
      const res = await this.deps.ipcCall<{
        port: string;
        dtr: boolean;
        rts: boolean;
        boot_id: number;
        cursor_end: string;
      }>('control_lines', {
        port,
        expected_epoch: extractEpoch(existing),
        ...args,
      });
      const current = this.state.openPorts.get(port);
      if (current && current.epoch === existing?.epoch) {
        const nextOpen = new Map(this.state.openPorts);
        nextOpen.set(port, {
          ...current,
          boot_id: res.boot_id,
          cursor_end: res.cursor_end,
          config: { ...current.config, dtr: res.dtr, rts: res.rts },
        });
        this.setState({ openPorts: nextOpen });
      }
      return res;
    });
  }

  async sendBreak(
    port: string,
    durationMs = 250,
  ): Promise<{ port: string; duration_ms: number; boot_id: number; cursor_end: string }> {
    const existing = this.state.openPorts.get(port);
    return this.withPortBusy(port, 'send_break', async () => {
      const res = await this.deps.ipcCall<{
        port: string;
        duration_ms: number;
        boot_id: number;
        cursor_end: string;
      }>('send_break', {
        port,
        duration_ms: durationMs,
        expected_epoch: extractEpoch(existing),
      });
      const current = this.state.openPorts.get(port);
      if (current && current.epoch === existing?.epoch) {
        const nextOpen = new Map(this.state.openPorts);
        nextOpen.set(port, {
          ...current,
          boot_id: res.boot_id,
          cursor_end: res.cursor_end,
        });
        this.setState({ openPorts: nextOpen });
      }
      return res;
    });
  }

  async suspendPort(
    port: string,
    reason = 'flashing',
    options: { timeout_seconds?: number; force?: boolean } = {},
  ): Promise<void> {
    const existing = this.state.openPorts.get(port);
    return this.withPortBusy(port, 'suspend', async () => {
      await this.deps.ipcCall('suspend_port', {
        port,
        reason,
        timeout_seconds: options.timeout_seconds ?? 300,
        force: options.force ?? false,
        expected_epoch: extractEpoch(existing),
      });
      const current = this.state.openPorts.get(port);
      if (current && current.epoch === existing?.epoch) {
        const nextOpen = new Map(this.state.openPorts);
        nextOpen.set(port, {
          ...current,
          connected: false,
          suspended: true,
          suspend_reason: reason,
        });
        this.setState({ openPorts: nextOpen });
      }
    });
  }

  async resumePort(port: string, options: { verify_hwid?: boolean } = {}): Promise<void> {
    const existing = this.state.openPorts.get(port);
    return this.withPortBusy(port, 'resume', async () => {
      await this.deps.ipcCall('resume_port', {
        port,
        verify_hwid: options.verify_hwid ?? true,
        expected_epoch: extractEpoch(existing),
      });
      const current = this.state.openPorts.get(port);
      if (current && current.epoch === existing?.epoch) {
        const nextOpen = new Map(this.state.openPorts);
        nextOpen.set(port, {
          ...current,
          connected: true,
          suspended: false,
          suspend_reason: null,
          error: null,
        });
        this.setState({ openPorts: nextOpen });
      }
    });
  }

  async setPermissionPolicy(port: string, policy: PermissionPolicy): Promise<void> {
    const existing = this.state.openPorts.get(port);
    return this.withPortBusy(port, 'permission', async () => {
      const res = await this.deps.ipcCall<{
        port?: string;
        permission_policy?: PermissionPolicy;
        input_mode?: 'shared' | 'locked';
        write_lock?: string | null;
        write_lock_name?: string | null;
        write_lock_expires_at_ms?: number | null;
      }>('set_permission_policy', {
        port,
        policy,
        expected_epoch: extractEpoch(existing),
        take_lock: true,
        release_lock: true,
      });
      const hasLockFields = res && typeof res === 'object' && 'write_lock' in res;
      let patch: Partial<PortSnapshot> = { permission_policy: res?.permission_policy ?? policy };
      if (hasLockFields) {
        patch = {
          ...patch,
          input_mode: res.input_mode ?? (res.write_lock ? 'locked' : 'shared'),
          write_lock: res.write_lock ?? null,
          write_lock_name: res.write_lock_name ?? null,
          write_lock_expires_at_ms: res.write_lock_expires_at_ms ?? null,
        };
      } else if (policy === 'exclusive' && !existing?.write_lock) {
        // Fallback for older 2.3.0 daemons that do not auto-grant GUI write lock on exclusive
        const lockRes = await this.deps.ipcCall<{
          input_mode: 'shared' | 'locked';
          write_lock: string | null;
          expires_at_ms?: number | null;
        }>('lock_port', {
          port,
          expected_epoch: extractEpoch(existing),
          target: 'gui',
        });
        patch = {
          ...patch,
          input_mode: lockRes?.input_mode ?? 'locked',
          write_lock: lockRes?.write_lock ?? 'gui',
          write_lock_name: 'SerialDuo Desktop',
          write_lock_expires_at_ms: lockRes?.expires_at_ms ?? null,
        };
      } else if (policy !== 'exclusive' && existing?.write_lock === 'gui') {
        await this.deps.ipcCall('unlock_port', {
          port,
          expected_epoch: extractEpoch(existing),
        });
        patch = {
          ...patch,
          input_mode: 'shared',
          write_lock: null,
          write_lock_name: null,
          write_lock_expires_at_ms: null,
        };
      }
      const current = this.state.openPorts.get(port);
      if (current && current.epoch === existing?.epoch) {
        const nextOpen = new Map(this.state.openPorts);
        nextOpen.set(port, { ...current, ...patch });
        this.setState({ openPorts: nextOpen });
      }
    });
  }

  async lockPort(port: string, options: { ttl_seconds?: number; force_takeover?: boolean; target?: string } = {}): Promise<void> {
    const expected = extractEpoch(this.state.openPorts.get(port));
    return this.withPortBusy(port, 'lock', () => this.requestLock(port, expected, options));
  }

  private async requestLock(port: string, expected: string | undefined, options: { ttl_seconds?: number; force_takeover?: boolean; target?: string }) {
    if (!expected || extractEpoch(this.state.openPorts.get(port)) !== expected) {
      throw new Error(this.t()('串口会话已变化，请重试。', 'Port session changed. Please retry.'));
    }
    const res = await this.deps.ipcCall<{
      input_mode: 'shared' | 'locked';
      write_lock: string | null;
      expires_at_ms?: number | null;
    }>('lock_port', {
      port,
      expected_epoch: expected,
      ...options,
    });
    const current = this.state.openPorts.get(port);
    if (current && extractEpoch(current) === expected) {
      const nextOpen = new Map(this.state.openPorts);
      nextOpen.set(port, {
        ...current,
        input_mode: res.input_mode,
        write_lock: res.write_lock,
        write_lock_name: res.write_lock === 'gui' ? 'SerialDuo Desktop' : current.clients.find(c => c.id === res.write_lock)?.name ?? res.write_lock,
        write_lock_expires_at_ms: res.expires_at_ms ?? null,
        permission_policy: options.force_takeover ? 'exclusive' : current.permission_policy,
      });
      this.setState({ openPorts: nextOpen });
    }
  }

  async unlockPort(port: string, options: { target?: string } = {}): Promise<void> {
    const existing = this.state.openPorts.get(port);
    return this.withPortBusy(port, 'unlock', async () => {
      await this.deps.ipcCall('unlock_port', {
        port,
        expected_epoch: extractEpoch(existing),
        ...options,
      });
      const current = this.state.openPorts.get(port);
      if (current && current.epoch === existing?.epoch) {
        const nextOpen = new Map(this.state.openPorts);
        nextOpen.set(port, {
          ...current,
          input_mode: 'shared',
          write_lock: null,
          write_lock_name: null,
          write_lock_expires_at_ms: null,
        });
        this.setState({ openPorts: nextOpen });
      }
    });
  }

  async disconnectClient(port: string, clientId: string): Promise<void> {
    const existing = this.state.openPorts.get(port);
    return this.withPortBusy(port, 'disconnect_client', async () => {
      await this.deps.ipcCall('disconnect_client', {
        port,
        client_id: clientId,
        expected_epoch: extractEpoch(existing),
      });
      const current = this.state.openPorts.get(port);
      if (current && current.epoch === existing?.epoch) {
        const nextClients = current.clients.filter(c => c.id !== clientId);
        const nextOpen = new Map(this.state.openPorts);
        nextOpen.set(port, {
          ...current,
          clients: nextClients,
          terminal_clients: nextClients.filter(c => c.role === 'telnet' || c.role === 'raw_tcp').length,
        });
        this.setState({ openPorts: nextOpen });
      }
    });
  }

  async abortExecution(
    port: string,
    execId?: string,
    options: { forceTakeover?: boolean } = {},
  ): Promise<number> {
    const existing = this.state.openPorts.get(port);
    const expected = extractEpoch(existing);
    const t = this.t();
    const takeover = () => this.requestLock(port, expected, { force_takeover: true });
    return this.withPortBusy(port, 'abort', async () => {
      if (!existing || !expected) throw new Error(t('串口会话已结束。', 'Port session ended.'));
      let retryLock = false;
      if (options.forceTakeover) {
        // Lock first for exclusive executions. A sequence may hold the writer until cancelled.
        try {
          await takeover();
        } catch (err) {
          if (normalizeError(err).code !== 'PORT_BUSY') throw err;
          retryLock = true;
        }
      }
      const { cancelled } = await this.deps.ipcCall<{ cancelled: number }>('cancel_execution', {
        port,
        ...(execId ? { exec_id: execId } : {}),
        expected_epoch: expected,
      });
      const current = this.state.openPorts.get(port);
      if (cancelled > 0 && current && extractEpoch(current) === expected) {
        const ids = new Set(execId ? [execId] : existing.active_executions.map(ex => ex.exec_id));
        const nextOpen = new Map(this.state.openPorts);
        nextOpen.set(port, { ...current, active_executions: current.active_executions.filter(ex => !ids.has(ex.exec_id)) });
        this.setState({ openPorts: nextOpen });
      }
      const title = cancelled > 0
        ? t(`已请求中止 ${cancelled} 项执行`, `Requested cancellation of ${cancelled} execution(s)`)
        : t('没有匹配的执行', 'No matching execution');
      if (retryLock) {
        const delays = [30, 80, 160, 320];
        for (let i = 0; ; i++) {
          try {
            await takeover();
            break;
          } catch (err) {
            if (i === delays.length || normalizeError(err).code !== 'PORT_BUSY') {
              this.deps.noticeStore.push({ level: 'warn', port, title, detail: t('写锁接管失败', 'Write lock takeover failed') });
              throw err;
            }
            await new Promise(resolve => setTimeout(resolve, delays[i]));
          }
        }
      }
      this.deps.noticeStore.push({
        level: 'info', port, title,
        detail: options.forceTakeover ? t('已接管写锁', 'Write lock acquired') : undefined,
      });
      return cancelled;
    });
  }

  async resolveApproval(decision: ApprovalDecision): Promise<void> {
    try {
      await this.deps.ipcCall('resolve_approval', { ...decision });
      const next = this.state.pendingApprovals.filter(a => a.approval_id !== decision.approval_id);
      if (next.length !== this.state.pendingApprovals.length) {
        this.setState({ pendingApprovals: next });
      }
    } catch (err) {
      const normalized = normalizeError(err);
      this.deps.noticeStore.pushError(normalized, this.t());
      throw normalized;
    }
  }

  async triggerDemoApproval(port?: string): Promise<ApprovalRequest> {
    try {
      return await this.deps.ipcCall<ApprovalRequest>('demo_trigger_approval', {
        ...(port ? { port } : {}),
      });
    } catch (err) {
      const normalized = normalizeError(err);
      this.deps.noticeStore.pushError(normalized, this.t(), port);
      throw normalized;
    }
  }

  async addMarker(
    port: string,
    label: string,
    options: { note?: string; severity?: 'info' | 'warn' | 'error'; create_incident?: boolean } = {},
  ): Promise<{
    port: string;
    seq: number;
    boot_id: number;
    ts_ms: number;
    incident_id?: string | null;
    incident_resource_uri?: string | null;
  }> {
    return this.withPortBusy(port, 'marker', () =>
      this.deps.ipcCall('add_marker', {
        port,
        label,
        note: options.note ?? '',
        severity: options.severity ?? 'info',
        create_incident: options.create_incident ?? false,
      }),
    );
  }

  async createIncident(
    port: string,
    options: { label?: string; note?: string; severity?: 'info' | 'warn' | 'error' } = {},
  ): Promise<IncidentBundle> {
    return this.withPortBusy(port, 'incident', () =>
      this.deps.ipcCall<IncidentBundle>('create_incident_bundle', {
        port,
        label: options.label ?? 'Incident snapshot',
        note: options.note ?? '',
        severity: options.severity ?? 'error',
      }),
    );
  }

  async sendText(
    port: string,
    text: string,
    newline: LineEnding,
    encoding: Encoding = 'utf-8',
    options: { char_delay_ms?: number; line_delay_ms?: number } = {},
  ): Promise<{ port: string; written: number; write_sequence: number; cursor_end: string }> {
    const existing = this.state.openPorts.get(port);
    try {
      return await this.deps.ipcCall('send', {
        port,
        text,
        newline,
        encoding,
        expected_epoch: extractEpoch(existing),
        ...(options.char_delay_ms && options.char_delay_ms > 0 ? { char_delay_ms: options.char_delay_ms } : {}),
        ...(options.line_delay_ms && options.line_delay_ms > 0 ? { line_delay_ms: options.line_delay_ms } : {}),
      });
    } catch (err) {
      const normalized = normalizeError(err);
      this.deps.noticeStore.pushError(normalized, this.t(), port);
      throw normalized;
    }
  }

  async sendBytes(
    port: string,
    base64Data: string,
    options: { char_delay_ms?: number; line_delay_ms?: number } = {},
  ): Promise<{ port: string; written: number; write_sequence: number; cursor_end: string }> {
    const existing = this.state.openPorts.get(port);
    try {
      return await this.deps.ipcCall('send_bytes', {
        port,
        base64_data: base64Data,
        expected_epoch: extractEpoch(existing),
        ...(options.char_delay_ms && options.char_delay_ms > 0 ? { char_delay_ms: options.char_delay_ms } : {}),
        ...(options.line_delay_ms && options.line_delay_ms > 0 ? { line_delay_ms: options.line_delay_ms } : {}),
      });
    } catch (err) {
      const normalized = normalizeError(err);
      this.deps.noticeStore.pushError(normalized, this.t(), port);
      throw normalized;
    }
  }

  async listIncidents(args: { port?: string; limit?: number } = {}): Promise<{ incidents: IncidentSummary[] }> {
    try {
      return await bridgeListIncidents(args);
    } catch (err) {
      const normalized = normalizeError(err);
      this.deps.noticeStore.pushError(normalized, this.t(), args.port);
      throw normalized;
    }
  }

  async readIncident(incidentId: string): Promise<IncidentBundle> {
    try {
      return await bridgeReadIncident(incidentId);
    } catch (err) {
      const normalized = normalizeError(err);
      this.deps.noticeStore.pushError(normalized, this.t());
      throw normalized;
    }
  }

  async deleteIncident(port: string, incidentId: string): Promise<void> {
    try {
      await bridgeDeleteIncident(port, incidentId);
    } catch (err) {
      const normalized = normalizeError(err);
      this.deps.noticeStore.pushError(normalized, this.t(), port);
      throw normalized;
    }
  }

  async listCaptures(port: string): Promise<{ port: string; captures: CaptureEntry[] }> {
    try {
      return await bridgeListCaptures(port);
    } catch (err) {
      const normalized = normalizeError(err);
      this.deps.noticeStore.pushError(normalized, this.t(), port);
      throw normalized;
    }
  }

  async readCapture(args: ReadCaptureArgs): Promise<ReadCaptureResponse> {
    try {
      return await bridgeReadCapture(args);
    } catch (err) {
      const normalized = normalizeError(err);
      this.deps.noticeStore.pushError(normalized, this.t(), args.port);
      throw normalized;
    }
  }

  async searchCapture(args: SearchCaptureArgs): Promise<SearchCaptureResponse> {
    try {
      return await bridgeSearchCapture(args);
    } catch (err) {
      const normalized = normalizeError(err);
      this.deps.noticeStore.pushError(normalized, this.t(), args.port);
      throw normalized;
    }
  }

  async pruneCaptures(args: PruneCapturesArgs): Promise<{ port: string; removed: string[] }> {
    try {
      return await bridgePruneCaptures(args);
    } catch (err) {
      const normalized = normalizeError(err);
      this.deps.noticeStore.pushError(normalized, this.t(), args.port);
      throw normalized;
    }
  }

  async diffBoots(args: BootDiffArgs): Promise<BootDiffResponse> {
    try {
      return await bridgeDiffBoots(args);
    } catch (err) {
      const normalized = normalizeError(err);
      this.deps.noticeStore.pushError(normalized, this.t(), args.port);
      throw normalized;
    }
  }

  async searchHistory(args: SearchHistoryArgs): Promise<SearchHistoryResponse> {
    try {
      return await this.deps.ipcCall<SearchHistoryResponse>(
        'search_history',
        args as unknown as Record<string, unknown>,
      );
    } catch (err) {
      const normalized = normalizeError(err);
      if (normalized.code !== 'INVALID_PARAMS' || normalized.details?.field !== 'keyword') {
        this.deps.noticeStore.pushError(normalized, this.t(), args.port);
      }
      throw normalized;
    }
  }

  adjustTerminalFontSize(step: -1 | 1): void {
    const size = Math.max(10, Math.min(24, this.state.terminalFontSize + step));
    if (size === this.state.terminalFontSize) return;
    this.deps.layoutStore.rememberTerminalFontSize(this.state.settings.font_size, size);
    this.setState({ terminalFontSize: size });
  }

  async saveSettings(
    nextOrUpdater: GlobalSettings | ((prev: GlobalSettings) => GlobalSettings),
  ): Promise<void> {
    return this.enqueueConfigSave(async () => {
      const previousSize = this.state.terminalFontSize;
      const next =
        typeof nextOrUpdater === 'function' ? nextOrUpdater(this.state.settings) : nextOrUpdater;
      try {
        await this.deps.saveSettings(next);
        // Keep wheel changes made while the settings request was in flight.
        const fontEdited = typeof nextOrUpdater !== 'function' || next.font_size !== this.state.settings.font_size;
        const terminalFontSize = fontEdited && this.state.terminalFontSize === previousSize
          ? next.font_size : this.state.terminalFontSize;
        this.deps.layoutStore.rememberTerminalFontSize(next.font_size, terminalFontSize);
        this.setState({ settings: next, terminalFontSize });
        if (!next.ai_findings) {
          for (const item of this.deps.noticeStore.getSnapshot().toasts) {
            if (item.code === 'AI_FINDING') this.deps.noticeStore.dismissToast(item.id);
          }
        }
      } catch (err) {
        const normalized = normalizeError(err);
        this.deps.noticeStore.pushError(normalized, this.t());
        throw normalized;
      }
    });
  }

  async upsertProfile(profile: DeviceProfile): Promise<void> {
    return this.enqueueConfigSave(async () => {
      const nextMap = new Map(this.state.profiles);
      nextMap.set(profile.id, profile);
      const list = [...nextMap.values()];
      try {
        await this.deps.saveProfiles(list);
        this.setState({ profiles: nextMap });
      } catch (err) {
        const normalized = normalizeError(err);
        this.deps.noticeStore.pushError(normalized, this.t());
        throw normalized;
      }
    });
  }

  async deleteProfile(
    profileId: string,
    commandAction: 'unlink_to_global' | 'delete' = 'unlink_to_global',
  ): Promise<{ deleted: string; affected_commands: number }> {
    return this.enqueueConfigSave(async () => {
      if (!this.state.profiles.has(profileId)) {
        return { deleted: profileId, affected_commands: 0 };
      }
      try {
        const res = await this.deps.deleteProfileRpc(profileId, commandAction, {
          profiles: [...this.state.profiles.values()],
          commands: this.state.commands,
        });
        const nextMap = new Map(this.state.profiles);
        nextMap.delete(profileId);
        const nextCommands =
          res.commands ??
          (commandAction === 'delete'
            ? this.state.commands.filter(c => c.profile_id !== profileId)
            : this.state.commands.map(c => (c.profile_id === profileId ? { ...c, profile_id: null } : c)));
        this.setState({ profiles: nextMap, commands: nextCommands });
        return { deleted: res.deleted, affected_commands: res.affected_commands };
      } catch (err) {
        const normalized = normalizeError(err);
        this.deps.noticeStore.pushError(normalized, this.t());
        throw normalized;
      }
    });
  }

  async saveConfigBundle(bundle: Partial<ConfigBundle>): Promise<void> {
    return this.enqueueConfigSave(async () => {
      const previousSize = this.state.terminalFontSize;
      try {
        await this.deps.saveConfigBundle(bundle);
        const patch: Partial<HubState> = {};
        if (bundle.settings) {
          const next = bundle.settings;
          const fontEdited = next.font_size !== this.state.settings.font_size;
          const terminalFontSize =
            fontEdited && this.state.terminalFontSize === previousSize
              ? next.font_size
              : this.state.terminalFontSize;
          this.deps.layoutStore.rememberTerminalFontSize(next.font_size, terminalFontSize);
          patch.settings = next;
          patch.terminalFontSize = terminalFontSize;
          if (!next.ai_findings) {
            for (const item of this.deps.noticeStore.getSnapshot().toasts) {
              if (item.code === 'AI_FINDING') this.deps.noticeStore.dismissToast(item.id);
            }
          }
        }
        if (bundle.logging) patch.logging = bundle.logging;
        if (bundle.profiles) patch.profiles = new Map(bundle.profiles.map(p => [p.id, p]));
        if (bundle.commands) patch.commands = bundle.commands;
        if (Object.keys(patch).length > 0) this.setState(patch);
      } catch (err) {
        const normalized = normalizeError(err);
        this.deps.noticeStore.pushError(normalized, this.t());
        throw normalized;
      }
    });
  }

  async saveCommands(
    nextOrUpdater: CommandPresetItem[] | ((prev: CommandPresetItem[]) => CommandPresetItem[]),
  ): Promise<void> {
    return this.enqueueConfigSave(async () => {
      const next =
        typeof nextOrUpdater === 'function' ? nextOrUpdater(this.state.commands) : nextOrUpdater;
      try {
        await this.deps.saveCommands(next);
        this.setState({ commands: next });
      } catch (err) {
        const normalized = normalizeError(err);
        this.deps.noticeStore.pushError(normalized, this.t());
        throw normalized;
      }
    });
  }

  async saveLogging(
    nextOrUpdater: LoggingConfig | ((prev: LoggingConfig) => LoggingConfig),
  ): Promise<void> {
    return this.enqueueConfigSave(async () => {
      const next =
        typeof nextOrUpdater === 'function' ? nextOrUpdater(this.state.logging) : nextOrUpdater;
      try {
        await this.deps.saveLogging(next);
        this.setState({ logging: next });
      } catch (err) {
        const normalized = normalizeError(err);
        this.deps.noticeStore.pushError(normalized, this.t());
        throw normalized;
      }
    });
  }

  /**
   * Controls the shared background daemon.
   * Note [F9 / BC-08]: `stop` stops the daemon ONLY and leaves the desktop window open in offline state.
   */
  async serviceAction(
    action: ServiceActionKind,
    options: { force?: boolean } = {},
  ): Promise<void> {
    if (this.state.serviceBusy) return;
    this.setState({ serviceBusy: true });
    try {
      await this.deps.serviceAction(action, options);
      this.stopped = action === 'stop' || action === 'stop_legacy';
      this.inventoryRequest++;
      if (this.stopped) {
        this.setState({
          serviceOnline: false,
          devices: [],
          openPorts: new Map(),
          mcpClients: [],
          pendingApprovals: [],
          legacyServiceDetected: false,
          serviceError: null,
        });
      } else {
        await this.refresh();
        await this.loadConfig(this.generation);
      }
    } catch (err) {
      const normalized = normalizeError(err);
      this.setState({ serviceError: normalized });
      this.deps.noticeStore.pushError(normalized, this.t());
      throw normalized;
    } finally {
      this.setState({ serviceBusy: false });
    }
  }

  async openLogs(port?: string): Promise<void> {
    try {
      await this.deps.openLogs(port);
    } catch (err) {
      const normalized = normalizeError(err);
      this.deps.noticeStore.pushError(normalized, this.t(), port);
      throw normalized;
    }
  }

  async exportLog(args: ExportLogArgs): Promise<void> {
    try {
      await this.deps.exportLog(args);
    } catch (err) {
      const normalized = normalizeError(err);
      this.deps.noticeStore.pushError(normalized, this.t(), args.port);
      throw normalized;
    }
  }

  reset(): void {
    this.dispose();
    this.state = createInitialState();
    for (const listener of this.listeners) listener();
  }
}

export function createHubStore(deps?: Partial<HubBridgeDeps>): HubStore {
  return new HubStore(deps);
}

export const hubStore = createHubStore();

export function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
  }
  return true;
}

export function useHubSelector<T>(
  selector: (state: HubState) => T,
  equalityFn: (a: T, b: T) => boolean = shallowEqual,
): T {
  const cacheRef = useRef<{ hasValue: boolean; value: T }>({ hasValue: false, value: undefined as T });
  return useSyncExternalStore(
    hubStore.subscribe,
    () => {
      const next = selector(hubStore.getSnapshot());
      if (cacheRef.current.hasValue && equalityFn(cacheRef.current.value, next)) {
        return cacheRef.current.value;
      }
      cacheRef.current = { hasValue: true, value: next };
      return next;
    },
    () => selector(hubStore.getSnapshot()),
  );
}

export function useHubStore(): HubState;
export function useHubStore<T>(selector: (state: HubState) => T): T;
export function useHubStore<T = HubState>(selector?: (state: HubState) => T): T {
  return useSyncExternalStore(
    hubStore.subscribe,
    () => (selector ? selector(hubStore.getSnapshot()) : (hubStore.getSnapshot() as unknown as T)),
    () => (selector ? selector(hubStore.getSnapshot()) : (hubStore.getSnapshot() as unknown as T)),
  );
}

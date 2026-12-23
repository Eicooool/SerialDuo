import { useSyncExternalStore } from 'react';
import { canWrite, type PortConfig, type PortSnapshot } from '../bridge';
import { RAIL_WIDTH, clampRailWidth } from '../ui/split';

export type SplitDirection = 'horizontal' | 'vertical';
export type DiagnosticsTab = 'incidents' | 'captures' | 'diff';
export type InspectorTab = 'collab' | 'hardware' | 'diagnostics' | 'commands';

export interface LayoutState {
  panes: [string, string?];
  splitDirection: SplitDirection;
  splitRatio: number;
  activePane: 0 | 1;
  paneMaximized: boolean;
  broadcast: boolean;
  railCollapsed: boolean;
  railWidth: number;
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;
  commandPaletteOpen: boolean;
  plotHeight: number;
  noticeDrawerOpen: boolean;
  showOfflineWithLogs: boolean;
  skipTabCloseConfirm: boolean;
  diagnosticsOpen: boolean;
  diagnosticsTab: DiagnosticsTab;
  diagnosticsPort: string;
  profileManagerOpen: boolean;
  profileManagerPort: string | null;
}

const STORAGE_KEY = 'serialduo:v3:layout';
const ZOOM_KEY = 'serialduo:v3:terminal-zoom';

export const PLOT_HEIGHT = { min: 120, max: 420, default: 200 } as const;
export const SPLIT_RATIO = { min: 20, max: 80, default: 50 } as const;

export function clampPlotHeight(height: number): number {
  if (!Number.isFinite(height)) return PLOT_HEIGHT.default;
  return Math.max(PLOT_HEIGHT.min, Math.min(PLOT_HEIGHT.max, Math.round(height)));
}

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return SPLIT_RATIO.default;
  return Math.max(SPLIT_RATIO.min, Math.min(SPLIT_RATIO.max, Math.round(ratio * 10) / 10));
}

export function portConfigKey(port: string, hwid?: string | null): string {
  return `${port}:${hwid ?? ''}`;
}

export function broadcastTargets(
  [first, second]: LayoutState['panes'],
  openPorts: ReadonlyMap<string, PortSnapshot>,
): [string, string] | [] {
  if (!first || !second || first === second) return [];
  if (!canWrite(openPorts.get(first)) || !canWrite(openPorts.get(second))) return [];
  return [first, second];
}

const DEFAULT_LAYOUT: LayoutState = {
  panes: [''],
  splitDirection: 'horizontal',
  splitRatio: SPLIT_RATIO.default,
  activePane: 0,
  paneMaximized: false,
  broadcast: false,
  railCollapsed: true,
  railWidth: RAIL_WIDTH.default,
  inspectorOpen: true,
  inspectorTab: 'diagnostics',
  commandPaletteOpen: false,
  plotHeight: PLOT_HEIGHT.default,
  noticeDrawerOpen: false,
  showOfflineWithLogs: false,
  skipTabCloseConfirm: false,
  diagnosticsOpen: false,
  diagnosticsTab: 'incidents',
  diagnosticsPort: '',
  profileManagerOpen: false,
  profileManagerPort: null,
};

function readPersistedLayout(storage?: Storage): Partial<LayoutState> {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    const raw = store?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<LayoutState>;
    const out: Partial<LayoutState> = {};
    if (parsed.splitDirection === 'horizontal' || parsed.splitDirection === 'vertical') {
      out.splitDirection = parsed.splitDirection;
    }
    if (typeof parsed.splitRatio === 'number') {
      out.splitRatio = clampSplitRatio(parsed.splitRatio);
    }
    if (typeof parsed.railCollapsed === 'boolean') {
      out.railCollapsed = parsed.railCollapsed;
    }
    if (typeof parsed.railWidth === 'number') {
      out.railWidth = clampRailWidth(parsed.railWidth);
    }
    if (typeof parsed.inspectorOpen === 'boolean') {
      out.inspectorOpen = parsed.inspectorOpen;
    }
    if (
      parsed.inspectorTab === 'collab' ||
      parsed.inspectorTab === 'hardware' ||
      parsed.inspectorTab === 'diagnostics' ||
      parsed.inspectorTab === 'commands'
    ) {
      out.inspectorTab = parsed.inspectorTab;
    }
    if (typeof parsed.plotHeight === 'number') {
      out.plotHeight = clampPlotHeight(parsed.plotHeight);
    }
    if (typeof parsed.showOfflineWithLogs === 'boolean') {
      out.showOfflineWithLogs = parsed.showOfflineWithLogs;
    }
    out.skipTabCloseConfirm = parsed.skipTabCloseConfirm === true;
    return out;
  } catch {
    return {};
  }
}

function persistLayout(state: LayoutState, storage?: Storage): void {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    store?.setItem(
      STORAGE_KEY,
      JSON.stringify({
        splitDirection: state.splitDirection,
        splitRatio: state.splitRatio,
        railCollapsed: state.railCollapsed,
        railWidth: state.railWidth,
        inspectorOpen: state.inspectorOpen,
        inspectorTab: state.inspectorTab,
        plotHeight: state.plotHeight,
        showOfflineWithLogs: state.showOfflineWithLogs,
        skipTabCloseConfirm: state.skipTabCloseConfirm,
      }),
    );
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export class LayoutStore {
  private state: LayoutState;
  private listeners = new Set<() => void>();
  private storage?: Storage;

  constructor(storage?: Storage) {
    this.storage = storage;
    this.state = {
      ...DEFAULT_LAYOUT,
      ...readPersistedLayout(storage),
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): LayoutState => this.state;

  savedTerminalFontSize(base: number): number {
    try {
      const store = this.storage ?? localStorage;
      const raw = store.getItem(ZOOM_KEY);
      if (!raw) return base;
      const saved = JSON.parse(raw);
      if (saved?.base === base && Number.isInteger(saved.size) && saved.size >= 10 && saved.size <= 24) {
        return saved.size;
      }
      store.removeItem(ZOOM_KEY);
    } catch {
      // Use the configured size if storage is unavailable or corrupt.
    }
    return base;
  }

  rememberTerminalFontSize(base: number, size: number): void {
    try {
      const store = this.storage ?? localStorage;
      if (base === size) store.removeItem(ZOOM_KEY);
      else store.setItem(ZOOM_KEY, JSON.stringify({ base, size }));
    } catch {
      // Zoom still works for this window when storage is unavailable.
    }
  }

  withSavedBaudrate(key: string, base: PortConfig): PortConfig {
    try {
      const saved = (this.storage ?? localStorage).getItem(`serialduo:v3:baud:${key}`);
      if (saved && /^\d{1,7}$/.test(saved)) {
        const baudrate = Number(saved);
        if (baudrate >= 50 && baudrate <= 4_000_000) return { ...base, baudrate };
      }
    } catch {
      // Storage can be unavailable in a restricted WebView.
    }
    return base;
  }

  rememberBaudrate(key: string, baudrate: number): void {
    try {
      (this.storage ?? localStorage).setItem(`serialduo:v3:baud:${key}`, String(baudrate));
    } catch {
      // A storage failure must not turn a successful port change into an error.
    }
  }

  private update(next: LayoutState): void {
    this.state = next;
    persistLayout(next, this.storage);
    for (const listener of this.listeners) listener();
  }

  isSplit(): boolean {
    return this.state.panes.length > 1 && this.state.panes[1] !== undefined;
  }

  activePort(): string {
    return this.state.panes[this.state.activePane] ?? this.state.panes[0] ?? '';
  }

  visiblePorts(): string[] {
    if (this.state.paneMaximized) return [this.activePort()];
    return this.state.panes.filter((p): p is string => Boolean(p));
  }

  selectPort(port: string): void {
    this.setPanePort(this.state.activePane, port);
  }

  skipTabCloseConfirmation(): void {
    this.update({ ...this.state, skipTabCloseConfirm: true });
  }

  setPanePort(paneIndex: 0 | 1, port: string): void {
    const other = paneIndex === 0 ? 1 : 0;
    if (port && this.state.panes[other] === port) {
      this.setActivePane(other);
      return;
    }
    if (this.state.panes[paneIndex] === port) return;
    const panes: LayoutState['panes'] = [...this.state.panes];
    panes[paneIndex] = port;
    this.update({ ...this.state, panes, paneMaximized: false, broadcast: false });
  }

  setActivePane(pane: 0 | 1): void {
    const target: 0 | 1 = pane === 1 && this.state.panes[1] !== undefined ? 1 : 0;
    if (target === this.state.activePane) return;
    this.update({ ...this.state, activePane: target, paneMaximized: false });
  }

  togglePaneMaximized(pane: 0 | 1): void {
    if (!this.isSplit() || !this.state.panes[pane] || this.state.broadcast) return;
    this.update({ ...this.state, activePane: pane, paneMaximized: !this.state.paneMaximized });
  }

  openSplit(secondPort = '', direction?: SplitDirection): void {
    const [p0] = this.state.panes;
    const second = secondPort === p0 ? '' : secondPort;
    this.update({
      ...this.state,
      panes: [p0, second],
      splitDirection: direction ?? this.state.splitDirection,
      activePane: second ? 1 : 0,
      paneMaximized: false,
      broadcast: false,
    });
  }

  closeSplit(keepPane: 0 | 1 = 0): void {
    if (!this.isSplit()) return;
    const kept = this.state.panes[keepPane] ?? this.state.panes[0] ?? '';
    this.update({
      ...this.state,
      panes: [kept],
      activePane: 0,
      paneMaximized: false,
      broadcast: false,
    });
  }

  toggleSplit(fallbackSecondPort = ''): void {
    if (this.isSplit()) {
      this.closeSplit(this.state.activePane);
    } else {
      this.openSplit(fallbackSecondPort);
    }
  }

  setSplitDirection(splitDirection: SplitDirection): void {
    if (this.state.splitDirection === splitDirection) return;
    this.update({ ...this.state, splitDirection, paneMaximized: false });
  }

  setSplitRatio(ratio: number): void {
    const next = clampSplitRatio(ratio);
    if (this.state.splitRatio === next) return;
    this.update({ ...this.state, splitRatio: next });
  }

  setPlotHeight(height: number): void {
    const next = clampPlotHeight(height);
    if (this.state.plotHeight === next) return;
    this.update({ ...this.state, plotHeight: next });
  }

  openDiagnostics(port: string, tab: DiagnosticsTab = 'incidents'): void {
    this.update({
      ...this.state,
      diagnosticsOpen: true,
      diagnosticsPort: port || this.activePort(),
      diagnosticsTab: tab,
    });
  }

  setDiagnosticsTab(tab: DiagnosticsTab): void {
    if (this.state.diagnosticsTab === tab) return;
    this.update({ ...this.state, diagnosticsTab: tab });
  }

  setDiagnosticsPort(port: string): void {
    if (this.state.diagnosticsPort === port) return;
    this.update({ ...this.state, diagnosticsPort: port });
  }

  closeDiagnostics(): void {
    if (!this.state.diagnosticsOpen) return;
    this.update({ ...this.state, diagnosticsOpen: false });
  }

  openProfileManager(port: string | null = null): void {
    this.update({ ...this.state, profileManagerOpen: true, profileManagerPort: port });
  }

  closeProfileManager(): void {
    if (!this.state.profileManagerOpen) return;
    this.update({ ...this.state, profileManagerOpen: false, profileManagerPort: null });
  }

  setBroadcast(enabled: boolean): void {
    const [first, second] = this.state.panes;
    const allowed = enabled && !this.state.paneMaximized && Boolean(first && second && first !== second);
    if (this.state.broadcast === allowed) return;
    this.update({ ...this.state, broadcast: allowed });
  }

  toggleBroadcast(): void {
    this.setBroadcast(!this.state.broadcast);
  }

  setRailCollapsed(collapsed: boolean): void {
    if (this.state.railCollapsed === collapsed) return;
    this.update({ ...this.state, railCollapsed: collapsed });
  }

  setRailWidth(width: number): void {
    const next = clampRailWidth(width);
    if (this.state.railWidth === next) return;
    this.update({ ...this.state, railWidth: next });
  }

  setInspectorOpen(open: boolean): void {
    if (this.state.inspectorOpen === open) return;
    this.update({ ...this.state, inspectorOpen: open });
  }

  openInspector(tab: InspectorTab): void {
    this.update({
      ...this.state,
      inspectorOpen: true,
      inspectorTab: tab,
    });
  }

  setInspectorTab(tab: InspectorTab): void {
    if (this.state.inspectorTab === tab && this.state.inspectorOpen) return;
    this.update({
      ...this.state,
      inspectorTab: tab,
      inspectorOpen: true,
    });
  }

  toggleInspector(tab?: InspectorTab): void {
    if (tab && (!this.state.inspectorOpen || this.state.inspectorTab !== tab)) {
      this.openInspector(tab);
      return;
    }
    this.setInspectorOpen(!this.state.inspectorOpen);
  }

  setCommandPaletteOpen(open: boolean): void {
    if (this.state.commandPaletteOpen === open) return;
    this.update({ ...this.state, commandPaletteOpen: open });
  }

  toggleCommandPalette(): void {
    this.setCommandPaletteOpen(!this.state.commandPaletteOpen);
  }

  setNoticeDrawerOpen(open: boolean): void {
    if (this.state.noticeDrawerOpen === open) return;
    this.update({ ...this.state, noticeDrawerOpen: open });
  }

  toggleNoticeDrawer(): void {
    this.setNoticeDrawerOpen(!this.state.noticeDrawerOpen);
  }

  setShowOfflineWithLogs(show: boolean): void {
    if (this.state.showOfflineWithLogs === show) return;
    this.update({ ...this.state, showOfflineWithLogs: show });
  }

  toggleShowOfflineWithLogs(): void {
    this.setShowOfflineWithLogs(!this.state.showOfflineWithLogs);
  }

  reset(): void {
    this.state = { ...DEFAULT_LAYOUT };
    for (const listener of this.listeners) listener();
  }
}

export function createLayoutStore(storage?: Storage): LayoutStore {
  return new LayoutStore(storage);
}

export const layoutStore = createLayoutStore();

export function useLayoutStore(): LayoutState;
export function useLayoutStore<T>(selector: (state: LayoutState) => T): T;
export function useLayoutStore<T = LayoutState>(selector?: (state: LayoutState) => T): T {
  return useSyncExternalStore(
    layoutStore.subscribe,
    () => (selector ? selector(layoutStore.getSnapshot()) : (layoutStore.getSnapshot() as unknown as T)),
    () => (selector ? selector(layoutStore.getSnapshot()) : (layoutStore.getSnapshot() as unknown as T)),
  );
}

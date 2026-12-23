import { useSyncExternalStore } from 'react';
import type {
  CommandPresetItem,
  ErrorPayload,
  EventKind,
  LineEnding,
  PortSnapshot,
  SearchHistoryResponse,
  StreamBatch,
} from '../bridge';

import { canWrite, DEFAULT_GLOBAL_SETTINGS } from '../bridge';
import { hiddenAiMarker } from '../terminal/aiNotes';
import { resumeCursor } from '../terminal/stream';

export type TerminalSurface = 'unified' | 'hex' | 'history';

interface HistorySearch {
  keyword: string;
  regex: boolean;
  sensitive: boolean;
}

export interface PortViewState {
  surface: TerminalSurface;
  directInput: boolean;
  directLine: string;
  tuiActive: boolean;
  follow: boolean;
  unseenCount: number;
  scrollTop: number;
  timestamps: boolean;
  wrapLines: boolean;
  showTx: boolean;
  showGuiTx: boolean;
  hexFrameGapMs: number;
  plotOpen: boolean;
  plotScaleMode: 'shared' | 'normalized';
  plotXMode: 'index' | 'time';
  searchOpen: boolean;
  query: string;
  regex: boolean;
  sensitive: boolean;
  filter: boolean;
  historyKinds: (EventKind | 'all')[];
  historySource: string | null;
  historyBootId: number | null;
  historyAfter: string | number | null;
  historyBeforeTime: string | number | null;
  historyHex: boolean;
  historyDraft: HistorySearch;
  historySearch: HistorySearch;
  historyPages: SearchHistoryResponse[];
  historyLoading: boolean;
  historyError: ErrorPayload | null;
}

export interface PortSenderState {
  open: boolean;
  draft: string;
  fillRevision: number;
  hexMode: boolean;
  lastTextEnding: LineEnding;
  hexEnding: LineEnding;
  multi: boolean;
  history: string[];
  repeatEnabled: boolean;
  repeatIntervalMs: number;
}

/** Opaque handle slots allowing `terminal-eng` to attach LineRingBuffer / PlotSeriesBuffer / StreamParser cleanly. */
export interface RingBufferHandle {
  clear?: () => void;
  readonly length?: number;
}

export interface PlotBufferHandle {
  clear?: () => void;
}

export interface ParserHandle {
  reset?: () => void;
}

export type StreamBatchListener = (batch: StreamBatch) => void;
export type RenderNotifyListener = () => void;

export interface PortSession {
  readonly port: string;
  epoch: string | null;
  cursor: string | null;
  txBytes: number;
  writeSequence: number;
  unreadErrors: number;
  unreadWarnings: number;
  view: PortViewState;
  sender: PortSenderState;
  /** Mutable off-React buffer hooks owned by terminal engine once mounted. */
  ring: RingBufferHandle | null;
  plot: PlotBufferHandle | null;
  parser: ParserHandle | null;
  streamVersion: number;
}

export interface SessionPoolSnapshot {
  version: number;
  ports: string[];
  unreadByPort: Record<string, { errors: number; warnings: number }>;
}

const MAX_SEND_HISTORY = 100;
const MAX_PENDING_BATCHES = 256;

export function createDefaultViewState(): PortViewState {
  return {
    surface: 'unified',
    directInput: true,
    directLine: '',
    tuiActive: false,
    follow: true,
    unseenCount: 0,
    scrollTop: 0,
    timestamps: false,
    wrapLines: false,
    showTx: true,
    showGuiTx: false,
    hexFrameGapMs: 20,
    plotOpen: false,
    plotScaleMode: 'shared',
    plotXMode: 'index',
    searchOpen: false,
    query: '',
    regex: false,
    sensitive: false,
    filter: false,
    historyKinds: ['all'],
    historySource: null,
    historyBootId: null,
    historyAfter: null,
    historyBeforeTime: null,
    historyHex: false,
    historyDraft: { keyword: '', regex: false, sensitive: false },
    historySearch: { keyword: '', regex: false, sensitive: false },
    historyPages: [],
    historyLoading: false,
    historyError: null,
  };
}

export function createDefaultSenderState(): PortSenderState {
  return {
    open: true,
    draft: '',
    fillRevision: 0,
    hexMode: false,
    lastTextEnding: '\r',
    hexEnding: '',
    multi: false,
    history: [],
    repeatEnabled: false,
    repeatIntervalMs: 1000,
  };
}

function createInitialSession(port: string): PortSession {
  return {
    port,
    epoch: null,
    cursor: null,
    txBytes: 0,
    writeSequence: 0,
    unreadErrors: 0,
    unreadWarnings: 0,
    view: createDefaultViewState(),
    sender: createDefaultSenderState(),
    ring: null,
    plot: null,
    parser: null,
    streamVersion: 0,
  };
}

const V3_LIVE_PREFIX = 'serialduo:v3:live:';
const V3_MIGRATED_KEY = 'serialduo:v3:storage_migrated';

/**
 * Migrates v2.2.2 localStorage keys to `serialduo:v3:` [F16]
 * and explicitly drops legacy `andi:history:*` blind cursors [F6].
 */
export function migrateLegacyStorage(storage?: Storage): {
  migratedLiveKeys: string[];
  droppedHistoryKeys: string[];
} {
  const migratedLiveKeys: string[] = [];
  const droppedHistoryKeys: string[] = [];
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    if (!store) return { migratedLiveKeys, droppedHistoryKeys };

    const keys: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key) keys.push(key);
    }

    for (const key of keys) {
      if (key.startsWith('andi:history:')) {
        store.removeItem(key);
        droppedHistoryKeys.push(key);
      } else if (key.startsWith('andi:live:')) {
        const suffix = key.slice('andi:live:'.length);
        const val = store.getItem(key);
        if (val != null && suffix) {
          const targetKey = V3_LIVE_PREFIX + suffix;
          if (store.getItem(targetKey) === null) {
            store.setItem(targetKey, val);
          }
          migratedLiveKeys.push(targetKey);
        }
        store.removeItem(key);
      } else if (key.startsWith('andi:')) {
        store.removeItem(key);
      }
    }
    store.setItem(V3_MIGRATED_KEY, '1');
  } catch {
    // Ignore storage errors in restricted environments.
  }
  return { migratedLiveKeys, droppedHistoryKeys };
}

export class PortSessionPool {
  private sessions = new Map<string, PortSession>();
  private pendingBatches = new Map<string, StreamBatch[]>();
  private portListeners = new Map<string, Set<() => void>>();
  private streamListeners = new Map<string, Set<StreamBatchListener>>();
  private renderListeners = new Map<string, Set<RenderNotifyListener>>();
  private poolListeners = new Set<() => void>();
  private poolSnapshot: SessionPoolSnapshot = { version: 0, ports: [], unreadByPort: {} };

  subscribe = (listener: () => void): (() => void) => {
    this.poolListeners.add(listener);
    return () => {
      this.poolListeners.delete(listener);
    };
  };

  getSnapshot = (): SessionPoolSnapshot => this.poolSnapshot;

  subscribePort = (port: string, listener: () => void): (() => void) => {
    let set = this.portListeners.get(port);
    if (!set) {
      set = new Set();
      this.portListeners.set(port, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.portListeners.delete(port);
    };
  };

  subscribeStream(port: string, listener: StreamBatchListener): () => void {
    let set = this.streamListeners.get(port);
    if (!set) {
      set = new Set();
      this.streamListeners.set(port, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.streamListeners.delete(port);
    };
  }

  subscribeRender(port: string, listener: RenderNotifyListener): () => void {
    let set = this.renderListeners.get(port);
    if (!set) {
      set = new Set();
      this.renderListeners.set(port, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.renderListeners.delete(port);
    };
  }

  notifyRender(port: string): void {
    const set = this.renderListeners.get(port);
    if (!set) return;
    for (const cb of set) cb();
  }

  private rebuildPoolSnapshot(): void {
    const unreadByPort: Record<string, { errors: number; warnings: number }> = {};
    const ports: string[] = [];
    for (const [port, session] of this.sessions) {
      ports.push(port);
      if (session.unreadErrors > 0 || session.unreadWarnings > 0) {
        unreadByPort[port] = {
          errors: session.unreadErrors,
          warnings: session.unreadWarnings,
        };
      }
    }
    this.poolSnapshot = {
      version: this.poolSnapshot.version + 1,
      ports,
      unreadByPort,
    };
    for (const listener of this.poolListeners) listener();
  }

  private emitPort(port: string, notifyPool = false): void {
    const set = this.portListeners.get(port);
    if (set) {
      for (const listener of set) listener();
    }
    if (notifyPool) this.rebuildPoolSnapshot();
  }

  /**
   * Returns the persistent PortSession for `port`, creating one lazily if needed.
   * Switching ports never unmounts or discards session state [F8].
   */
  get(port: string): PortSession {
    let session = this.sessions.get(port);
    if (!session) {
      session = createInitialSession(port);
      this.sessions.set(port, session);
    }
    return session;
  }

  peek(port: string): PortSession | undefined {
    return this.sessions.get(port);
  }

  has(port: string): boolean {
    return this.sessions.has(port);
  }

  entries(): IterableIterator<[string, PortSession]> {
    return this.sessions.entries();
  }

  private replaceSession(port: string, next: PortSession, notifyPool = false): PortSession {
    this.sessions.set(port, next);
    this.emitPort(port, notifyPool);
    return next;
  }

  updateView(
    port: string,
    patch: Partial<PortViewState> | ((prev: PortViewState) => Partial<PortViewState>),
  ): PortSession {
    const current = this.get(port);
    const partial = typeof patch === 'function' ? patch(current.view) : patch;
    return this.replaceSession(port, {
      ...current,
      view: { ...current.view, ...partial },
    });
  }

  updateSender(
    port: string,
    patch: Partial<PortSenderState> | ((prev: PortSenderState) => Partial<PortSenderState>),
  ): PortSession {
    const current = this.get(port);
    const partial = typeof patch === 'function' ? patch(current.sender) : patch;
    return this.replaceSession(port, {
      ...current,
      sender: { ...current.sender, ...partial },
    });
  }

  fillCommand(port: string, cmd: CommandPresetItem): void {
    if (!port) return;
    const hexMode = cmd.format === 'hex';
    this.updateSender(port, prev => ({
      open: true,
      repeatEnabled: false,
      fillRevision: prev.fillRevision + 1,
      draft: cmd.payload,
      multi: cmd.payload.includes('\n'),
      hexMode,
      ...(hexMode ? { hexEnding: cmd.newline } : { lastTextEnding: cmd.newline }),
    }));
  }

  pushSendHistory(port: string, entry: string): void {
    if (!entry) return;
    const current = this.get(port);
    const prev = current.sender.history;
    if (prev[0] === entry) return;
    const nextHistory = [entry, ...prev.filter(item => item !== entry)].slice(0, MAX_SEND_HISTORY);
    this.updateSender(port, { history: nextHistory });
  }

  syncSnapshot(snap: PortSnapshot): void {
    const current = this.get(snap.port);
    const same = current.epoch === snap.epoch;
    const cursor = resumeCursor(snap.cursor_end, current.cursor);
    const txBytes = same ? Math.max(current.txBytes, snap.tx_bytes) : snap.tx_bytes;
    const writeSequence = same ? Math.max(current.writeSequence, snap.write_sequence) : snap.write_sequence;
    const sender = current.sender.repeatEnabled && (!same || !canWrite(snap))
      ? { ...current.sender, repeatEnabled: false } : current.sender;
    if (same && current.sender === sender && current.cursor === cursor && current.txBytes === txBytes && current.writeSequence === writeSequence) return;
    this.replaceSession(snap.port, { ...current, sender, epoch: snap.epoch, cursor, txBytes, writeSequence });
  }

  addUnread(port: string, delta: { errors?: number; warnings?: number }): void {
    const addErr = delta.errors ?? 0;
    const addWarn = delta.warnings ?? 0;
    if (addErr === 0 && addWarn === 0) return;
    const current = this.get(port);
    this.replaceSession(
      port,
      {
        ...current,
        unreadErrors: current.unreadErrors + addErr,
        unreadWarnings: current.unreadWarnings + addWarn,
      },
      true,
    );
  }

  clearUnread(port: string): void {
    const current = this.peek(port);
    if (!current || (current.unreadErrors === 0 && current.unreadWarnings === 0)) return;
    this.replaceSession(
      port,
      {
        ...current,
        unreadErrors: 0,
        unreadWarnings: 0,
      },
      true,
    );
  }

  /**
   * Attaches or retrieves the off-React LineRingBuffer for `port`.
   * Mutates the opaque slot directly without re-rendering React subscribers.
   */
  getOrCreateRing<T extends RingBufferHandle>(port: string, factory: () => T): T {
    const session = this.get(port);
    if (!session.ring) {
      session.ring = factory();
    }
    return session.ring as T;
  }

  attachRing<T extends RingBufferHandle>(port: string, ring: T): T {
    const session = this.get(port);
    session.ring = ring;
    return ring;
  }

  getOrCreatePlot<T extends PlotBufferHandle>(port: string, factory: () => T): T {
    const session = this.get(port);
    if (!session.plot) {
      session.plot = factory();
    }
    return session.plot as T;
  }

  attachPlot<T extends PlotBufferHandle>(port: string, plot: T): T {
    const session = this.get(port);
    session.plot = plot;
    return plot;
  }

  getOrCreateParser<T extends ParserHandle>(port: string, factory: () => T): T {
    const session = this.get(port);
    if (!session.parser) {
      session.parser = factory();
    }
    return session.parser as T;
  }

  attachParser<T extends ParserHandle>(port: string, parser: T): T {
    const session = this.get(port);
    session.parser = parser;
    return parser;
  }

  /**
   * Ingests a live StreamBatch from `serialduo://stream`.
   * Delivers directly to attached terminal stream listeners or queues into
   * bounded `pendingBatches` and reports gaps when the oldest batches expire.
   */
  ingestBatch(batch: StreamBatch, activePorts?: ReadonlySet<string>, settings = DEFAULT_GLOBAL_SETTINGS): void {
    let session = this.get(batch.port);
    if (session.epoch !== batch.epoch) {
      if (session.sender.repeatEnabled) session = this.updateSender(batch.port, { repeatEnabled: false });
      session.txBytes = 0;
      session.writeSequence = 0;
      session.epoch = batch.epoch;
    }
    session.cursor = resumeCursor(batch.cursor, session.cursor);
    for (const { kind, meta } of batch.events) {
      if (kind !== 'tx' && kind !== 'tx_error') continue;
      const sequence = meta?.write_sequence;
      const written = meta?.bytes_written;
      if (typeof sequence === 'number' && sequence > session.writeSequence && typeof written === 'number') {
        session.txBytes += written;
        session.writeSequence = sequence;
      }
    }
    session.streamVersion += 1;

    const listeners = this.streamListeners.get(batch.port);
    if (listeners && listeners.size > 0) {
      for (const listener of listeners) listener(batch);
    } else {
      let queue = this.pendingBatches.get(batch.port);
      if (!queue) {
        queue = [];
        this.pendingBatches.set(batch.port, queue);
      }
      queue.push(batch);
      if (queue.length > MAX_PENDING_BATCHES) {
        const removed = queue.shift()!;
        const first = queue[0];
        queue[0] = {
          ...first,
          lost_bytes: first.lost_bytes + removed.lost_bytes,
          overflow_dropped_chunks: (first.overflow_dropped_chunks ?? 0) +
            (removed.overflow_dropped_chunks ?? 0) + removed.events.length,
        };
      }
    }

    // Track unread error counts for non-visible ports
    if (activePorts && !activePorts.has(batch.port)) {
      let errors = 0;
      let warnings = 0;
      for (const ev of batch.events) {
        if (ev.kind === 'tx_error' || ev.kind === 'disconnect') {
          errors += 1;
        } else if (ev.kind === 'marker' && !hiddenAiMarker(ev, settings)) {
          const sev = ev.meta?.severity;
          if (sev === 'error') errors += 1;
          else if (sev === 'warn') warnings += 1;
        }
      }
      if (errors > 0 || warnings > 0) {
        this.addUnread(batch.port, { errors, warnings });
      }
    }

    this.notifyRender(batch.port);
  }

  drainPendingBatches(port: string): StreamBatch[] {
    const queue = this.pendingBatches.get(port);
    if (!queue || queue.length === 0) return [];
    this.pendingBatches.delete(port);
    return queue;
  }

  /**
   * Live-only screen clear (`Ctrl+L` / `Ctrl+Shift+L`) [F6]:
   * Clears live ring buffer & parser without touching reversible `historyAfter`.
   */
  clearLiveBuffer(port: string): void {
    const session = this.get(port);
    session.ring?.clear?.();
    session.parser?.reset?.();
    this.pendingBatches.delete(port);
    this.updateView(port, { unseenCount: 0, follow: true, scrollTop: 0 });
    this.notifyRender(port);
  }

  clearHistoryFilter(port: string): void {
    this.updateView(port, {
      historyAfter: null,
      historyBeforeTime: null,
      historyBootId: null,
      historySource: null,
      historyHex: false,
      historyKinds: ['all'],
    });
  }

  reset(): void {
    this.sessions.clear();
    this.pendingBatches.clear();
    this.portListeners.clear();
    this.streamListeners.clear();
    this.renderListeners.clear();
    this.poolSnapshot = { version: 0, ports: [], unreadByPort: {} };
    for (const listener of this.poolListeners) listener();
  }
}

export function createSessionPool(): PortSessionPool {
  return new PortSessionPool();
}

export const sessionPool = createSessionPool();

export function usePortSession(port: string): PortSession {
  return useSyncExternalStore(
    listener => (port ? sessionPool.subscribePort(port, listener) : () => {}),
    () => sessionPool.get(port || '__empty__'),
    () => sessionPool.get(port || '__empty__'),
  );
}

export function useSessionPoolSnapshot(): SessionPoolSnapshot {
  return useSyncExternalStore(
    sessionPool.subscribe,
    sessionPool.getSnapshot,
    sessionPool.getSnapshot,
  );
}

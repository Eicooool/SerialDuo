import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type CompositionEvent as ReactCompositionEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type UIEvent as ReactUIEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowDownToLine,
  Bell,
  BookMarked,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Clock3,
  CodeXml,
  Copy,
  Ellipsis,
  Filter,
  Flag,
  Folder,
  FolderSearch,
  GitCompareArrows,
  History as HistoryIcon,
  Info,
  Keyboard,
  KeyboardOff,
  Lock,
  MessageSquareCode,
  Monitor,
  Pause,
  Play,
  PlugZap,
  Power,
  RefreshCw,
  RotateCw,
  Scan,
  Search,
  Sliders,
  Square,
  Terminal as TerminalIcon,
  Trash2,
  WrapText,
  X,
} from 'lucide-react';
import {
  canWrite,
  copyText,
  normalizeError,
  readClipboardText,
  type Encoding,
  type EventKind,
  type SearchHistoryLine,
  type SearchHistoryResponse,
  type StreamBatch,
} from '../bridge';
import { hubStore, runHubAction, useHubSelector } from '../store/hubStore';
import { layoutStore, useLayoutStore } from '../store/layoutStore';
import { noticeStore } from '../store/noticeStore';
import { sessionPool, usePortSession } from '../store/sessionPool';
import { formatError } from '../ui/errors';
import { useText } from '../ui/i18n';
import { Dialog, MenuItem, Popup } from '../ui/Popup';
import { SelectMenu } from '../ui/SelectMenu';
import { resolveDeviceProfile } from '../ui/ports';
import { appShortcutPrefix, canAutoFocusTerminal } from '../ui/shortcuts';
import {
  computeAnchoredScrollTop,
  rowLayout,
  shouldAutoResume,
  shouldUnfollow,
  type ScrollAnchor,
} from './follow';
import {
  compileHighlighter,
  type MatchRange,
} from './highlight';
import { OverviewRuler, type OverviewRulerTick } from './overviewRuler';
import { StreamParser } from './parser';
import { LineRingBuffer, PlotSeriesBuffer, type TerminalRow } from './ringBuffer';
import { stepMatchIndex } from './searchClient';
import { PlotDrawer } from './PlotDrawer';
import { SenderBar } from './SenderBar';
import { HexViewport } from './HexViewport';
import { HistoryViewport } from './HistoryViewport';
import { renderDirectInput, renderStyledRow } from './rowRender';
import {
  clearEngineExtras,
  eventCaption,
  getEngineExtras,
  processStreamEvent,
} from './streamIngest';
import { useLiveSearch } from './useLiveSearch';
import { afterDirectEcho, createDirectInputQueue, nextDirectLine } from './directInput';
import {
  cursorOffset,
  formatBytes,
  gapMessage,
  stamp,
} from './stream';
import type { VtScreenOverlayHandle } from './VtScreenOverlay';
import { AiActivity, useAiActivity } from './AiActivity';
import { aiNote, hiddenAiMarker, indexAnnotations, matchesEvidence, type AiNote } from './aiNotes';
import { AiNoteButton, AiNoteDetails } from './AiNoteView';
import './terminal.css';

const VtScreenOverlay = lazy(() => import('./VtScreenOverlay'));

export interface UnifiedTerminalProps {
  port: string;
  targetBaudrate: number;
  paneIndex?: 0 | 1;
  paneSelector?: ReactNode;
  paneActions?: ReactNode;
  onToggleMaximize?: () => void;
  activePane?: boolean;
  onFocusPane?: () => void;
  onOpenIncident?: (initialLabel?: string, selectedText?: string) => void;
  onOpenPermission?: () => void;
  onToggleCommandDrawer?: () => void;
  onOpenCommandPalette?: () => void;
  onRefresh?: () => void;
  onOpenSettings?: () => void;
  onRequestStopService?: () => void;
  onOpenLegacyDialog?: () => void;
  onConnect?: () => void;
  onRequestDisconnect?: (port: string) => void;
}

export type TerminalAction =
  | 'find'
  | 'history'
  | 'clear'
  | 'toggleDirect'
  | 'toggleSender'
  | 'selectAll'
  | 'paste'
  | 'paste_draft'
  | 'scrollToBottom';

type ActionHandler = (action: TerminalAction) => void;

const actionRegistry = new Map<string, Set<ActionHandler>>();
const locateRegistry = new Map<string, Set<(rowId: number) => void>>();

export function dispatchLocateRow(port: string, rowId: number): void {
  const handlers = locateRegistry.get(port);
  if (!handlers) return;
  for (const fn of handlers) fn(rowId);
}

function toggleDirect(port: string) {
  if (sessionPool.peek(port)?.view.tuiActive) return;
  sessionPool.updateView(port, prev => ({
    directInput: prev.surface !== 'unified' || !prev.directInput,
    surface: 'unified',
  }));
}

export function dispatchTerminalAction(port: string, action: TerminalAction): void {
  const handlers = actionRegistry.get(port);
  if (handlers && handlers.size > 0) {
    for (const fn of handlers) fn(action);
    return;
  }
  // Fallback when no mounted UnifiedTerminal is listening for `port`
  if (!port) return;
  if (action === 'clear') {
    sessionPool.clearLiveBuffer(port);
  } else if (action === 'toggleDirect') {
    toggleDirect(port);
  } else if (action === 'toggleSender') {
    sessionPool.updateSender(port, prev => ({ open: !prev.open }));
  } else if (action === 'history') {
    sessionPool.updateView(port, prev => ({
      surface: prev.surface === 'history' ? 'unified' : 'history',
    }));
  } else if (action === 'find') {
    sessionPool.updateView(port, { searchOpen: true });
  } else if (action === 'scrollToBottom') {
    sessionPool.updateView(port, { follow: true, unseenCount: 0 });
  }
}

const OVERSCAN_ROWS = 15;
const LARGE_PASTE_BYTES = 4096;

const utf8Enc = new TextEncoder();

function encodeDirectKey(event: ReactKeyboardEvent<HTMLTextAreaElement>): string | null {
  const { key, ctrlKey, altKey, metaKey, shiftKey } = event;
  if (metaKey || altKey) return null;

  // Control characters Ctrl+A..Z (when not intercepted by app shortcuts)
  if (ctrlKey && !shiftKey && key.length === 1) {
    const upper = key.toUpperCase();
    const code = upper.charCodeAt(0);
    if (code >= 65 && code <= 90) {
      return String.fromCharCode(code - 64);
    }
    if (key === '[') return '\x1b';
    if (key === ']') return '\x1d';
    if (key === '\\') return '\x1c';
    return null;
  }

  if (ctrlKey) return null;

  switch (key) {
    case 'Enter':
      return '\r';
    case 'Backspace':
      return '\x7f';
    case 'Tab':
      return '\t';
    case 'Escape':
      return '\x1b';
    case 'ArrowUp':
      return '\x1b[A';
    case 'ArrowDown':
      return '\x1b[B';
    case 'ArrowRight':
      return '\x1b[C';
    case 'ArrowLeft':
      return '\x1b[D';
    case 'Home':
      return '\x1b[H';
    case 'End':
      return '\x1b[F';
    case 'Insert':
      return '\x1b[2~';
    case 'Delete':
      return '\x1b[3~';
    case 'PageUp':
      return '\x1b[5~';
    case 'PageDown':
      return '\x1b[6~';
    case 'F1':
      return '\x1bOP';
    case 'F2':
      return '\x1bOQ';
    case 'F3':
      return '\x1bOR';
    case 'F4':
      return '\x1bOS';
    case 'F5':
      return '\x1b[15~';
    case 'F6':
      return '\x1b[17~';
    case 'F7':
      return '\x1b[18~';
    case 'F8':
      return '\x1b[19~';
    case 'F9':
      return '\x1b[20~';
    case 'F10':
      return '\x1b[21~';
    case 'F11':
      return '\x1b[23~';
    case 'F12':
      return '\x1b[24~';
    default:
      return null;
  }
}

function classifyTxSource(source?: string): 'gui' | 'mcp' | 'ext' {
  if (!source || source === 'gui' || source.startsWith('gui:')) return 'gui';
  if (source.startsWith('mcp:')) return 'mcp';
  return 'ext';
}

function formatTxTag(source?: string, clientName?: string): string {
  if (source?.startsWith('raw_tcp:') || source?.startsWith('telnet:')) {
    const protocol = source.startsWith('raw_tcp:') ? 'Raw TCP' : 'Telnet';
    return ['TX', protocol, clientName?.trim()].filter(Boolean).join(' · ');
  }
  if (clientName && clientName.trim()) return `TX · ${clientName.trim()}`;
  if (!source || source === 'gui') return 'TX · GUI';
  if (source.startsWith('mcp:')) {
    const slug = source.split(':')[1] || 'MCP';
    return `TX · ${slug.charAt(0).toUpperCase()}${slug.slice(1)}`;
  }
  if (source.startsWith('cli:')) return 'TX · CLI';
  if (source.startsWith('human:')) return 'TX · Telnet';
  return `TX · ${source}`;
}

function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function UnpluggedGraphic() {
  return (
    <svg
      width="96"
      height="96"
      viewBox="0 0 104 104"
      fill="none"
      stroke="#996D5A"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2.3"
      aria-hidden="true"
    >
      <g transform="rotate(45 52 52)">
        <path d="M27 31Q10 52 27 73M77 31Q94 52 77 73" strokeDasharray="4 6" opacity=".7" />
        <path
          d="M52-17V6M47 11V6h10v5M36 36V21q0-10 10-10h12q10 0 10 10v15zM36 30h32
          M45 36v8M59 36v8M52 121V98M47 93v5h10v-5M36 68V83q0 10 10 10h12q10 0 10-10V68z
          M36 74h32M42 68V58a2.8 2.8 0 0 1 5.6 0v10M56 68V58a2.8 2.8 0 0 1 5.6 0v10"
        />
      </g>
    </svg>
  );
}

const HISTORY_PRESETS: Array<{
  id: 'all' | 'tx' | 'alerts' | 'rx';
  kinds: (EventKind | 'all')[];
  zh: string;
  en: string;
}> = [
  { id: 'all', kinds: ['all'], zh: '全部', en: 'All' },
  { id: 'tx', kinds: ['tx', 'tx_error'], zh: '仅 TX', en: 'TX only' },
  {
    id: 'alerts',
    kinds: ['tx_error', 'marker', 'disconnect', 'boot', 'security_reject'],
    zh: '错误与标记',
    en: 'Errors & Markers',
  },
  { id: 'rx', kinds: ['rx'], zh: '仅 RX', en: 'RX only' },
];

function kindsKey(kinds: readonly (EventKind | 'all')[]): string {
  return [...kinds].sort().join(',');
}

export function UnifiedTerminal({
  port,
  targetBaudrate,
  paneIndex = 0,
  paneSelector,
  paneActions,
  onToggleMaximize,
  activePane = true,
  onFocusPane,
  onOpenIncident,
  onOpenPermission,
  onToggleCommandDrawer,
  onOpenCommandPalette,
  onRefresh,
  onOpenSettings,
  onRequestStopService,
  onOpenLegacyDialog,
  onConnect,
  onRequestDisconnect,
}: UnifiedTerminalProps) {
  const t = useText();
  const [moreAnchor, setMoreAnchor] = useState<HTMLButtonElement | null>(null);
  const [serviceAnchor, setServiceAnchor] = useState<HTMLButtonElement | null>(null);
  const hub = useHubSelector(s => {
    const dev = port ? s.devices.find(d => d.port === port) : undefined;
    return {
      serviceOnline: s.serviceOnline,
      serviceBusy: s.serviceBusy,
      serviceError: s.serviceError,
      legacyServiceDetected: s.legacyServiceDetected,
      instanceId: s.instanceId,
      settings: s.settings,
      terminalFontSize: s.terminalFontSize,
      snapshot: port ? s.openPorts.get(port) : undefined,
      device: dev,
      profile: port ? resolveDeviceProfile(port, dev?.hwid, s.profiles.values(), dev?.usb_location) : null,
      portBusyOp: port ? s.portBusy[port] : undefined,
    };
  });
  const layout = useLayoutStore();
  const paneHidden = layout.paneMaximized && !activePane;
  const session = usePortSession(port);
  const { view, sender } = session;
  const shortcut = appShortcutPrefix(view, hub.settings.shortcut_scheme);
  const findLabel = (view.surface === 'history' ? t('查找历史记录', 'Find in history') : t('查找与实时过滤', 'Find & live filter')) + ` (${shortcut}F)`;

  const { snapshot, device, profile, portBusyOp } = hub;
  const effectiveShowGuiTx = Boolean(profile?.local_echo || view.showGuiTx);
  const effectiveShowGuiTxRef = useRef(effectiveShowGuiTx);
  effectiveShowGuiTxRef.current = effectiveShowGuiTx;

  const encoding: Encoding = profile?.encoding ?? hub.settings.encoding;
  const { ai_activity: showActivity, ai_command_intent: showIntent, ai_annotations: showAnnotations } = hub.settings;
  const aiClients = useAiActivity(showActivity ? snapshot : undefined);
  const fontSize = hub.terminalFontSize;
  const rowHeight = Math.max(20, Math.round(fontSize * 1.62));
  const highlightPreset = profile?.highlight_preset ?? 'generic';

  const contentRef = useRef<HTMLDivElement>(null);
  const [showFontSize, setShowFontSize] = useState(false);
  const formatLabel = showFontSize
    ? <strong role="status" title={t('终端字号', 'Terminal font size')}>{fontSize} px</strong>
    : encoding.toUpperCase();

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    let timer: number;
    // Capture before xterm handles the wheel and cancel the WebView's page zoom.
    function zoom(event: WheelEvent) {
      if (!event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      event.stopPropagation();
      hubStore.adjustTerminalFontSize(event.deltaY < 0 ? 1 : -1);
      setShowFontSize(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setShowFontSize(false), 1200);
    }
    content.addEventListener('wheel', zoom, { capture: true, passive: false });
    return () => {
      content.removeEventListener('wheel', zoom, true);
      window.clearTimeout(timer);
    };
  }, []);

  const connected = Boolean(snapshot?.connected && hub.serviceOnline);
  const connecting = !connected && portBusyOp === 'connect';
  const suspended = Boolean(snapshot?.suspended);
  const disconnected = Boolean(snapshot && !snapshot.connected && !snapshot.suspended);
  const externalLock =
    snapshot?.write_lock && snapshot.write_lock !== 'gui'
      ? snapshot.write_lock_name || snapshot.write_lock
      : null;
  const writable = hub.serviceOnline && canWrite(snapshot);

  // Persistent engine instances owned by sessionPool (survives port switches [F8]!)
  const ring = useMemo(
    () =>
      port
        ? sessionPool.getOrCreateRing(port, () => new LineRingBuffer())
        : new LineRingBuffer(1),
    [port],
  );
  const plotBuffer = useMemo(
    () =>
      port
        ? sessionPool.getOrCreatePlot(port, () => new PlotSeriesBuffer())
        : new PlotSeriesBuffer(1),
    [port],
  );
  const parser = useMemo(
    () =>
      port
        ? sessionPool.getOrCreateParser(port, () => new StreamParser({ encoding }))
        : new StreamParser({ encoding }),
    [port],
  );

  // Keep parser encoding synced with settings/profile
  useEffect(() => {
    parser.setEncoding(encoding);
  }, [parser, encoding]);

  const highlighter = useMemo(
    () =>
      compileHighlighter({
        preset: highlightPreset,
        errorWords: hub.settings.error_words,
        warningWords: hub.settings.warning_words,
        replacePresetWords: hub.settings.merge_preset_highlight_words === false,
        customRules: hub.settings.custom_highlights,
      }),
    [
      highlightPreset,
      hub.settings.error_words,
      hub.settings.warning_words,
      hub.settings.merge_preset_highlight_words,
      hub.settings.custom_highlights,
    ],
  );

  const highlighterRef = useRef(highlighter);
  highlighterRef.current = highlighter;

  // RAF-batched render tick for ring buffer & plot buffer
  const [renderTick, setRenderTick] = useState(0);
  const [paused, setPaused] = useState(false);
  const direct = view.tuiActive || (view.directInput && view.surface === 'unified');
  const directWritable = direct && writable && !paused;
  const rafRef = useRef<number | null>(null);
  const unseenRows = useRef(0);

  const viewportRef = useRef<HTMLDivElement>(null);
  const windowRef = useRef<HTMLDivElement>(null);
  const directSinkRef = useRef<HTMLTextAreaElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchOriginRef = useRef<HTMLElement | null>(null);
  const vtRef = useRef<VtScreenOverlayHandle>(null);

  // Viewport scroll geometry for virtualization
  const [scrollTopState, setScrollTopState] = useState(view.scrollTop);
  const [viewportHeight, setViewportHeight] = useState(420);
  const [viewportWidth, setViewportWidth] = useState(0);
  const anchorRef = useRef<ScrollAnchor | null>(null);
  const programmaticScrollRef = useRef(false);

  // Live search & filter offloaded to incremental SearchWorker (ReDoS-safe)
  const {
    searchMatches,
    setSearchMatches,
    activeMatchIdx,
    setActiveMatchIdx,
    searchStatus,
    setSearchStatus,
    filterMatchedIds,
    filterInvalid,
    resetSearch,
  } = useLiveSearch(port, ring, view, renderTick, hub.settings, showAnnotations, t);

  const { historyDraft, historySearch } = view;
  const historyEdited = historyDraft.keyword !== historySearch.keyword ||
    historyDraft.regex !== historySearch.regex || historyDraft.sensitive !== historySearch.sensitive;
  const [historyMatch, setHistoryMatch] = useState<SearchHistoryLine | null>(null);
  const [aiDetails, setAiDetails] = useState<AiNote[] | null>(null);
  const [locatedId, setLocatedId] = useState<number | null>(null);
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false);
  const historyScrollRestoreRef = useRef<number | null>(null);
  const historyRequest = useRef(0);
  const olderInFlight = useRef(false);

  // Interactive UI states
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; selection: string } | null>(null);
  const [largePasteConfirm, setLargePasteConfirm] = useState<{
    byteLength: number;
    resolve: (ok: boolean) => void;
  } | null>(null);
  const [journalDetailOpen, setJournalDetailOpen] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const composingRef = useRef(false);

  const viewRef = useRef(view);
  viewRef.current = view;
  const tRef = useRef(t);
  tRef.current = t;
  const encodingRef = useRef(encoding);
  encodingRef.current = encoding;

  const input = useMemo(() => createDirectInputQueue(async chunk => {
    if (!port || hubStore.getSnapshot().openPorts.get(port)?.epoch !== snapshot?.epoch) return;
    await hubStore.sendText(port, chunk, '', encodingRef.current);
  }), [port, snapshot?.epoch]);

  // Live ticking clock while AI executions are running
  const activeExecCount = showActivity ? snapshot?.active_executions.length ?? 0 : 0;
  useEffect(() => {
    if (activeExecCount === 0) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [activeExecCount]);

  // Reset transient local UI state on port switch (sessionPool keeps persistent view/sender/buffers!)
  useEffect(() => {
    setPaused(false);
    resetSearch();
    setJournalDetailOpen(false);
    setHistoryMatch(null);
    setAiDetails(null);
    setLocatedId(null);
    anchorRef.current = null;
    if (port) {
      sessionPool.clearUnread(port);
    }
    setRenderTick(n => n + 1);
  }, [port, resetSearch]);

  const scheduleRender = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const added = unseenRows.current;
      unseenRows.current = 0;
      if (added && !sessionPool.peek(port)?.view.follow) {
        sessionPool.updateView(port, prev => ({ unseenCount: prev.unseenCount + added }));
      }
      setRenderTick(n => n + 1);
    });
  }, [port]);

  useLayoutEffect(() => {
    return () => {
      unseenRows.current = 0;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [port]);

  const ingestOneBatch = useCallback(
    (batch: StreamBatch) => {
      const extras = getEngineExtras(ring);
      const currentView = viewRef.current;
      const tr = tRef.current;
      const hl = highlighterRef.current;
      let addedRows = 0;

      if (batch.lost_bytes > 0 || (batch.overflow_dropped_chunks ?? 0) > 0) {
        const flushed = parser.flush();
        if (flushed) {
          ring.commitPartial({
            seq: flushed.seq ?? 0,
            ts_ms: flushed.ts_ms,
            boot_id: flushed.boot_id ?? 0,
            kind: 'rx',
            rawText: flushed.rawText,
            spans: flushed.spans,
            severity: hl.classifySeverity(flushed.rawText),
            softWrapped: flushed.softWrapped,
          });
          addedRows++;
        }
        const lostCount = batch.lost_bytes || (batch.overflow_dropped_chunks ?? 0);
        const msg =
          batch.lost_bytes > 0
            ? gapMessage(batch.lost_bytes, tr)
            : tr(
                `[流控丢弃 ${lostCount} 个中间数据块，完整日志仍在历史记录中]`,
                `[Backpressure dropped ${lostCount} intermediate stream chunks. Full log is preserved in History.]`,
              );
        ring.push({
          seq: 0,
          ts_ms: Date.now(),
          boot_id: snapshot?.boot_id ?? 0,
          kind: 'gap',
          rawText: msg,
          spans: [{ text: msg }],
          severity: 'warn',
        });
        addedRows++;
      }

      const pending = sessionPool.get(port).view.directLine;
      let remaining = pending;
      for (const ev of batch.events) {
        const startCol = parser.getCursorCol();
        const res = processStreamEvent(
          ev,
          ring,
          plotBuffer,
          parser,
          extras,
          currentView.hexFrameGapMs,
          hl,
          tr,
          vtRef.current,
          { showGuiTx: effectiveShowGuiTxRef.current },
        );
        addedRows += res.added;
        if (remaining && res.rx) {
          remaining = afterDirectEcho(remaining, res.rx, startCol, parser.getCursorCol());
        }
        if (res.altScreenChanged !== undefined && currentView.surface === 'unified') {
          sessionPool.updateView(port, { tuiActive: res.altScreenChanged });
        }
      }
      if (remaining !== pending) sessionPool.updateView(port, { directLine: remaining });

      if (!currentView.follow) unseenRows.current += addedRows;
      scheduleRender();
    },
    [ring, plotBuffer, parser, port, scheduleRender, snapshot?.boot_id],
  );

  // Paused and unmounted terminals share the bounded backlog and its gap accounting.
  useLayoutEffect(() => {
    if (!port || paused) return;
    const pending = sessionPool.drainPendingBatches(port);
    for (const batch of pending) ingestOneBatch(batch);
    if (pending.length) sessionPool.notifyRender(port);

    const unsubStream = sessionPool.subscribeStream(port, ingestOneBatch);
    const unsubRender = sessionPool.subscribeRender(port, scheduleRender);
    return () => {
      unsubStream();
      unsubRender();
    };
  }, [port, paused, ingestOneBatch, scheduleRender]);

  // Use the ring's binary search and slice directly for the unfiltered live view.
  // When live filter is active, filter using Worker-computed `filterMatchedIds` (no main-thread regex ReDoS!).
  const filterActive = view.filter && Boolean(view.query) && !filterInvalid && !view.tuiActive;
  const displayRows = useMemo(() => {
    void renderTick;
    let hasHiddenMarkers = false;
    if (!showAnnotations || !hub.settings.ai_findings) {
      for (const row of ring.markedRows) {
        if (hiddenAiMarker(row, hub.settings)) {
          hasHiddenMarkers = true;
          break;
        }
      }
    }
    if (view.showTx && !filterActive && !hasHiddenMarkers) return {
      length: ring.length,
      get: (i: number) => ring.get(i)!,
      slice: (start?: number, end?: number) => ring.slice(start, end),
      indexOfId: (id: number) => ring.indexOfId(id),
    };
    const rows: TerminalRow[] = [];
    const indices = new Map<number, number>();
    for (const row of ring) {
      if (!view.showTx && (row.kind === 'tx' || row.kind === 'tx_error')) continue;
      if (hasHiddenMarkers && hiddenAiMarker(row, hub.settings)) continue;
      if (filterActive && (!filterMatchedIds || !filterMatchedIds.has(row.id))) continue;
      indices.set(row.id, rows.length);
      rows.push(row);
    }
    return {
      length: rows.length,
      get: (i: number) => rows[i],
      slice: (start?: number, end?: number) => rows.slice(start, end),
      indexOfId: (id: number) => indices.get(id) ?? -1,
    };
  }, [ring, renderTick, view.showTx, filterActive, filterMatchedIds, hub.settings, showAnnotations]);

  const annotationsFor = useMemo(() => showAnnotations ? indexAnnotations(ring.markedRows) : null, [ring, renderTick, showAnnotations]);

  // Group search matches by rowId for fast rendering of inline <mark> segments
  const matchesByRowId = useMemo(() => {
    const map = new Map<number, MatchRange[]>();
    for (const m of searchMatches) {
      let arr = map.get(m.rowId);
      if (!arr) {
        arr = [];
        map.set(m.rowId, arr);
      }
      arr.push({ start: m.start, length: m.length });
    }
    return map;
  }, [searchMatches]);

  const activeMatch =
    activeMatchIdx >= 0 && activeMatchIdx < searchMatches.length
      ? searchMatches[activeMatchIdx]
      : null;

  // Build Overview Ruler ticks (Error/Warn/TX/Marker/Boot/Search)
  const overviewTicks: OverviewRulerTick[] = useMemo(() => {
    const ticks: OverviewRulerTick[] = [];
    for (const row of ring.markedRows) {
      const i = displayRows.indexOfId(row.id);
      if (i < 0) continue;
      if (row.kind === 'boot') {
        ticks.push({ rowIndex: i, kind: 'boot' });
      } else if (row.kind === 'marker') {
        ticks.push({ rowIndex: i, kind: row.severity === 'error' ? 'error' : 'marker' });
      } else if (row.kind === 'tx') {
        ticks.push({ rowIndex: i, kind: 'tx' });
      } else if (row.kind === 'tx_error' || row.severity === 'error') {
        ticks.push({ rowIndex: i, kind: 'error' });
      } else if (row.kind === 'gap' || row.severity === 'warn') {
        ticks.push({ rowIndex: i, kind: 'warn' });
      }
    }
    const seenSearchRows = new Set<number>();
    for (const m of searchMatches) {
      if (seenSearchRows.has(m.rowId)) continue;
      seenSearchRows.add(m.rowId);
      const idx = displayRows.indexOfId(m.rowId);
      if (idx >= 0) {
        ticks.push({ rowIndex: idx, kind: 'search' });
      }
    }
    return ticks;
  }, [ring, displayRows, searchMatches]);

  const showCursor = directWritable && !view.tuiActive;
  const cursorCol = parser.getCursorCol();
  // A fresh prompt needs a visual row, but must not add a log or search result.
  const blankInputRow = showCursor && !ring.last()?.partial && !filterActive;
  const rowCount = displayRows.length + Number(blankInputRow);
  const hasViewport = view.surface === 'unified' && !view.tuiActive && rowCount > 0;
  const wrapLive = hasViewport && view.wrapLines;
  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!hasViewport || !el) return;
    const measure = () => {
      if (!el.clientWidth) return;
      setViewportHeight(el.clientHeight);
      setViewportWidth(el.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasViewport, port]);

  // Estimate offscreen rows and let the browser measure real glyphs, tabs and badges.
  const heights = useMemo(() => ({ rows: new WeakMap<TerminalRow, number>(), blank: rowHeight }),
    [port, wrapLive, viewportWidth, fontSize, rowHeight, view.timestamps]);
  const [heightVersion, setHeightVersion] = useState(0);
  const geometry = useMemo(() => {
    if (!wrapLive) return rowLayout(rowCount, rowHeight);
    const columns = Math.max(8, Math.floor((viewportWidth - 32) / (fontSize * 0.6)) - (view.timestamps ? 14 : 0));
    return rowLayout(rowCount, rowHeight, index => {
      if (index === displayRows.length) return heights.blank;
      const row = displayRows.get(index);
      return heights.rows.get(row) ?? rowHeight * Math.ceil(row.rawText.length / columns);
    });
  }, [wrapLive, rowCount, rowHeight, viewportWidth, fontSize, view.timestamps, displayRows, heights, heightVersion]);
  const rowStyle = wrapLive ? { minHeight: rowHeight } : { height: rowHeight };
  const totalHeight = geometry.top(rowCount);
  const bottom = Math.max(0, totalHeight - viewportHeight);
  const scrollOffset = view.follow ? bottom : Math.min(scrollTopState, bottom);
  const visibleStart = Math.max(0, geometry.indexAt(scrollOffset) - OVERSCAN_ROWS);
  const visibleEnd = Math.min(displayRows.length, geometry.indexAt(scrollOffset + viewportHeight) + 1 + OVERSCAN_ROWS);
  const visibleSlice = displayRows.slice(visibleStart, visibleEnd);

  useLayoutEffect(() => {
    const el = windowRef.current;
    if (!wrapLive || !el?.offsetWidth) return;
    let changed = false;
    for (let i = 0; i < el.children.length; i++) {
      const height = (el.children[i] as HTMLElement).offsetHeight;
      const row = visibleSlice[i];
      if (row) heights.rows.set(row, height);
      else heights.blank = height;
      const index = visibleStart + i;
      if (height !== geometry.top(index + 1) - geometry.top(index)) changed = true;
    }
    if (changed) setHeightVersion(v => v + 1);
  });

  // Follow auto-scroll & row.id scroll anchoring [F12]
  useLayoutEffect(() => {
    if (paneHidden || !hasViewport) return;
    const el = viewportRef.current;
    if (!el) return;

    if (view.follow) {
      anchorRef.current = null;
      const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (Math.abs(el.scrollTop - targetTop) > 1) {
        programmaticScrollRef.current = true;
        el.scrollTop = targetTop;
        requestAnimationFrame(() => {
          programmaticScrollRef.current = false;
        });
      }
      return;
    }

    if (anchorRef.current) {
      const anchored = computeAnchoredScrollTop(
        anchorRef.current,
        displayRows.indexOfId,
        geometry.top,
      );
      if (Math.abs(el.scrollTop - anchored.scrollTop) > 1) {
        programmaticScrollRef.current = true;
        el.scrollTop = anchored.scrollTop;
        setScrollTopState(el.scrollTop);
        requestAnimationFrame(() => {
          programmaticScrollRef.current = false;
        });
      }
    }
  }, [paneHidden, hasViewport, displayRows, view.follow, geometry, viewportHeight]);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el || !showCursor || !view.follow || el.scrollWidth <= el.clientWidth) return;
    el.querySelector('.term-direct-caret')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [showCursor, view.follow, view.directLine, cursorCol, view.timestamps, fontSize]);

  // Restore saved scrollTop when returning to this port or switching back to unified surface
  useLayoutEffect(() => {
    if (view.surface !== 'unified' || view.tuiActive) return;
    const el = viewportRef.current;
    if (!el) return;
    if (!view.follow && view.scrollTop > 0) {
      programmaticScrollRef.current = true;
      el.scrollTop = view.scrollTop;
      setScrollTopState(view.scrollTop);
      requestAnimationFrame(() => {
        programmaticScrollRef.current = false;
      });
    }
  }, [port, view.surface, view.tuiActive]);

  const captureTopAnchor = useCallback(
    (scrollTop: number) => {
      const topIdx = Math.max(0, Math.min(displayRows.length - 1, geometry.indexAt(scrollTop)));
      const row = displayRows.get(topIdx);
      if (row) {
        anchorRef.current = {
          rowId: row.id,
          offsetPx: scrollTop - geometry.top(topIdx),
        };
      }
    },
    [displayRows, geometry],
  );

  const hasTerminalSelection = useCallback(() => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString()) return false;
    const host = viewportRef.current;
    if (!host) return false;
    return host.contains(sel.anchorNode) || host.contains(sel.focusNode);
  }, []);

  const resumeFollowToBottom = useCallback(() => {
    anchorRef.current = null;
    if (port) {
      sessionPool.updateView(port, { follow: true, unseenCount: 0 });
    }
    const el = viewportRef.current;
    if (el) {
      const target = Math.max(0, el.scrollHeight - el.clientHeight);
      programmaticScrollRef.current = true;
      el.scrollTop = target;
      setScrollTopState(target);
      requestAnimationFrame(() => {
        programmaticScrollRef.current = false;
      });
    }
  }, [port]);

  const jumpToRowIndex = useCallback(
    (rowIndex: number) => {
      const el = viewportRef.current;
      if (!el || displayRows.length === 0) return;
      const clamped = Math.max(0, Math.min(displayRows.length - 1, rowIndex));
      const targetTop = Math.max(0, geometry.top(clamped) - Math.floor(el.clientHeight / 2) + rowHeight);
      if (port && viewRef.current.follow) {
        sessionPool.updateView(port, { follow: false });
      }
      programmaticScrollRef.current = true;
      el.scrollTop = targetTop;
      captureTopAnchor(el.scrollTop);
      setScrollTopState(el.scrollTop);
      if (port) sessionPool.updateView(port, { scrollTop: el.scrollTop });
      requestAnimationFrame(() => {
        programmaticScrollRef.current = false;
      });
    },
    [displayRows.length, geometry, rowHeight, port, captureTopAnchor],
  );

  const stepSearch = useCallback(
    (backwards = false) => {
      if (view.tuiActive && vtRef.current && view.query) {
        const found = vtRef.current.find(view.query, backwards, view.sensitive);
        if (found && port) sessionPool.updateView(port, { follow: false });
        setSearchStatus(found ? t('已匹配', 'Found') : t('无匹配', 'No match'));
        return;
      }
      if (searchMatches.length === 0) return;
      const nextIdx = stepMatchIndex(activeMatchIdx, searchMatches.length, backwards);
      setActiveMatchIdx(nextIdx);
      const hit = searchMatches[nextIdx];
      if (hit) {
        const rowIdx = displayRows.indexOfId(hit.rowId);
        if (rowIdx >= 0) {
          jumpToRowIndex(rowIdx);
          requestAnimationFrame(() => {
            viewportRef.current?.querySelector('.term-mark-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          });
        }
      }
    },
    [view.tuiActive, view.query, view.sensitive, port, searchMatches, activeMatchIdx, displayRows, jumpToRowIndex, t],
  );

  function handleViewportScroll(event: ReactUIEvent<HTMLDivElement>) {
    const el = event.currentTarget;
    const nextTop = el.scrollTop;
    if (programmaticScrollRef.current) return;
    setScrollTopState(nextTop);

    const metrics = {
      scrollTop: nextTop,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
    };
    const sel = hasTerminalSelection();

    if (view.follow) {
      if (shouldUnfollow({ metrics, hasSelection: sel })) {
        captureTopAnchor(nextTop);
        sessionPool.updateView(port, { follow: false, scrollTop: nextTop });
      }
    } else {
      if (shouldAutoResume({ metrics, hasSelection: sel })) {
        anchorRef.current = null;
        sessionPool.updateView(port, { follow: true, unseenCount: 0, scrollTop: nextTop });
      } else {
        captureTopAnchor(nextTop);
        sessionPool.updateView(port, { scrollTop: nextTop });
      }
    }
  }

  function handleViewportWheel(event: ReactWheelEvent<HTMLDivElement>) {
    if (event.ctrlKey || event.deltaY === 0) return;
    const el = event.currentTarget;
    const metrics = {
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
    };
    // Only upward wheel past 16px unfollows; downward wheel NEVER unfollows [F12]
    if (view.follow && shouldUnfollow({ metrics, deltaY: event.deltaY })) {
      captureTopAnchor(el.scrollTop);
      sessionPool.updateView(port, { follow: false });
    }
  }

  function handleViewportKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const el = event.currentTarget;
    const metrics = {
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
    };
    const sel = hasTerminalSelection();
    if (!view.follow && shouldAutoResume({ key: event.key, hasSelection: sel })) {
      event.preventDefault();
      resumeFollowToBottom();
      return;
    }
    if (view.follow && shouldUnfollow({ metrics, key: event.key })) {
      captureTopAnchor(el.scrollTop);
      sessionPool.updateView(port, { follow: false });
    }
  }

  function handleSelectionCheck() {
    if (view.follow && hasTerminalSelection()) {
      const el = viewportRef.current;
      if (el) captureTopAnchor(el.scrollTop);
      sessionPool.updateView(port, { follow: false });
    }
  }

  // Drop unsent input on pause, disconnect or session change.
  useLayoutEffect(() => {
    input.writable = directWritable;
    setLargePasteConfirm(null);
    return () => {
      if (input.cancel() && sessionPool.peek(port)?.view.directLine) {
        sessionPool.updateView(port, { directLine: '' });
      }
      composingRef.current = false;
    };
  }, [input, directWritable, view.tuiActive, activePane, port]);

  const enqueueDirectWrite = useCallback(async (text: string) => {
    try {
      await input.enqueue(text);
    } catch {
      // Error surfaced via hubStore -> noticeStore
    }
  }, [input]);

  // Dismissal, pause and unmount must also settle a pending VT confirmation.
  useLayoutEffect(() => () => largePasteConfirm?.resolve(false), [largePasteConfirm]);

  function confirmLargePaste(byteLength: number) {
    return new Promise<boolean>(resolve => setLargePasteConfirm({ byteLength, resolve }));
  }

  const applyDirectLineInput = useCallback((text: string) => {
    if (!port || !text || !input.writable) return;
    const previous = sessionPool.get(port).view.directLine;
    const line = nextDirectLine(previous, text);
    if (line !== previous) {
      sessionPool.updateView(port, { directLine: line });
    }
  }, [input, port]);

  function handleDirectKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || composingRef.current) return;

    const k = event.key.toLowerCase();

    // Let Ctrl+Shift+* app shortcuts, Ctrl+\, and Alt+Y/N bubble up to useShortcuts
    if (event.ctrlKey && event.shiftKey) {
      if (k === 'c') {
        const sel = window.getSelection();
        const selected = sel?.toString() ?? '';
        if (selected) {
          event.preventDefault();
          void copyText(selected);
          sel?.removeAllRanges();
        }
      }
      return;
    }
    if (event.ctrlKey && !event.shiftKey && !event.altKey && (event.key === '\\' || event.code === 'Backslash')) {
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.shiftKey && (k === 'y' || k === 'n')) {
      return;
    }

    // F13: Ctrl+C with non-empty selection copies AND immediately clears selection; else sends 0x03 SIGINT!
    if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && k === 'c') {
      const sel = window.getSelection();
      const selected = sel && !sel.isCollapsed ? sel.toString() : '';
      if (selected) {
        event.preventDefault();
        event.stopPropagation();
        void copyText(selected).catch(err =>
          noticeStore.push({ level: 'error', port, title: t('复制失败', 'Copy failed'), detail: String(err) }),
        );
        sel?.removeAllRanges();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      applyDirectLineInput('\x03');
      void enqueueDirectWrite('\x03');
      return;
    }

    // Ctrl+V handled via native paste event on textarea
    if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && k === 'v') {
      return;
    }

    // Legacy scheme lets Ctrl+F/K/L/, and F5 bubble up
    if (hub.settings.shortcut_scheme === 'legacy') {
      if (event.ctrlKey && !event.shiftKey && ['f', 'k', 'l', ','].includes(k)) return;
      if (!event.ctrlKey && !event.shiftKey && event.key === 'F5') return;
    }

    const mapped = encodeDirectKey(event);
    if (mapped !== null) {
      event.preventDefault();
      event.stopPropagation();
      applyDirectLineInput(mapped);
      void enqueueDirectWrite(mapped);
    }
  }

  function handleDirectInput(event: React.FormEvent<HTMLTextAreaElement>) {
    if (composingRef.current) return;
    const area = event.currentTarget;
    const val = area.value;
    if (!val) return;
    area.value = '';
    applyDirectLineInput(val);
    void enqueueDirectWrite(val);
  }

  function handleDirectCompositionStart() {
    composingRef.current = true;
  }

  function handleDirectCompositionEnd(event: ReactCompositionEvent<HTMLTextAreaElement>) {
    composingRef.current = false;
    const text = event.data || event.currentTarget.value;
    event.currentTarget.value = '';
    if (text) {
      applyDirectLineInput(text);
      void enqueueDirectWrite(text);
    }
  }

  async function pasteDirect(text: string) {
    if (!text || !input.writable) return;
    const normalized = text.replace(/\r?\n/g, '\r');
    const byteLength = utf8Enc.encode(normalized).byteLength;
    if (byteLength > LARGE_PASTE_BYTES) {
      const generation = input.generation;
      if (!(await confirmLargePaste(byteLength)) || generation !== input.generation) return;
    }
    if (!view.tuiActive) applyDirectLineInput(normalized);
    await enqueueDirectWrite(normalized);
  }

  function handleDirectPaste(event: ReactClipboardEvent<HTMLTextAreaElement>) {
    event.preventDefault();
    event.stopPropagation();
    void pasteDirect(event.clipboardData?.getData('text/plain') ?? '');
  }

  // History fetching & pagination [R-05 / F6]
  const loadHistory = useCallback(
    async (before: string | null = null) => {
      if (!port || !hub.serviceOnline) return;
      const isOlder = Boolean(before);
      if (isOlder && (olderInFlight.current || viewRef.current.historyLoading)) return;
      const request = ++historyRequest.current;
      olderInFlight.current = isOlder;
      setLoadingOlderHistory(isOlder);

      if (!isOlder) {
        historyScrollRestoreRef.current = null;
        setHistoryMatch(null);
        sessionPool.updateView(port, { historyLoading: true, historyError: null, historyPages: [] });
      }

      try {
        const res: SearchHistoryResponse = await hubStore.searchHistory({
          port,
          ...historySearch,
          kinds: view.historyKinds,
          source: view.historySource,
          boot_id: view.historyBootId,
          after: view.historyAfter,
          before_time: view.historyBeforeTime,
          before,
          encoding,
          hex_view: view.historyHex,
          strip_ansi: !view.historyHex,
          limit: 150,
        });

        if (historyRequest.current !== request) return;
        if (isOlder) {
          const el = viewportRef.current;
          if (el) {
            historyScrollRestoreRef.current = el.scrollHeight - el.scrollTop;
          }
          sessionPool.updateView(port, prev => ({
            historyPages: [res, ...prev.historyPages],
            historyError: null,
          }));
        } else {
          setHistoryMatch(historySearch.keyword ? res.lines[0] ?? null : null);
          sessionPool.updateView(port, {
            historyPages: [res],
            historyLoading: false,
            historyError: null,
          });
        }
      } catch (err) {
        if (historyRequest.current !== request) return;
        sessionPool.updateView(port, { historyLoading: false, historyError: normalizeError(err) });
      } finally {
        if (isOlder && request === historyRequest.current) {
          olderInFlight.current = false;
          setLoadingOlderHistory(false);
        }
      }
    },
    [port, hub.serviceOnline, encoding, historySearch, view.historyKinds, view.historySource, view.historyBootId, view.historyAfter, view.historyBeforeTime, view.historyHex],
  );

  // Pagination and reloads always use the last submitted query for this port.
  useLayoutEffect(() => {
    if (view.surface !== 'history' || !port) return;
    void loadHistory();
    return () => { historyRequest.current++; };
  }, [loadHistory, hub.instanceId, view.surface, port]);

  // Preserve scroll position when prepending older history pages
  useLayoutEffect(() => {
    if (view.surface !== 'history') return;
    const el = viewportRef.current;
    if (!el || historyScrollRestoreRef.current === null) return;
    el.scrollTop = Math.max(0, el.scrollHeight - historyScrollRestoreRef.current);
    historyScrollRestoreRef.current = null;
  }, [view.historyPages, view.surface]);

  const flatHistoryLines: SearchHistoryLine[] = useMemo(() => {
    const all: SearchHistoryLine[] = [];
    for (const page of view.historyPages) {
      for (const line of page.lines) {
        if (!hiddenAiMarker(line, hub.settings)) all.push(line);
      }
    }
    return all;
  }, [view.historyPages, hub.settings]);
  const historyAnnotationsFor = useMemo(() => indexAnnotations(flatHistoryLines), [flatHistoryLines]);

  const bootOptions = useMemo(() => {
    const ids = new Set<number>();
    if (view.historyBootId) ids.add(view.historyBootId);
    if (snapshot?.boot_id) {
      for (let b = 1; b <= snapshot.boot_id; b++) ids.add(b);
    }
    for (const line of flatHistoryLines) {
      if (line.boot_id > 0) ids.add(line.boot_id);
    }
    return [
      { value: '' as const, label: t('全部 Boot', 'All boots') },
      ...[...ids].sort((a, b) => b - a).map(value => ({ value, label: `Boot #${value}` })),
    ];
  }, [snapshot?.boot_id, flatHistoryLines, view.historyBootId, t]);

  const oldestBeforeCursor = view.historyPages[0]?.before ?? null;
  // A single RX event can produce multiple lines with the same sequence number.
  const historyIndex = useMemo(
    () => historySearch.keyword && flatHistoryLines.length
      ? Math.max(0, historyMatch ? flatHistoryLines.indexOf(historyMatch) : 0)
      : -1,
    [historySearch.keyword, historyMatch, flatHistoryLines],
  );
  const canStepHistory = !historyEdited && historyIndex >= 0 && flatHistoryLines.length > 1;
  const historyError = historyEdited ? null : view.historyError;
  const invalidPattern = historySearch.regex && historyError?.code === 'INVALID_PARAMS' &&
    historyError.details?.field === 'keyword';

  function historyErrorMessage() {
    if (!historyError) return '';
    if (!invalidPattern) return formatError(historyError, t).detail;
    const reason = String(historyError.details?.reason || historyError.message);
    const detail = reason === 'invalid_regex' ? historyError.message : reason;
    if (/unclosed character class|unterminated character class/i.test(detail)) {
      return t('正则表达式无效，字符组缺少右方括号 ]。', 'Invalid regular expression. Missing closing bracket ].');
    }
    return t('正则表达式无效', 'Invalid regular expression') + ' · ' + detail.trim().split('\n').at(-1);
  }

  function focusHistoryLine(index: number) {
    const line = flatHistoryLines[index];
    setHistoryMatch(line);
    viewportRef.current?.querySelector(`[data-history-index="${index}"]`)?.scrollIntoView({ block: 'center' });
    if (!historySearch.keyword) {
      window.setTimeout(() => setHistoryMatch(prev => prev === line ? null : prev), 2000);
    }
  }

  function locateEvidence(entry: AiNote) {
    setAiDetails(null);
    if (view.surface === 'history') {
      const index = flatHistoryLines.findIndex(line => matchesEvidence(line, entry));
      if (index >= 0) return focusHistoryLine(index);
    } else {
      for (let i = displayRows.length - 1; i >= 0; i--) {
        const row = displayRows.get(i);
        if (!matchesEvidence(row, entry)) continue;
        setLocatedId(row.id);
        jumpToRowIndex(i);
        requestAnimationFrame(() => {
          viewportRef.current?.querySelector('.term-evidence')?.scrollIntoView({ block: 'nearest', inline: 'start' });
        });
        return;
      }
    }
    noticeStore.push({
      level: 'info', port,
      title: t('原文不在当前视图中，请在历史中搜索引文', 'Source outside this view. Search History for the quote.'),
      detail: entry.target?.quote,
    });
  }

  useEffect(() => {
    if (locatedId === null) return;
    const timer = window.setTimeout(() => setLocatedId(null), 2500);
    return () => window.clearTimeout(timer);
  }, [locatedId]);

  function stepHistory(backwards: boolean) {
    focusHistoryLine(stepMatchIndex(historyIndex, flatHistoryLines.length, backwards));
  }

  function jumpToFollowingRx(txIndex: number) {
    for (let i = txIndex + 1; i < flatHistoryLines.length; i++) {
      if (flatHistoryLines[i].kind === 'rx') {
        focusHistoryLine(i);
        return;
      }
    }
    noticeStore.push({
      level: 'info',
      port,
      title: t('该命令后暂无紧随的 RX 响应', 'No following RX output found after this TX'),
    });
  }

  // Copy helpers (plain vs with timestamps) — resolves exact DOM row IDs for Live & History!
  const copySelectionWithTimestamps = useCallback(async () => {
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    const selText = sel?.toString() ?? '';
    let payload: string;

    if (sel && selText.trim()) {
      const nodeToEl = (node: Node | null) =>
        node instanceof Element ? node : node?.parentElement ?? null;
      const anchorEl = nodeToEl(sel.anchorNode);
      const focusEl = nodeToEl(sel.focusNode);

      if (view.surface === 'history') {
        const aRow = anchorEl?.closest<HTMLElement>('[data-history-index]');
        const fRow = focusEl?.closest<HTMLElement>('[data-history-index]');
        if (aRow && fRow) {
          const i1 = Number(aRow.dataset.historyIndex);
          const i2 = Number(fRow.dataset.historyIndex);
          const start = Math.max(0, Math.min(i1, i2));
          const end = Math.min(flatHistoryLines.length - 1, Math.max(i1, i2));
          payload = flatHistoryLines
            .slice(start, end + 1)
            .map(l => `[${stamp(l.ts_ms, true)}] ${l.text}`)
            .join('\n');
        } else {
          const wanted = selText.split(/\r?\n/).filter(Boolean);
          let cursor = 0;
          payload = wanted
            .map(w => {
              for (let i = cursor; i < flatHistoryLines.length; i++) {
                if (flatHistoryLines[i].text.includes(w)) {
                  cursor = i + 1;
                  return `[${stamp(flatHistoryLines[i].ts_ms, true)}] ${flatHistoryLines[i].text}`;
                }
              }
              return w;
            })
            .join('\n');
        }
      } else {
        const aRow = anchorEl?.closest<HTMLElement>('[data-row-id]');
        const fRow = focusEl?.closest<HTMLElement>('[data-row-id]');
        if (aRow && fRow) {
          const i1 = displayRows.indexOfId(Number(aRow.dataset.rowId));
          const i2 = displayRows.indexOfId(Number(fRow.dataset.rowId));
          if (i1 >= 0 && i2 >= 0) {
            const start = Math.min(i1, i2);
            const end = Math.max(i1, i2);
            payload = displayRows
              .slice(start, end + 1)
              .map(r => `[${stamp(r.ts_ms)}] ${r.rawText}`)
              .join('\n');
          } else {
            payload = selText;
          }
        } else {
          const wanted = selText.split(/\r?\n/).filter(Boolean);
          let cursor = 0;
          payload = wanted
            .map(w => {
              for (let i = cursor; i < displayRows.length; i++) {
                const row = displayRows.get(i);
                if (row.rawText.includes(w)) {
                  cursor = i + 1;
                  return `[${stamp(row.ts_ms)}] ${row.rawText}`;
                }
              }
              return w;
            })
            .join('\n');
        }
      }
    } else if (view.surface === 'history') {
      payload = flatHistoryLines.slice(-200).map(l => `[${stamp(l.ts_ms, true)}] ${l.text}`).join('\n');
    } else {
      payload = displayRows.slice().slice(-200).map(r => `[${stamp(r.ts_ms)}] ${r.rawText}`).join('\n');
    }

    try {
      await copyText(payload);
      noticeStore.push({
        level: 'success',
        port,
        title: t('已带时间戳复制', 'Copied with timestamps'),
      });
    } catch (err) {
      noticeStore.push({ level: 'error', port, title: t('复制失败', 'Copy failed'), detail: String(err) });
    }
  }, [displayRows, flatHistoryLines, port, t, view.surface]);

  const handleClearScreen = useCallback(() => {
    if (!port) return;
    // F6: Clear ONLY affects live ring buffer — NEVER sets a permanent history blind cursor!
    clearEngineExtras(ring);
    unseenRows.current = 0;
    sessionPool.clearLiveBuffer(port);
    vtRef.current?.clear();
    resetSearch();
    anchorRef.current = null;
    setRenderTick(n => n + 1);
  }, [port, ring, resetSearch]);

  const openSearchBar = useCallback(() => {
    if (!port) return;
    if (viewRef.current.surface === 'history') {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
      return;
    }
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement && !activeEl.closest('.term-search')) {
      searchOriginRef.current = activeEl;
    }
    sessionPool.updateView(port, { searchOpen: true });
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, [port]);

  const closeSearchBar = useCallback(() => {
    if (!port) return;
    sessionPool.updateView(port, { searchOpen: false, filter: false });
    setSearchMatches([]);
    setActiveMatchIdx(-1);
    setSearchStatus('');
    searchOriginRef.current?.focus({ preventScroll: true });
    searchOriginRef.current = null;
  }, [port]);

  const handleSelectAll = useCallback(() => {
    if (view.tuiActive && vtRef.current) {
      vtRef.current.selectAll();
      return;
    }
    const el = viewportRef.current;
    if (el) {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
  }, [view.tuiActive]);

  // Register terminal action handler for global shortcuts
  const actionHandlerRef = useRef<ActionHandler>(() => {});
  actionHandlerRef.current = (action: TerminalAction) => {
    if (!port) return;
    switch (action) {
      case 'find':
        openSearchBar();
        break;
      case 'history':
        sessionPool.updateView(port, prev => ({
          surface: prev.surface === 'history' ? 'unified' : 'history',
          tuiActive: false,
        }));
        break;
      case 'clear':
        handleClearScreen();
        break;
      case 'toggleDirect':
        toggleDirect(port);
        break;
      case 'toggleSender':
        sessionPool.updateSender(port, prev => ({ open: !prev.open }));
        break;
      case 'paste':
      case 'paste_draft':
        if (activePane) void handleMenuPaste(action === 'paste');
        break;
      case 'selectAll':
        handleSelectAll();
        break;
      case 'scrollToBottom':
        if (!activePane) break;
        if (hasTerminalSelection()) window.getSelection()?.removeAllRanges();
        vtRef.current?.deselect();
        resumeFollowToBottom();
        if (viewRef.current.tuiActive) vtRef.current?.focus();
        else directSinkRef.current?.focus({ preventScroll: true });
        break;
    }
  };

  useEffect(() => {
    if (!port) return;
    const wrapper: ActionHandler = action => actionHandlerRef.current(action);
    let set = actionRegistry.get(port);
    if (!set) {
      set = new Set();
      actionRegistry.set(port, set);
    }
    set.add(wrapper);
    return () => {
      set?.delete(wrapper);
      if (set && set.size === 0) actionRegistry.delete(port);
    };
  }, [port]);

  const pendingLocate = useRef<number | null>(null);
  useLayoutEffect(() => {
    const rowId = pendingLocate.current;
    if (rowId === null || view.surface !== 'unified' || view.tuiActive) return;
    pendingLocate.current = null;
    const idx = displayRows.indexOfId(rowId);
    if (idx < 0) {
      noticeStore.push({ level: 'info', port, title: t('该行已移出实时缓冲，请查看历史。', 'Line no longer in the live buffer. Check History.') });
      return;
    }
    setLocatedId(rowId);
    jumpToRowIndex(idx);
  });

  useLayoutEffect(() => {
    if (!port) return;
    const wrapper = (rowId: number) => {
      pendingLocate.current = rowId;
      sessionPool.updateView(port, {
        surface: 'unified', tuiActive: false, filter: false, follow: false,
        ...(ring.getById(rowId)?.kind === 'tx_error' ? { showTx: true } : {}),
      });
    };
    let set = locateRegistry.get(port);
    if (!set) {
      set = new Set();
      locateRegistry.set(port, set);
    }
    set.add(wrapper);
    return () => {
      pendingLocate.current = null;
      set?.delete(wrapper);
      if (set && set.size === 0) locateRegistry.delete(port);
    };
  }, [port, ring]);

  // Focus direct sink when toggling directInput on
  useEffect(() => {
    if (!paused && view.directInput && !view.tuiActive && view.surface === 'unified' && activePane && canAutoFocusTerminal()) {
      directSinkRef.current?.focus({ preventScroll: true });
    }
  }, [paused, view.directInput, view.tuiActive, view.surface, activePane, port]);

  // Context menu handler
  function handleContextMenu(event: ReactMouseEvent<HTMLDivElement>) {
    event.preventDefault();
    onFocusPane?.();
    const sel = view.tuiActive
      ? vtRef.current?.selection() ?? ''
      : window.getSelection()?.toString() ?? '';
    setContextMenu({ x: event.clientX, y: event.clientY, selection: sel });
  }

  async function handleMenuPaste(toPort = direct) {
    setContextMenu(null);
    if (toPort && !input.writable) return;
    const generation = input.generation;
    try {
      const clip = await readClipboardText();
      if (hubStore.getSnapshot().openPorts.get(port)?.epoch !== snapshot?.epoch) return;
      if (!clip || (toPort && generation !== input.generation)) return;
      if (toPort) {
        await pasteDirect(clip);
      } else {
        sessionPool.updateSender(port, prev => ({
          open: true,
          draft: prev.draft + clip,
        }));
      }
    } catch (err) {
      noticeStore.push({
        level: 'error',
        port,
        title: t('读取剪贴板失败', 'Failed to read clipboard'),
        detail: String(err),
      });
    }
  }

  const extras = getEngineExtras(ring);
  const hexFrames = view.surface === 'hex' ? extras.hexFrames : [];
  const disconnectedErr = disconnected && snapshot?.error ? formatError(snapshot.error, t) : null;
  const journalErr = snapshot?.journal_error ? formatError(snapshot.journal_error, t) : null;

  const wrapLabel = t('自动换行', 'Wrap lines');
  const canWrap = !!port && view.surface !== 'hex' && !view.tuiActive;
  const toggleWrap = () => sessionPool.updateView(port, prev => ({ wrapLines: !prev.wrapLines }));

  // Placeholder copy when no rows and not connected
  const isEmptyLive = view.surface === 'unified' && !view.tuiActive && totalHeight === 0;
  const isEmptyHistory = hub.serviceOnline && !view.historyError && !historyEdited && flatHistoryLines.length === 0;

  return (
    <section
      className="term-panel"
      data-active-pane={activePane ? 'true' : undefined}
      data-pane-index={paneIndex}
      aria-label={t(`串口终端 ${port || ''}`, `Serial terminal ${port || ''}`)}
      onPointerDown={() => onFocusPane?.()}
      onFocus={() => onFocusPane?.()}
    >
      {(paneSelector || paneActions) && (
        <div
          className="term-toolbar"
          role="toolbar"
          aria-label={t('分屏面板控制', 'Split pane controls')}
          onDoubleClick={e => {
            if (e.target instanceof Element && !e.target.closest('select, button, .hub-popup')) onToggleMaximize?.();
          }}
        >
          {paneSelector}
          <span style={{ flex: 1 }} />
          {paneActions}
        </div>
      )}

      <div className="term-output">
        {hub.serviceOnline && snapshot && (aiClients.length > 0 || snapshot.active_executions.length > 0) && (
          <AiActivity key={port} snapshot={snapshot} clients={aiClients} busy={Boolean(portBusyOp)} />
        )}

        {/* Suspended banner (blue) */}
        {suspended && snapshot && (
          <div className="term-state-banner term-state-suspended" role="status">
            <div className="term-state-text">
              <strong>{t('物理串口已暂放（烧录/独占让口中）', 'Port handle suspended')}</strong>
              <span>
                {t(
                  `原因：${snapshot.suspend_reason || 'flashing'} · 缓冲、游标、Telnet 与 MCP 会话均完整保留`,
                  `Reason: ${snapshot.suspend_reason || 'flashing'} · Buffer, cursors, Telnet & MCP sessions preserved`,
                )}
              </span>
            </div>
            <div className="term-state-actions">
              <button
                type="button"
                className="term-banner-primary"
                disabled={Boolean(portBusyOp) || !hub.serviceOnline}
                onClick={() => runHubAction(hubStore.resumePort(port))}
              >
                <RefreshCw size={14} />
                <span>{t('恢复连接', 'Resume COM')}</span>
              </button>
            </div>
          </div>
        )}

        {/* Disconnected banner [F1 / F9] - never wipes buffered logs! */}
        {disconnected && snapshot && (
          <div className="term-state-banner term-state-disconnected" role="alert">
            <div className="term-state-text">
              <strong>
                <AlertTriangle size={15} />
                <span>
                  {disconnectedErr?.title ?? t('物理串口已断开', 'Serial port disconnected')}
                </span>
              </strong>
              <span>
                {disconnectedErr?.detail ??
                  t(
                    '已保留断连前全部日志与会话供排查，请检查设备后手动重连或关闭会话。',
                    'Buffered output and session remain preserved for diagnostics. Reconnect or close manually.',
                  )}
              </span>
              {disconnectedErr?.raw && (
                <details className="term-error-raw">
                  <summary>{t('查看原始错误详情', 'Show raw error details')}</summary>
                  <code>
                    [{disconnectedErr.code}] {disconnectedErr.raw}
                  </code>
                </details>
              )}
            </div>
            <div className="term-state-actions">
              {device && (
                <button
                  type="button"
                  className="term-banner-primary"
                  disabled={Boolean(portBusyOp) || !hub.serviceOnline}
                  onClick={() => {
                    if (onConnect) onConnect();
                    else runHubAction(hubStore.connectPort(device, snapshot.config));
                  }}
                >
                  <PlugZap size={14} aria-hidden="true" />
                  <span>{t('重新连接', 'Reconnect')}</span>
                </button>
              )}
              <button
                type="button"
                disabled={Boolean(portBusyOp) || !hub.serviceOnline}
                onClick={() => {
                  if (onRequestDisconnect) onRequestDisconnect(port);
                  else runHubAction(hubStore.disconnectPort(port, { force: false }));
                }}
              >
                <X size={14} aria-hidden="true" />
                <span>{t('关闭会话', 'Close')}</span>
              </button>
            </div>
          </div>
        )}

        {/* Live Search & Filter bar (Unified / TUI surface) */}
        {view.searchOpen && view.surface !== 'history' && (
          <div className="term-search" role="search" aria-label={t('终端搜索与过滤', 'Terminal find and filter')}>
            <input
              ref={searchInputRef}
              maxLength={256}
              value={view.query}
              aria-label={t('查找或过滤关键词', 'Find or filter query')}
              placeholder={
                view.filter
                  ? t('实时过滤当前输出（仅匹配正文）…', 'Live filter output (raw text only)…')
                  : t('查找实时输出（仅匹配正文，不含时间戳）…', 'Find in output (raw text only, ignores timestamps)…')
              }
              onChange={e => sessionPool.updateView(port, { query: e.target.value })}
              onKeyDown={e => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  stepSearch(e.shiftKey);
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  closeSearchBar();
                }
              }}
            />
            <small role="status" aria-live="polite">
              {searchStatus ||
                (searchMatches.length > 0 ? `${activeMatchIdx + 1} / ${searchMatches.length}` : '')}
            </small>
            <button
              type="button"
              aria-pressed={view.sensitive}
              aria-label={t('区分大小写 (Aa)', 'Match case (Aa)')}
              title={t('区分大小写', 'Match case')}
              onClick={() => sessionPool.updateView(port, prev => ({ sensitive: !prev.sensitive }))}
            >
              Aa
            </button>
            {!view.tuiActive && (
              <>
                <button
                  type="button"
                  aria-pressed={view.regex}
                  aria-label={t('启用正则表达式 (.*)', 'Use regular expression (.*)')}
                  title={t('正则表达式', 'Regular expression')}
                  onClick={() => sessionPool.updateView(port, prev => ({ regex: !prev.regex }))}
                >
                  .*
                </button>
                <button
                  type="button"
                  aria-pressed={view.filter}
                  aria-label={t('仅显示匹配行的实时过滤', 'Filter matching rows')}
                  title={t('实时过滤（支持 Aa 与 .*）', 'Live filter (supports Aa and .*)')}
                  onClick={() => sessionPool.updateView(port, prev => ({ filter: !prev.filter }))}
                >
                  <Filter size={14} />
                </button>
              </>
            )}
            <button
              type="button"
              aria-label={t('上一个匹配项 (Shift+Enter)', 'Previous match (Shift+Enter)')}
              title={t('上一个 (Shift+Enter)', 'Previous (Shift+Enter)')}
              onClick={() => stepSearch(true)}
            >
              <ChevronUp size={15} />
            </button>
            <button
              type="button"
              aria-label={t('下一个匹配项 (Enter)', 'Next match (Enter)')}
              title={t('下一个 (Enter)', 'Next (Enter)')}
              onClick={() => stepSearch(false)}
            >
              <ChevronDown size={15} />
            </button>
            <button
              type="button"
              aria-label={t('关闭查找栏 (Esc)', 'Close search bar (Esc)')}
              title={t('关闭 (Esc)', 'Close (Esc)')}
              onClick={closeSearchBar}
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* History Timeline filter bar */}
        {view.surface === 'history' && (
          <div className="term-history-bar" role="region" aria-label={t('历史时间线筛选', 'History timeline filters')}>
            <div className="term-history-chips" role="group" aria-label={t('事件类型筛选', 'Event kind filter')}>
              {HISTORY_PRESETS.map(preset => {
                const active = kindsKey(view.historyKinds) === kindsKey(preset.kinds);
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => sessionPool.updateView(port, { historyKinds: preset.kinds })}
                  >
                    {t(preset.zh, preset.en)}
                  </button>
                );
              })}
            </div>

            <SelectMenu
              className="term-history-source"
              aria-label={t('按写入来源筛选', 'Filter by source')}
              value={view.historySource ?? ''}
              options={[
                { value: '', label: t('全部来源', 'All sources') },
                { value: 'gui', label: 'GUI' },
                { value: 'mcp:', label: 'MCP / AI' },
                { value: 'cli:', label: 'CLI' },
                { value: 'telnet:', label: 'Telnet' },
                { value: 'raw_tcp:', label: 'Raw TCP' },
              ]}
              onChange={value => sessionPool.updateView(port, { historySource: value || null })}
            />

            <SelectMenu<number | ''>
              className="term-history-boot"
              aria-label={t('按启动周期 Boot 筛选', 'Filter by boot session')}
              value={view.historyBootId ?? ''}
              options={bootOptions}
              onChange={value => sessionPool.updateView(port, { historyBootId: value === '' ? null : value })}
            />

            <SelectMenu
              className="term-history-range"
              aria-label={t('按时间范围筛选', 'Filter by time range')}
              value=""
              options={[
                { value: '', label: view.historyAfter ? t('已限时间…', 'Time filtered…') : t('时间范围', 'Time range') },
                { value: '5m', label: t('近 5 分钟', 'Last 5 min') },
                { value: '30m', label: t('近 30 分钟', 'Last 30 min') },
                { value: '1h', label: t('近 1 小时', 'Last 1 hour') },
                { value: 'today', label: t('今天 00:00 起', 'Since midnight') },
                { value: 'now', label: t('仅看此刻后', 'After now') },
                ...(view.historyAfter ? [{ value: 'clear', label: t('清除时间限制', 'Clear time filter') }] : []),
              ]}
              onChange={val => {
                if (!val) return;
                const now = Date.now();
                if (val === 'clear') {
                  sessionPool.updateView(port, { historyAfter: null, historyBeforeTime: null });
                } else if (val === 'now') {
                  sessionPool.updateView(port, { historyAfter: now, historyBeforeTime: null });
                } else if (val === '5m') {
                  sessionPool.updateView(port, { historyAfter: now - 5 * 60_000, historyBeforeTime: null });
                } else if (val === '30m') {
                  sessionPool.updateView(port, { historyAfter: now - 30 * 60_000, historyBeforeTime: null });
                } else if (val === '1h') {
                  sessionPool.updateView(port, { historyAfter: now - 3600_000, historyBeforeTime: null });
                } else if (val === 'today') {
                  const start = new Date();
                  start.setHours(0, 0, 0, 0);
                  sessionPool.updateView(port, { historyAfter: start.getTime(), historyBeforeTime: null });
                }
              }}
            />

            <button
              type="button"
              className="term-history-hex-btn"
              aria-pressed={view.historyHex}
              title={t('以 HEX 转储形式检索历史记录', 'Toggle history HEX view')}
              onClick={() => sessionPool.updateView(port, prev => ({ historyHex: !prev.historyHex }))}
            >
              HEX
            </button>

            <button
              type="button"
              className="term-history-diff-btn"
              title={t('打开 Boot 差异对比工作台', 'Open Boot Diff viewer')}
              onClick={() => layoutStore.openDiagnostics(port, 'diff')}
            >
              <GitCompareArrows size={13} aria-hidden="true" />
              <span>{t('对比', 'Diff')}</span>
            </button>

            {view.historyAfter && (
              <button
                type="button"
                className="term-history-chip-active"
                aria-label={t('移除时间起点筛选', 'Clear after-time filter')}
                onClick={() => sessionPool.updateView(port, { historyAfter: null, historyBeforeTime: null })}
              >
                <span>
                  {t(
                    `仅看 ${stamp(
                      typeof view.historyAfter === 'number'
                        ? view.historyAfter
                        : Date.parse(view.historyAfter),
                      false,
                    ).slice(0, 5)} 后`,
                    `After ${stamp(
                      typeof view.historyAfter === 'number'
                        ? view.historyAfter
                        : Date.parse(view.historyAfter),
                      false,
                    ).slice(0, 5)}`,
                  )}
                </span>
                <X size={12} aria-hidden="true" />
              </button>
            )}

            <form
              className="term-history-search"
              onSubmit={e => {
                e.preventDefault();
                if (hub.serviceOnline) sessionPool.updateView(port, { historySearch: { ...historyDraft } });
              }}
            >
              <input
                ref={searchInputRef}
                value={historyDraft.keyword}
                onChange={e => sessionPool.updateView(port, { historyDraft: { ...historyDraft, keyword: e.target.value } })}
                onKeyDown={e => {
                  if (e.key !== 'Enter' || e.nativeEvent.isComposing || !canStepHistory) return;
                  e.preventDefault();
                  stepHistory(e.shiftKey);
                }}
                aria-invalid={invalidPattern || undefined}
                aria-describedby={invalidPattern ? `history-error-${paneIndex}` : undefined}
                aria-label={t('检索历史日志关键词', 'Search history keyword')}
                placeholder={t('搜索历史日志（留空看最近记录）…', 'Search history (blank = recent)…')}
              />
              <button
                type="button"
                aria-pressed={historyDraft.sensitive}
                aria-label={t('历史检索区分大小写 (Aa)', 'History match case (Aa)')}
                onClick={() => sessionPool.updateView(port, { historyDraft: { ...historyDraft, sensitive: !historyDraft.sensitive } })}
              >
                Aa
              </button>
              <button
                type="button"
                aria-pressed={historyDraft.regex}
                aria-label={t('历史检索正则表达式 (.*)', 'History regex (.*)')}
                onClick={() => sessionPool.updateView(port, { historyDraft: { ...historyDraft, regex: !historyDraft.regex } })}
              >
                .*
              </button>
              <button type="submit" disabled={!hub.serviceOnline} aria-label={t('执行历史检索', 'Run history search')}>
                <Search size={14} />
              </button>
            </form>

            <button
              type="button"
              className="term-history-back"
              onClick={() => sessionPool.updateView(port, { surface: 'unified' })}
            >
              <ArrowDownToLine size={14} />
              <span>{t('返回实时', 'Live')}</span>
            </button>

            {historyError && (
              <div className="term-history-status" role="alert" id={`history-error-${paneIndex}`}>
                {historyErrorMessage()}
              </div>
            )}
            {!hub.serviceOnline ? (
              <div className="term-history-status" role="status">
                {t('后台服务离线，恢复连接后将重新检索。', 'Service offline. History will refresh on reconnect.')}
              </div>
            ) : historyEdited ? (
              <div className="term-history-status" role="status">
                {t('检索条件已更改，按 Enter 重新检索。', 'Search changed. Press Enter to run it.')}
              </div>
            ) : historyIndex >= 0 && (
              <div className="term-history-status">
                <span role="status">
                  {t('已加载的匹配行', 'Loaded matching rows')} {historyIndex + 1} / {flatHistoryLines.length}
                </span>
                <button
                  type="button"
                  disabled={!canStepHistory}
                  aria-label={t('上一个匹配项 (Shift+Enter)', 'Previous match (Shift+Enter)')}
                  title={t('上一个 (Shift+Enter)', 'Previous (Shift+Enter)')}
                  onClick={() => stepHistory(true)}
                >
                  <ChevronUp size={15} />
                </button>
                <button
                  type="button"
                  disabled={!canStepHistory}
                  aria-label={t('下一个匹配项 (Enter)', 'Next match (Enter)')}
                  title={t('下一个 (Enter)', 'Next (Enter)')}
                  onClick={() => stepHistory(false)}
                >
                  <ChevronDown size={15} />
                </button>
              </div>
            )}
          </div>
        )}

        {/* HEX frame-gap bar */}
        {view.surface === 'hex' && (
          <div className="term-hex-bar">
            <span>
              {t('HEX + ASCII 双栏对照（悬停字节双向联动高亮）', 'HEX + ASCII dual-pane (hover syncs byte ↔ char)')}
            </span>
            <label>
              <span>{t('帧断行阈值', 'Frame gap')}</span>
              <SelectMenu
                aria-label={t('HEX 帧超时断行阈值', 'HEX frame gap threshold')}
                value={view.hexFrameGapMs}
                options={[10, 20, 50, 100].map(value => ({ value, label: `${value} ms` }))}
                onChange={hexFrameGapMs => sessionPool.updateView(port, { hexFrameGapMs })}
              />
            </label>
          </div>
        )}

        {/* Main terminal content area */}
        <div ref={contentRef} className="term-content" onContextMenu={handleContextMenu}>
          {/* Zero-flicker hidden direct-input textarea [Ch 8.3 / F13] */}
          {showCursor && (
            <textarea
              ref={directSinkRef}
              className="term-direct-sink"
              aria-label={t('终端键盘直输', 'Direct terminal input')}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              onKeyDown={handleDirectKeyDown}
              onInput={handleDirectInput}
              onCompositionStart={handleDirectCompositionStart}
              onCompositionEnd={handleDirectCompositionEnd}
              onPaste={handleDirectPaste}
            />
          )}

          {/* Lazy xterm.js AltScreen / TUI overlay */}
          {view.tuiActive ? (
            <Suspense
              fallback={
                <div className="term-empty">
                  <span>{t('正在加载 VT / TUI 屏幕…', 'Loading VT / TUI screen…')}</span>
                </div>
              }
            >
              <VtScreenOverlay
                key={`${port}:${snapshot?.epoch ?? ''}`}
                ref={vtRef}
                initialChunks={extras.rawVtChunks}
                encoding={encoding}
                fontSize={fontSize}
                themePreference={hub.settings.theme}
                writable={directWritable}
                follow={view.follow}
                autoFocus={activePane}
                onUnfollow={() => sessionPool.updateView(port, { follow: false })}
                onAutoResume={() => sessionPool.updateView(port, { follow: true, unseenCount: 0 })}
                onSend={enqueueDirectWrite}
                onNotify={msg => noticeStore.push({ level: 'warn', port, title: msg })}
                onExitTui={() => sessionPool.updateView(port, { tuiActive: false })}
                confirmLargePaste={confirmLargePaste}
              />
            </Suspense>
          ) : view.surface === 'hex' ? (
            <HexViewport
              port={port}
              viewportRef={viewportRef}
              key={port}
              frames={hexFrames}
              renderTick={renderTick}
              fontSize={fontSize}
              connected={connected}
              classifyTxSource={classifyTxSource}
              formatTxTag={formatTxTag}
              onContextMenu={handleContextMenu}
            />
          ) : view.surface === 'history' ? (
            <HistoryViewport
              viewportRef={viewportRef}
              serviceOnline={hub.serviceOnline}
              loading={view.historyLoading}
              loadingOlder={loadingOlderHistory}
              oldestBeforeCursor={oldestBeforeCursor}
              isEmpty={isEmptyHistory}
              hasAfterFilter={Boolean(view.historyAfter || view.historyBeforeTime)}
              wrapLines={view.wrapLines}
              fontSize={fontSize}
              lines={flatHistoryLines}
              historyEdited={historyEdited}
              historyKeyword={historySearch.keyword}
              historyIndex={historyIndex}
              historyMatch={historyMatch}
              showIntent={showIntent}
              annotationsFor={historyAnnotationsFor}
              highlighter={highlighter}
              classifyTxSource={classifyTxSource}
              formatTxTag={formatTxTag}
              onLoadOlder={cursor => void loadHistory(cursor)}
              onJumpToFollowingRx={jumpToFollowingRx}
              onOpenAiDetails={setAiDetails}
            />
          ) : isEmptyLive ? (
            <div className="term-empty">
              <UnpluggedGraphic />
              <strong>
                {!port
                  ? t('等待接入串口', 'Waiting for a serial port')
                  : connected
                    ? t(`正在监听 ${port}`, `Listening on ${port}`)
                    : connecting
                      ? t(`正在连接 ${port}…`, `Connecting to ${port}…`)
                      : suspended
                        ? t(`${port} 暂放中`, `${port} is suspended`)
                        : disconnected
                          ? t(`${port} 已断开`, `${port} disconnected`)
                          : t(`${port} 未连接`, `${port} is not connected`)}
              </strong>
              <span>
                {!port
                  ? t('接入 USB 串口设备后将自动识别并匹配设备画像', 'Plug in a serial adapter to auto-detect and match device profiles')
                  : connected
                    ? view.filter && view.query
                      ? t('当前过滤条件暂无匹配行，清除搜索词可恢复显示', 'No rows match the active live filter')
                      : t('等待设备输出 · 可开启「直输」或「发送」进行交互', 'Waiting for device output · Use Direct input or Send bar')
                    : !connecting && t('请确认波特率与串口参数后点击右上角「连接串口」', 'Check serial settings and click Connect')}
              </span>
              {!connected && !connecting && !suspended && port && device && onConnect && (
                <button type="button" className="term-empty-connect" onClick={onConnect}>
                  <PlugZap size={15} />
                  <span>{t(`连接 ${port}`, `Connect ${port}`)}</span>
                </button>
              )}
              {!connected && port && (
                <small>
                  <Info size={15} />
                  {t(
                    `当前目标参数：${targetBaudrate} baud · ${encoding.toUpperCase()}`,
                    `${targetBaudrate} baud · ${encoding.toUpperCase()}`,
                  )}
                </small>
              )}
            </div>
          ) : (
            /* Unified Virtualized Viewport + 6px Overview Ruler */
            <div className="term-stage">
              <div
                ref={viewportRef}
                className="term-viewport"
                data-wrap={wrapLive || undefined}
                tabIndex={0}
                style={{ fontSize, lineHeight: `${rowHeight}px` }}
                aria-label={t('串口实时输出', 'Live serial output')}
                onScroll={handleViewportScroll}
                onWheel={handleViewportWheel}
                onKeyDown={handleViewportKeyDown}
                onMouseUp={() => {
                  handleSelectionCheck();
                  if (view.directInput && !hasTerminalSelection()) {
                    directSinkRef.current?.focus({ preventScroll: true });
                  }
                }}
              >
                <div className="term-virtual-spacer" style={{ height: totalHeight }}>
                  <div
                    ref={windowRef}
                    className="term-virtual-window"
                    style={{ transform: `translateY(${geometry.top(visibleStart)}px)` }}
                  >
                    {visibleSlice.map(row => {
                      const entry = aiNote(row, showIntent);
                      const annotations = row.kind === 'rx' && annotationsFor?.(row);
                      const txTag = row.kind === 'tx' || row.kind === 'tx_error'
                        ? `[${formatTxTag(row.source, row.clientName)}]`
                        : undefined;
                      const rowMatches = matchesByRowId.get(row.id) ?? null;
                      const rowActiveMatch =
                        activeMatch && activeMatch.rowId === row.id
                          ? { start: activeMatch.start, length: activeMatch.length }
                          : null;
                      const matchingExec =
                        row.kind === 'tx' && snapshot?.active_executions.length
                          ? snapshot.active_executions.find(
                              ex =>
                                (row.execId && ex.exec_id === row.execId) ||
                                (row.source && ex.owner === row.source && ex.command_preview === row.rawText),
                            )
                          : undefined;

                      return (
                        <div
                          key={row.id}
                          data-row-id={row.id}
                          className={row.id === locatedId ? 'term-row term-evidence' : 'term-row'}
                          data-kind={row.kind}
                          data-severity={row.severity}
                          style={rowStyle}
                        >
                          {view.timestamps && (
                            <span className="term-gutter-time" aria-hidden="true">
                              {stamp(row.ts_ms)}
                            </span>
                          )}

                          {annotations && annotations.length > 0 && (
                            <AiNoteButton inline notes={annotations} onOpen={setAiDetails} />
                          )}
                          {row.kind === 'boot' ? (
                            <div className="term-boot-divider">
                              <span>
                                ── Boot #{row.boot_id} · {stamp(row.ts_ms)}
                                {row.rawText ? ` · ${row.rawText}` : ''} ──
                              </span>
                            </div>
                          ) : row.kind === 'marker' && entry ? (
                            <AiNoteButton notes={[entry]} onOpen={setAiDetails} />
                          ) : row.kind === 'marker' ? (
                            <div className="term-marker-pill" data-severity={row.severity ?? 'info'}>
                              <Flag size={12} />
                              <strong>{row.rawText}</strong>
                              {typeof row.meta?.note === 'string' && row.meta.note && (
                                <span className="term-marker-note">{row.meta.note}</span>
                              )}
                            </div>
                          ) : txTag ? (
                            <div
                              className="term-tx-chip"
                              data-tx-source={classifyTxSource(row.source)}
                              data-tx-error={row.kind === 'tx_error' ? 'true' : undefined}
                            >
                              <b className="term-tx-tag" title={txTag}>{txTag}</b>
                              {entry && <AiNoteButton inline notes={[entry]} onOpen={setAiDetails} />}
                              <span className="term-tx-cmd" title={row.rawText}>
                                {row.rawText.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ↵ ')}
                              </span>
                              {row.kind === 'tx_error' && (
                                <span className="term-tx-err-badge">{t('写入异常', 'Write error')}</span>
                              )}
                              {matchingExec && (
                                <span className="term-tx-exec">
                                  {showActivity && <span className="term-exec-dot" />}
                                  {showActivity && <span>{formatDurationMs(nowTick - matchingExec.started_at_ms)}</span>}
                                  <button
                                    type="button"
                                    className="term-exec-abort"
                                    aria-label={t('中止当前执行', 'Abort active execution')}
                                    onClick={e => {
                                      e.stopPropagation();
                                      runHubAction(hubStore.abortExecution(port, matchingExec.exec_id));
                                    }}
                                  >
                                    <Square size={10} />
                                    <span>{t('中止', 'Abort')}</span>
                                  </button>
                                </span>
                              )}
                            </div>
                          ) : row.kind === 'gap' || row.kind === 'system' ? (
                            <span className="term-system-text">{row.rawText}</span>
                          ) : (
                            <span className="term-row-text">
                              {renderStyledRow(
                                row.spans,
                                row.rawText,
                                highlighter,
                                rowMatches,
                                rowActiveMatch,
                                showCursor && row.partial ? { column: cursorCol, pending: view.directLine } : null,
                              )}
                            </span>
                          )}
                        </div>
                      );
                    })}
                    {blankInputRow && visibleEnd === displayRows.length && (
                      <div className="term-row" data-kind="rx" style={rowStyle}>
                        {view.timestamps && (
                          <span className="term-gutter-time" aria-hidden="true" style={{ visibility: 'hidden' }}>
                            {stamp(0)}
                          </span>
                        )}
                        <span className="term-row-text">{renderDirectInput(view.directLine, '', cursorCol)}</span>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <OverviewRuler
                totalRows={displayRows.length}
                visibleStart={visibleStart}
                visibleEnd={visibleEnd}
                ticks={overviewTicks}
                onJumpToRow={jumpToRowIndex}
                label={t('终端事件刻度轨道', 'Terminal overview ruler')}
              />
            </div>
          )}

          {/* Floating bottom-right follow resume pill [F12] */}
          {!view.follow && view.surface === 'unified' && !view.tuiActive && displayRows.length > 0 && (
            <button
              type="button"
              className="term-resume-pill"
              aria-label={t('回到底部并恢复跟随新输出', 'Jump to bottom and resume auto-follow')}
              onClick={resumeFollowToBottom}
            >
              <ArrowDownToLine size={14} />
              <span>
                {view.unseenCount > 0
                  ? t(
                      `已暂停跟随 · 新增 ${view.unseenCount} 条 ↓ 回到底部`,
                      `Paused · +${view.unseenCount} new ↓ Bottom`,
                    )
                  : t('已暂停跟随 ↓ 回到底部', 'Follow paused ↓ Bottom')}
              </span>
            </button>
          )}
        </div>

        {/* Collapsible PLOT: waveform drawer */}
        <PlotDrawer
          port={port}
          buffer={plotBuffer}
          open={view.plotOpen}
          themePreference={hub.settings.theme}
          onClose={() => sessionPool.updateView(port, { plotOpen: false })}
        />
      </div>

      {/* Compact SenderBar (stays mounted & preserves draft on disconnect [F14]) */}
      {port && (
        <SenderBar
          port={port}
          encoding={encoding}
          writable={writable}
          connected={connected}
          onToggleCommandDrawer={onToggleCommandDrawer}
        />
      )}

      {/* Ultra-Slim 28px Apple Studio Status Bar */}
      <div className="term-info">
        <button
          type="button"
          className="hub-service-status"
          data-online={hub.serviceOnline}
          data-error={Boolean(hub.serviceError || hub.legacyServiceDetected) || undefined}
          aria-haspopup="menu"
          aria-expanded={Boolean(serviceAnchor)}
          aria-label={hub.serviceOnline ? t('后台在线', 'Service online') : t('后台离线', 'Service offline')}
          title={t('点击管理后台服务、打开日志或画像', 'Service menu, logs & profiles')}
          onClick={e => {
            if (hub.legacyServiceDetected && onOpenLegacyDialog) {
              onOpenLegacyDialog();
              return;
            }
            setServiceAnchor(serviceAnchor ? null : e.currentTarget);
          }}
        >
          <i data-online={hub.serviceOnline} aria-hidden="true" />
          <span>
            {hub.legacyServiceDetected
              ? t('旧版后台', 'Legacy')
              : connected
                ? t('在线', 'Online')
                : suspended
                  ? t('挂起', 'Suspended')
                  : hub.serviceOnline
                    ? t('未连接', 'Idle')
                    : t('离线', 'Offline')}
          </span>
        </button>

        {snapshot ? (
          <>
            <span className="sd-status-stats">
              <span>· RX {formatBytes(session.cursor ? cursorOffset(session.cursor) : snapshot.rx_bytes)}</span>
              <span>· TX {formatBytes(session.txBytes)} ({session.writeSequence} {t('次', 'writes')})</span>
              <span title={t(`当前字号 ${fontSize} px，在终端内按 Ctrl + 滚轮调整`, `Font size ${fontSize} px. Use Ctrl + wheel to adjust.`)}>
                · {formatLabel}
              </span>
              <span>· {snapshot.config.baudrate} bps</span>
              <span className="term-boot">· Boot #{snapshot.boot_id}</span>
            </span>
            {(journalErr || snapshot.journal_dropped_events > 0) && (
              <button
                type="button"
                className="term-journal-badge"
                aria-expanded={journalDetailOpen}
                aria-label={t('查看日志告警详情', 'Inspect journal warning details')}
                onClick={() => setJournalDetailOpen(o => !o)}
              >
                <AlertTriangle size={12} />
                <span>
                  {t(
                    `日志告警${snapshot.journal_dropped_events > 0 ? ` · 已丢 ${snapshot.journal_dropped_events}` : ''}`,
                    `Log alert${snapshot.journal_dropped_events > 0 ? ` · ${snapshot.journal_dropped_events} dropped` : ''}`,
                  )}
                </span>
              </button>
            )}
          </>
        ) : (
          <span className="sd-status-stats">
            {port ? <>· {port} · {formatLabel}</> : t('未选择串口', 'No port selected')}
          </span>
        )}

        <div className="term-info-right">
          {externalLock ? (
            <button
              type="button"
              className="term-lock-pill"
              onClick={onOpenPermission}
              title={t('点击打开权限管理', 'Click to manage permissions')}
            >
              <Lock size={11} />
              <span>{t('写锁占用', 'Locked')} · {externalLock}</span>
            </button>
          ) : paused && (view.tuiActive || view.surface === 'unified') ? (
            <span className="term-keyboard">{t('已暂停', 'Paused')}</span>
          ) : view.tuiActive ? (
            <span className="term-keyboard">VT/TUI</span>
          ) : view.surface === 'unified' ? (
            <button
              type="button"
              className="sd-status-chip term-direct"
              aria-pressed={view.directInput}
              aria-label={t('切换键盘直输模式 (Ctrl+Shift+I)', 'Toggle direct keyboard input (Ctrl+Shift+I)')}
              title={t('点击切换直输与只读，串口连接且可写时才会发送按键 (Ctrl+Shift+I)', 'Toggle direct input. Keystrokes are sent only when connected and writable (Ctrl+Shift+I)')}
              onClick={() => toggleDirect(port)}
            >
              {view.directInput ? <Keyboard size={12} aria-hidden="true" /> : <KeyboardOff size={12} aria-hidden="true" />}
              <span>{view.directInput ? t('直输', 'Direct') : t('只读', 'Read-only')}</span>
            </button>
          ) : null}

          {!sender.open && port && (
            <button
              type="button"
              className="sd-status-chip term-sender-toggle"
              aria-expanded={false}
              aria-label={t('展开底部发送栏 (Ctrl+Shift+B)', 'Show command sender bar (Ctrl+Shift+B)')}
              onClick={() => sessionPool.updateSender(port, { open: true })}
            >
              <TerminalIcon size={11} aria-hidden="true" />
              <span>{t('发送', 'Send')}</span>
            </button>
          )}

          {sender.repeatEnabled && (
            <button
              type="button"
              className="sd-status-chip term-stop-repeat"
              aria-label={t(`停止 ${port} 的定时发送`, `Stop repeat on ${port}`)}
              onClick={() => sessionPool.updateSender(port, { repeatEnabled: false })}
            >
              <Square size={10} aria-hidden="true" />
              <span>{t(`定时 ${sender.repeatIntervalMs}ms · 停`, `${sender.repeatIntervalMs}ms · Stop`)}</span>
            </button>
          )}

          {port && (
            <button
              type="button"
              className="sd-status-chip sd-status-plot"
              aria-pressed={view.plotOpen}
              aria-label={t('实时波形 (Ctrl+Shift+G)', 'Live plot (Ctrl+Shift+G)')}
              onClick={() => sessionPool.updateView(port, prev => ({ plotOpen: !prev.plotOpen }))}
            >
              <Activity size={11} aria-hidden="true" />
              <span>
                {plotBuffer.seriesCount > 0
                  ? t(`${plotBuffer.seriesCount} 路实时波形`, `${plotBuffer.seriesCount} plot series`)
                  : t('波形', 'Plot')}
              </span>
            </button>
          )}

          <button
            type="button"
            className="sd-status-chip term-more"
            aria-haspopup="menu"
            aria-expanded={Boolean(moreAnchor)}
            aria-label={t('更多终端工具', 'More terminal tools')}
            onClick={e => setMoreAnchor(moreAnchor ? null : e.currentTarget)}
          >
            <Ellipsis size={12} aria-hidden="true" />
            <span>{t('更多', 'More')}</span>
          </button>

          {onOpenCommandPalette && (
            <button
              type="button"
              className="sd-status-chip sd-status-commands"
              aria-label={t(`打开命令面板 (${shortcut}K)`, `Open Command Palette (${shortcut}K)`)}
              onClick={onOpenCommandPalette}
            >
              <span>{shortcut}K {t('命令面板', 'Commands')}</span>
            </button>
          )}
        </div>
      </div>

      {moreAnchor && (
        <Popup above anchor={moreAnchor} width={272} ariaLabel={t('更多终端工具', 'More terminal tools')} onClose={() => setMoreAnchor(null)}>
          <MenuItem icon={Keyboard} shortcut="Ctrl+Shift+I" checked={direct} disabled={!port || view.tuiActive} onClick={() => { setMoreAnchor(null); toggleDirect(port); }}>
            {t('键盘直输模式', 'Direct keyboard input')}
          </MenuItem>
          <MenuItem icon={TerminalIcon} shortcut="Ctrl+Shift+B" checked={sender.open} disabled={!port} onClick={() => { setMoreAnchor(null); sessionPool.updateSender(port, prev => ({ open: !prev.open })); }}>
            {t('显示悬浮发送舱', 'Show floating composer')}
          </MenuItem>
          <MenuItem icon={Search} shortcut={`${shortcut}F`} disabled={!port} onClick={() => { setMoreAnchor(null); if (view.surface !== 'history' && view.searchOpen) closeSearchBar(); else openSearchBar(); }}>
            {t('查找 / 实时过滤', 'Find / Filter')}
          </MenuItem>
          <MenuItem icon={paused ? Play : Pause} disabled={!port || view.surface === 'history' || !connected} onClick={() => { setMoreAnchor(null); setPaused(prev => !prev); }}>
            {paused ? t('恢复屏幕刷新', 'Resume refresh') : t('暂停屏幕刷新', 'Pause refresh')}
          </MenuItem>
          <MenuItem icon={Trash2} shortcut={`${shortcut}L`} disabled={!port || view.surface === 'history'} onClick={() => { setMoreAnchor(null); handleClearScreen(); }}>
            {t('清空当前实时缓冲', 'Clear live buffer')}
          </MenuItem>
          <MenuItem icon={HistoryIcon} shortcut="Ctrl+Shift+H" checked={view.surface === 'history'} disabled={!port || !hub.serviceOnline} onClick={() => { setMoreAnchor(null); sessionPool.updateView(port, prev => ({ surface: prev.surface === 'history' ? 'unified' : 'history', tuiActive: false })); }}>
            {t('历史时间线', 'History timeline')}
          </MenuItem>
          <hr />
          <MenuItem icon={Clock3} shortcut="Ctrl+Shift+T" aria-label={t('显示时间戳列 (Ctrl+Shift+T)', 'Show timestamps (Ctrl+Shift+T)')} checked={view.timestamps} disabled={!port || view.tuiActive} onClick={() => { setMoreAnchor(null); sessionPool.updateView(port, prev => ({ timestamps: !prev.timestamps })); }}>
            {t('显示时间戳列', 'Show timestamps')}
          </MenuItem>
          <MenuItem icon={CodeXml} shortcut="Ctrl+Shift+X" aria-label={t('HEX + ASCII 视图 (Ctrl+Shift+X)', 'HEX + ASCII view (Ctrl+Shift+X)')} checked={view.surface === 'hex'} disabled={!port} onClick={() => { setMoreAnchor(null); sessionPool.updateView(port, prev => ({ surface: prev.surface === 'hex' ? 'unified' : 'hex', tuiActive: false })); }}>
            {t('HEX + ASCII 视图', 'HEX + ASCII view')}
          </MenuItem>
          <MenuItem icon={WrapText} shortcut="Ctrl+Shift+W" aria-label={t('自动换行 (Ctrl+Shift+W)', 'Wrap lines (Ctrl+Shift+W)')} checked={view.wrapLines} disabled={!port || view.surface === 'hex' || view.tuiActive} onClick={() => { setMoreAnchor(null); toggleWrap(); }}>
            {t('自动换行', 'Wrap lines')}
          </MenuItem>
          <MenuItem icon={MessageSquareCode} aria-label={t('显示内联 TX 块', 'Show inline TX')} checked={view.showTx} disabled={!port || view.surface !== 'unified' || view.tuiActive} onClick={() => { setMoreAnchor(null); sessionPool.updateView(port, prev => ({ showTx: !prev.showTx })); }}>
            {t('显示内联 TX 块', 'Show inline TX')}
          </MenuItem>
          <MenuItem icon={Keyboard} aria-label={t('本机回显（显示 GUI TX）', 'Local echo (show GUI TX)')} checked={view.showGuiTx} disabled={!port || view.surface !== 'unified' || view.tuiActive} onClick={() => { setMoreAnchor(null); sessionPool.updateView(port, prev => ({ showGuiTx: !prev.showGuiTx })); }}>
            {t('本机回显（显示 GUI TX）', 'Local echo (show GUI TX)')}
          </MenuItem>
          <hr />
          <MenuItem icon={Activity} shortcut="Ctrl+Shift+G" aria-label={t('实时波形 (Ctrl+Shift+G)', 'Live plot (Ctrl+Shift+G)')} checked={view.plotOpen} disabled={!port} onClick={() => { setMoreAnchor(null); sessionPool.updateView(port, prev => ({ plotOpen: !prev.plotOpen })); }}>
            {t('实时波形', 'Live plot')}
          </MenuItem>
          {onOpenCommandPalette && (
            <MenuItem icon={Keyboard} shortcut={shortcut + 'K'} onClick={() => { setMoreAnchor(null); onOpenCommandPalette(); }}>
              {t('命令面板', 'Command Palette')}
            </MenuItem>
          )}
          <MenuItem icon={BookMarked} aria-label={t('快捷命令库', 'Command library')} onClick={() => { setMoreAnchor(null); onToggleCommandDrawer?.(); }}>
            {t('快捷命令库', 'Command library')}
          </MenuItem>
          <MenuItem icon={Flag} shortcut="Ctrl+Shift+M" aria-label={t('打包故障现场 (Ctrl+Shift+M)', 'Bundle incident (Ctrl+Shift+M)')} disabled={!port || !hub.serviceOnline} onClick={() => { setMoreAnchor(null); onOpenIncident?.('', window.getSelection()?.toString() || undefined); }}>
            {t('打包故障现场', 'Bundle incident')}
          </MenuItem>
          <MenuItem icon={FolderSearch} shortcut="Ctrl+Shift+O" aria-label={t('诊断中心 (Ctrl+Shift+O)', 'Diagnostics (Ctrl+Shift+O)')} disabled={!port || !hub.serviceOnline} onClick={() => { setMoreAnchor(null); if (port) layoutStore.openDiagnostics(port, 'incidents'); }}>
            {t('诊断中心', 'Diagnostics')}
          </MenuItem>
        </Popup>
      )}

      {serviceAnchor && (
        <Popup above anchor={serviceAnchor} width={226} ariaLabel={t('后台服务菜单', 'Background service menu')} onClose={() => setServiceAnchor(null)}>
          <MenuItem icon={RefreshCw} disabled={hub.serviceBusy} onClick={() => { setServiceAnchor(null); onRefresh?.(); }}>
            {t('刷新串口', 'Refresh ports')}
          </MenuItem>
          {hub.serviceOnline ? (
            <MenuItem icon={RotateCw} disabled={hub.serviceBusy} onClick={() => { setServiceAnchor(null); runHubAction(hubStore.serviceAction('restart')); }}>
              {t('重启后台服务', 'Restart service')}
            </MenuItem>
          ) : (
            <MenuItem icon={Power} disabled={hub.serviceBusy} onClick={() => { setServiceAnchor(null); runHubAction(hubStore.serviceAction('start')); }}>
              {t('启动后台服务', 'Start service')}
            </MenuItem>
          )}
          <MenuItem icon={RefreshCw} disabled={!hub.serviceOnline || hub.serviceBusy} onClick={() => { setServiceAnchor(null); runHubAction(hubStore.serviceAction('reload')); }}>
            {t('热重载配置', 'Reload config')}
          </MenuItem>
          <MenuItem icon={Folder} onClick={() => { setServiceAnchor(null); runHubAction(hubStore.openLogs()); }}>
            {t('打开日志目录', 'Open log folder')}
          </MenuItem>
          <hr />
          <MenuItem icon={Sliders} shortcut="Ctrl+Shift+P" onClick={() => { setServiceAnchor(null); layoutStore.openProfileManager(port || null); }}>
            {t('设备画像管理中心', 'Profile Manager')}
          </MenuItem>
          <MenuItem icon={FolderSearch} shortcut="Ctrl+Shift+O" disabled={!hub.serviceOnline} onClick={() => { setServiceAnchor(null); layoutStore.openDiagnostics(port, 'incidents'); }}>
            {t('诊断中心', 'Diagnostics')}
          </MenuItem>
          <MenuItem icon={Bell} onClick={() => { setServiceAnchor(null); layoutStore.toggleNoticeDrawer(); }}>
            {t('通知与诊断抽屉', 'Notifications')}
          </MenuItem>
          <MenuItem icon={Sliders} shortcut={shortcut + ','} onClick={() => { setServiceAnchor(null); onOpenSettings?.(); }}>
            {t('全局设置', 'Settings')}
          </MenuItem>
          <hr />
          <MenuItem icon={Power} danger disabled={!hub.serviceOnline || hub.serviceBusy} onClick={() => { setServiceAnchor(null); onRequestStopService?.(); }}>
            {t('停止后台服务', 'Stop service')}
          </MenuItem>
        </Popup>
      )}

      {/* Expandable journal error detail drawer [F9] */}
      {journalDetailOpen && (journalErr || (snapshot?.journal_dropped_events ?? 0) > 0) && (
        <div className="term-journal-detail" role="alert">
          <div>
            <strong>{journalErr?.title ?? t('日志队列存在丢弃事件', 'Journal dropped events')}</strong>
            <p>
              {journalErr?.detail ??
                t(
                  `已丢弃 ${snapshot?.journal_dropped_events ?? 0} 条落盘事件，实时收发未受影响。`,
                  `${snapshot?.journal_dropped_events ?? 0} journal events were dropped; live RX/TX is unaffected.`,
                )}
            </p>
            {journalErr?.raw && (
              <code>
                [{journalErr.code}] {journalErr.raw}
              </code>
            )}
          </div>
          <button
            type="button"
            aria-label={t('关闭日志告警详情', 'Close journal detail')}
            onClick={() => setJournalDetailOpen(false)}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* Custom terminal right-click context menu [F13] */}
      {contextMenu && port && (
        <Popup
          width={248}
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={() => setContextMenu(null)}
        >
          <MenuItem
            icon={Copy}
            shortcut="Ctrl+C"
            disabled={!contextMenu.selection}
            onClick={() => {
              const sel = contextMenu.selection;
              setContextMenu(null);
              void copyText(sel);
            }}
          >
            {t('复制选中', 'Copy selection')}
          </MenuItem>
          <MenuItem
            icon={Clock3}
            onClick={() => {
              setContextMenu(null);
              void copySelectionWithTimestamps();
            }}
          >
            {t('带时间戳复制', 'Copy with timestamps')}
          </MenuItem>
          <MenuItem
            icon={ClipboardPaste}
            shortcut="Ctrl+V"
            disabled={direct && !directWritable}
            onClick={() => void handleMenuPaste()}
          >
            {t('粘贴到串口 / 发送栏', 'Paste')}
          </MenuItem>
          <MenuItem
            icon={Scan}
            shortcut={direct ? 'Ctrl+Shift+A' : 'Ctrl+A'}
            onClick={() => {
              setContextMenu(null);
              handleSelectAll();
            }}
          >
            {t('全选', 'Select all')}
          </MenuItem>
          <hr />
          <MenuItem
            icon={Search}
            shortcut={`${shortcut}F`}
            onClick={() => {
              setContextMenu(null);
              openSearchBar();
            }}
          >
            {t('查找内容', 'Find')}
          </MenuItem>
          <MenuItem
            icon={WrapText}
            checked={canWrap && view.wrapLines}
            disabled={!canWrap}
            onClick={() => {
              setContextMenu(null);
              toggleWrap();
            }}
          >
            {wrapLabel}
          </MenuItem>
          <MenuItem
            icon={Clock3}
            disabled={view.tuiActive}
            checked={view.timestamps}
            onClick={() => {
              setContextMenu(null);
              sessionPool.updateView(port, prev => ({ timestamps: !prev.timestamps }));
            }}
          >
            {t('显示时间戳列', 'Show timestamps')}
          </MenuItem>
          <MenuItem
            icon={CodeXml}
            checked={view.surface === 'hex'}
            onClick={() => {
              setContextMenu(null);
              sessionPool.updateView(port, prev => ({
                surface: prev.surface === 'hex' ? 'unified' : 'hex',
                tuiActive: false,
              }));
            }}
          >
            {t('HEX + ASCII 视图', 'HEX + ASCII view')}
          </MenuItem>
          <MenuItem
            icon={MessageSquareCode}
            disabled={view.surface !== 'unified' || view.tuiActive}
            checked={view.showTx}
            onClick={() => {
              setContextMenu(null);
              sessionPool.updateView(port, prev => ({ showTx: !prev.showTx }));
            }}
          >
            {t('显示内联 TX 块', 'Show inline TX')}
          </MenuItem>
          <MenuItem
            icon={Monitor}
            checked={view.tuiActive}
            onClick={() => {
              setContextMenu(null);
              sessionPool.updateView(port, prev => ({ surface: 'unified', tuiActive: !prev.tuiActive }));
            }}
          >
            {t('VT / TUI 全屏覆盖层', 'VT / TUI overlay')}
          </MenuItem>
          <hr />
          <MenuItem
            icon={Flag}
            disabled={!port || !hub.serviceOnline}
            shortcut="Ctrl+Shift+M"
            onClick={() => {
              const sel = contextMenu.selection || undefined;
              setContextMenu(null);
              onOpenIncident?.('', sel);
            }}
          >
            {t('打包故障现场给 AI', 'Bundle incident for AI')}
          </MenuItem>
          <MenuItem
            icon={Trash2}
            disabled={view.surface === 'history'}
            shortcut={`${shortcut}L`}
            onClick={() => {
              setContextMenu(null);
              handleClearScreen();
            }}
          >
            {t('清空屏幕', 'Clear screen')}
          </MenuItem>
        </Popup>
      )}

      {aiDetails && (
        <AiNoteDetails port={port} notes={aiDetails} onClose={() => setAiDetails(null)} onLocate={locateEvidence} />
      )}

      {/* Large paste confirmation dialog (> 4 KiB) [Ch 8.5] */}
      {largePasteConfirm && (
        <Dialog
          title={t('确认粘贴大段文本', 'Confirm large paste')}
          onClose={() => setLargePasteConfirm(null)}
        >
          <section>
            <p className="incident-desc">
              {t(
                `即将向串口 ${port} 直输 ${formatBytes(largePasteConfirm.byteLength)}（超过 4 KiB），可能触发目标板大量命令或阻塞回显，是否继续？`,
                `You are about to paste ${formatBytes(largePasteConfirm.byteLength)} (> 4 KiB) directly into ${port}. Continue?`,
              )}
            </p>
          </section>
          <footer>
            <button
              type="button"
              onClick={() => setLargePasteConfirm(null)}
            >
              {t('取消', 'Cancel')}
            </button>
            <button
              type="button"
              className="accent"
              onClick={() => {
                largePasteConfirm.resolve(true);
                setLargePasteConfirm(null);
              }}
            >
              {t('确认粘贴发送', 'Paste & send')}
            </button>
          </footer>
        </Dialog>
      )}
    </section>
  );
}

export default UnifiedTerminal;

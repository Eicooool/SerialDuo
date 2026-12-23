import type { StreamEvent } from '../bridge';
import { aiNote } from './aiNotes';
import type { compileHighlighter } from './highlight';
import type { ParseChunkResult, StreamParser } from './parser';
import type { LineRingBuffer, PlotSeriesBuffer } from './ringBuffer';
import { base64ToBytes, isGuiTxSource, isLineEndingOnly } from './stream';
import type { VtScreenOverlayHandle } from './VtScreenOverlay';

export interface HexFrameBlock {
  id: number;
  startTsMs: number;
  lastTsMs: number;
  direction: 'rx' | 'tx';
  bytes: Uint8Array;
  source?: string;
  clientName?: string;
}

export interface EngineExtras {
  rawVtChunks: Uint8Array[];
  rawVtBytes: number;
  hexFrames: HexFrameBlock[];
  nextHexFrameId: number;
}

const MAX_VT_REPLAY_BYTES = 262_144;
const MAX_HEX_FRAMES = 2_000;

const extrasByRing = new WeakMap<LineRingBuffer, EngineExtras>();
const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder('utf-8', { fatal: false });

export function getEngineExtras(ring: LineRingBuffer): EngineExtras {
  let extras = extrasByRing.get(ring);
  if (!extras) {
    extras = {
      rawVtChunks: [],
      rawVtBytes: 0,
      hexFrames: [],
      nextHexFrameId: 1,
    };
    extrasByRing.set(ring, extras);
  }
  return extras;
}

export function clearEngineExtras(ring: LineRingBuffer): void {
  const extras = extrasByRing.get(ring);
  if (!extras) return;
  extras.rawVtChunks = [];
  extras.rawVtBytes = 0;
  extras.hexFrames = [];
}

export function pushVtChunk(extras: EngineExtras, bytes: Uint8Array): void {
  if (bytes.length === 0) return;
  extras.rawVtChunks.push(bytes);
  extras.rawVtBytes += bytes.length;
  while (extras.rawVtBytes > MAX_VT_REPLAY_BYTES && extras.rawVtChunks.length > 1) {
    const removed = extras.rawVtChunks.shift()!;
    extras.rawVtBytes -= removed.length;
  }
}

export function pushHexChunk(
  extras: EngineExtras,
  bytes: Uint8Array,
  ts_ms: number,
  direction: 'rx' | 'tx',
  gapMs: number,
  source?: string,
  clientName?: string,
): void {
  if (bytes.length === 0) return;
  const last = extras.hexFrames[extras.hexFrames.length - 1];
  if (
    last &&
    last.direction === direction &&
    last.source === source &&
    ts_ms - last.lastTsMs <= gapMs &&
    last.bytes.length + bytes.length <= 4096
  ) {
    const merged = new Uint8Array(last.bytes.length + bytes.length);
    merged.set(last.bytes, 0);
    merged.set(bytes, last.bytes.length);
    last.bytes = merged;
    last.lastTsMs = ts_ms;
    return;
  }
  extras.hexFrames.push({
    id: extras.nextHexFrameId++,
    startTsMs: ts_ms,
    lastTsMs: ts_ms,
    direction,
    bytes,
    source,
    clientName,
  });
  if (extras.hexFrames.length > MAX_HEX_FRAMES) {
    extras.hexFrames.splice(0, extras.hexFrames.length - MAX_HEX_FRAMES);
  }
}

export function eventCaption(
  ev: Pick<StreamEvent, 'kind' | 'text' | 'meta'>,
  t: (zh: string, en: string) => string,
): string {
  const meta = ev.meta;
  switch (ev.kind) {
    case 'open': return t('串口已打开', 'Port opened');
    case 'close': return t('串口已关闭', 'Port closed');
    case 'boot': return typeof meta?.reason === 'string' ? meta.reason : ev.text ?? '';
    case 'marker': return typeof meta?.label === 'string' ? meta.label : ev.text || t('书签标记', 'Marker');
    case 'disconnect': return t('物理串口连接已断开', 'Serial port disconnected');
    case 'suspend': return [t('物理句柄已暂放', 'Port suspended'), meta?.reason].filter(Boolean).join(' · ');
    case 'resume': return t('物理句柄已恢复连接', 'Port resumed');
    case 'config_change': return t('串口参数已更新', 'Serial settings updated');
    case 'security_reject': return [t('已拦截跨协议请求', 'Cross-protocol request blocked'), meta?.protocol, meta?.peer].filter(Boolean).join(' · ');
    case 'lock_change': {
      const holder = meta?.client_name || meta?.owner;
      const policyLabels: Record<string, string> = {
        read_only: t('只读观测', 'Read-only'),
        approve_write: t('写入审批', 'Approve write'),
        shared: t('共享写入', 'Shared'),
        exclusive: t('独占写入', 'Exclusive'),
      };
      const policy = typeof meta?.permission_policy === 'string' ? policyLabels[meta.permission_policy] : undefined;
      if (holder) {
        return policy
          ? t(`写锁已授予 ${holder} · 策略：${policy}`, `Write lock granted to ${holder} · Policy: ${policy}`)
          : t(`写锁已授予 ${holder}`, `Write lock granted to ${holder}`);
      }
      return policy
        ? t(`策略：${policy} · 未加锁`, `Policy: ${policy} · unlocked`)
        : t('写锁已释放', 'Write lock released');
    }
    default: return ev.text ?? '';
  }
}

export function processStreamEvent(
  ev: StreamEvent,
  ring: LineRingBuffer,
  plot: PlotSeriesBuffer,
  parser: StreamParser,
  extras: EngineExtras,
  hexFrameGapMs: number,
  highlighter: ReturnType<typeof compileHighlighter>,
  t: (zh: string, en: string) => string,
  vtHandle: VtScreenOverlayHandle | null,
  options: { showGuiTx?: boolean } = {},
): { added: number; altScreenChanged?: boolean; rx?: ParseChunkResult } {
  let added = 0;

  const txKind = ev.kind === 'tx' || ev.kind === 'tx_error' ? ev.kind : undefined;

  if (ev.kind === 'rx') {
    const bytes = ev.base64 ? base64ToBytes(ev.base64) : utf8Enc.encode(ev.text ?? '');
    if (bytes.length > 0) {
      pushVtChunk(extras, bytes);
      vtHandle?.writeBytes(bytes);
      pushHexChunk(extras, bytes, ev.ts_ms, 'rx', hexFrameGapMs);
    }

    const hadPartial = Boolean(ring.last()?.partial);
    const res = parser.feed(bytes, ev.ts_ms, { seq: ev.seq, boot_id: ev.boot_id });

    for (let i = 0; i < res.committed.length; i++) {
      const line = res.committed[i];
      const rowData = {
        seq: line.seq ?? ev.seq,
        ts_ms: line.ts_ms,
        boot_id: line.boot_id ?? ev.boot_id,
        kind: 'rx' as const,
        rawText: line.rawText,
        spans: line.spans,
        severity: highlighter.classifySeverity(line.rawText),
        softWrapped: line.softWrapped,
      };
      if (i === 0 && hadPartial) {
        ring.commitPartial(rowData);
      } else {
        ring.push(rowData);
        added++;
      }
    }

    if (res.active) {
      const a = res.active;
      const wasPartial = Boolean(ring.last()?.partial);
      ring.upsertPartial({
        seq: a.seq ?? ev.seq,
        ts_ms: a.ts_ms,
        boot_id: a.boot_id ?? ev.boot_id,
        kind: 'rx',
        rawText: a.rawText,
        spans: a.spans,
        severity: highlighter.classifySeverity(a.rawText),
      });
      if (!wasPartial) added++;
    } else if (res.activeUpdated && ring.last()?.partial) {
      ring.removePartial();
    }

    for (const sample of res.plotSamples) {
      plot.pushSample(sample);
    }

    return { added, altScreenChanged: res.altScreenChanged, rx: res };
  }

  // P0 fix: ALWAYS record TX bytes (including GUI TX!) in HEX frame buffer before checking unified-view visibility.
  const rawBytes = txKind && ev.base64
    ? base64ToBytes(ev.base64)
    : txKind && ev.text
      ? utf8Enc.encode(ev.text)
      : undefined;
  if (txKind === 'tx' && rawBytes?.length) {
    pushHexChunk(extras, rawBytes, ev.ts_ms, 'tx', hexFrameGapMs, ev.source, ev.client_name ?? undefined);
  }

  if (txKind && isGuiTxSource(ev.source) && !options.showGuiTx) {
    return { added };
  }

  if (txKind === 'tx') {
    // Keep the actual bytes in HEX without splitting a partial RX line for bare CR/LF.
    if (isLineEndingOnly(rawBytes ?? ev.text ?? '')) return { added };
  }

  // A client's note must not commit an unfinished prompt or split an incoming line.
  const isAiMarker = ev.kind === 'marker' && !!aiNote(ev);
  const flushed = isAiMarker ? null : parser.flush(ev.ts_ms);
  if (flushed) {
    const hadPartial = Boolean(ring.last()?.partial);
    const rowData = {
      seq: flushed.seq ?? ev.seq,
      ts_ms: flushed.ts_ms,
      boot_id: flushed.boot_id ?? ev.boot_id,
      kind: 'rx' as const,
      rawText: flushed.rawText,
      spans: flushed.spans,
      severity: highlighter.classifySeverity(flushed.rawText),
    };
    if (hadPartial) ring.commitPartial(rowData);
    else {
      ring.push(rowData);
      added++;
    }
  }

  if (txKind) {
    const decoded =
      ev.text !== undefined
        ? ev.text
        : rawBytes
          ? utf8Dec.decode(rawBytes)
          : '';
    const cleanPreview = decoded.replace(/[\r\n]+$/g, '');
    const execId = typeof ev.meta?.exec_id === 'string' ? ev.meta.exec_id : undefined;

    ring.push({
      seq: ev.seq,
      ts_ms: ev.ts_ms,
      boot_id: ev.boot_id,
      kind: txKind,
      rawText: cleanPreview,
      spans: [{ text: cleanPreview }],
      rawBytes,
      source: ev.source,
      clientName: ev.client_name ?? undefined,
      execId,
      severity: txKind === 'tx_error' ? 'error' : undefined,
      meta: ev.meta,
    });
    return { added: added + 1 };
  }

  if (ev.kind === 'boot') {
    const reason = eventCaption(ev, t);
    ring.push({
      seq: ev.seq,
      ts_ms: ev.ts_ms,
      boot_id: ev.boot_id,
      kind: 'boot',
      rawText: reason,
      spans: [{ text: reason }],
      meta: ev.meta,
    });
    return { added: added + 1 };
  }

  if (ev.kind === 'marker') {
    const label = eventCaption(ev, t);
    const sev =
      ev.meta?.severity === 'error' || ev.meta?.severity === 'warn' || ev.meta?.severity === 'info'
        ? ev.meta.severity
        : 'info';
    const tail = isAiMarker ? ring.last() : undefined;
    if (tail?.partial) ring.removePartial();
    ring.push({
      seq: ev.seq,
      ts_ms: ev.ts_ms,
      boot_id: ev.boot_id,
      kind: 'marker',
      rawText: label,
      spans: [{ text: label }],
      source: ev.source,
      clientName: ev.client_name ?? undefined,
      severity: sev,
      meta: ev.meta,
    });
    if (tail?.partial) ring.push(tail);
    return { added: added + 1 };
  }

  const summary = eventCaption(ev, t);

  ring.push({
    seq: ev.seq,
    ts_ms: ev.ts_ms,
    boot_id: ev.boot_id,
    kind: 'system',
    rawText: summary,
    spans: [{ text: summary }],
    source: ev.source,
    clientName: ev.client_name ?? undefined,
    severity:
      ev.kind === 'disconnect' || ev.kind === 'security_reject'
        ? 'error'
        : ev.kind === 'suspend'
          ? 'warn'
          : 'info',
    meta: ev.meta,
  });
  return { added: added + 1 };
}

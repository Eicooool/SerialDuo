import { useLayoutEffect, useMemo, useState, type RefObject } from 'react';
import { Flag, History as HistoryIcon } from 'lucide-react';
import type { SearchHistoryLine } from '../bridge';
import { useText } from '../ui/i18n';
import { aiNote, type AiNote } from './aiNotes';
import { AiNoteButton } from './AiNoteView';
import { splitHighlightsAndMatches, type CompiledHighlighter } from './highlight';
import { stamp } from './stream';
import { eventCaption } from './streamIngest';

export interface HistoryViewportProps {
  viewportRef: RefObject<HTMLDivElement | null>;
  serviceOnline: boolean;
  loading: boolean;
  loadingOlder: boolean;
  oldestBeforeCursor: string | null;
  isEmpty: boolean;
  hasAfterFilter: boolean;
  wrapLines: boolean;
  fontSize: number;
  lines: readonly SearchHistoryLine[];
  historyEdited: boolean;
  historyKeyword: string;
  historyIndex: number;
  historyMatch: SearchHistoryLine | null;
  showIntent: boolean;
  annotationsFor: (line: SearchHistoryLine) => AiNote[] | undefined;
  highlighter: CompiledHighlighter;
  classifyTxSource: (source?: string) => string;
  formatTxTag: (source?: string, clientName?: string) => string;
  onLoadOlder: (cursor: string) => void;
  onJumpToFollowingRx: (txIndex: number) => void;
  onOpenAiDetails: (notes: AiNote[]) => void;
}

const OVERSCAN = 20;

export function HistoryViewport({
  viewportRef,
  serviceOnline,
  loading,
  loadingOlder,
  oldestBeforeCursor,
  isEmpty,
  hasAfterFilter,
  wrapLines,
  fontSize,
  lines,
  historyEdited,
  historyKeyword,
  historyIndex,
  historyMatch,
  showIntent,
  annotationsFor,
  highlighter,
  classifyTxSource,
  formatTxTag,
  onLoadOlder,
  onJumpToFollowingRx,
  onOpenAiDetails,
}: HistoryViewportProps) {
  const t = useText();
  const [scrollTop, setScrollTop] = useState(0);
  const [viewHeight, setViewHeight] = useState(420);

  const rowHeight = Math.round(fontSize * 1.56) + 2;

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => setViewHeight(el.clientHeight || 420);
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const obs = new ResizeObserver(measure);
      obs.observe(el);
      return () => obs.disconnect();
    }
    return undefined;
  }, [viewportRef]);

  // Keep non-wrapped history virtualized; wrapped mode falls back to normal flow so heights stay accurate.
  const useVirtual = !wrapLines && lines.length > 200;

  const { startIdx, endIdx, totalHeight } = useMemo(() => {
    if (!useVirtual) {
      return { startIdx: 0, endIdx: lines.length, totalHeight: 0 };
    }
    const start = Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN);
    const end = Math.min(lines.length, Math.ceil((scrollTop + viewHeight) / rowHeight) + OVERSCAN);
    return { startIdx: start, endIdx: end, totalHeight: lines.length * rowHeight };
  }, [useVirtual, lines.length, scrollTop, viewHeight, rowHeight]);

  const slice = useVirtual ? lines.slice(startIdx, endIdx) : lines;

  function renderLine(line: SearchHistoryLine, idx: number) {
    const isTx = line.kind === 'tx' || line.kind === 'tx_error';
    const isBoot = line.kind === 'boot';
    const isMarker = line.kind === 'marker';
    const entry = aiNote(line, showIntent);
    const annotations = line.kind === 'rx' && annotationsFor(line);
    const caption = eventCaption(line, t);
    const selected = !historyEdited && (historyKeyword ? historyIndex === idx : historyMatch === line);
    const segs =
      line.kind === 'rx'
        ? splitHighlightsAndMatches([{ text: line.text }], line.text, highlighter)
        : null;

    return (
      <div
        key={`${line.seq}-${idx}`}
        data-history-seq={line.seq}
        data-history-index={idx}
        aria-current={selected || undefined}
        data-kind={line.kind}
        style={useVirtual ? { height: rowHeight } : undefined}
        className={`term-hist-row${selected ? ' is-flash' : ''}${isTx ? ' is-clickable' : ''}`}
        title={isTx ? t('点击定位紧随其后的 RX 响应', 'Click to jump to following RX response') : line.meta ? line.text : undefined}
        onClick={isTx ? () => onJumpToFollowingRx(idx) : undefined}
      >
        <span className="term-gutter-time">{stamp(line.ts_ms, true)}</span>
        <span className="term-hist-boot">#{line.boot_id}</span>
        {annotations && annotations.length > 0 && (
          <AiNoteButton inline notes={annotations} onOpen={onOpenAiDetails} />
        )}
        {isBoot ? (
          <span className="term-boot-divider">
            ── Boot #{line.boot_id} · {stamp(line.ts_ms, true)} · {caption} ──
          </span>
        ) : isMarker && entry ? (
          <AiNoteButton notes={[entry]} onOpen={onOpenAiDetails} />
        ) : isMarker ? (
          <span className="term-marker-pill">
            <Flag size={12} aria-hidden="true" />
            <span>{caption}</span>
          </span>
        ) : isTx ? (
          <span
            className="term-tx-chip"
            data-tx-source={classifyTxSource(line.source)}
            data-tx-error={line.kind === 'tx_error' ? 'true' : undefined}
          >
            <b>[{formatTxTag(line.source, line.client_name ?? undefined)}]</b>
            {entry && <AiNoteButton inline notes={[entry]} onOpen={onOpenAiDetails} />}
            <span>{line.text}</span>
          </span>
        ) : (
          <span className="term-row-text">
            {segs
              ? segs.map((seg, si) => (
                  <span
                    key={si}
                    className={seg.highlight ? `hl-${seg.highlight}` : undefined}
                  >
                    {seg.text}
                  </span>
                ))
              : caption}
          </span>
        )}
      </div>
    );
  }

  return (
    <div
      ref={viewportRef}
      className="term-history-viewport"
      data-wrap={wrapLines || undefined}
      tabIndex={0}
      style={{ fontSize }}
      aria-label={t('历史时间线输出', 'History timeline output')}
      onScroll={e => {
        const st = e.currentTarget.scrollTop;
        setScrollTop(st);
        if (st <= 48 && oldestBeforeCursor && !loadingOlder && serviceOnline) {
          onLoadOlder(oldestBeforeCursor);
        }
      }}
    >
      {oldestBeforeCursor && (
        <div className="term-history-more">
          <button
            type="button"
            disabled={loadingOlder || !serviceOnline}
            onClick={() => onLoadOlder(oldestBeforeCursor)}
          >
            {loadingOlder
              ? t('正在加载更早记录…', 'Loading older entries…')
              : t('加载更早记录', 'Load older entries')}
          </button>
        </div>
      )}

      {serviceOnline && loading ? (
        <div className="term-empty">
          <strong>{t('正在检索历史日志…', 'Searching history…')}</strong>
        </div>
      ) : isEmpty ? (
        <div className="term-empty" role="status">
          <HistoryIcon size={40} aria-hidden="true" />
          <strong>{t('没有匹配的历史记录', 'No matching history entries')}</strong>
          <span>
            {hasAfterFilter
              ? t('当前启用了时间范围过滤，清除筛选后可查看全部历史', 'A time-range filter is active; clear it to view all history')
              : t('调整关键词、事件类型、来源或 Boot 周期后重试', 'Try adjusting keyword, event kinds, source, or boot filter')}
          </span>
        </div>
      ) : useVirtual ? (
        <div className="term-virtual-spacer" style={{ height: totalHeight, position: 'relative' }}>
          <div className="term-virtual-window" style={{ transform: `translateY(${startIdx * rowHeight}px)` }}>
            {slice.map((line, i) => renderLine(line, startIdx + i))}
          </div>
        </div>
      ) : (
        slice.map((line, idx) => renderLine(line, idx))
      )}
    </div>
  );
}

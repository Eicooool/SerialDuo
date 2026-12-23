import { useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { Copy } from 'lucide-react';
import { copyText } from '../bridge';
import { noticeStore } from '../store/noticeStore';
import { useText } from '../ui/i18n';
import { isAtBottom, rowLayout } from './follow';
import { formatHexAsciiRows, stamp } from './stream';
import type { HexFrameBlock } from './streamIngest';

export interface HexViewportProps {
  port: string;
  viewportRef: RefObject<HTMLDivElement | null>;
  frames: readonly HexFrameBlock[];
  renderTick: number;
  fontSize: number;
  connected: boolean;
  classifyTxSource: (source?: string) => string;
  formatTxTag: (source?: string, clientName?: string) => string;
  onContextMenu?: (e: MouseEvent<HTMLDivElement>) => void;
}

// .term-hex-frame includes 14px padding/border, 28px header and a 10px gap.
const FRAME_OVERHEAD = 52;
const OVERSCAN_PX = 240;

function bytesToHexString(bytes: Uint8Array): string {
  const out = new Array<string>(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    out[i] = bytes[i].toString(16).toUpperCase().padStart(2, '0');
  }
  return out.join(' ');
}

function bytesToAsciiString(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    out += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';
  }
  return out;
}

/**
 * Virtualized HEX + ASCII dual-pane viewport.
 * Byte <-> ASCII hover linkage mutates CSS classes directly on the frame DOM node
 * so hovering never triggers React re-renders even with 2,000 buffered frames.
 */
export function HexViewport({
  port,
  viewportRef,
  frames,
  renderTick,
  fontSize,
  connected,
  classifyTxSource,
  formatTxTag,
  onContextMenu,
}: HexViewportProps) {
  const t = useText();
  const [scrollTop, setScrollTop] = useState<number | null>(null);
  const rowHeight = Math.ceil(fontSize * 1.55);
  const hasFrames = frames.length > 0;
  const [viewHeight, setViewHeight] = useState(420);
  const activeHoverRef = useRef<{ frameEl: Element | null; index: string | null }>({
    frameEl: null,
    index: null,
  });

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const update = () => setViewHeight(el.clientHeight || 420);
    update();
    if (typeof ResizeObserver !== 'undefined') {
      const obs = new ResizeObserver(update);
      obs.observe(el);
      return () => obs.disconnect();
    }
    return undefined;
  }, [viewportRef, hasFrames]);

  const geometry = useMemo(() => rowLayout(frames.length, rowHeight, i =>
    FRAME_OVERHEAD + Math.ceil(frames[i].bytes.length / 16) * rowHeight,
  ), [frames, frames.length, renderTick, rowHeight]);
  const totalHeight = geometry.top(frames.length);
  const y = scrollTop ?? Math.max(0, totalHeight - viewHeight);
  const top = Math.max(0, y - OVERSCAN_PX);
  const bottom = y + viewHeight + OVERSCAN_PX;
  const startIdx = geometry.indexAt(top);
  const endIdx = geometry.indexAt(bottom) + 1;

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (el && scrollTop === null) el.scrollTop = el.scrollHeight;
  }, [scrollTop, totalHeight, viewHeight, viewportRef]);

  function clearHover() {
    const prev = activeHoverRef.current;
    if (prev.frameEl && prev.index !== null) {
      prev.frameEl.querySelectorAll('.is-hover').forEach(el => el.classList.remove('is-hover'));
    }
    activeHoverRef.current = { frameEl: null, index: null };
  }

  function handlePointerOver(e: MouseEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement | null;
    const cell = target?.closest<HTMLElement>('[data-hex-idx]');
    if (!cell) {
      clearHover();
      return;
    }
    const frameEl = cell.closest('.term-hex-frame');
    const idx = cell.dataset.hexIdx ?? null;
    if (!frameEl || idx === null) return;
    if (activeHoverRef.current.frameEl === frameEl && activeHoverRef.current.index === idx) return;
    clearHover();
    frameEl.querySelectorAll(`[data-hex-idx="${idx}"]`).forEach(el => el.classList.add('is-hover'));
    activeHoverRef.current = { frameEl, index: idx };
  }

  async function copyFrame(frame: HexFrameBlock, mode: 'hex' | 'ascii') {
    const content = mode === 'hex' ? bytesToHexString(frame.bytes) : bytesToAsciiString(frame.bytes);
    try {
      await copyText(content);
      noticeStore.push({
        level: 'success',
        port,
        title: mode === 'hex' ? t('已复制帧 HEX', 'Copied frame HEX') : t('已复制帧 ASCII', 'Copied frame ASCII'),
        detail: `${frame.bytes.length} B`,
      });
    } catch (err) {
      noticeStore.pushError(err, t, port);
    }
  }

  if (frames.length === 0) {
    return (
      <div className="term-empty">
        <strong>{t('暂无 HEX 帧数据', 'No HEX frames captured yet')}</strong>
        <span>
          {connected
            ? t('等待串口收发字节流（含 RX 与 GUI / MCP / Telnet / CLI TX），按帧间隙自动分行对照', 'Waiting for RX and TX bytes (including GUI / MCP / Telnet / CLI)')
            : t('连接串口后将自动按帧展示 16 字节 HEX 与 ASCII 对照', 'Connect the port to inspect 16-byte HEX + ASCII frames')}
        </span>
      </div>
    );
  }

  const visibleFrames = frames.slice(startIdx, endIdx);
  const topOffset = geometry.top(startIdx);

  return (
    <div
      ref={viewportRef}
      className="term-hex-viewport"
      tabIndex={0}
      style={{ fontSize }}
      aria-label={t('HEX 与 ASCII 双栏输出（含 RX 与全部 TX）', 'HEX and ASCII output (RX and all TX)')}
      onScroll={e => setScrollTop(isAtBottom(e.currentTarget) ? null : e.currentTarget.scrollTop)}
      onMouseOver={handlePointerOver}
      onMouseLeave={clearHover}
      onContextMenu={onContextMenu}
    >
      <div className="term-virtual-spacer" style={{ height: totalHeight }}>
        <div
          className="term-virtual-window"
          style={{ transform: `translateY(${topOffset}px)` }}
        >
          {visibleFrames.map((frame, i) => {
            const frameTop = geometry.top(startIdx + i);
            const count = Math.ceil(frame.bytes.length / 16);
            const first = Math.max(0, Math.floor((top - frameTop - FRAME_OVERHEAD) / rowHeight));
            const end = Math.min(count, Math.ceil((bottom - frameTop) / rowHeight));
            const rows = formatHexAsciiRows(frame.bytes.subarray(first * 16, end * 16), first * 16);
            return (
              <div key={frame.id} className="term-hex-frame" data-dir={frame.direction}>
                <div className="term-hex-frame-head">
                  <span className="term-gutter-time">{stamp(frame.startTsMs)}</span>
                  <span
                    className="term-hex-dir"
                    data-dir={frame.direction}
                    data-tx-source={frame.direction === 'tx' ? classifyTxSource(frame.source) : undefined}
                  >
                    {frame.direction === 'tx'
                      ? formatTxTag(frame.source, frame.clientName)
                      : 'RX'}
                  </span>
                  <span className="term-hex-len">{frame.bytes.length} B</span>
                  <div className="term-hex-frame-ops">
                    <button
                      type="button"
                      className="term-hex-copy-btn"
                      aria-label={t('复制帧 HEX', 'Copy frame HEX')}
                      onClick={() => void copyFrame(frame, 'hex')}
                    >
                      <Copy size={11} aria-hidden="true" />
                      <span>HEX</span>
                    </button>
                    <button
                      type="button"
                      className="term-hex-copy-btn"
                      aria-label={t('复制帧 ASCII', 'Copy frame ASCII')}
                      onClick={() => void copyFrame(frame, 'ascii')}
                    >
                      <span>ASCII</span>
                    </button>
                  </div>
                </div>
                <div style={{ height: first * rowHeight }} />
                {rows.map(hr => (
                  <div key={hr.offset} className="term-hex-row" style={{ height: rowHeight }}>
                    <span className="term-hex-offset">{hr.offsetHex}</span>
                    <span className="term-hex-bytes">
                      {hr.hexCells.map((hexByte, col) => (
                        <span
                          key={col}
                          data-hex-idx={hr.offset + col}
                          className={`term-hex-cell${col === 8 ? ' term-hex-gap' : ''}`}
                        >
                          {hexByte}
                        </span>
                      ))}
                    </span>
                    <span className="term-hex-ascii">
                      {hr.asciiCells.map((ch, col) => (
                        <span
                          key={col}
                          data-hex-idx={hr.offset + col}
                          className="term-ascii-cell"
                        >
                          {ch}
                        </span>
                      ))}
                    </span>
                  </div>
                ))}
                <div style={{ height: (count - end) * rowHeight }} />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

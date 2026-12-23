import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';

export type OverviewTickKind = 'error' | 'warn' | 'tx' | 'marker' | 'boot' | 'search';

export interface OverviewRulerTick {
  rowIndex: number;
  kind: OverviewTickKind;
}

export interface OverviewRulerProps {
  totalRows: number;
  visibleStart: number;
  visibleEnd: number;
  ticks: readonly OverviewRulerTick[];
  onJumpToRow: (rowIndex: number) => void;
  label?: string;
}

const TICK_COLORS: Record<OverviewTickKind, string> = {
  boot: '#3b82f6',
  tx: '#8b5cf6',
  marker: '#a855f7',
  warn: '#f59e0b',
  search: '#f05a28',
  error: '#ef4444',
};

const DRAW_ORDER: readonly OverviewTickKind[] = ['boot', 'tx', 'marker', 'warn', 'search', 'error'];

export function OverviewRuler({
  totalRows,
  visibleStart,
  visibleEnd,
  ticks,
  onJumpToRow,
  label = 'Terminal overview ruler',
}: OverviewRulerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const draggingRef = useRef(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const draw = () => {
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(1, Math.floor(rect.width));
      const height = Math.max(1, Math.floor(rect.height));
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;

      if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
        canvas.width = Math.floor(width * dpr);
        canvas.height = Math.floor(height * dpr);
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      if (totalRows <= 0) {
        ctx.restore();
        return;
      }

      // Draw viewport indicator band
      const startRatio = Math.max(0, Math.min(1, visibleStart / totalRows));
      const endRatio = Math.max(startRatio, Math.min(1, visibleEnd / totalRows));
      const bandTop = Math.floor(startRatio * height);
      const bandHeight = Math.max(10, Math.ceil((endRatio - startRatio) * height));
      ctx.fillStyle = 'rgba(148, 163, 184, 0.22)';
      ctx.fillRect(0, bandTop, width, Math.min(height - bandTop, bandHeight));

      // Bucket ticks by vertical pixel row so dense logs draw in O(ticks + height)
      const buckets = new Map<OverviewTickKind, Set<number>>();
      for (const kind of DRAW_ORDER) buckets.set(kind, new Set());

      for (let i = 0; i < ticks.length; i++) {
        const tick = ticks[i];
        if (tick.rowIndex < 0 || tick.rowIndex >= totalRows) continue;
        const y = Math.min(height - 2, Math.max(0, Math.floor((tick.rowIndex / totalRows) * height)));
        buckets.get(tick.kind)?.add(y);
      }

      for (const kind of DRAW_ORDER) {
        const ys = buckets.get(kind);
        if (!ys || ys.size === 0) continue;
        ctx.fillStyle = TICK_COLORS[kind];
        const tickH = kind === 'error' || kind === 'search' ? 3 : 2;
        for (const y of ys) {
          ctx.fillRect(0, y, width, tickH);
        }
      }

      ctx.restore();
    };

    draw();

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(draw);
      observer.observe(canvas);
      return () => observer.disconnect();
    }
    return undefined;
  }, [totalRows, visibleStart, visibleEnd, ticks]);

  function jumpFromEvent(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (totalRows <= 0) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.height <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    const targetRow = Math.round(ratio * Math.max(0, totalRows - 1));
    onJumpToRow(targetRow);
  }

  return (
    <div className="term-overview-track" aria-hidden={totalRows === 0}>
      <canvas
        ref={canvasRef}
        className="term-overview-canvas"
        role="slider"
        tabIndex={totalRows > 0 ? 0 : -1}
        aria-label={label}
        aria-orientation="vertical"
        aria-valuemin={0}
        aria-valuemax={Math.max(0, totalRows - 1)}
        aria-valuenow={Math.min(Math.max(0, visibleStart), Math.max(0, totalRows - 1))}
        onKeyDown={e => {
          if (totalRows <= 0) return;
          const maxRow = totalRows - 1;
          const step = Math.max(1, Math.round(totalRows * 0.05));
          if (e.key === 'ArrowDown' || e.key === 'PageDown') {
            e.preventDefault();
            onJumpToRow(Math.min(maxRow, visibleStart + step));
          } else if (e.key === 'ArrowUp' || e.key === 'PageUp') {
            e.preventDefault();
            onJumpToRow(Math.max(0, visibleStart - step));
          } else if (e.key === 'Home') {
            e.preventDefault();
            onJumpToRow(0);
          } else if (e.key === 'End') {
            e.preventDefault();
            onJumpToRow(maxRow);
          }
        }}
        onPointerDown={e => {
          if (e.button !== 0) return;
          draggingRef.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          jumpFromEvent(e);
        }}
        onPointerMove={e => {
          if (!draggingRef.current) return;
          jumpFromEvent(e);
        }}
        onPointerUp={e => {
          if (!draggingRef.current) return;
          draggingRef.current = false;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }}
        onPointerCancel={() => {
          draggingRef.current = false;
        }}
      />
    </div>
  );
}

export default OverviewRuler;

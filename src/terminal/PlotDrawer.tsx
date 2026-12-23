import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent } from 'react';
import { Activity, Download, ImageDown, Pause, Play, RotateCcw, Trash2, X } from 'lucide-react';
import { saveFileDialog, type GlobalSettings } from '../bridge';
import { layoutStore, useLayoutStore } from '../store/layoutStore';
import { noticeStore } from '../store/noticeStore';
import { sessionPool, usePortSession } from '../store/sessionPool';
import { useText } from '../ui/i18n';
import { useTheme } from '../ui/theme';
import type { PlotSeriesBuffer, PlotSeriesSnapshot } from './ringBuffer';

export interface PlotDrawerProps {
  port: string;
  buffer: PlotSeriesBuffer;
  open: boolean;
  themePreference?: GlobalSettings['theme'];
  onClose: () => void;
}

const SERIES_COLORS = [
  '#f05a28',
  '#3b82f6',
  '#10b981',
  '#a855f7',
  '#f59e0b',
  '#06b6d4',
  '#ec4899',
  '#84cc16',
];

function formatNum(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1000) return value.toFixed(1);
  if (abs >= 10) return value.toFixed(2);
  return value.toFixed(3);
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function PlotDrawer({
  port,
  buffer,
  open,
  themePreference = 'system',
  onClose,
}: PlotDrawerProps) {
  const t = useText();
  const resolvedTheme = useTheme(themePreference);
  const plotHeight = useLayoutStore(s => s.plotHeight);
  const session = usePortSession(port);
  const scaleMode = session.view.plotScaleMode;
  const xMode = session.view.plotXMode;

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const resizeOriginRef = useRef<{ y: number; height: number } | null>(null);

  const [paused, setPaused] = useState(false);
  const [hiddenSeries, setHiddenSeries] = useState<ReadonlySet<string>>(() => new Set());
  const [frozenSnapshot, setFrozenSnapshot] = useState<PlotSeriesSnapshot[] | null>(null);

  // Normalized X viewport [0..1] when paused for zoom & pan
  const [zoomRange, setZoomRange] = useState<[number, number]>([0, 1]);
  const panOriginRef = useRef<{ x: number; start: number; end: number } | null>(null);

  // Hover crosshair state
  const [hoverX, setHoverX] = useState<number | null>(null);

  const seriesList = useMemo<PlotSeriesSnapshot[]>(() => {
    if (!open) return [];
    if (paused && frozenSnapshot) return frozenSnapshot;
    return buffer.getAllSeries();
  }, [open, buffer, buffer.version, paused, frozenSnapshot]);

  useEffect(() => {
    setPaused(false);
    setFrozenSnapshot(null);
    setHiddenSeries(new Set());
    setZoomRange([0, 1]);
    setHoverX(null);
  }, [port]);

  // Separate ResizeObserver effect so high-frequency renders never tear down observer!
  useEffect(() => {
    if (!open) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.closest('.plot-drawer')?.scrollIntoView({ block: 'start', inline: 'nearest' });
    const update = () => {
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(1, Math.floor(rect.width));
      const h = Math.max(1, Math.floor(rect.height));
      setSize(prev => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
    };
    update();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(update);
      observer.observe(canvas);
      return () => observer.disconnect();
    }
    return undefined;
  }, [open, port]);

  // Compute chart layout & hover readout
  const visible = useMemo(
    () => seriesList.filter(s => !hiddenSeries.has(s.name) && s.points.length > 0),
    [seriesList, hiddenSeries],
  );

  const maxPoints = useMemo(
    () => visible.reduce((m, s) => Math.max(m, s.points.length), 0),
    [visible],
  );

  const hoverInfo = useMemo(() => {
    if (hoverX === null || visible.length === 0 || maxPoints === 0) return null;
    const padLeft = 52;
    const padRight = 12;
    const plotW = Math.max(10, size.width - padLeft - padRight);
    const rel = Math.max(0, Math.min(1, (hoverX - padLeft) / plotW));
    const [z0, z1] = zoomRange;
    const frac = z0 + rel * (z1 - z0);
    const sampleIdx = Math.min(maxPoints - 1, Math.max(0, Math.round(frac * Math.max(0, maxPoints - 1))));
    let tsMs = 0;
    const values: Array<{ name: string; color: string; value: number }> = [];
    seriesList.forEach((s, idx) => {
      if (hiddenSeries.has(s.name) || s.points.length === 0) return;
      const offset = maxPoints - s.points.length;
      const localIdx = sampleIdx - offset;
      if (localIdx >= 0 && localIdx < s.points.length) {
        const pt = s.points[localIdx];
        if (!tsMs) tsMs = pt.ts_ms;
        values.push({ name: s.name, color: SERIES_COLORS[idx % SERIES_COLORS.length], value: pt.value });
      }
    });
    return { sampleIdx, tsMs, values, x: hoverX };
  }, [hoverX, visible, maxPoints, size.width, zoomRange, seriesList, hiddenSeries]);

  useEffect(() => {
    if (!open) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const width = Math.max(1, size.width || Math.floor(canvas.getBoundingClientRect().width));
    const height = Math.max(1, size.height || Math.floor(canvas.getBoundingClientRect().height));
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

    const padLeft = 52;
    const padRight = 12;
    const padTop = 10;
    const padBottom = 18;
    const plotW = Math.max(10, width - padLeft - padRight);
    const plotH = Math.max(10, height - padTop - padBottom);

    const isLight = resolvedTheme === 'light';
    const gridColor = isLight ? 'rgba(15, 23, 42, 0.1)' : 'rgba(148, 163, 184, 0.14)';
    const labelColor = isLight ? '#535e6e' : '#94a3b8';

    let yMin = Infinity;
    let yMax = -Infinity;
    let minTs = Infinity;
    let maxTs = -Infinity;

    for (const s of visible) {
      if (s.stats.min < yMin) yMin = s.stats.min;
      if (s.stats.max > yMax) yMax = s.stats.max;
      if (s.points[0].ts_ms < minTs) minTs = s.points[0].ts_ms;
      const lastTs = s.points[s.points.length - 1].ts_ms;
      if (lastTs > maxTs) maxTs = lastTs;
    }

    if (scaleMode === 'normalized') {
      yMin = 0;
      yMax = 100;
    } else {
      if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) {
        yMin = 0;
        yMax = 1;
      }
      if (Math.abs(yMax - yMin) < 1e-9) {
        yMin -= 1;
        yMax += 1;
      } else {
        const margin = (yMax - yMin) * 0.08;
        yMin -= margin;
        yMax += margin;
      }
    }

    ctx.strokeStyle = gridColor;
    ctx.fillStyle = labelColor;
    ctx.font = '11px "JetBrains Mono", Consolas, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    const gridSteps = 4;
    for (let g = 0; g <= gridSteps; g++) {
      const ratio = g / gridSteps;
      const y = padTop + ratio * plotH;
      const val = yMax - ratio * (yMax - yMin);
      ctx.beginPath();
      ctx.moveTo(padLeft, Math.round(y) + 0.5);
      ctx.lineTo(width - padRight, Math.round(y) + 0.5);
      ctx.stroke();
      ctx.fillText(scaleMode === 'normalized' ? `${Math.round(val)}%` : formatNum(val), padLeft - 6, y);
    }

    const [z0, z1] = zoomRange;
    const zSpan = Math.max(0.01, z1 - z0);
    const denom = Math.max(1, maxPoints - 1);
    const tsSpan = Math.max(1, maxTs - minTs);

    // X-axis edge labels
    if (visible.length > 0) {
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      if (xMode === 'time') {
        const startMs = Math.round(((minTs + z0 * tsSpan) - minTs) / 1000);
        const endMs = Math.round(((minTs + z1 * tsSpan) - minTs) / 1000);
        ctx.fillText(`${startMs}s`, padLeft, padTop + plotH + 4);
        ctx.textAlign = 'right';
        ctx.fillText(`${endMs}s`, width - padRight, padTop + plotH + 4);
      } else {
        ctx.fillText(`#${Math.round(z0 * denom)}`, padLeft, padTop + plotH + 4);
        ctx.textAlign = 'right';
        ctx.fillText(`#${Math.round(z1 * denom)}`, width - padRight, padTop + plotH + 4);
      }
    }

    // Clip polyline drawing to plot box
    ctx.save();
    ctx.beginPath();
    ctx.rect(padLeft, padTop - 2, plotW, plotH + 4);
    ctx.clip();

    for (let idx = 0; idx < seriesList.length; idx++) {
      const s = seriesList[idx];
      if (hiddenSeries.has(s.name) || s.points.length === 0) continue;
      const color = SERIES_COLORS[idx % SERIES_COLORS.length];
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.75;
      ctx.beginPath();

      const pts = s.points;
      const xOffset = maxPoints - pts.length;
      const sMin = s.stats.min;
      const sSpan = Math.abs(s.stats.max - sMin) < 1e-9 ? 1 : s.stats.max - sMin;

      for (let i = 0; i < pts.length; i++) {
        const xNorm = xMode === 'time' ? (pts[i].ts_ms - minTs) / tsSpan : (xOffset + i) / denom;
        const x = padLeft + ((xNorm - z0) / zSpan) * plotW;
        const yRatio =
          scaleMode === 'normalized'
            ? (Math.abs(s.stats.max - sMin) < 1e-9 ? 0.5 : (pts[i].value - sMin) / sSpan)
            : (pts[i].value - yMin) / (yMax - yMin);
        const y = padTop + (1 - yRatio) * plotH;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      const lastPt = pts[pts.length - 1];
      const lxNorm = xMode === 'time' ? (lastPt.ts_ms - minTs) / tsSpan : (xOffset + pts.length - 1) / denom;
      const lx = padLeft + ((lxNorm - z0) / zSpan) * plotW;
      const lyRatio =
        scaleMode === 'normalized'
          ? (Math.abs(s.stats.max - sMin) < 1e-9 ? 0.5 : (lastPt.value - sMin) / sSpan)
          : (lastPt.value - yMin) / (yMax - yMin);
      const ly = padTop + (1 - lyRatio) * plotH;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(lx, ly, 2.8, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // Draw crosshair line
    if (hoverX !== null && hoverX >= padLeft && hoverX <= width - padRight) {
      ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.35)' : 'rgba(226, 232, 240, 0.35)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(Math.round(hoverX) + 0.5, padTop);
      ctx.lineTo(Math.round(hoverX) + 0.5, padTop + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.restore();
  }, [open, size, seriesList, visible, hiddenSeries, resolvedTheme, scaleMode, xMode, zoomRange, hoverX, maxPoints]);

  if (!open) return null;

  const effectiveHeight = dragHeight ?? plotHeight;

  function toggleSeries(name: string) {
    setHiddenSeries(prev => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  function togglePause() {
    if (paused) {
      setPaused(false);
      setFrozenSnapshot(null);
      setZoomRange([0, 1]);
    } else {
      setFrozenSnapshot(buffer.getAllSeries());
      setPaused(true);
    }
  }

  function handleClear() {
    buffer.clear();
    setFrozenSnapshot(null);
    setPaused(false);
    setZoomRange([0, 1]);
  }

  async function handleExportCsv() {
    if (seriesList.length === 0) return;
    const rows = ['series,ts_ms,value'];
    for (const s of seriesList) {
      for (const p of s.points) rows.push(`${JSON.stringify(s.name)},${p.ts_ms},${p.value}`);
    }
    const csv = rows.join('\n');
    const filename = `${port || 'serialduo'}-plot.csv`;
    try {
      const target = await saveFileDialog({
        title: t('导出波形 CSV', 'Export plot CSV'),
        defaultPath: filename,
        filters: [{ name: 'CSV', extensions: ['csv'] }],
      });
      if (!target) return;
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), filename);
      noticeStore.push({ level: 'success', port, title: t('已导出波形 CSV', 'Exported plot CSV'), detail: filename });
    } catch (err) {
      noticeStore.pushError(err, t, port);
    }
  }

  function handleExportPng() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.toBlob(blob => {
      if (!blob) return;
      const filename = `${port || 'serialduo'}-plot.png`;
      downloadBlob(blob, filename);
      noticeStore.push({ level: 'success', port, title: t('已导出波形 PNG', 'Exported plot PNG'), detail: filename });
    }, 'image/png');
  }

  function handleCanvasWheel(e: ReactWheelEvent<HTMLCanvasElement>) {
    if (!paused || visible.length === 0) return;
    e.preventDefault();
    const [z0, z1] = zoomRange;
    const span = z1 - z0;
    const factor = e.deltaY > 0 ? 1.25 : 0.8;
    const nextSpan = Math.max(0.05, Math.min(1, span * factor));
    const rect = e.currentTarget.getBoundingClientRect();
    const anchor = Math.max(0, Math.min(1, (e.clientX - rect.left - 52) / Math.max(1, rect.width - 64)));
    const center = z0 + anchor * span;
    let next0 = center - anchor * nextSpan;
    let next1 = next0 + nextSpan;
    if (next0 < 0) {
      next1 -= next0;
      next0 = 0;
    }
    if (next1 > 1) {
      next0 -= next1 - 1;
      next1 = 1;
    }
    setZoomRange([Math.max(0, next0), Math.min(1, next1)]);
  }

  function handleResizePointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    resizeOriginRef.current = { y: e.clientY, height: effectiveHeight };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function handleResizePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    if (!resizeOriginRef.current) return;
    const delta = resizeOriginRef.current.y - e.clientY;
    setDragHeight(Math.max(120, Math.min(420, Math.round(resizeOriginRef.current.height + delta))));
  }

  function handleResizePointerEnd() {
    if (resizeOriginRef.current && dragHeight !== null) {
      layoutStore.setPlotHeight(dragHeight);
    }
    resizeOriginRef.current = null;
    setDragHeight(null);
  }

  const isZoomed = zoomRange[0] > 0.001 || zoomRange[1] < 0.999;

  return (
    <section
      className="plot-drawer"
      style={{ height: effectiveHeight }}
      aria-label={t('实时波形图', 'Live PLOT waveform')}
    >
      <div
        className="plot-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('调整波形图高度', 'Resize plot height')}
        onPointerDown={handleResizePointerDown}
        onPointerMove={handleResizePointerMove}
        onPointerUp={handleResizePointerEnd}
        onPointerCancel={handleResizePointerEnd}
      />
      <div className="plot-header">
        <div className="plot-title">
          <Activity size={14} aria-hidden="true" />
          <strong>{t('PLOT: 实时波形', 'PLOT: Live Waveform')}</strong>
          <small>
            {seriesList.length > 0
              ? t(`${seriesList.length} 通道`, `${seriesList.length} ch`)
              : t('等待 PLOT:k1=v1,k2=v2 数据', 'Waiting for PLOT:k1=v1,k2=v2')}
          </small>
        </div>
        <div className="plot-actions">
          <button
            type="button"
            aria-pressed={scaleMode === 'normalized'}
            title={t('切换共享 Y 轴 / 自动归一化 (0–100%)', 'Toggle shared Y axis vs normalized (0–100%)')}
            onClick={() => sessionPool.updateView(port, { plotScaleMode: scaleMode === 'shared' ? 'normalized' : 'shared' })}
          >
            <span>{scaleMode === 'normalized' ? t('归一化 Y', 'Norm Y') : t('共享 Y', 'Shared Y')}</span>
          </button>
          <button
            type="button"
            aria-pressed={xMode === 'time'}
            title={t('切换采样序号 / 相对时间戳 X 轴', 'Toggle sample index vs time X axis')}
            onClick={() => sessionPool.updateView(port, { plotXMode: xMode === 'index' ? 'time' : 'index' })}
          >
            <span>{xMode === 'time' ? t('时间 X', 'Time X') : t('序号 X', 'Index X')}</span>
          </button>
          {isZoomed && (
            <button
              type="button"
              aria-label={t('重置缩放', 'Reset zoom')}
              onClick={() => setZoomRange([0, 1])}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>{t('重置', 'Reset')}</span>
            </button>
          )}
          <button
            type="button"
            aria-pressed={paused}
            aria-label={paused ? t('恢复波形刷新', 'Resume waveform') : t('暂停波形刷新（可缩放平移）', 'Pause waveform (enables zoom/pan)')}
            onClick={togglePause}
          >
            {paused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
            <span>{paused ? t('恢复', 'Resume') : t('暂停', 'Pause')}</span>
          </button>
          <button
            type="button"
            disabled={seriesList.length === 0}
            aria-label={t('导出 CSV', 'Export CSV')}
            onClick={() => void handleExportCsv()}
          >
            <Download size={13} aria-hidden="true" />
            <span>CSV</span>
          </button>
          <button
            type="button"
            disabled={seriesList.length === 0}
            aria-label={t('导出 PNG', 'Export PNG')}
            onClick={handleExportPng}
          >
            <ImageDown size={13} aria-hidden="true" />
            <span>PNG</span>
          </button>
          <button
            type="button"
            aria-label={t('清空波形数据', 'Clear waveform data')}
            onClick={handleClear}
          >
            <Trash2 size={13} aria-hidden="true" />
            <span>{t('清空', 'Clear')}</span>
          </button>
          <button
            type="button"
            className="plot-close"
            aria-label={t('收起波形抽屉', 'Collapse plot drawer')}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="plot-body">
        <div className="plot-canvas-wrap">
          <canvas
            ref={canvasRef}
            className="plot-canvas"
            onWheel={handleCanvasWheel}
            onPointerDown={e => {
              if (!paused || e.button !== 0) return;
              panOriginRef.current = { x: e.clientX, start: zoomRange[0], end: zoomRange[1] };
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={e => {
              const rect = e.currentTarget.getBoundingClientRect();
              setHoverX(e.clientX - rect.left);
              if (panOriginRef.current && paused) {
                const dx = e.clientX - panOriginRef.current.x;
                const span = panOriginRef.current.end - panOriginRef.current.start;
                const shift = -(dx / Math.max(1, rect.width - 64)) * span;
                let n0 = panOriginRef.current.start + shift;
                let n1 = panOriginRef.current.end + shift;
                if (n0 < 0) {
                  n1 -= n0;
                  n0 = 0;
                }
                if (n1 > 1) {
                  n0 -= n1 - 1;
                  n1 = 1;
                }
                setZoomRange([Math.max(0, n0), Math.min(1, n1)]);
              }
            }}
            onPointerUp={() => {
              panOriginRef.current = null;
            }}
            onPointerLeave={() => {
              panOriginRef.current = null;
              setHoverX(null);
            }}
          />
          {hoverInfo && hoverInfo.values.length > 0 && (
            <div
              className="plot-tooltip"
              style={{
                left: Math.min(Math.max(8, hoverInfo.x + 12), Math.max(8, size.width - 170)),
              }}
            >
              <div className="plot-tooltip-head">
                #{hoverInfo.sampleIdx}
                {hoverInfo.tsMs > 0 && ` · ${new Date(hoverInfo.tsMs).toTimeString().slice(0, 8)}`}
              </div>
              {hoverInfo.values.map(v => (
                <div key={v.name} className="plot-tooltip-row">
                  <i style={{ background: v.color }} />
                  <span>{v.name}</span>
                  <b>{formatNum(v.value)}</b>
                </div>
              ))}
            </div>
          )}
          {seriesList.length === 0 && (
            <div className="plot-empty">
              {t(
                '串口输出 PLOT:temp=46.2,cpu=24.8 或 key1=v1, key2=v2 时将自动绘制实时折线',
                'Send PLOT:temp=46.2,cpu=24.8 or key1=v1, key2=v2 over serial to plot live channels',
              )}
            </div>
          )}
        </div>

        {seriesList.length > 0 && (
          <div className="plot-stats" role="list">
            {seriesList.map((s, idx) => {
              const color = SERIES_COLORS[idx % SERIES_COLORS.length];
              const hidden = hiddenSeries.has(s.name);
              return (
                <div key={s.name} role="listitem">
                  <button
                    type="button"
                    className="plot-series-chip"
                    data-hidden={hidden}
                    aria-pressed={!hidden}
                    onClick={() => toggleSeries(s.name)}
                  >
                    <i style={{ background: color }} />
                    <b className="plot-series-name">{s.name}</b>
                    <span className="plot-series-last">{formatNum(s.stats.last)}</span>
                    <small>
                      min {formatNum(s.stats.min)} · max {formatNum(s.stats.max)} · avg{' '}
                      {formatNum(s.stats.mean)}
                    </small>
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}

export default PlotDrawer;

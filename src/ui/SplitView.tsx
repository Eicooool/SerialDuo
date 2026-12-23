import { useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import type { SplitDirection } from '../store/layoutStore';
import { useText } from './i18n';
import { RAIL_WIDTH, splitKeyTarget, splitMinimum } from './split';

interface ResizeHandleProps {
  ref?: Ref<HTMLDivElement>;
  target: SplitDirection | 'rail';
  value: number;
  min: number;
  max: number;
  pixelsPerUnit?: number;
  onResize: (value: number, dragging: boolean) => void;
}

export function ResizeHandle({ ref, target, value, min, max, pixelsPerUnit = 1, onResize }: ResizeHandleProps) {
  const t = useText();
  const origin = useRef(0);
  const pending = useRef<number | null>(null);
  const stacked = target === 'vertical';
  const rail = target === 'rail';

  function commit(next: number) {
    pending.current = null;
    onResize(next, false);
  }

  return (
    <div
      ref={ref}
      className={rail ? 'hub-split-handle hub-rail-handle' : 'hub-split-handle'}
      role="separator"
      tabIndex={0}
      aria-controls={rail ? 'port-sidebar' : 'hub-pane-0'}
      aria-orientation={stacked ? 'horizontal' : 'vertical'}
      aria-label={rail ? t('调整串口侧栏宽度', 'Resize serial port sidebar')
        : stacked ? t('调整上方面板高度', 'Resize top pane') : t('调整左侧面板宽度', 'Resize left pane')}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.round(value)}
      aria-valuetext={`${Math.round(value)}${rail ? ' px' : '%'}`}
      title={rail
        ? t('拖动或按左右键调整侧栏宽度，双击或按 Enter 恢复默认宽度', 'Drag or use the left and right arrows to resize. Double-click or press Enter to reset.')
        : t('拖动或按方向键调整分屏，双击或按 Enter 恢复等分', 'Drag or use arrow keys to resize. Double-click or press Enter for equal panes.')}
      onPointerDown={e => {
        if (!e.isPrimary || e.button !== 0 || pixelsPerUnit <= 0) return;
        origin.current = (stacked ? e.clientY : e.clientX) - value * pixelsPerUnit;
        e.currentTarget.focus({ preventScroll: true });
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        if (!e.isPrimary || !e.currentTarget.hasPointerCapture(e.pointerId) || pixelsPerUnit <= 0) return;
        pending.current = ((stacked ? e.clientY : e.clientX) - origin.current) / pixelsPerUnit;
        onResize(pending.current, true);
      }}
      onLostPointerCapture={() => {
        if (pending.current !== null) commit(pending.current);
      }}
      onDoubleClick={() => commit(rail ? RAIL_WIDTH.default : 50)}
      onKeyDown={e => {
        // The global direct-input shortcut would otherwise paste into an unfocused terminal.
        if (e.ctrlKey && e.key.toLowerCase() === 'v') e.stopPropagation();
        if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.nativeEvent.isComposing) return;
        const next = splitKeyTarget(e.key, target, value);
        if (next === undefined) return;
        e.preventDefault();
        e.stopPropagation();
        commit(next);
      }}
    />
  );
}

interface SplitViewProps {
  direction?: SplitDirection;
  maximized: boolean;
  ratio?: number;
  onRatioChange?: (ratio: number) => void;
  first: ReactNode;
  second: ReactNode;
}

export function SplitView({ direction, maximized, ratio = 50, onRatioChange, first, second }: SplitViewProps) {
  const handle = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  const [dragPreferred, setDragPreferred] = useState<number | null>(null);
  const preferred = dragPreferred ?? ratio;
  const stacked = direction === 'vertical';

  useLayoutEffect(() => {
    const divider = handle.current;
    if (!divider) return;
    const grid = divider.parentElement!;
    const measure = () => setAvailable(stacked
      ? grid.clientHeight - divider.offsetHeight
      : grid.clientWidth - divider.offsetWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(grid);
    return () => observer.disconnect();
  }, [direction, maximized]);

  const min = direction ? splitMinimum(direction, available) : 50;
  const clamp = (value: number) => Math.max(min, Math.min(100 - min, value));
  const percent = clamp(preferred);
  const tracks = `minmax(0, ${percent}fr) 1px minmax(0, ${100 - percent}fr)`;
  const style = stacked ? { gridTemplateRows: tracks } : { gridTemplateColumns: tracks };

  return (
    <div
      className={direction ? 'hub-split-grid' : 'hub-single-pane'}
      data-direction={direction}
      data-maximized={maximized || undefined}
      style={direction && !maximized ? style : undefined}
    >
      {first}
      {direction && !maximized && (
        <ResizeHandle
          ref={handle}
          target={direction}
          value={percent}
          min={min}
          max={100 - min}
          pixelsPerUnit={available / 100}
          onResize={(next, dragging) => {
            const clamped = clamp(next);
            if (dragging) {
              setDragPreferred(clamped);
            } else {
              setDragPreferred(null);
              onRatioChange?.(clamped);
            }
          }}
        />
      )}
      {second}
    </div>
  );
}

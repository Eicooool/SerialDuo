import type { SplitDirection } from '../store/layoutStore';

export const RAIL_WIDTH = { min: 148, max: 300, default: 180 };

export function clampRailWidth(value: number): number {
  if (!Number.isFinite(value)) return RAIL_WIDTH.default;
  return Math.max(RAIL_WIDTH.min, Math.min(RAIL_WIDTH.max, Math.round(value)));
}

export function splitMinimum(direction: SplitDirection, available: number): number {
  const pixels = direction === 'vertical' ? 170 : 300;
  // Leave a small adjustment range when the drawer or sidebar crowds both panes.
  return available > 0 ? Math.min(45, Math.ceil(100 * pixels / available)) : 50;
}

export function splitKeyTarget(key: string, target: SplitDirection | 'rail', current: number): number | undefined {
  const stacked = target === 'vertical';
  const rail = target === 'rail';
  const step = rail ? 8 : 2;
  if (key === (stacked ? 'ArrowUp' : 'ArrowLeft')) return current - step;
  if (key === (stacked ? 'ArrowDown' : 'ArrowRight')) return current + step;
  if (key === 'Home') return rail ? RAIL_WIDTH.min : 0;
  if (key === 'End') return rail ? RAIL_WIDTH.max : 100;
  if (key === 'Enter') return rail ? RAIL_WIDTH.default : 50;
}

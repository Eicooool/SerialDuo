import type { IMarker, Terminal } from '@xterm/xterm';

/** Distance-from-bottom threshold (in pixels) for follow pause & auto-resume [F12]. */
export const FOLLOW_BOTTOM_THRESHOLD_PX = 16;

export interface ScrollMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

export interface UnfollowCheck {
  metrics?: ScrollMetrics;
  /** Wheel vertical delta (< 0 is scrolling up, > 0 is scrolling down). */
  deltaY?: number;
  /** True when the user has a non-empty text selection inside the terminal. */
  hasSelection?: boolean;
  /** Keyboard navigation key, if triggered by keydown. */
  key?: string;
  thresholdPx?: number;
}

export interface AutoResumeCheck {
  metrics?: ScrollMetrics;
  /** Keyboard navigation key, if triggered by keydown. */
  key?: string;
  /** Do not auto-resume while the user holds a non-empty text selection. */
  hasSelection?: boolean;
  thresholdPx?: number;
}

export interface ScrollAnchor {
  rowId: number;
  offsetPx: number;
}

export function distanceFromBottom(metrics: ScrollMetrics): number {
  return Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight);
}

export function isAtBottom(
  metrics: ScrollMetrics,
  thresholdPx = FOLLOW_BOTTOM_THRESHOLD_PX,
): boolean {
  return distanceFromBottom(metrics) <= thresholdPx;
}

const UPWARD_KEYS = new Set(['ArrowUp', 'PageUp', 'Home']);

/**
 * Determines whether UnifiedTerminal should pause auto-follow [F12].
 * Only pauses when:
 *  - User drags a non-empty text selection, OR
 *  - User scrolls/navigates upward and ends up strictly > 16px away from bottom
 *    (or upward wheel/key input when metrics are not yet updated).
 * Never pauses on plain click, downward scroll, `End`, or scroll within <= 16px of bottom.
 */
export function shouldUnfollow(check: UnfollowCheck): boolean {
  const threshold = check.thresholdPx ?? FOLLOW_BOTTOM_THRESHOLD_PX;

  if (check.hasSelection) return true;

  // Explicit downward wheel or End/ArrowDown/PageDown never unfollows.
  if (typeof check.deltaY === 'number' && check.deltaY >= 0) return false;
  if (check.key && !UPWARD_KEYS.has(check.key)) return false;

  if (check.metrics) {
    return distanceFromBottom(check.metrics) > threshold;
  }

  if (typeof check.deltaY === 'number' && check.deltaY < 0) return true;
  if (check.key && UPWARD_KEYS.has(check.key)) return true;

  return false;
}

/**
 * Determines whether UnifiedTerminal should automatically resume follow [F12].
 * Auto-resumes when the user scrolls back within <= 16px of bottom or presses `End`,
 * unless they currently hold a non-empty text selection.
 */
export function shouldAutoResume(check: AutoResumeCheck): boolean {
  if (check.hasSelection) return false;
  if (check.key === 'End') return true;
  if (check.metrics) {
    const threshold = check.thresholdPx ?? FOLLOW_BOTTOM_THRESHOLD_PX;
    return distanceFromBottom(check.metrics) <= threshold;
  }
  return false;
}

/** Wrapped rows vary in height. Keep the fixed-height path allocation-free per row. */
export function rowLayout(count: number, lineHeight: number, measure?: (index: number) => number) {
  const offsets = measure ? new Float64Array(count + 1) : null;
  if (offsets && measure) {
    for (let i = 0; i < count; i++) {
      offsets[i + 1] = offsets[i] + Math.max(lineHeight, measure(i));
    }
  }
  return {
    top: (index: number) => offsets ? offsets[index] : index * lineHeight,
    indexAt(y: number) {
      if (y <= 0) return 0;
      if (!offsets) return Math.min(count, Math.floor(y / lineHeight));
      let low = 0;
      let high = count;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (offsets[mid + 1] <= y) low = mid + 1;
        else high = mid;
      }
      return low;
    },
  };
}

/** Preserve the logical row even when reflow removes some of its visual lines. */
export function computeAnchoredScrollTop(
  anchor: ScrollAnchor,
  indexOfId: (rowId: number) => number,
  top: (index: number) => number,
): { scrollTop: number; evicted: boolean } {
  const idx = indexOfId(anchor.rowId);
  if (idx < 0) {
    return { scrollTop: 0, evicted: true };
  }
  const start = top(idx);
  const offset = anchor.offsetPx < top(idx + 1) - start ? anchor.offsetPx : 0;
  return { scrollTop: start + Math.max(0, offset), evicted: false };
}

/**
 * Follow controller for VtScreenOverlay (xterm.js AltScreen/TUI overlay).
 * Uses xterm marker anchoring so scrolled viewports survive scrollback trimming.
 */
export function followOutput(
  term: Terminal,
  follow: boolean,
  onUnfollow: () => void,
  onAutoResume?: () => void,
) {
  if (follow) term.scrollToBottom();

  // xterm holds a scrolled viewport itself. At the bottom, a marker survives scrollback trimming.
  let anchor: IMarker | undefined;
  function track(line: number) {
    if (line < term.buffer.active.baseY) {
      anchor?.dispose();
      anchor = undefined;
      if (follow) onUnfollow();
    } else if (!follow) {
      if (onAutoResume && !term.hasSelection()) {
        anchor?.dispose();
        anchor = undefined;
        onAutoResume();
      } else {
        anchor ??= term.registerMarker(-term.buffer.active.cursorY);
      }
    }
  }
  track(term.buffer.active.viewportY);
  const scroll = term.onScroll(track);
  const parsed = term.onWriteParsed(() => {
    if (anchor) term.scrollToLine(Math.max(0, anchor.line));
  });
  return () => {
    scroll.dispose();
    parsed.dispose();
    anchor?.dispose();
  };
}

import type { IMarker, Terminal } from '@xterm/xterm';

export function followOutput(term: Terminal, follow: boolean, onUnfollow: () => void) {
  if (follow) term.scrollToBottom();

  // xterm holds a scrolled viewport itself. At the bottom, a marker survives scrollback trimming.
  let anchor: IMarker | undefined;
  function track(line: number) {
    if (line < term.buffer.active.baseY) {
      anchor?.dispose();
      anchor = undefined;
      if (follow) onUnfollow();
    } else if (!follow) {
      anchor ??= term.registerMarker(-term.buffer.active.cursorY);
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

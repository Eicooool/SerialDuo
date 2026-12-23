import { test } from 'node:test';
import assert from 'node:assert/strict';
import xterm from '@xterm/xterm';
import {
  FOLLOW_BOTTOM_THRESHOLD_PX,
  computeAnchoredScrollTop,
  distanceFromBottom,
  followOutput,
  isAtBottom,
  rowLayout,
  shouldAutoResume,
  shouldUnfollow,
} from './follow.ts';

test('F12 UnifiedTerminal follow threshold (16px): only upward scroll >16px or selection unfollows', () => {
  assert.equal(FOLLOW_BOTTOM_THRESHOLD_PX, 16);

  const atBottom = { scrollTop: 800, clientHeight: 200, scrollHeight: 1000 };
  const within16 = { scrollTop: 784, clientHeight: 200, scrollHeight: 1000 }; // distance = 16px
  const beyond16 = { scrollTop: 783, clientHeight: 200, scrollHeight: 1000 }; // distance = 17px

  assert.equal(distanceFromBottom(atBottom), 0);
  assert.equal(distanceFromBottom(within16), 16);
  assert.equal(distanceFromBottom(beyond16), 17);
  assert.equal(isAtBottom(within16), true);
  assert.equal(isAtBottom(beyond16), false);

  // Plain click (no selection, at bottom), downward scroll, and End NEVER unfollow
  assert.equal(shouldUnfollow({ metrics: atBottom, hasSelection: false }), false);
  assert.equal(shouldUnfollow({ metrics: beyond16, deltaY: 120 }), false);
  assert.equal(shouldUnfollow({ metrics: beyond16, key: 'End' }), false);
  assert.equal(shouldUnfollow({ metrics: beyond16, key: 'ArrowDown' }), false);

  // Scrolling up within <= 16px does NOT unfollow; > 16px DOES unfollow
  assert.equal(shouldUnfollow({ metrics: within16, deltaY: -10 }), false);
  assert.equal(shouldUnfollow({ metrics: beyond16, deltaY: -10 }), true);
  assert.equal(shouldUnfollow({ metrics: beyond16 }), true);
  assert.equal(shouldUnfollow({ metrics: beyond16, key: 'PageUp' }), true);

  // Non-empty text selection immediately unfollows even at bottom
  assert.equal(shouldUnfollow({ metrics: atBottom, hasSelection: true }), true);
});

test('F12 UnifiedTerminal auto-resume triggers at <=16px or End unless selection is active', () => {
  const within16 = { scrollTop: 784, clientHeight: 200, scrollHeight: 1000 };
  const beyond16 = { scrollTop: 783, clientHeight: 200, scrollHeight: 1000 };

  assert.equal(shouldAutoResume({ metrics: within16 }), true);
  assert.equal(shouldAutoResume({ metrics: beyond16 }), false);
  assert.equal(shouldAutoResume({ metrics: beyond16, key: 'End' }), true);

  // Active selection blocks auto-resume
  assert.equal(shouldAutoResume({ metrics: within16, hasSelection: true }), false);
  assert.equal(shouldAutoResume({ key: 'End', hasSelection: true }), false);

  // Row-ID scroll anchoring stays locked as older rows evict
  const ids = [10, 11, 12, 13, 14];
  const { top } = rowLayout(ids.length, 20);
  const anchored = computeAnchoredScrollTop({ rowId: 12, offsetPx: 6 }, id => ids.indexOf(id), top);
  assert.deepEqual(anchored, { scrollTop: 46, evicted: false });

  const evicted = computeAnchoredScrollTop({ rowId: 5, offsetPx: 6 }, id => ids.indexOf(id), top);
  assert.deepEqual(evicted, { scrollTop: 0, evicted: true });
});

test('wrapped rows map pixels to logical lines and keep anchors on reflow', () => {
  const rows = rowLayout(4, 20, i => [20, 80, 40, 20][i]);
  assert.deepEqual([0, 1, 2, 3, 4].map(rows.top), [0, 20, 100, 140, 160]);
  assert.deepEqual([0, 19, 20, 99, 100, 139, 140, 160, 200].map(rows.indexAt), [0, 0, 1, 1, 2, 2, 3, 4, 4]);
  const anchor = { rowId: 12, offsetPx: 52 };
  assert.equal(computeAnchoredScrollTop(anchor, () => 1, rows.top).scrollTop, 72);
  assert.equal(computeAnchoredScrollTop(anchor, () => 1, rowLayout(4, 20).top).scrollTop, 20);
  assert.equal(rowLayout(0, 20, () => 20).indexAt(10), 0);
});

test('xterm follows output until scrolling back, holds the viewed text and resumes on request', async t => {
  const term = new xterm.Terminal({ rows: 3, scrollback: 4 });
  const write = text => new Promise(resolve => term.write(text, resolve));
  const top = () => term.buffer.active.getLine(term.buffer.active.viewportY).translateToString(true);
  let unfollowed = 0;
  const onUnfollow = () => unfollowed++;
  let stop = followOutput(term, true, onUnfollow);
  t.after(() => { stop(); term.dispose(); });

  await write('1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7');
  assert.equal(top(), '5');
  assert.equal(unfollowed, 0);
  const pending = write('\r\n8');
  term.scrollLines(-2);
  assert.equal(unfollowed, 1);
  stop();
  stop = followOutput(term, false, onUnfollow);
  await pending;
  assert.equal(top(), '3');
  term.scrollToBottom();
  await write('\r\n9');
  assert.equal(top(), '6');
  stop();
  stop = followOutput(term, true, onUnfollow);
  assert.equal(top(), '7');
  await write('\r\n10');
  assert.equal(top(), '8');
  assert.equal(unfollowed, 1);
});

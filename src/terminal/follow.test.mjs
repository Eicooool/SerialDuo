import { test } from 'node:test';
import assert from 'node:assert/strict';
import xterm from '@xterm/xterm';
import { followOutput } from './follow.ts';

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

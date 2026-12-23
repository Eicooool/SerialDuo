import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitKeyTarget, splitMinimum } from './split.ts';

test('split minimum adapts to the available width or height and very narrow layouts', () => {
  assert.equal(splitMinimum('horizontal', 1000), 30);
  assert.equal(splitMinimum('vertical', 500), 34);
  assert.equal(splitMinimum('horizontal', 360), 45);
  assert.equal(splitMinimum('vertical', 0), 50);
});

test('split arrows move only along the active axis and Enter restores equal panes', () => {
  for (const [direction, less, more] of [
    ['horizontal', 'ArrowLeft', 'ArrowRight'],
    ['vertical', 'ArrowUp', 'ArrowDown'],
  ]) {
    assert.equal(splitKeyTarget(less, direction, 60), 58);
    assert.equal(splitKeyTarget(more, direction, 60), 62);
    assert.equal(splitKeyTarget('Enter', direction, 60), 50);
    assert.equal(splitKeyTarget('a', direction, 60), undefined);
  }
  assert.equal(splitKeyTarget('ArrowUp', 'horizontal', 60), undefined);
  assert.equal(splitKeyTarget('ArrowLeft', 'vertical', 60), undefined);
});

test('sidebar keys adjust the width in pixels and restore its default', () => {
  assert.equal(splitKeyTarget('ArrowLeft', 'rail', 200), 192);
  assert.equal(splitKeyTarget('ArrowRight', 'rail', 200), 208);
  assert.equal(splitKeyTarget('ArrowUp', 'rail', 200), undefined);
  assert.equal(splitKeyTarget('Home', 'rail', 200), 148);
  assert.equal(splitKeyTarget('End', 'rail', 200), 300);
  assert.equal(splitKeyTarget('Enter', 'rail', 200), 180);
});

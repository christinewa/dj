import test from 'node:test';
import assert from 'node:assert/strict';
import { Pattern, TimeSpan, Fraction, sound } from '@strudel/core';
import { createTimeline, resolveTarget } from '../web/timeline.mjs';

const mk = () => createTimeline({ Pattern, TimeSpan, Fraction });
const onsets = (pat, b, e) =>
  pat
    .queryArc(b, e)
    .filter((h) => h.hasOnset())
    .map((h) => `${h.whole.begin.valueOf()}:${h.value.s}`)
    .sort();

test('edit lands exactly on its cycle, even inside one query window', () => {
  const t = mk();
  t.add({ id: 1, from: 0, pattern: sound('a').fast(4) });
  t.add({ id: 2, from: 8, pattern: sound('b').fast(2) });
  // one window straddling the boundary, like a scheduler tick would
  assert.deepEqual(onsets(t.pattern, 7.5, 8.75), ['7.5:a', '7.75:a', '8.5:b', '8:b']);
  assert.deepEqual(onsets(t.pattern, 7, 8), ['7.25:a', '7.5:a', '7.75:a', '7:a']);
});

test('several queued edits, cancel, and prune', () => {
  const t = mk();
  t.add({ id: 1, from: 0, pattern: sound('a') });
  t.add({ id: 2, from: 4, pattern: sound('b') });
  t.add({ id: 3, from: 8, pattern: sound('c') });
  assert.deepEqual(onsets(t.pattern, 3, 9), ['3:a', '4:b', '5:b', '6:b', '7:b', '8:c']);
  t.remove(2);
  assert.deepEqual(onsets(t.pattern, 3, 9), ['3:a', '4:a', '5:a', '6:a', '7:a', '8:c']);
  assert.equal(t.remove(1), undefined, 'the base cannot be cancelled');
  t.prune(8.5);
  assert.deepEqual(t.segments().map((s) => s.id), [3]);
});

test('a second edit at the same cycle replaces the first', () => {
  const t = mk();
  t.add({ id: 1, from: 0, pattern: sound('a') });
  t.add({ id: 2, from: 4, pattern: sound('b') });
  t.add({ id: 3, from: 4, pattern: sound('c') });
  assert.deepEqual(onsets(t.pattern, 3, 5), ['3:a', '4:c']);
});

test('resolveTarget', () => {
  const ctx = { now: 100.3, horizon: 100.5, mark: 100.3 };
  assert.deepEqual(resolveTarget({ mode: 'in', bars: 8 }, ctx), { from: 108, slipped: false });
  assert.deepEqual(resolveTarget({ mode: 'next' }, ctx), { from: 101, slipped: false });
  assert.deepEqual(resolveTarget({ mode: 'at', cycle: 120 }, ctx), { from: 120, slipped: false });
  assert.deepEqual(resolveTarget({ mode: 'now' }, ctx), { from: 100.5, slipped: false });
  // Claude took too long: the prompt was at 90, "in 8" meant 98, it is now 100.3
  assert.deepEqual(resolveTarget({ mode: 'in', bars: 8 }, { ...ctx, mark: 90 }), { from: 104, slipped: true, wanted: 98 });
  assert.deepEqual(resolveTarget({ mode: 'in', bars: 8, quantize: 8 }, { ...ctx, mark: 90 }), { from: 104, slipped: true, wanted: 98 });
});

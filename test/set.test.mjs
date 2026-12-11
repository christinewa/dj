import test from 'node:test';
import assert from 'node:assert/strict';
import { Pattern, TimeSpan, Fraction, sound } from '@strudel/core';
import { createTimeline } from '../web/timeline.mjs';
import { buildSet, parseSet } from '../web/set.mjs';

const history = [
  { from: -Infinity, code: 'a', cps: 0.5 },
  { from: 8, code: 'b', note: 'bass' },
  { from: 16, code: 'c', cps: 0.55 },
  { from: 24, code: 'd' }, // still queued when the set is saved
  { from: 32, code: '', end: true },
];

test('buildSet keeps only what landed', () => {
  const set = buildSet(history, 20.5, { startCps: 0.4, strudel: '1.4.0' });
  assert.equal(set.format, 'dj-set');
  assert.equal(set.strudel, '1.4.0');
  assert.equal(set.endCycle, 20.5);
  assert.deepEqual(set.segments, [
    { from: 0, cps: 0.5, code: 'a' },
    { from: 8, note: 'bass', code: 'b' },
    { from: 16, cps: 0.55, code: 'c' },
  ]);
});

test('buildSet: the first segment always has a tempo', () => {
  assert.equal(buildSet([{ from: -Infinity, code: 'a' }], 4, { startCps: 0.6 }).segments[0].cps, 0.6);
  // an edit at cycle 0 replaces the base and inherits its tempo
  const set = buildSet([{ from: -Infinity, code: 'a', cps: 0.7 }, { from: 0, code: 'b' }], 4);
  assert.deepEqual(set.segments, [{ from: 0, cps: 0.7, code: 'b' }]);
});

test('parseSet round trip, through JSON', () => {
  const set = JSON.parse(JSON.stringify(buildSet(history, 20.5)));
  const { segments, endCycle } = parseSet(set);
  assert.equal(endCycle, 20.5);
  assert.deepEqual(segments.map((s) => [s.from, s.cps, s.code]), [[0, 0.5, 'a'], [8, undefined, 'b'], [16, 0.55, 'c']]);
});

test('parseSet rejects bad files', () => {
  const ok = buildSet(history, 20.5);
  assert.throws(() => parseSet({}), /not a dj set/);
  assert.throws(() => parseSet({ ...ok, version: 2 }), /version/);
  assert.throws(() => parseSet({ ...ok, segments: [] }), /no segments/);
  assert.throws(() => parseSet({ ...ok, endCycle: 16 }), /endCycle/);
  assert.throws(() => parseSet({ ...ok, segments: [ok.segments[1]] }), /cycle 0/);
  assert.throws(() => parseSet({ ...ok, segments: [ok.segments[0], ok.segments[2], ok.segments[1]] }), /after the previous/);
  assert.throws(() => parseSet({ ...ok, segments: [{ from: 0, code: ' ' }] }), /no code/);
});

test('a loaded set plays each segment from its cycle', () => {
  const t = createTimeline({ Pattern, TimeSpan, Fraction });
  t.add({ id: 1, from: 0, pattern: sound('x') });
  t.load(parseSet(buildSet(history, 20.5)).segments.map((s) => ({ ...s, pattern: sound(s.code) })));
  const heard = t.pattern.queryArc(6, 18).filter((h) => h.hasOnset()).map((h) => `${h.whole.begin.valueOf()}:${h.value.s}`);
  assert.deepEqual(heard, ['6:a', '7:a', '8:b', '9:b', '10:b', '11:b', '12:b', '13:b', '14:b', '15:b', '16:c', '17:c']);
  assert.equal(t.segments()[0].from, -Infinity);
});

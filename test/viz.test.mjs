import test from 'node:test';
import assert from 'node:assert/strict';
import { turnLength, assignColors, codeRows } from '../web/viz.mjs';

test('a ring turns once per loop, or once per whole bars a short loop fills', () => {
  assert.equal(turnLength(4), 4);
  assert.equal(turnLength(1), 1);
  assert.equal(turnLength(0.25), 1);
  assert.equal(turnLength(0.75), 1.5);
  assert.equal(turnLength(2.5), 2.5);
  assert.equal(turnLength(null), 4);
});

test('a layer keeps its colour while its content does', () => {
  const held = new Map();
  assert.deepEqual(assignColors(['kick', 'hat', 'bass'], held), [0, 1, 2]);
  // hat removed, a new layer added on top: kick and bass keep theirs
  assert.deepEqual(assignColors(['lead', 'kick', 'bass'], held), [1, 0, 2]);
  // two layers with the same content cannot share
  assert.deepEqual(assignColors(['kick', 'kick'], held), [0, 1]);
  // generative layers (no content key) take what is free
  assert.deepEqual(assignColors([null, 'bass'], held), [0, 2]);
});

test('code rows: one per layer block, one per other line', () => {
  const code = 'setcpm(120/4)\n\n$: s("bd")\n// note\n$: stack(\n  a,\n  b\n).orbit(2)';
  const rows = codeRows(code, 2);
  assert.deepEqual(rows.map((r) => [code.slice(r.a, r.b), r.layer]), [
    ['setcpm(120/4)', -1],
    ['$: s("bd")', 0],
    ['// note', -1],
    ['$: stack(\n  a,\n  b\n).orbit(2)', 1],
  ]);
  // layer count does not match the blocks: no row claims a layer
  assert.ok(codeRows(code, 3).every((r) => r.layer === -1));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { s, note, seq, cat, stack, silence, Pattern } from '@strudel/core';
import { lintEdit, findPeriod, splitBlocks, parseDirectives, fitsPhrase } from '../web/lint.mjs';

const SOUNDS = new Set(['bd', 'sd', 'hh', 'cp', 'sawtooth', 'triangle']);
const events = (pat) =>
  pat
    .queryArc(0, 32)
    .filter((h) => h.hasOnset())
    .map((h) => ({ t: h.whole.begin.valueOf(), key: JSON.stringify(h.value), value: h.value }));

// code is only used for its text (blocks, directives); layers are built directly.
function lint({ code, layers, from = 8, base }) {
  return lintEdit({ code, layers: layers.map((pattern) => ({ pattern })), program: stack(...layers), from, base, sounds: SOUNDS });
}

test('finds loop lengths', () => {
  assert.equal(findPeriod(events(s('bd').fast(4))), 0.25);
  assert.equal(findPeriod(events(s(cat('bd', 'sd', 'hh')))), 3);
  assert.equal(findPeriod(events(note(seq('c3', 'e3', 'g3', 'b3', 'd4')).slow(2.5))), 2.5);
  assert.equal(findPeriod(events(note(seq('c3', 'e3')).slow(2.5).late(260))), 2.5);
  assert.equal(findPeriod([]), null);
});

test('phrase grid', () => {
  for (const p of [0.25, 0.5, 1, 2, 4, 8, 16]) assert.ok(fitsPhrase(p, 4), String(p));
  for (const p of [2.5, 3, 5, 6, 0.3]) assert.ok(!fitsPhrase(p, 4), String(p));
});

test('blocks and directives', () => {
  const code = 'setcpm(30)\n$: s("bd")\nconst x = 1\n$: stack(\n  a,\n  b\n).orbit(2)\n_$: s("hh")\n// dj: loop 2.5 5\n// dj: meter 7/8';
  assert.deepEqual(splitBlocks(code).map((b) => b.text), ['$: s("bd")', '$: stack(\n  a,\n  b\n).orbit(2)']);
  assert.deepEqual(parseDirectives(code), [2.5, 5, 0.875]);
});

test('clean edit passes and reports changes', async () => {
  const r = await lint({
    code: 'kick: s("bd*4")\nclap: s("~ cp")',
    layers: [s('bd').fast(4), s(seq(silence, 'cp'))],
    base: { code: 'kick: s("bd*4")\nhats: s("hh*8")', contents: [] },
  });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.changes, { unchanged: 1, added: ['clap: s("~ cp")'], removed: ['hats: s("hh*8")'] });
});

test('rejects unknown sounds, NaN and patterns that throw', async () => {
  const boom = new Pattern(() => {
    throw new Error('kaboom');
  });
  const r = await lint({ code: 'a: a\nb: b\nc: c', layers: [s('bdd'), s('bd').gain(NaN), boom] });
  assert.equal(r.errors.length, 4, r.errors.join('\n')); // program + 3 layers
  assert.match(r.errors.join('\n'), /unknown sound "bdd"/);
  assert.match(r.errors.join('\n'), /gain is NaN/);
  assert.match(r.errors.join('\n'), /kaboom/);
});

test('off-grid loops need a declaration', async () => {
  const layer = note(seq('c3', 'e3', 'g3', 'b3', 'd4')).s('sawtooth').slow(2.5);
  const bare = await lint({ code: 'x: x', layers: [layer], from: 10 });
  assert.equal(bare.errors.length, 1);
  assert.match(bare.errors[0], /repeats every 2.5 bars.*dj: loop 2.5/);
  const loop = await lint({ code: '// dj: loop 2.5\nx: x', layers: [layer], from: 10 });
  assert.deepEqual(loop.errors, []);
  const meter = await lint({ code: '// dj: meter 10/4\nx: x', layers: [layer.slow(2)], from: 10 });
  assert.deepEqual(meter.errors, []); // a 5-bar loop is two bars of 10/4
});

test('warns when new material lands mid-loop, not when a loop is only tweaked', async () => {
  const chords = (g) => note(cat('c3', 'f3', 'g3', 'a3')).s('triangle').gain(g);
  const fresh = await lint({ code: 'x: x', layers: [chords(0.5)], from: 6, base: { code: '', contents: [] } });
  assert.equal(fresh.warnings.length, 1);
  assert.match(fresh.warnings[0], /2 bars into its loop.*cycles 4 and 8/);
  const onBoundary = await lint({ code: 'x: x', layers: [chords(0.5)], from: 8, base: { code: '', contents: [] } });
  assert.deepEqual(onBoundary.warnings, []);
  const before = await lint({ code: 'x: x', layers: [chords(0.5)], from: 0 });
  const tweak = await lint({ code: 'x: y', layers: [chords(0.3)], from: 6, base: { code: 'x: x', contents: before.contents } });
  assert.deepEqual(tweak.warnings, []);
});

test('flags shifts that do nothing', async () => {
  const r = await lint({
    code: '// dj: loop 2.5\nx: note("c3 e3").slow(2.5).late(260)',
    layers: [note(seq('c3', 'e3')).s('sawtooth').slow(2.5).late(260)],
    from: 10,
  });
  assert.deepEqual(r.errors, []);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /\.late\(260\).*does nothing/);
});

test('tracks must be named, uniquely, and not start with S', async () => {
  const layers = [s('bd'), s('bd'), s('bd'), s('bd')];
  const r = await lint({ code: '$: s("bd")\nStrings: s("bd")\nkick: s("bd")\nkick: s("bd")', layers });
  assert.equal(r.errors.length, 3, r.errors.join('\n'));
  assert.match(r.errors[0], /unnamed layer.*name: \.\.\./);
  assert.match(r.errors[1], /starts with S/);
  assert.match(r.errors[2], /two tracks are named "kick"/);
});

test('warns when an edit drops a track the user mixed', async () => {
  const r = await lintEdit({
    code: 'kick: s("bd")', layers: [{ pattern: s('bd') }], program: s('bd'), from: 8, sounds: SOUNDS, mixed: ['kick', 'bass'],
  });
  assert.deepEqual(r.errors, []);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /"bass" has the user's mixer settings/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@strudel/core';
import * as mini from '@strudel/mini';
import { transpiler } from '@strudel/transpiler';
import {
  createMix, track, applyMix, withMix, installDjmix, filterCutoffs, bakeable, bakeCode, summarize, describeMix, isNeutral,
} from '../web/mix.mjs';

const { Pattern, s, note, stack } = core;
installDjmix(Pattern);
const values = (pat) => pat.queryArc(0, 1).map((h) => h.value);

test('volume multiplies; reverb and delay scale down below 1 and add above it', () => {
  const mix = createMix();
  Object.assign(track(mix, 'bass'), { gain: 0.5, room: 0.5, delay: 1.5 });
  // delay 0.2 at x1.5: halfway from 0.2 to fully wet
  assert.deepEqual(applyMix(mix, 'bass', { s: 'saw', gain: 0.4, room: 0.6, delay: 0.2 }), { s: 'saw', gain: 0.2, room: 0.3, delay: 0.6 });
  // no gain in the code: superdough's default 0.8. A dry track stays dry when turned
  // down, and gets reverb or delay when turned up
  assert.deepEqual(applyMix(mix, 'bass', { s: 'saw' }), { s: 'saw', gain: 0.4, delay: 0.5 });
  track(mix, 'pad').room = 2;
  assert.deepEqual(applyMix(mix, 'pad', { s: 'saw' }), { s: 'saw', room: 1 });
  assert.deepEqual(applyMix(mix, 'pad', { s: 'saw', room: 0.4 }), { s: 'saw', room: 1 });
  // other tracks and anonymous layers are untouched
  assert.deepEqual(applyMix(mix, 'kick', { s: 'bd' }), { s: 'bd' });
  assert.deepEqual(applyMix(mix, '$', { s: 'bd' }), { s: 'bd' });
});

test('filter knob: centre off, left low-pass, right high-pass, sweeping from the code\'s own cutoff', () => {
  assert.deepEqual(filterCutoffs(0), {});
  assert.deepEqual(filterCutoffs(0.01), {});
  assert.deepEqual(filterCutoffs(-1), { cutoff: 200 });
  assert.deepEqual(filterCutoffs(1), { hcutoff: 4000 });
  assert.deepEqual(filterCutoffs(-0.5), { cutoff: 2000 });
  const mix = createMix();
  track(mix, 'pad').filter = -0.5; // 2000 Hz low-pass
  assert.equal(applyMix(mix, 'pad', {}).cutoff, 2000);
  // a track the code already filters: halfway (in ratio) from its cutoff to 200 Hz
  assert.equal(applyMix(mix, 'pad', { cutoff: 800 }).cutoff, 400);
  assert.equal(applyMix(mix, 'pad', { cutoff: 8000 }).cutoff, 1265);
  assert.equal(applyMix(mix, 'pad', { cutoff: 150 }).cutoff, 150); // already past the knob's end
  assert.equal(applyMix(mix, 'pad', { cutoff: 800 }).hcutoff, undefined);
  track(mix, 'pad').filter = 0.5;
  assert.equal(applyMix(mix, 'pad', {}).hcutoff, 283);
  assert.equal(applyMix(mix, 'pad', { hcutoff: 1000 }).hcutoff, 2000);
});

test('mute, solo and master', () => {
  const mix = createMix();
  track(mix, 'hats').mute = true;
  assert.equal(applyMix(mix, 'hats', { s: 'hh' }), null);
  track(mix, 'bass').solo = true;
  assert.equal(applyMix(mix, 'kick', { s: 'bd' }), null);
  assert.equal(applyMix(mix, '$', { s: 'bd' }), null);
  assert.deepEqual(applyMix(mix, 'bass', { s: 'saw' }), { s: 'saw' });
  mix.master.gain = 0.5;
  assert.deepEqual(applyMix(mix, 'bass', { s: 'saw', gain: 1 }), { s: 'saw', gain: 0.5 });
});

test('withMix reads the mixer at query time', () => {
  const mix = createMix();
  const pat = withMix(s('bd').fast(2), 'kick', () => mix, Pattern);
  assert.deepEqual(values(pat), [{ s: 'bd' }, { s: 'bd' }]);
  track(mix, 'kick').gain = 0.5;
  assert.deepEqual(values(pat), [{ s: 'bd', gain: 0.4 }, { s: 'bd', gain: 0.4 }]);
  track(mix, 'kick').mute = true;
  assert.deepEqual(values(pat), []);
});

test('labels compile to named tracks', async () => {
  await core.evalScope(core, mini);
  const ids = [];
  Pattern.prototype.p = function (id) {
    ids.push(id);
    return this;
  };
  await core.evaluate('bass: note("c2 e2")\n$: s("bd")', transpiler);
  assert.deepEqual(ids, ['bass', '$']);
});

test('bake writes the same maths into the code', () => {
  const code = 'setcpm(30)\nbass: note("c2").s("sawtooth").gain(0.5).room(0.4) // low end\nkick: s("bd");';
  const t = { gain: 0.5, filter: -1, room: 0.5, delay: 1, mute: false, solo: true };
  const settings = bakeable(t);
  assert.deepEqual(settings, { gain: 0.5, filter: -1, room: 0.5 });
  assert.equal(
    bakeCode(code, 'bass', settings),
    'setcpm(30)\nbass: note("c2").s("sawtooth").gain(0.5).room(0.4).djmix({ gain: 0.5, filter: -1, room: 0.5 }) // low end\nkick: s("bd");',
  );
  assert.equal(bakeCode('kick: s("bd");', 'kick', { gain: 2 }), 'kick: s("bd").djmix({ gain: 2 })');
  assert.equal(bakeCode(code, 'pad', settings), null);
  // live mixer and baked code give identical notes
  const bass = note('c2 e2').s('sawtooth').gain(0.5).room(0.4);
  const mix = createMix();
  Object.assign(track(mix, 'bass'), t, { solo: false });
  assert.deepEqual(values(withMix(bass, 'bass', () => mix, Pattern)), values(bass.djmix(settings)));
});

test('summary and description show only what the user changed', () => {
  const mix = createMix();
  track(mix, 'kick'); // touched but neutral
  Object.assign(track(mix, 'bass'), { gain: 0.6, filter: -0.5, mute: true });
  assert.ok(isNeutral(mix.tracks.kick));
  const sum = summarize(mix);
  assert.deepEqual(Object.keys(sum.tracks), ['bass']);
  assert.equal(sum.master, null);
  const text = describeMix(sum, [{ cycle: 132.4, track: 'bass', param: 'gain', value: 0.6 }, { cycle: 140, track: 'pad', baked: true }]);
  assert.equal(
    text,
    'bass: volume ×0.6, low-pass 2000 Hz, muted\nrecent moves by the user:\n  bar 132: bass gain -> volume ×0.6\n  bar 140: baked pad into the code',
  );
  assert.equal(describeMix(summarize(createMix()), []), '');
});

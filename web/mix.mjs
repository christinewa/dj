// The mixer: hand-set adjustments per named track, applied when notes are played,
// on top of whatever program is playing. The code never changes, so every program,
// queued or yet to be written, gets the same adjustments. Pure, so the same code
// runs in the player tab, the CLI and Node tests.
//
// Every control does something on every track, whatever its code says:
//
// Per track:  gain   volume multiplier (1 = as written)
//             filter one knob, -1..1: left low-pass, right high-pass, 0 off. It sweeps
//                    from the track's own cutoff, so the first nudge is audible even
//                    on a track the code already filters
//             room   reverb: 1 as written, below 1 scales the code's amount down,
//                    above 1 adds reverb (2 = fully wet), also to a dry track
//             delay  delay, same shape as room
//             mute, solo
// Master:     gain, filter

import { splitBlocks } from './lint.mjs';

export const TRACK_DEFAULTS = Object.freeze({ gain: 1, filter: 0, room: 1, delay: 1, mute: false, solo: false });
export const MASTER_DEFAULTS = Object.freeze({ gain: 1, filter: 0 });
export const RANGES = Object.freeze({
  gain: { min: 0, max: 2, step: 0.01 },
  filter: { min: -1, max: 1, step: 0.01 },
  room: { min: 0, max: 2, step: 0.01 },
  delay: { min: 0, max: 2, step: 0.01 },
});
const DEFAULT_GAIN = 0.8; // superdough's gain when a note sets none
const DEAD_ZONE = 0.02; // filter knob this close to centre is off

export const createMix = () => ({ master: { ...MASTER_DEFAULTS }, tracks: {} });

// Named tracks only: `bass: ...` registers as "bass"; anonymous `$:` layers have no
// stable identity from one program to the next, so only the master reaches them.
export const trackName = (id) => (typeof id === 'string' && !id.includes('$') ? id : null);

export function track(mix, name) {
  return (mix.tracks[name] ??= { ...TRACK_DEFAULTS });
}

const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const differs = (t, defaults) => Object.keys(defaults).some((k) => t[k] !== defaults[k]);
export const isNeutral = (t) => !differs({ ...TRACK_DEFAULTS, ...t }, TRACK_DEFAULTS);

const LP_FLOOR = 200; // where the knob's low-pass ends, fully left
const HP_CEIL = 4000; // where its high-pass ends, fully right
const OPEN = 20000; // a track with no low-pass
const FLAT = 20; // a track with no high-pass

// Filter knob -> cutoffs, for a track the code does not filter: -1 is a 200 Hz
// low-pass, +1 a 4 kHz high-pass. The sweep is exponential, so equal knob moves sound
// like equal steps. This is also what the controls display.
export function filterCutoffs(k) {
  if (!(Math.abs(k) > DEAD_ZONE)) return {};
  if (k < 0) return { cutoff: round(sweep(OPEN, LP_FLOOR, -k), 0) };
  return { hcutoff: round(sweep(FLAT, HP_CEIL, k), 0) };
}

// From `from` (x = 0) to `to` (x = 1), in equal ratios.
const sweep = (from, to, x) => from * (to / from) ** x;
const num = (x, fallback) => (x === undefined ? fallback : typeof x === 'number' && Number.isFinite(x) ? x : null);

// Combine a knob with the note's own filters. The sweep starts at the note's cutoff
// and ends where the knob always ends, so it only ever cuts more, and always cuts
// something (unless the code already cuts past the knob's end).
function applyFilter(v, k) {
  if (!(Math.abs(k) > DEAD_ZONE)) return;
  if (k < 0) {
    const base = num(v.cutoff, OPEN);
    if (base !== null && base > LP_FLOOR) v.cutoff = round(sweep(Math.min(base, OPEN), LP_FLOOR, -k), 0);
  } else {
    const base = num(v.hcutoff, FLAT);
    if (base !== null && base < HP_CEIL) v.hcutoff = round(sweep(Math.max(base, FLAT), HP_CEIL, k), 0);
  }
}

// Reverb and delay amounts: t = 1 as written, below it scales down, above it moves
// the amount toward fully wet. undefined: leave the note alone.
function send(amount, t) {
  if (t === undefined || t === 1) return undefined;
  const a = num(amount, 0);
  if (a === null) return undefined;
  if (t < 1) return amount === undefined ? undefined : round(a * t, 4);
  return round(a + (t - 1) * (1 - Math.min(a, 1)), 4);
}

// One note's value through one track's settings. null means: do not play it.
export function applyTrack(value, t) {
  if (t.mute) return null;
  const v = { ...value };
  if (t.gain !== undefined && t.gain !== 1) v.gain = (v.gain ?? DEFAULT_GAIN) * t.gain;
  const room = send(v.room, t.room);
  if (room !== undefined) v.room = room;
  const delay = send(v.delay, t.delay);
  if (delay !== undefined) v.delay = delay;
  if (t.filter) applyFilter(v, t.filter);
  return v;
}

export function applyMaster(value, m) {
  if (m.gain === 1 && !m.filter) return value;
  const v = { ...value };
  if (m.gain !== 1) v.gain = (v.gain ?? DEFAULT_GAIN) * m.gain;
  if (m.filter) applyFilter(v, m.filter);
  return v;
}

const anySolo = (mix) => Object.values(mix.tracks).some((t) => t.solo);

// A note's value through the whole mixer, for the layer registered as `id`.
export function applyMix(mix, id, value) {
  if (!value || typeof value !== 'object') return value;
  const name = trackName(id);
  const t = name ? mix.tracks[name] : undefined;
  if (anySolo(mix) && !t?.solo) return null;
  let v = t ? applyTrack(value, t) : value;
  if (v === null) return null;
  return applyMaster(v, mix.master);
}

// Wrap a layer so the mixer is read every time it is queried, i.e. live.
export function withMix(pattern, id, getMix, Pattern) {
  return new Pattern((state) => {
    const mix = getMix();
    const haps = pattern.query(state);
    if (!anySolo(mix) && !mix.tracks[trackName(id)] && mix.master.gain === 1 && !mix.master.filter) return haps;
    const out = [];
    for (const hap of haps) {
      const v = applyMix(mix, id, hap.value);
      if (v !== null) out.push(v === hap.value ? hap : hap.withValue(() => v));
    }
    return out;
  });
}

// `.djmix({ gain, filter, room, delay, mute })`: mixer settings written into code by
// "bake". Same maths as the live mixer, so baking does not change the sound.
export function installDjmix(Pattern) {
  Pattern.prototype.djmix = function (settings = {}) {
    const t = { ...TRACK_DEFAULTS, ...settings, solo: false };
    return new Pattern((state) =>
      this.query(state).flatMap((hap) => {
        if (!hap.value || typeof hap.value !== 'object') return [hap];
        const v = applyTrack(hap.value, t);
        return v === null ? [] : [hap.withValue(() => v)];
      }),
    );
  };
}

// The settings bake writes into code: everything except solo, which only means
// something next to the other tracks.
export function bakeable(t) {
  const out = {};
  for (const k of ['gain', 'filter', 'room', 'delay']) if (t[k] !== TRACK_DEFAULTS[k]) out[k] = round(t[k]);
  if (t.mute) out.mute = true;
  return out;
}

// `{ gain: 0.5, mute: true }`. Not JSON: Strudel reads double-quoted strings as
// mini-notation, so `{"gain": 0.5}` would not compile.
export const settingsLiteral = (settings) =>
  `{ ${Object.entries(settings).map(([k, v]) => `${k}: ${v}`).join(', ')} }`;

// Append `.djmix({...})` to the `name:` block of a program. Returns null if the
// program has no such track.
export function bakeCode(code, name, settings) {
  const block = splitBlocks(code).find((b) => b.label === name);
  if (!block) return null;
  const lines = block.text.split('\n');
  // keep a trailing `// comment` after the call, not in front of it
  const m = /^(.*?)(\s*\/\/[^"'`]*)$/.exec(lines.at(-1));
  const last = m ? m[1] : lines.at(-1);
  const comment = m ? m[2] : '';
  lines[lines.length - 1] = `${last.replace(/;\s*$/, '')}.djmix(${settingsLiteral(settings)})${comment}`;
  const i = code.indexOf(block.text);
  return code.slice(0, i) + lines.join('\n') + code.slice(i + block.text.length);
}

// Only what differs from neutral, for reports.
export function summarize(mix) {
  const tracks = {};
  for (const [name, t] of Object.entries(mix.tracks)) if (!isNeutral(t)) tracks[name] = { ...t };
  const master = differs(mix.master, MASTER_DEFAULTS) ? { ...mix.master } : null;
  return { master, tracks };
}

function describeSettings(t) {
  const parts = [];
  if (t.gain !== undefined && t.gain !== 1) parts.push(`volume ×${round(t.gain)}`);
  if (t.filter) {
    const { cutoff, hcutoff } = filterCutoffs(t.filter);
    if (cutoff) parts.push(`low-pass ${cutoff} Hz`);
    if (hcutoff) parts.push(`high-pass ${hcutoff} Hz`);
  }
  if (t.room !== undefined && t.room !== 1) parts.push(`reverb ×${round(t.room)}`);
  if (t.delay !== undefined && t.delay !== 1) parts.push(`delay ×${round(t.delay)}`);
  if (t.mute) parts.push('muted');
  if (t.solo) parts.push('solo');
  return parts.join(', ');
}

// Text for `dj state` and the prompt hook. summary: from summarize(). moves: the
// mixer log, oldest first: { cycle, track, param, value } or { cycle, track, baked }.
export function describeMix(summary, moves = []) {
  if (!summary || (!summary.master && !Object.keys(summary.tracks).length && !moves.length)) return '';
  const lines = [];
  if (summary.master) lines.push(`master: ${describeSettings(summary.master)}`);
  for (const [name, t] of Object.entries(summary.tracks)) lines.push(`${name}: ${describeSettings(t)}`);
  if (!lines.length) lines.push('(all neutral)');
  if (moves.length) {
    lines.push('recent moves by the user:');
    for (const mv of moves) {
      const what = mv.baked
        ? `baked ${mv.track} into the code`
        : `${mv.track} ${mv.param} -> ${describeSettings({ [mv.param]: mv.value }) || 'neutral'}`;
      lines.push(`  bar ${Math.floor(mv.cycle)}: ${what}`);
    }
  }
  return lines.join('\n');
}

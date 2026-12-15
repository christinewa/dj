// Player page: runs Strudel, owns the clock and the edit queue.
import { initStrudel, samples, soundMap, silence, Pattern, TimeSpan, Fraction } from '/strudel/index.mjs';
import { createTimeline, resolveTarget } from '/timeline.mjs';
import { lintEdit, analyzeLayers } from '/lint.mjs';
import { buildSet, parseSet } from '/set.mjs';
import { startViz } from '/viz.mjs';
import {
  createMix, track, trackName, withMix, installDjmix, bakeable, bakeCode, settingsLiteral, summarize, TRACK_DEFAULTS,
} from '/mix.mjs';
import { createMixerUI } from '/mixer-ui.mjs';

const SAMPLES = 'github:tidalcycles/dirt-samples';

const DEFAULT_CODE = `setcpm(120/4)
kick: s("bd*4")
clap: s("~ cp ~ cp")
hats: s("hh*8").gain(0.5)`;

const $ = (id) => document.getElementById(id);
const timeline = createTimeline({ Pattern, TimeSpan, Fraction });

let pendingPattern = null; // pattern captured from the eval in flight
let evalError = null;
let capturedLayers = []; // each $: layer of the eval in flight, in source order
let nextId = 1;
let landedId = null;
// Every segment of the take being played, sorted by `from`. Unlike the timeline it
// is never pruned: this is what "save set" writes out.
let history = [];
let take = { name: 'set', startCps: 0.5, dirty: false }; // dirty: edited since it started
let lastSet = null; // { name, set } of the take that ended at the last stop
const logLines = [];
// The mixer (web/mix.mjs): set by hand in this tab, applied to every program as it plays.
const mix = createMix();
let mixLog = []; // the user's recent moves, oldest first, for agents to read

function log(line) {
  logLines.unshift(line);
  logLines.length = Math.min(logLines.length, 30);
  $('log').textContent = logLines.join('\n');
}

// Strudel 1.4.0 closes its own default audio context during setup and never
// resumes one, so we create ours and resume it on the start click.
const audioContext = new AudioContext();

const repl = await initStrudel({
  audioContext,
  prebake: () => samples(SAMPLES),
  // Every evaluated pattern is captured here and never handed to the scheduler
  // directly; the scheduler only ever plays the timeline.
  editPattern: (pattern) => {
    pendingPattern = pattern;
    return timeline.pattern;
  },
  onEvalError: (err) => {
    evalError = err;
  },
});
const scheduler = repl.scheduler;
installDjmix(Pattern); // `.djmix({...})`, what "bake" writes into code

// setcpm() in evaluated code must not touch the clock: it only records the tempo
// the program asks for. tick() applies it when the program's cycle arrives.
let evalCps;
const setCps = scheduler.setCps.bind(scheduler);
scheduler.setCps = (cps) => {
  evalCps = cps;
};

// The repl reassigns Pattern.prototype.p (what `name:` and `$:` compile to) on every
// eval. Wrap each new version: the layer the repl registers goes through the mixer
// (read at play time, so slider moves are live), and the layer as written is
// captured for lint.
{
  let p = Pattern.prototype.p;
  Object.defineProperty(Pattern.prototype, 'p', {
    configurable: true,
    get: () => p,
    set(fn) {
      p = function (id) {
        const mixed = withMix(this, id, () => mix, Pattern);
        const out = fn.call(mixed, id);
        if (out === mixed) capturedLayers.push({ id, pattern: this }); // muted layers return silence
        return out;
      };
    },
  });
}
window.dj = { repl, timeline, audioContext }; // for poking at from the console

// Paused: the clock is held at pausedAt (the cycle playback resumes from) and the
// take and the queue are kept. Stopped: the take is over and the clock is back at 0.
let pausedAt = null;
const active = () => scheduler.started || pausedAt !== null; // a take is in progress
const now = () => pausedAt ?? scheduler.now();
const horizon = () => (scheduler.started ? scheduler.lastEnd : pausedAt ?? 0);

// Compile code into a pattern without changing what is playing.
async function compile(code) {
  pendingPattern = null;
  evalError = null;
  capturedLayers = [];
  evalCps = undefined;
  await repl.evaluate(code, false);
  if (evalError) throw evalError;
  if (!pendingPattern) throw new Error('code did not produce a pattern');
  // cps: the absolute tempo the program sets, or undefined if it sets none
  return { pattern: pendingPattern, layers: capturedLayers, cps: evalCps };
}

// The tempo in force: the latest one set by a segment the scheduler has reached.
function applyTempo() {
  const h = horizon() + 1e-6;
  let cps;
  for (const s of timeline.segments()) if (s.from <= h && s.cps !== undefined) cps = s.cps;
  if (cps !== undefined) setCps(cps);
}

function record(seg) {
  history = history.filter((s) => s.from !== seg.from);
  history.push(seg);
  history.sort((a, b) => a.from - b.from);
}

// Evals must not overlap: they share pendingPattern.
let chain = Promise.resolve();
const serial = (fn) => {
  const p = chain.then(fn);
  chain = p.catch(() => {});
  return p;
};

function queueEdit({ code, spec, mark, note }) {
  return serial(async () => {
    const { pattern, layers, cps } = await compile(code);
    let target = resolveTarget(spec, { now: now(), horizon: horizon(), mark });
    // Deterministic checks (web/lint.mjs) against what plays just before it lands.
    const base = timeline.activeAt(target.from - 1e-9);
    const lint = await lintEdit({
      code,
      layers,
      program: pattern,
      from: target.from,
      base: base && { code: base.code, contents: base.contents },
      sounds: new Set(Object.keys(soundMap.get())),
      phrase: spec.quantize > 0 ? spec.quantize : 4,
      mixed: Object.keys(summarize(mix).tracks),
    });
    if (lint.errors.length) throw new Error(lint.errors.join('\n'));
    // lint yields to the audio scheduler; if the target passed meanwhile, resolve again
    if (target.from <= horizon()) target = resolveTarget(spec, { now: now(), horizon: horizon(), mark });
    const seg = timeline.add({ id: nextId++, from: target.from, code, note, pattern, layers, cps, contents: lint.contents });
    record(seg);
    take.dirty = true;
    applyTempo();
    log(`queued #${seg.id} for cycle ${fmt(seg.from)}${target.slipped ? ` (wanted ${target.wanted}, slipped)` : ''}`);
    report();
    for (const w of lint.warnings) log(`warning #${seg.id}: ${w}`);
    return {
      id: seg.id, from: seg.from, slipped: target.slipped, wanted: target.wanted, now: now(),
      warnings: lint.warnings, changes: lint.changes,
    };
  });
}

function cancel(id) {
  const ids = id === 'all' ? queued().map((s) => s.id) : [Number(id)];
  const removed = ids.filter((i) => {
    const seg = timeline.segments().find((s) => s.id === i);
    if (!seg || seg.from <= horizon()) return false; // unknown, or already being scheduled
    timeline.remove(i);
    history = history.filter((s) => s !== seg);
    take.dirty = true;
    log(`cancelled #${i}`);
    return true;
  });
  report();
  return { removed };
}

const fmt = (c) => (c === -Infinity ? 'start' : Number.isInteger(c) ? String(c) : c.toFixed(2));
const live = () => timeline.activeAt(now());
const queued = () => timeline.segments().filter((s) => s.from > now());

function snapshot() {
  const l = live();
  const strip = (s) => ({ id: s.id, from: s.from === -Infinity ? null : s.from, note: s.note, code: s.code });
  return {
    started: scheduler.started,
    cycle: now(),
    cps: scheduler.cps,
    t: Date.now(),
    live: l ? strip(l) : null,
    queue: queued().map(strip),
    mix: summarize(mix),
    mixLog,
  };
}

function report() {
  fetch('/report', { method: 'POST', body: JSON.stringify(snapshot()) }).catch(() => {});
}

function render() {
  const c = now();
  const bar = Math.floor(c);
  document.body.classList.toggle('stopped', !scheduler.started);
  $('status').textContent =
    `${scheduler.started ? 'playing' : pausedAt !== null ? 'paused' : 'stopped'} | bar ${bar} | cycle ${c.toFixed(2)} | ` +
    `${(scheduler.cps * 60).toFixed(1)} cycles/min`;
}

// The projection view (web/viz.mjs) reads the player through this, every frame.
// It is on window.dj so the view can be driven by hand from the console.
const vizSource = {
  now,
  started: () => scheduler.started,
  live: () => timeline.activeAt(vizSource.now()),
  queued: () => timeline.segments().filter((s) => s.from > vizSource.now()),
};
window.dj.vizSource = vizSource;
startViz({ source: vizSource, canvas: $('dial'), codeEl: $('code'), runway: $('runway'), nextEl: $('next'), afterEl: $('after'), onRows: (rows) => mixerUI.attach(rows) });

function tick() {
  applyTempo();
  const l = live();
  if (l?.end && scheduler.started) {
    log('set finished');
    stopPlayback();
  } else if (l && l.id !== landedId) {
    if (landedId !== null) log(`landed #${l.id} at cycle ${fmt(l.from)}`);
    landedId = l.id;
    timeline.prune(now()); // the scheduler only ever queries ahead of now()
    report();
  }
  render();
  renderMixer();
}

// --- mixer ------------------------------------------------------------------
// The controls live in the code view (web/mixer-ui.mjs): marks at the right edge of
// each track's row, sliders that open under it, and a Cmd-K palette.

// A run of moves on one control is one entry: the log shows where it ended up.
function logMove(move) {
  const last = mixLog.at(-1);
  const same = last && !move.baked && !last.baked && last.track === move.track && last.param === move.param;
  mixLog = [...(same ? mixLog.slice(0, -1) : mixLog), { cycle: now(), ...move }].slice(-10);
  report();
}

// Every named track in what is playing or queued, plus any track still holding settings.
function trackNames() {
  const names = new Set();
  for (const seg of timeline.segments()) {
    for (const l of seg.layers ?? []) {
      const n = trackName(l.id);
      if (n) names.add(n);
    }
  }
  for (const n of Object.keys(summarize(mix).tracks)) names.add(n);
  return [...names];
}

const mixerUI = createMixerUI({
  mix,
  footEl: $('mixfoot'),
  paletteEl: $('palette'),
  names: trackNames,
  onMove: logMove,
  bake: (name) => bake(name),
  log,
});
const renderMixer = (force = false) => mixerUI.refresh(force);

// Write a track's mixer settings into the code of the program playing now and of
// every queued program that has the track, then set its sliders back to neutral.
// The sound does not change: the code and the sliders swap on the same cycle.
function bake(name) {
  return serial(async () => {
    const settings = bakeable(mix.tracks[name] ?? {});
    if (!Object.keys(settings).length) throw new Error(`${name}: nothing to bake, its sliders are neutral`);
    const h0 = horizon();
    const liveAt = (h) => timeline.activeAt(h);
    const targets = timeline.segments().filter((seg) => !seg.end && (seg.from > h0 || seg === liveAt(h0)));
    const baked = new Map();
    for (const seg of targets) {
      const code = bakeCode(seg.code, name, settings);
      if (code) baked.set(seg, { code, ...(await compile(code)) });
    }
    if (!baked.size) throw new Error(`no program playing or queued has a track named "${name}"`);
    // nothing awaits from here: code and sliders change together
    const h = horizon();
    let n = 0;
    for (const [seg, b] of baked) {
      const fields = { code: b.code, pattern: b.pattern, layers: b.layers, cps: b.cps ?? seg.cps, contents: seg.contents };
      if (seg.from > h) {
        record(timeline.add({ ...seg, ...fields }));
        n++;
      } else if (seg === liveAt(h)) {
        // the live program is replaced from the scheduler's horizon, like `queue --now`
        record(timeline.add({ id: nextId++, from: h, note: `baked ${name}`, ...fields }));
        n++;
      }
    }
    Object.assign(mix.tracks[name], { ...TRACK_DEFAULTS, solo: mix.tracks[name].solo });
    take.dirty = true;
    logMove({ track: name, baked: true });
    renderMixer(true);
    log(`baked ${name} into ${n} program${n === 1 ? '' : 's'}: .djmix(${settingsLiteral(settings)})`);
    report();
    return { programs: n, settings };
  });
}

// --- takes and sets -------------------------------------------------------
// A take runs from start to stop (stop resets the clock to cycle 0). A set is a
// saved take: see web/set.mjs.

function currentSet(end = now()) {
  return buildSet(history, end, {
    startCps: take.startCps,
    strudel: strudelVersion,
    samples: SAMPLES,
    savedAt: new Date().toISOString(),
  });
}

// What "save" writes: the take in progress, or the one the last stop ended.
function saveable() {
  if (active() && now() > 0) return { name: take.name, set: currentSet() };
  if (lastSet) return lastSet;
  throw new Error('nothing to save: nothing has played yet');
}

// The server keeps a copy on disk of any take that has been edited.
function autosave(end = now()) {
  if (!scheduler.started || !take.dirty || end <= 0) return;
  fetch('/autosave', { method: 'POST', body: JSON.stringify({ name: take.name, set: currentSet(end) }) }).catch(() => {});
}

function start() {
  if (pausedAt !== null) {
    pausedAt = null; // the scheduler kept its place (lastEnd) and carries on from there
  } else if (!scheduler.started) {
    const stamp = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString();
    take = { name: `set-${stamp.slice(0, 19).replace(/[T:]/g, '-')}`, startCps: scheduler.cps, dirty: take.dirty };
  }
  repl.start();
}

// Hold the music where it is. Strudel's own pause keeps the clock's phase, so on
// resume it would skip ahead by however long the pause lasted; stopping only the
// inner clock keeps the cycle (lastEnd) and restarts cleanly from it.
function pause() {
  if (!scheduler.started) return;
  autosave();
  const at = scheduler.lastEnd;
  scheduler.clock.stop();
  scheduler.setStarted(false);
  pausedAt = at;
  report();
}

function stopPlayback() {
  // a replayed set ends at its end marker, not at the tick that noticed it
  const end = Math.min(now(), history.find((s) => s.end)?.from ?? Infinity);
  const wasActive = active();
  pausedAt = null;
  if (wasActive && end > 0) {
    lastSet = { name: take.name, set: currentSet(end) };
    autosave(end);
  }
  // the last program that played stays as the base; everything queued is dropped
  const keep = history.filter((s) => !s.end && s.from <= end).at(-1);
  history = [...timeline.load([keep])];
  landedId = keep.id;
  take.dirty = false;
  repl.stop();
  report();
}

// Replace what is playing with a saved set and play it from cycle 0. Every
// segment is compiled first, so a set that does not compile changes nothing.
function loadSet(raw) {
  return serial(async () => {
    const { segments, endCycle } = parseSet(raw);
    const segs = [];
    for (const [i, s] of segments.entries()) {
      let c;
      try {
        c = await compile(s.code);
      } catch (err) {
        throw new Error(`segment ${i + 1} (cycle ${s.from}): ${err?.message || err}`);
      }
      const contents = (await analyzeLayers(c.layers)).map((a) => a.content ?? null);
      segs.push({ id: nextId++, from: s.from, code: s.code, note: s.note, pattern: c.pattern, layers: c.layers, cps: s.cps ?? c.cps, contents });
    }
    // a silent last segment marks where the set ends; tick() stops there
    segs.push({ id: nextId++, from: endCycle, code: '', note: 'end of set', pattern: silence, contents: [], end: true });
    if (active()) stopPlayback();
    history = [...timeline.load(segs)];
    landedId = segs[0].id;
    take.dirty = false;
    applyTempo();
    if (raw.strudel && strudelVersion && raw.strudel !== strudelVersion) {
      log(`warning: set was saved with Strudel ${raw.strudel}, this is ${strudelVersion}`);
    }
    // without a click in this tab the browser will not let audio start
    const started = audioContext.state === 'running';
    if (started) start();
    log(`loaded set: ${segments.length} segments, ends at cycle ${fmt(endCycle)}${started ? '' : '; press play'}`);
    report();
    return { segments: segments.length, endCycle, started };
  });
}

// Start a new set from scratch: the take in progress is stopped (and autosaved if
// edited), the queue is dropped and the program is replaced. Nothing of the old set
// survives a reload, because the server only knows what this tab reports.
const BLANK_CODE = `setcpm(120/4)
$: silence`;
function reset(code = BLANK_CODE) {
  return serial(async () => {
    const { pattern, layers, cps } = await compile(code); // a program that does not compile changes nothing
    const contents = (await analyzeLayers(layers)).map((a) => a.content ?? null);
    if (active()) stopPlayback();
    Object.assign(mix, createMix()); // a fresh set starts with a neutral mixer
    mixLog = [];
    const seg = { id: nextId++, from: -Infinity, code, pattern, layers, cps: cps ?? 0.5, contents };
    history = [...timeline.load([seg])];
    landedId = seg.id;
    take.dirty = false;
    applyTempo();
    log('reset: fresh set, press play');
    report();
    return { id: seg.id };
  });
}

// the play / pause button in the hub of the dial
$('toggle').onclick = async () => {
  if (scheduler.started) return pause();
  await audioContext.resume();
  start();
};
// stop ends the take: the queue is dropped and the clock goes back to cycle 0
$('stop').onclick = () => {
  stopPlayback();
  log('stopped; queue cleared');
};
$('reset').onclick = () => reset().catch((err) => log(`reset failed: ${err?.message || err}`));
$('save').onclick = () => {
  try {
    const { name, set } = saveable();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(set, null, 2)], { type: 'application/json' }));
    a.download = `${name}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    log(`saved ${name}.json (${set.segments.length} segments)`);
  } catch (err) {
    log(`save failed: ${err.message}`);
  }
};
$('load').onchange = async (ev) => {
  const file = ev.target.files[0];
  ev.target.value = ''; // so picking the same file again fires
  if (!file) return;
  try {
    // choosing a file counts as the click audio needs; do not wait forever if it does not
    await Promise.race([audioContext.resume(), new Promise((r) => setTimeout(r, 500))]);
    await loadSet(JSON.parse(await file.text()));
  } catch (err) {
    log(`load rejected: ${err?.message || err}`);
  }
};

// Start from whatever the server last saw playing, so a reload keeps the song.
const saved = await fetch('/state').then((r) => r.json()).catch(() => null);
const strudelVersion = saved?.strudel;
const initial = saved?.live?.code || DEFAULT_CODE;
// and the mixer as the server last saw it
if (saved?.mix?.master) Object.assign(mix.master, saved.mix.master);
for (const [name, t] of Object.entries(saved?.mix?.tracks ?? {})) Object.assign(track(mix, name), t);
mixLog = saved?.mixLog ?? [];
await serial(async () => {
  const { pattern, layers, cps } = await compile(initial);
  const contents = (await analyzeLayers(layers)).map((a) => a.content ?? null);
  record(timeline.add({ id: nextId++, from: -Infinity, code: initial, pattern, layers, cps, contents }));
  applyTempo();
  // hand the timeline to the scheduler (compile already did via editPattern)
});

// Commands from the server (which come from the dj CLI).
const events = new EventSource('/events');
events.onmessage = async (ev) => {
  const msg = JSON.parse(ev.data);
  let result;
  try {
    if (msg.type === 'queue') result = { ok: true, ...(await queueEdit(msg)) };
    else if (msg.type === 'cancel') result = { ok: true, ...cancel(msg.id) };
    else if (msg.type === 'save') result = { ok: true, ...saveable() };
    else if (msg.type === 'load') result = { ok: true, ...(await loadSet(msg.set)) };
    else if (msg.type === 'reset') result = { ok: true, ...(await reset(msg.code || undefined)) };
    else if (msg.type === 'bake') result = { ok: true, ...(await bake(msg.track)) };
    else result = { ok: false, error: `unknown command ${msg.type}` };
  } catch (err) {
    result = { ok: false, error: String(err?.message || err) };
    log(`rejected: ${result.error}`);
  }
  fetch('/result', { method: 'POST', body: JSON.stringify({ reqId: msg.reqId, ...result }) });
};

renderMixer(true);
setInterval(tick, 50);
setInterval(report, 500);
setInterval(() => autosave(), 5000);
report();
render();

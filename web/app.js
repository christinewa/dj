// Player page: runs Strudel, owns the clock and the edit queue.
import { initStrudel, samples, soundMap, Pattern, TimeSpan, Fraction } from '/strudel/index.mjs';
import { createTimeline, resolveTarget } from '/timeline.mjs';
import { lintEdit, analyzeLayers } from '/lint.mjs';

const DEFAULT_CODE = `setcpm(120/4)
$: s("bd*4")
$: s("~ cp ~ cp")
$: s("hh*8").gain(0.5)`;

const $ = (id) => document.getElementById(id);
const timeline = createTimeline({ Pattern, TimeSpan, Fraction });

let pendingPattern = null; // pattern captured from the eval in flight
let evalError = null;
let capturedLayers = []; // each $: layer of the eval in flight, in source order
let nextId = 1;
let landedId = null;
const pendingCps = []; // tempo changes waiting for their cycle: { from, cps }
const logLines = [];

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
  prebake: () => samples('github:tidalcycles/dirt-samples'),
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

// The repl reassigns Pattern.prototype.p (what `$:` compiles to) on every eval.
// Wrap each new version so the eval's layers are captured one by one for lint.
{
  let p = Pattern.prototype.p;
  Object.defineProperty(Pattern.prototype, 'p', {
    configurable: true,
    get: () => p,
    set(fn) {
      p = function (id) {
        const out = fn.call(this, id);
        if (out === this) capturedLayers.push({ id, pattern: this }); // muted layers return silence
        return out;
      };
    },
  });
}
window.dj = { repl, timeline }; // for poking at from the console

const now = () => scheduler.now();
const horizon = () => (scheduler.started ? scheduler.lastEnd : 0);

// Compile code into a pattern without changing what is playing.
async function compile(code) {
  pendingPattern = null;
  evalError = null;
  capturedLayers = [];
  const cpsBefore = scheduler.cps;
  await repl.evaluate(code, false);
  const cps = scheduler.cps;
  if (cps !== cpsBefore) scheduler.setCps(cpsBefore); // tempo changes wait for their cycle too
  if (evalError) throw evalError;
  if (!pendingPattern) throw new Error('code did not produce a pattern');
  return { pattern: pendingPattern, layers: capturedLayers, cps: cps !== cpsBefore ? cps : undefined };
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
    });
    if (lint.errors.length) throw new Error(lint.errors.join('\n'));
    // lint yields to the audio scheduler; if the target passed meanwhile, resolve again
    if (target.from <= horizon()) target = resolveTarget(spec, { now: now(), horizon: horizon(), mark });
    const seg = timeline.add({ id: nextId++, from: target.from, code, note, pattern, cps, contents: lint.contents });
    if (cps !== undefined) {
      if (seg.from <= horizon()) scheduler.setCps(cps);
      else pendingCps.push({ from: seg.from, cps });
    }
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
    const i2 = pendingCps.findIndex((c) => c.from === seg.from);
    if (i2 >= 0) pendingCps.splice(i2, 1);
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
  };
}

function report() {
  fetch('/report', { method: 'POST', body: JSON.stringify(snapshot()) }).catch(() => {});
}

function render() {
  const l = live();
  const c = now();
  const bar = Math.floor(c);
  $('status').textContent =
    `${scheduler.started ? 'playing' : 'stopped'} | bar ${bar} | cycle ${c.toFixed(2)} | ` +
    `${(scheduler.cps * 60).toFixed(1)} cycles/min`;
  $('live').textContent = l ? l.code : '';
  $('queue').textContent =
    queued()
      .map((s) => `#${s.id} at cycle ${fmt(s.from)} (in ${(s.from - c).toFixed(1)})${s.note ? ' — ' + s.note : ''}\n${s.code}`)
      .join('\n\n') || '(empty)';
}

function tick() {
  // tempo changes: apply once the scheduler's query window reaches their cycle
  for (let i = pendingCps.length - 1; i >= 0; i--) {
    if (scheduler.lastEnd >= pendingCps[i].from - 1e-6) {
      scheduler.setCps(pendingCps[i].cps);
      pendingCps.splice(i, 1);
    }
  }
  const l = live();
  if (l && l.id !== landedId) {
    if (landedId !== null) log(`landed #${l.id} at cycle ${fmt(l.from)}`);
    landedId = l.id;
    timeline.prune(now()); // the scheduler only ever queries ahead of now()
    report();
  }
  render();
}

$('start').onclick = async () => {
  await audioContext.resume();
  repl.start();
};
$('stop').onclick = () => {
  timeline.collapse(now());
  pendingCps.length = 0;
  repl.stop();
  log('stopped; queue cleared');
  report();
};

// Start from whatever the server last saw playing, so a reload keeps the song.
const saved = await fetch('/state').then((r) => r.json()).catch(() => null);
const initial = saved?.live?.code || DEFAULT_CODE;
await serial(async () => {
  const { pattern, layers, cps } = await compile(initial);
  const contents = (await analyzeLayers(layers)).map((a) => a.content ?? null);
  timeline.add({ id: nextId++, from: -Infinity, code: initial, pattern, contents });
  if (cps !== undefined) scheduler.setCps(cps);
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
    else result = { ok: false, error: `unknown command ${msg.type}` };
  } catch (err) {
    result = { ok: false, error: String(err?.message || err) };
    log(`rejected: ${result.error}`);
  }
  fetch('/result', { method: 'POST', body: JSON.stringify({ reqId: msg.reqId, ...result }) });
};

setInterval(tick, 50);
setInterval(report, 500);
report();
render();

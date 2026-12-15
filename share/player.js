// The static player: plays saved dj sets (web/set.mjs) with no server and no agent.
// Same Strudel, same timeline and same view as the live player (web/app.js), minus
// the queue commands. The mixer is here too: it starts where the set's author left
// it (`mix` in the set file) and every listener can move it. Built into share/dist by bin/share.mjs.
import { initStrudel, initAudioOnFirstClick, samples, soundMap, silence, Pattern, TimeSpan, Fraction } from './strudel/index.mjs';
import { createTimeline } from './timeline.mjs';
import { analyzeLayers } from './lint.mjs';
import { parseSet } from './set.mjs';
import { startViz } from './viz.mjs';
import { createMix, track, trackName, withMix, installDjmix } from './mix.mjs';
import { createMixerUI } from './mixer-ui.mjs';

const SAMPLES = 'github:tidalcycles/dirt-samples';
const $ = (id) => document.getElementById(id);
const timeline = createTimeline({ Pattern, TimeSpan, Fraction });

let pendingPattern = null;
let evalError = null;
let capturedLayers = [];
let evalCps;
let loaded = null; // { title, segments, endCycle, loop } of the set on the timeline
const mix = createMix(); // the sliders: set from the set file, then the listener's
let note = ''; // what the status line says instead of the clock (loading, errors)

// Created here and resumed on the play click: see the note in web/app.js.
const audioContext = new AudioContext();
const repl = await initStrudel({
  audioContext,
  prebake: () => samples(SAMPLES),
  editPattern: (pattern) => {
    pendingPattern = pattern;
    return timeline.pattern;
  },
  onEvalError: (err) => {
    evalError = err;
  },
});
const scheduler = repl.scheduler;
installDjmix(Pattern); // `.djmix({...})`: mixer settings written into a set's code

// setcpm() in a program only records the tempo; tick() applies it on the program's cycle
const setCps = scheduler.setCps.bind(scheduler);
scheduler.setCps = (cps) => {
  evalCps = cps;
};

// each `name:` layer plays through the mixer (read at play time, so sliders are
// live) and is captured as written, for the rings and the code lights
{
  let p = Pattern.prototype.p;
  Object.defineProperty(Pattern.prototype, 'p', {
    configurable: true,
    get: () => p,
    set(fn) {
      p = function (id) {
        const mixed = withMix(this, id, () => mix, Pattern);
        const out = fn.call(mixed, id);
        if (out === mixed) capturedLayers.push({ id, pattern: this });
        return out;
      };
    },
  });
}

let pausedAt = null;
const now = () => pausedAt ?? scheduler.now();
const horizon = () => (scheduler.started ? scheduler.lastEnd : pausedAt ?? 0);

async function compile(code) {
  pendingPattern = null;
  evalError = null;
  capturedLayers = [];
  evalCps = undefined;
  await repl.evaluate(code, false);
  if (evalError) throw evalError;
  if (!pendingPattern) throw new Error('code did not produce a pattern');
  return { pattern: pendingPattern, layers: capturedLayers, cps: evalCps };
}

function applyTempo() {
  const h = horizon() + 1e-6;
  let cps;
  for (const s of timeline.segments()) if (s.from <= h && s.cps !== undefined) cps = s.cps;
  if (cps !== undefined) setCps(cps);
}

// Samples load when first played, so the first hits of a set would be silent.
// Fetch the ones its opening bars use ahead of time; the browser cache does the rest.
function warmSamples(segs) {
  try {
    const sounds = soundMap.get();
    const urls = new Set();
    for (const seg of segs.slice(0, 4)) {
      const from = Math.max(seg.from, 0);
      for (const hap of seg.pattern.queryArc(from, from + 8)) {
        const { s, n = 0 } = hap.value ?? {};
        const bank = sounds[typeof s === 'string' ? s.toLowerCase() : '']?.data;
        const list = Array.isArray(bank?.samples) ? bank.samples : null;
        if (!list?.length) continue;
        const file = list[Math.floor(n) % list.length];
        urls.add(/^https?:/.test(file) ? file : (bank.baseUrl ?? '') + file);
      }
    }
    for (const url of urls) fetch(url).catch(() => {});
  } catch {
    // only a head start: playing still loads whatever is missing
  }
}

function stop() {
  pausedAt = null;
  repl.stop(); // back to cycle 0; the timeline keeps every segment, so play starts over
}

function start() {
  pausedAt = null;
  repl.start();
}

// same as the live player: hold the cycle, do not skip ahead on resume
function pause() {
  const at = scheduler.lastEnd;
  scheduler.clock.stop();
  scheduler.setStarted(false);
  pausedAt = at;
}

let chain = Promise.resolve();
const serial = (fn) => {
  const p = chain.then(fn);
  chain = p.catch(() => {});
  return p;
};

// Put a set on the timeline. Every program is compiled first, so a broken set
// changes nothing. Carries on playing if something was.
function loadSet(raw, title) {
  return serial(async () => {
    const { segments, endCycle } = parseSet(raw);
    const segs = [];
    for (const [i, s] of segments.entries()) {
      if (segments.length > 8) note = `loading ${title}… ${i + 1}/${segments.length}`;
      const c = await compile(s.code);
      const contents = (await analyzeLayers(c.layers)).map((a) => a.content ?? null);
      segs.push({ id: i + 1, from: s.from, code: s.code, note: s.note, pattern: c.pattern, layers: c.layers, cps: s.cps ?? c.cps, contents });
    }
    // a set that is not a loop ends on a silent marker; tick() stops there
    if (!raw.loop) segs.push({ id: segs.length + 1, from: endCycle, code: '', pattern: silence, contents: [], end: true });
    const wasPlaying = scheduler.started;
    stop();
    timeline.load(segs);
    loaded = { title, segments: segments.length, endCycle, loop: !!raw.loop };
    // the mixer as the set was shared, replacing whatever the last set left
    Object.assign(mix, createMix());
    if (raw.mix?.master) Object.assign(mix.master, raw.mix.master);
    for (const [name, t] of Object.entries(raw.mix?.tracks ?? {})) Object.assign(track(mix, name), t);
    mixerUI.refresh(true);
    applyTempo();
    warmSamples(segs);
    note = '';
    $('title').textContent = title;
    document.title = `${title} · dj`;
    $('queue').hidden = segments.length < 2;
    if (wasPlaying) start();
  });
}

function tick() {
  applyTempo();
  if (timeline.activeAt(now())?.end && scheduler.started) stop();
  document.body.classList.toggle('stopped', !scheduler.started);
  mixerUI.refresh();
  const bpm = Math.round(scheduler.cps * 240);
  const bar = Math.floor(now()) + 1;
  $('status').textContent =
    note || (!loaded ? '' : `${bpm} bpm · bar ${bar}${loaded.loop ? '' : ` of ${Math.ceil(loaded.endCycle)}`}`);
}

function trackNames() {
  const names = new Set(Object.keys(mix.tracks));
  for (const seg of timeline.segments()) for (const l of seg.layers ?? []) if (trackName(l.id)) names.add(trackName(l.id));
  return [...names];
}
// no bake here: there is no code to keep, the sliders are the whole point
const mixerUI = createMixerUI({ mix, footEl: $('mixfoot'), paletteEl: $('palette'), names: trackNames, onMove: () => {}, log: () => {} });

startViz({
  source: {
    now,
    started: () => scheduler.started,
    live: () => (loaded ? timeline.activeAt(now()) : null),
    queued: () => timeline.segments().filter((s) => s.from > now() && !s.end),
  },
  canvas: $('dial'),
  codeEl: $('code'),
  runway: $('runway'),
  nextEl: $('next'),
  afterEl: $('after'),
  onRows: (rows) => mixerUI.attach(rows),
});

$('toggle').onclick = async () => {
  if (!loaded) return;
  if (scheduler.started) return pause();
  await audioContext.resume();
  // Strudel loads its effect worklets (distortion and others) on the first mousedown.
  // A key press or a tap may not send one, so send it and wait until they are in.
  document.dispatchEvent(new MouseEvent('mousedown'));
  await initAudioOnFirstClick();
  if (!scheduler.started) start();
};
document.addEventListener('keydown', (ev) => {
  if (ev.code !== 'Space' || ev.target.closest('input, button, a')) return;
  ev.preventDefault();
  $('toggle').click();
});

// --- which set ------------------------------------------------------------------
// sets/index.json lists the sets published with the page; #name in the link picks one.
// Anyone can also open a set file of their own: it plays here and goes nowhere.

const index = await fetch('./sets/index.json').then((r) => (r.ok ? r.json() : [])).catch(() => []);

function renderList(current) {
  $('sets').replaceChildren(
    ...(index.length > 1 ? index : []).map((e) => {
      const a = document.createElement('a');
      a.href = `#${e.name}`;
      a.textContent = e.title;
      if (e.name === current) a.className = 'cur';
      return a;
    }),
  );
}

async function openNamed() {
  const want = decodeURIComponent(location.hash.slice(1));
  const entry = index.find((e) => e.name === want) ?? index[0];
  renderList(entry?.name);
  if (!entry) {
    note = 'no set here yet: open a set file';
    return;
  }
  try {
    note = `loading ${entry.title}…`;
    const raw = await fetch(`./sets/${entry.name}.json`).then((r) => r.json());
    await loadSet(raw, raw.title ?? entry.title);
  } catch (err) {
    note = `could not load ${entry.title}: ${err?.message || err}`;
  }
}

async function openFile(file) {
  if (!file) return;
  try {
    const raw = JSON.parse(await file.text());
    await loadSet(raw, raw.title ?? file.name.replace(/\.json$/, ''));
    renderList(null);
  } catch (err) {
    note = `could not open ${file.name}: ${err?.message || err}`;
  }
}

$('file').onchange = (ev) => {
  openFile(ev.target.files[0]);
  ev.target.value = '';
};
window.addEventListener('dragover', (ev) => ev.preventDefault());
window.addEventListener('drop', (ev) => {
  ev.preventDefault();
  openFile(ev.dataTransfer.files[0]);
});
window.addEventListener('hashchange', openNamed);

window.dj = { repl, timeline, audioContext };
setInterval(tick, 50);
await openNamed();

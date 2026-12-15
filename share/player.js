// The static player: plays saved dj sets (web/set.mjs) with no server and no agent.
// The page is the live player's own (web/index.html, without its bottom bar: see
// bin/share.mjs), with the same Strudel, timeline, view and mixer as web/app.js. Only
// the queue commands are missing. The mixer starts where the set's author left it
// (`mix` in the set file) and every listener can move it.
import { initStrudel, initAudioOnFirstClick, samples, soundMap, silence, Pattern, TimeSpan, Fraction } from './strudel/index.mjs';
import { createTimeline } from './timeline.mjs';
import { analyzeLayers } from './lint.mjs';
import { parseSet } from './set.mjs';
import { startViz } from './viz.mjs';
import { createMix, track, trackName, withMix, installDjmix, bakeable, bakeCode, TRACK_DEFAULTS } from './mix.mjs';
import { createMixerUI } from './mixer-ui.mjs';

const SAMPLES = 'github:tidalcycles/dirt-samples';
// A take from the live player asks its own server for samples (web/samples), which
// nobody else can reach. samples.json says where the same files live in public
// (name -> URL); a name it does not list is looked for in samples/ beside the page.
const LOCAL_SAMPLE = /https?:\/\/(?:localhost|127\.0\.0\.1):\d+\/samples\/([\w.-]+)/g;
const publicSamples = await fetch('./samples.json').then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
const $ = (id) => document.getElementById(id);
const timeline = createTimeline({ Pattern, TimeSpan, Fraction });

let pendingPattern = null;
let evalError = null;
let capturedLayers = [];
let evalCps;
let loaded = null; // { title, segments, endCycle, loop } of the set on the timeline
const mix = createMix(); // the sliders: set from the set file, then the listener's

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
      s.code = s.code.replace(LOCAL_SAMPLE, (_, file) => publicSamples[file] ?? `samples/${file}`);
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
    document.title = `${title} · dj`;
    if (wasPlaying) start();
  });
}

function tick() {
  applyTempo();
  if (timeline.activeAt(now())?.end && scheduler.started) stop();
  document.body.classList.toggle('stopped', !scheduler.started);
  mixerUI.refresh();
}

function trackNames() {
  const names = new Set(Object.keys(mix.tracks));
  for (const seg of timeline.segments()) for (const l of seg.layers ?? []) if (trackName(l.id)) names.add(trackName(l.id));
  return [...names];
}
// Bake, as in the live player: a track's sliders are written into the code of what
// is playing and of everything still to come, and go back to neutral. The programs
// are swapped in place, so the set still plays the same from the top.
function bake(name) {
  return serial(async () => {
    const settings = bakeable(mix.tracks[name] ?? {});
    if (!Object.keys(settings).length) throw new Error(`${name}: nothing to bake, its sliders are neutral`);
    const live = timeline.activeAt(horizon());
    const baked = [];
    for (const seg of timeline.segments()) {
      if (seg.end || (seg !== live && seg.from <= horizon())) continue;
      const code = bakeCode(seg.code, name, settings);
      if (code) baked.push([seg, code, await compile(code)]);
    }
    if (!baked.length) throw new Error(`no program playing or still to come has a track named "${name}"`);
    // nothing awaits from here: code and sliders change together
    for (const [seg, code, c] of baked) timeline.add({ ...seg, code, pattern: c.pattern, layers: c.layers, cps: c.cps ?? seg.cps });
    Object.assign(mix.tracks[name], { ...TRACK_DEFAULTS, solo: mix.tracks[name].solo });
    mixerUI.refresh(true);
  });
}
const mixerUI = createMixerUI({ mix, footEl: $('mixfoot'), paletteEl: $('palette'), names: trackNames, onMove: () => {}, bake, log: (line) => console.log(line) });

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
// "load set" (or a file dropped on the page) plays a set file of the listener's own:
// it stays in their browser.

const index = await fetch('./sets/index.json').then((r) => (r.ok ? r.json() : [])).catch(() => []);

async function openNamed() {
  const want = decodeURIComponent(location.hash.slice(1));
  const entry = index.find((e) => e.name === want) ?? index[0];
  if (!entry) return;
  try {
    say('loading…');
    const raw = await fetch(`./sets/${entry.name}.json`).then((r) => r.json());
    await loadSet(raw, raw.title ?? entry.title);
    say('load set');
  } catch (err) {
    say(`could not load ${entry.title}: ${err?.message || err}`, true);
  }
}

// what the "load set" control reads: its name, or why the last file was refused
function say(text, failed = false) {
  $('open').classList.toggle('failed', failed);
  $('open').firstElementChild.textContent = text;
}

async function openFile(file) {
  if (!file) return;
  try {
    say('loading…');
    const raw = JSON.parse(await file.text());
    await loadSet(raw, raw.title ?? file.name.replace(/\.json$/, ''));
    say('load set');
  } catch (err) {
    say(`could not load ${file.name}: ${err?.message || err}`, true);
  }
}

$('file').onchange = (ev) => {
  openFile(ev.target.files[0]);
  ev.target.value = ''; // so picking the same file again fires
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

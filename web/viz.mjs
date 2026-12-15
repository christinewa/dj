// The projection view. Everything drawn comes from Strudel or from the player:
//   rings  - one per layer, in source order; dots are the layer's events (queryArc);
//            one turn is the layer's loop (findPeriod in lint.mjs)
//   code   - the live program verbatim; a word lights while an event that came from
//            it sounds (Strudel puts source positions on every event)
//   runway - the next bars as a strip; each queued edit slides toward the line at
//            the left edge and lands when it reaches it (its cycle, id and note)
// Nothing here names or classifies a layer.
import { analyzeLayers, splitBlocks } from './lint.mjs';
import { trackName } from './mix.mjs';

const PALETTE = ['#FFB000', '#5EE6B8', '#8FBCFF', '#FF7AB6', '#E8E2C8', '#C9A0FF', '#FF8A5C', '#7FE0F5', '#B8E986', '#F5E663'];
const INK = '#EDEDF2';
const LINE = '#2A2A33';
const EPS = 1e-6;
const FLASH = 0.11; // cycles a dot or lamp stays lit after its onset
const RUNWAY_BARS = 24;
const SCROLL_BACK_MS = 8000; // how long changed lines stay scrolled into view
const HANDS_OFF_MS = 30000; // after someone scrolls the code, leave it where they put it

// Bars for one turn of a layer's ring: its loop, or the whole bars a shorter loop
// fills (a quarter-bar loop turns once a bar), or the phrase if it has no loop.
export function turnLength(period, phrase = 4) {
  if (!(period > 0)) return phrase;
  return period >= 1 - EPS ? period : period * Math.ceil(1 / period - EPS);
}

// A colour index per layer. `keys` are the layers' content keys (lint.mjs), so a
// layer keeps its colour for as long as its notes and rhythm do, wherever it moves
// in the program. `held` (key -> index) carries the choice from program to program.
export function assignColors(keys, held, size = PALETTE.length) {
  const out = new Array(keys.length).fill(-1);
  const taken = new Set();
  keys.forEach((key, i) => {
    const had = key == null ? undefined : held.get(key);
    if (had !== undefined && !taken.has(had)) {
      out[i] = had;
      taken.add(had);
    }
  });
  keys.forEach((key, i) => {
    if (out[i] >= 0) return;
    let c = 0;
    while (taken.has(c) && c < size) c++;
    if (c === size) c = i % size; // more layers than colours: share
    out[i] = c;
    taken.add(c);
    if (key != null) held.set(key, c);
  });
  return out;
}

// Split a program into display rows: each layer block is one row, every other
// non-blank line is its own. Rows carry their character range in the code.
export function codeRows(code, layerCount) {
  const blocks = splitBlocks(code);
  const known = blocks.length === layerCount; // same test lint uses to name layers
  const rows = [];
  const plain = (a, b) => {
    let at = a;
    for (const line of code.slice(a, b).split('\n')) {
      if (line.trim()) rows.push({ a: at, b: at + line.length, layer: -1 });
      at += line.length + 1;
    }
  };
  let pos = 0;
  blocks.forEach((blk, i) => {
    const a = code.indexOf(blk.text, pos);
    if (a < 0) return;
    plain(pos, a);
    rows.push({ a, b: a + blk.text.length, layer: known ? i : -1, name: trackName(blk.label) });
    pos = a + blk.text.length;
  });
  plain(pos, code.length);
  return rows;
}

const offset = (x) => (typeof x === 'number' ? x : x?.offset);
function locations(hap) {
  const out = [];
  for (const loc of hap.context?.locations ?? []) {
    const s = offset(Array.isArray(loc) ? loc[0] : loc.start);
    const e = offset(Array.isArray(loc) ? loc[1] : loc.end);
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) out.push([s, e]);
  }
  return out;
}

// source: { now(), started(), live(), queued() } from the player.
// onRows([{ el, name }]): called when the code rows are rebuilt, so the mixer can
// put its marks on them. name is the row's track, or null.
export function startViz({ source, canvas, codeEl, runway, onRows }) {
  const views = new WeakMap(); // segment -> what we know about drawing it
  const held = new Map();
  const ctx = canvas.getContext('2d');
  let shown = null;
  const rctx = runway.getContext('2d');
  let scrollBack = null;

  function viewOf(seg) {
    let v = views.get(seg);
    if (v) return v;
    const layers = (seg.layers ?? []).map((l) => ({ pattern: l.pattern, turn: 4, win: null, events: [], begin: 0 }));
    v = { layers, rows: codeRows(seg.code ?? '', layers.length), code: seg.code ?? '', tokens: new Map(), dirty: true, colors: null, els: null };
    views.set(seg, v);
    analyzeLayers(seg.layers ?? []).then((found) =>
      found.forEach((a, i) => {
        layers[i].turn = turnLength(a.period);
        layers[i].win = null;
      }),
    );
    return v;
  }

  // The layer's events for the turn that contains cycle c (kept until the next turn).
  function refresh(v, L, c) {
    const win = Math.floor(c / L.turn + EPS);
    if (win === L.win) return;
    L.win = win;
    L.begin = win * L.turn;
    try {
      L.events = L.pattern
        .queryArc(L.begin, L.begin + L.turn)
        .filter((h) => h.hasOnset())
        .map((h) => {
          const t = h.whole.begin.valueOf();
          const keys = locations(h).map(([s, e]) => {
            const key = `${s}:${e}`;
            if (!v.tokens.has(key)) {
              v.tokens.set(key, [s, e]);
              v.dirty = true;
            }
            return key;
          });
          return { t, d: h.whole.end.valueOf() - t, keys };
        });
    } catch {
      L.events = []; // lint rejects programs that throw; a generative one still might later
    }
  }

  // Each row is a div holding the lamp and a .src span with the code. When tokens are
  // discovered in the program already on screen, only the .src spans are refilled,
  // so whatever the mixer hung on the rows (and a slider being dragged) stays put.
  function buildCode(v, reuse) {
    const tokens = [...v.tokens.values()].sort((x, y) => x[0] - y[0]);
    const spans = new Map();
    const lamps = reuse ? v.els.lamps : [];
    const divs = reuse ? v.els.divs : [];
    v.rows.forEach((row, n) => {
      let src;
      if (reuse) {
        src = divs[n].querySelector('.src');
        src.replaceChildren();
      } else {
        const div = document.createElement('div');
        div.className = 'row';
        if (row.layer >= 0) {
          div.classList.add('layer');
          div.style.setProperty('--c', PALETTE[v.colors[row.layer]]);
          const lamp = document.createElement('span');
          lamp.className = 'lamp';
          div.append(lamp);
          lamps[row.layer] = lamp;
        }
        src = document.createElement('span');
        src.className = 'src';
        div.append(src);
        divs.push(div);
      }
      let at = row.a;
      for (const [s, e] of tokens) {
        if (s < at || e > row.b) continue; // outside this row, or overlapping the last one
        if (s > at) src.append(v.code.slice(at, s));
        const span = document.createElement('span');
        span.className = 'tok';
        span.textContent = v.code.slice(s, e);
        spans.set(`${s}:${e}`, span);
        src.append(span);
        at = e;
      }
      if (at < row.b) src.append(v.code.slice(at, row.b));
    });
    v.els = { spans, lamps, divs, lit: new Set(), hot: reuse ? v.els.hot : new Set() };
    v.dirty = false;
    if (reuse) return;
    codeEl.replaceChildren(...divs);
    onRows?.(v.rows.map((row, n) => ({ el: divs[n], name: row.layer >= 0 ? (row.name ?? null) : null })));
  }

  function drawDial(v, c) {
    const size = canvas.clientWidth;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(size * dpr)) canvas.width = canvas.height = Math.round(size * dpr);
    const k = (size * dpr) / 880; // drawn on an 880-unit square
    ctx.setTransform(k, 0, 0, k, 0, 0);
    ctx.clearRect(0, 0, 880, 880);
    const n = v.layers.length;
    const gap = n > 1 ? Math.min(90, 308 / (n - 1)) : 0;
    v.layers.forEach((L, i) => {
      const R = n > 1 ? 120 + i * gap : 260;
      const color = PALETTE[v.colors[i]];
      ctx.beginPath();
      ctx.arc(440, 440, R, 0, 2 * Math.PI);
      ctx.strokeStyle = LINE;
      ctx.lineWidth = 1;
      ctx.stroke();
      for (const e of L.events) {
        const ang = ((e.t - c) / L.turn) * 2 * Math.PI; // 0 is under the needle
        const on = c >= e.t && c - e.t < Math.min(FLASH, e.d);
        ctx.beginPath();
        ctx.arc(440 + R * Math.sin(ang), 440 - R * Math.cos(ang), on ? 11 : 4.5 + Math.min(e.d, 1) * 5, 0, 2 * Math.PI);
        ctx.shadowColor = color;
        ctx.shadowBlur = on ? 26 * k : 0;
        ctx.fillStyle = on ? '#FFFFFF' : color;
        ctx.fill();
      }
      ctx.shadowBlur = 0;
    });
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(439, 4, 2, 336);
    ctx.beginPath();
    ctx.arc(440, 8, 8, 0, 2 * Math.PI);
    ctx.fill();
  }

  function lightCode(v, c) {
    const lit = new Set();
    const hot = new Set();
    v.layers.forEach((L, i) => {
      for (const e of L.events) {
        if (c < e.t) continue;
        if (c - e.t < Math.max(FLASH, e.d * 0.8)) for (const key of e.keys) lit.add(key);
        if (c - e.t < Math.min(FLASH, e.d)) hot.add(i);
      }
    });
    const { spans, lamps } = v.els;
    for (const key of v.els.lit) if (!lit.has(key)) spans.get(key)?.classList.remove('on');
    for (const key of lit) if (!v.els.lit.has(key)) spans.get(key)?.classList.add('on');
    for (const i of v.els.hot) if (!hot.has(i)) lamps[i]?.classList.remove('on');
    for (const i of hot) if (!v.els.hot.has(i)) lamps[i]?.classList.add('on');
    v.els.lit = lit;
    v.els.hot = hot;
  }

  // The queue, across the bottom: a thin line of the next bars with "now" at the left
  // edge. Each queued edit is a marker that slides toward it, carrying its note. When
  // it lands, its note stays at the left edge as what is playing, until the next one
  // arrives and pushes it out.
  let nowNote = '';
  function drawRunway(queued, c, live) {
    if (live.from === -Infinity && !live.note) nowNote = ''; // the start of a set
    else if (live.note && !/^baked /.test(live.note)) nowNote = live.note; // a bake keeps the title
    const w = runway.clientWidth;
    const h = runway.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    if (runway.width !== Math.round(w * dpr) || runway.height !== Math.round(h * dpr)) {
      runway.width = Math.round(w * dpr);
      runway.height = Math.round(h * dpr);
    }
    const bar = w / RUNWAY_BARS;
    const fs = h * 0.36; // the notes' type size
    const y = Math.round(h * 0.78); // the line
    const tick = h * 0.1;
    const pad = fs * 0.6;
    rctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    rctx.clearRect(0, 0, w, h);
    rctx.fillStyle = LINE;
    rctx.fillRect(0, y - 1, w, 2);
    for (let b = Math.ceil(c - EPS); b <= c + RUNWAY_BARS; b++) {
      const phrase = b % 4 === 0;
      rctx.fillStyle = phrase ? '#8A8A96' : '#4A4A56';
      rctx.fillRect((b - c) * bar, y - (phrase ? tick * 2 : tick), 1, phrase ? tick * 4 : tick * 2);
    }
    rctx.textBaseline = 'top';
    rctx.textAlign = 'left';
    rctx.font = `${fs}px ui-monospace, Menlo, monospace`;
    const marks = queued.filter((s) => s.from - c <= RUNWAY_BARS).map((s) => ({ s, x: (s.from - c) * bar }));
    // Notes are never shortened. A note that would run into the next marker is cut off
    // there, so it disappears behind it as the two close up; at the right edge a note
    // just slides into view.
    marks.forEach((m, i) => {
      rctx.fillStyle = INK;
      rctx.fillRect(m.x - 1, 0, 2, y + tick * 2);
      rctx.save();
      rctx.beginPath();
      rctx.rect(0, 0, (marks[i + 1] ? marks[i + 1].x : w) - pad, h);
      rctx.clip();
      rctx.fillText(m.s.note || `#${m.s.id}`, m.x + pad, 0);
      rctx.restore();
    });
    // What is playing sits at the now line, in amber: it is the one thing on the line
    // that is happening. The next marker pushes it out to the left.
    rctx.fillStyle = '#FFB000';
    rctx.fillRect(0, 0, 2, y + tick * 2);
    const limit = marks[0] ? marks[0].x - pad : Infinity;
    rctx.fillText(nowNote, Math.min(pad, limit - rctx.measureText(nowNote).width), 0);
  }

  // The code column never changes size. What does not fit fades out at the edge.
  function fades() {
    const max = codeEl.scrollHeight - codeEl.clientHeight;
    codeEl.classList.toggle('cut-top', codeEl.scrollTop > 2);
    codeEl.classList.toggle('cut-bottom', codeEl.scrollTop < max - 2);
  }
  codeEl.addEventListener('scroll', fades);
  // The column scrolls by wheel, trackpad or touch. Doing so stops the automatic scrolling for a while.
  let touched = -Infinity;
  const hold = () => {
    touched = performance.now();
    clearTimeout(scrollBack);
  };
  for (const type of ['wheel', 'touchmove']) codeEl.addEventListener(type, hold, { passive: true });
  window.addEventListener('resize', fades);

  // When an edit lands with changed lines out of sight, bring the first of them
  // into view for a while, then go back to the top.
  function showChanges(v, before) {
    if (performance.now() - touched < HANDS_OFF_MS) return;
    clearTimeout(scrollBack);
    const text = (view, r) => view.code.slice(r.a, r.b).replace(/\s+/g, ' ').trim();
    const old = new Set(before.rows.map((r) => text(before, r)));
    const el = codeEl.children[v.rows.findIndex((r) => !old.has(text(v, r)))];
    const max = codeEl.scrollHeight - codeEl.clientHeight;
    const hidden = el && el.offsetTop + el.offsetHeight > codeEl.clientHeight * 0.9;
    const top = hidden && max > 0 ? Math.min(max, Math.max(0, el.offsetTop - codeEl.clientHeight / 3)) : 0;
    codeEl.scrollTo({ top, behavior: 'smooth' });
    if (top > 0) scrollBack = setTimeout(() => codeEl.scrollTo({ top: 0, behavior: 'smooth' }), SCROLL_BACK_MS);
  }

  function frame() {
    requestAnimationFrame(frame);
    const seg = source.live();
    if (!seg) return;
    const c = source.now();
    const queued = source.queued();
    const v = viewOf(seg);
    if (queued[0]) viewOf(queued[0]); // so its loops are known before it lands
    if (!v.colors) v.colors = assignColors(seg.contents ?? v.layers.map(() => null), held);
    for (const L of v.layers) refresh(v, L, c);
    const landed = v !== shown;
    if (landed || v.dirty) {
      buildCode(v, !landed && !!v.els);
      fades();
    }
    if (landed && shown) showChanges(v, shown);
    shown = v;
    drawDial(v, c);
    lightCode(v, c);
    drawRunway(queued, c, seg);
  }
  requestAnimationFrame(frame);
}

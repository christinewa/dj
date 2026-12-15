// The mixer's controls, drawn into the code view (the maths is web/mix.mjs).
//
// Every track's code row carries four small marks at its right edge: volume, filter,
// reverb, delay. A mark shows a bar only for a setting moved off neutral, so an empty
// margin means "plays as written". Clicking the marks, or picking the track in the
// Cmd-K palette, opens that track's sliders under its code.
//
// Keys while a track is open: v f r d pick a slider, left/right nudge it (shift for
// fine steps), 0 resets it, m mute, s solo, b bake, tab next track, esc close.

import { track, filterCutoffs, isNeutral, RANGES, TRACK_DEFAULTS, MASTER_DEFAULTS } from './mix.mjs';

const PARAMS = { gain: ['v', 'volume'], filter: ['f', 'filter'], room: ['r', 'reverb'], delay: ['d', 'delay'] };
const NUDGE = 0.05;
const FINE = 0.01;

export function showValue(param, v) {
  if (param !== 'filter') return `×${v.toFixed(2)}`;
  const { cutoff, hcutoff } = filterCutoffs(v);
  return cutoff ? `low-pass ${cutoff} Hz` : hcutoff ? `high-pass ${hcutoff} Hz` : 'off';
}

const paramsOf = (name) => (name === 'master' ? ['gain', 'filter'] : Object.keys(PARAMS));
const defaultsOf = (name) => (name === 'master' ? MASTER_DEFAULTS : TRACK_DEFAULTS);

// What differs from neutral, e.g. "volume ×1.20 · low-pass 2000 Hz · muted".
export function describe(name, s) {
  const d = defaultsOf(name);
  const parts = paramsOf(name).filter((p) => s[p] !== d[p]).map((p) => (p === 'filter' ? showValue(p, s[p]) : `${PARAMS[p][1]} ${showValue(p, s[p])}`));
  if (s.mute) parts.push('muted');
  if (s.solo) parts.push('solo');
  return parts.join(' · ');
}

const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
};
const kbd = (t) => el('kbd', { textContent: t });

// mix: the live mixer object. names(): every track playing, queued or holding
// settings. onMove(move): a finished move, for the log agents read. bake(name): promise;
// without it (the static player in share/) there is no bake button.
export function createMixerUI({ mix, footEl, paletteEl, names, onMove, bake, log }) {
  let focus = null; // the open track, or 'master'
  let param = 'gain'; // the slider the arrow keys move
  let panel = null; // the open track's sliders
  let shape = ''; // which rows exist, to tell when the foot must be rebuilt
  const liveRows = new Map(); // name -> its row in the code view
  const footRows = new Map(); // master, and tracks with settings that are not in the playing code
  const marks = new Map(); // name -> { button, bars, flag }

  const read = (name) => (name === 'master' ? mix.master : (mix.tracks[name] ?? TRACK_DEFAULTS));
  const write = (name) => (name === 'master' ? mix.master : track(mix, name));
  const rowOf = (name) => liveRows.get(name) ?? footRows.get(name);

  function marksFor(name) {
    let m = marks.get(name);
    if (m) return m;
    const button = el('button', { className: 'marks', type: 'button', title: `mixer for ${name}` });
    const bars = {};
    for (const p of Object.keys(PARAMS)) {
      const slot = el('span', { className: 'mark' });
      if (paramsOf(name).includes(p)) slot.append((bars[p] = el('i')));
      else slot.classList.add('none');
      button.append(slot);
    }
    const flag = el('span', { className: 'flag' });
    button.append(flag);
    button.onclick = () => open(focus === name ? null : name);
    m = { button, bars, flag };
    marks.set(name, m);
    return m;
  }

  // Where a value sits on its slider, as the two ends of the bar from centre.
  function ends(p, v) {
    const { min, max } = RANGES[p];
    const pct = ((v - min) / (max - min)) * 100;
    return [Math.min(50, pct), Math.max(50, pct)];
  }

  function paint(name) {
    const s = read(name);
    const d = defaultsOf(name);
    const m = marksFor(name);
    for (const [p, bar] of Object.entries(m.bars)) {
      const [a, b] = ends(p, s[p]);
      bar.style.left = `${a}%`;
      bar.style.width = `${b - a}%`;
    }
    m.flag.textContent = s.mute ? 'mute' : s.solo ? 'solo' : '';
    const row = rowOf(name);
    row?.classList.toggle('muted', !!s.mute);
    row?.classList.toggle('open', focus === name);
    if (panel?.name !== name) return;
    for (const [p, c] of Object.entries(panel.ctls)) {
      const [a, b] = ends(p, s[p]);
      if (Number(c.input.value) !== s[p]) c.input.value = s[p];
      c.input.style.setProperty('--a', `${a}%`);
      c.input.style.setProperty('--b', `${b}%`);
      c.out.textContent = showValue(p, s[p]);
      c.root.classList.toggle('moved', s[p] !== d[p]);
      c.root.classList.toggle('cur', p === param);
    }
    panel.muteBtn?.classList.toggle('on', !!s.mute);
    panel.soloBtn?.classList.toggle('on', !!s.solo);
  }

  function set(name, p, value) {
    const { min, max } = RANGES[p];
    write(name)[p] = Math.round(Math.max(min, Math.min(max, value)) * 100) / 100;
    param = p;
    paint(name);
    onMove({ track: name, param: p, value: read(name)[p] });
  }

  function toggle(name, key) {
    if (name === 'master') return;
    write(name)[key] = !read(name)[key];
    paint(name);
    onMove({ track: name, param: key, value: read(name)[key] });
  }

  const doBake = (name) => bake(name).catch((err) => log(`bake failed: ${err?.message || err}`));

  function buildPanel(name) {
    const ctls = {};
    const grid = el('div', { className: 'ctls' });
    for (const p of paramsOf(name)) {
      const input = el('input', { type: 'range', ...RANGES[p] });
      input.setAttribute('aria-label', `${name} ${PARAMS[p][1]}`);
      const out = el('output');
      const root = el('label', { className: 'ctl' }, el('span', {}, kbd(PARAMS[p][0]), ` ${PARAMS[p][1]}`), input, out);
      input.oninput = () => {
        param = p;
        write(name)[p] = Number(input.value);
        paint(name);
      };
      input.onchange = () => onMove({ track: name, param: p, value: read(name)[p] });
      input.ondblclick = () => set(name, p, defaultsOf(name)[p]);
      ctls[p] = { root, input, out };
      grid.append(root);
    }
    const acts = el('div', { className: 'acts' });
    const out = { name, ctls };
    if (name !== 'master') {
      out.muteBtn = el('button', { type: 'button', onclick: () => toggle(name, 'mute') }, kbd('m'), ' mute');
      out.soloBtn = el('button', { type: 'button', onclick: () => toggle(name, 'solo') }, kbd('s'), ' solo');
      acts.append(out.muteBtn, out.soloBtn);
      if (bake) {
        const bakeBtn = el('button', { type: 'button', onclick: () => doBake(name) }, kbd('b'), ' bake');
        bakeBtn.title = 'write these settings into the code of what is playing and queued, and reset the sliders';
        acts.append(bakeBtn);
      }
    }
    acts.append(
      el('span', {}, kbd('←'), ' ', kbd('→'), ' nudge'),
      el('span', {}, kbd('⇧'), ' fine'),
      el('span', {}, kbd('0'), ' reset'),
      el('span', {}, kbd('tab'), ' next track'),
      el('span', {}, kbd('esc'), ' close'),
    );
    out.root = el('div', { className: 'panel' }, grid, acts);
    return out;
  }

  // Tracks that need a row of their own under the code: they hold settings (or are
  // open) but the playing program has no such track.
  const extras = () => names().filter((n) => !liveRows.has(n) && (n === focus || !isNeutral(read(n))));
  const shapeNow = () => [...liveRows.keys(), '|', ...extras(), '|', focus].join(',');

  function layout() {
    if (focus && focus !== 'master' && !liveRows.has(focus) && !names().includes(focus)) focus = null;
    if (panel && panel.name !== focus) {
      panel.root.remove();
      panel = null;
    }
    if (focus && !panel) {
      if (!paramsOf(focus).includes(param)) param = 'gain';
      panel = buildPanel(focus);
    }
    footRows.clear();
    const foot = [...extras(), 'master'].map((n) => {
      const row = el('div', { className: 'row foot' }, el('span', { className: 'src', textContent: n === 'master' ? 'master' : `${n}  (not in the playing code)` }));
      row.style.setProperty('--c', '#ededf2');
      footRows.set(n, row);
      return row;
    });
    footEl.replaceChildren(...foot);
    for (const [n, row] of [...liveRows, ...footRows]) {
      row.append(marksFor(n).button);
      if (panel?.name === n) row.append(panel.root);
      paint(n);
    }
    for (const n of marks.keys()) if (!rowOf(n)) marks.delete(n);
    shape = shapeNow();
  }

  function open(name) {
    focus = name;
    layout();
    if (name) rowOf(name)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  const order = () => [...liveRows.keys(), ...[...footRows.keys()].filter((n) => n !== 'master'), 'master'];

  // --- the palette: Cmd-K, type part of a track's name, enter ---------------------

  const pInput = el('input', { type: 'text', placeholder: 'track name', spellcheck: false, autocomplete: 'off' });
  pInput.setAttribute('aria-label', 'open a track in the mixer');
  const pList = el('div');
  paletteEl.append(pInput, pList);
  let pItems = [];
  let pSel = 0;

  function pRender() {
    const q = pInput.value.trim().toLowerCase();
    const all = [...new Set([...liveRows.keys(), ...names(), 'master'])];
    const hits = all.filter((n) => n.toLowerCase().includes(q));
    pItems = [...hits.filter((n) => n.toLowerCase().startsWith(q)), ...hits.filter((n) => !n.toLowerCase().startsWith(q))];
    pSel = Math.min(pSel, Math.max(0, pItems.length - 1));
    pList.replaceChildren(
      ...pItems.map((n, i) => {
        const dot = el('i');
        dot.style.background = liveRows.get(n)?.style.getPropertyValue('--c') || '#8a8a96';
        const item = el('button', { type: 'button', className: i === pSel ? 'pitem sel' : 'pitem' }, dot, el('span', { textContent: n }), el('small', { textContent: describe(n, read(n)) || 'as written' }));
        item.onmousedown = (e) => {
          e.preventDefault(); // keep the field focused until we close
          pPick(n);
        };
        return item;
      }),
    );
    if (!pItems.length) pList.append(el('p', { textContent: 'no track with that name' }));
  }
  const pOpen = () => {
    paletteEl.hidden = false;
    pInput.value = '';
    pSel = 0;
    pRender();
    pInput.focus();
  };
  const pClose = () => {
    paletteEl.hidden = true;
    pInput.blur();
  };
  const pPick = (n) => {
    pClose();
    open(n);
  };
  pInput.oninput = () => {
    pSel = 0;
    pRender();
  };
  pInput.onblur = pClose;
  pInput.onkeydown = (e) => {
    const n = pItems.length || 1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') pSel = (pSel + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
    else if (e.key === 'Enter' && pItems.length) return void (e.preventDefault(), pPick(pItems[pSel]));
    else if (e.key === 'Escape') return void pClose();
    else return;
    e.preventDefault();
    pRender();
  };

  // --- keys ---------------------------------------------------------------------

  window.addEventListener('keydown', (e) => {
    const low = e.key.toLowerCase();
    if ((e.metaKey || e.ctrlKey) && low === 'k') {
      e.preventDefault();
      if (paletteEl.hidden) pOpen();
      else pClose();
      return;
    }
    if (!paletteEl.hidden || e.metaKey || e.ctrlKey || e.altKey || !focus) return;
    const t = e.target;
    if (t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && t.type !== 'range')) return;
    const name = focus;
    const byLetter = paramsOf(name).find((p) => PARAMS[p][0] === low);
    if (byLetter) {
      param = byLetter;
      paint(name);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      set(name, param, read(name)[param] + (e.shiftKey ? FINE : NUDGE) * (e.key === 'ArrowRight' ? 1 : -1));
    } else if (e.key === '0') set(name, param, defaultsOf(name)[param]);
    else if (e.key === 'Tab') {
      const o = order();
      open(o[(o.indexOf(name) + (e.shiftKey ? o.length - 1 : 1)) % o.length]);
    } else if (e.key === 'Escape') open(null);
    else if (name !== 'master' && low === 'm') toggle(name, 'mute');
    else if (name !== 'master' && low === 's') toggle(name, 'solo');
    else if (bake && name !== 'master' && low === 'b') doBake(name);
    else return;
    e.preventDefault();
  });

  return {
    // The code view was rebuilt: rows is [{ el, name }], name null for non-track rows.
    attach(rows) {
      liveRows.clear();
      for (const r of rows) if (r.name && !liveRows.has(r.name)) liveRows.set(r.name, r.el);
      layout();
    },
    // Cheap enough to call every tick. force: the mixer changed behind our back
    // (bake, reset), so repaint every row as well.
    refresh(force = false) {
      if (shapeNow() !== shape) layout();
      else if (force) for (const n of [...liveRows.keys(), ...footRows.keys()]) paint(n);
    },
  };
}

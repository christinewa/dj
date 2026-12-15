// Deterministic checks on an edit before it is queued. Pure, so the same code
// runs in the player tab and in Node tests.
//
// Three outcomes:
//   errors   - never a creative choice (throws, unknown sound, NaN). The edit is rejected.
//              Also: a layer whose loop does not fit the phrase grid, unless the code
//              declares it with a `// dj: loop N` or `// dj: meter A/B` comment.
//   warnings - fine if meant; shown to the agent (new loop landing mid-loop, no-op shifts).
//   changes  - which layers differ from what was playing, so the agent can check it
//              only touched what it was asked to.

const EPS = 1e-6;
const MAX_PERIOD = 16; // longest loop we look for, in bars
const STEP = 1 / 16; // loop lengths are searched in 1/16-bar steps
const WINDOW = MAX_PERIOD * 2;
// Synths superdough always has, in case the sound map is read before it is filled.
const BUILTIN = ['sine', 'square', 'triangle', 'sawtooth', 'saw', 'tri', 'sin', 'sqr', 'white', 'pink', 'brown'];

const round = (x) => Math.round(x * 1e6) / 1e6;
const isInt = (x) => Math.abs(x - Math.round(x)) < EPS;
const multipleOf = (a, b) => b > 0 && a / b > 1 - EPS && isInt(a / b);
const fmtBars = (x) => String(round(x));
const valueKey = (v) => JSON.stringify(v, (_, x) => (typeof x === 'number' ? round(x) : x));

// A loop fits the phrase if it divides it (1/4, 1, 2, 4) or the phrase divides it (8, 16).
export const fitsPhrase = (p, phrase) => multipleOf(phrase, p) || multipleOf(p, phrase);

// Split code into `label:` blocks ($:, S$:, bass:, ...) in source order. A block is
// its label line plus following lines that are indented or start with ) . ] }.
export function splitBlocks(code) {
  const blocks = [];
  let cur = null;
  for (const line of code.split('\n')) {
    const m = /^([A-Za-z_$][\w$]*)\s*:(?!:)/.exec(line);
    if (m) {
      cur = { label: m[1], text: line, muted: m[1].startsWith('_') || m[1].endsWith('_') };
      blocks.push(cur);
    } else if (cur && line.trim() && /^(\s|[).\]}])/.test(line)) {
      cur.text += '\n' + line;
    } else {
      cur = null;
    }
  }
  return blocks.filter((b) => !b.muted);
}

// `// dj: loop 2.5 5` and `// dj: meter 10/4` declare loop lengths (in 4/4 bars)
// that are meant to sit outside the phrase grid.
export function parseDirectives(code) {
  const units = [];
  for (const m of code.matchAll(/\/\/\s*dj:\s*(loop|meter)\s+([^\n]*)/g)) {
    for (const tok of m[2].split(/[\s,]+/).filter(Boolean)) {
      const frac = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(tok);
      const n = frac ? Number(frac[1]) / Number(frac[2]) : Number(tok);
      if (n > 0) units.push(n);
    }
  }
  return units;
}

// Strudel's queryArc logs and swallows errors (a broken layer just goes silent)
// unless asked to propagate them.
const query = (pattern, b, e) => pattern.queryArc(b, e, { propagateExceptions: true });

// A layer's loop is what it plays (rhythm, pitch, sound), not how it is shaped:
// `note("c d e").vowel("<a e i o>")` loops every bar even though the vowel takes 4.
const material = (v) =>
  v && typeof v === 'object' ? valueKey({ s: v.s, n: v.n, note: v.note, freq: v.freq, bank: v.bank, speed: v.speed }) : valueKey(v);

// Onset events of a pattern over [b, e): [{ t, key, value }], keyed by material.
function onsets(pattern, b, e) {
  return query(pattern, b, e)
    .filter((h) => h.hasOnset())
    .map((h) => ({ t: h.whole.begin.valueOf(), key: material(h.value), value: h.value }));
}

// Smallest loop length (a multiple of 1/16 bar, up to 16 bars) after which the
// events' material repeats exactly, or null if there is none (generative or very long).
export function findPeriod(events, window = WINDOW) {
  if (!events.length) return null;
  const at = new Set(events.map((e) => `${round(e.t)}|${e.key}`));
  const count = (b, e) => events.filter((x) => x.t >= b - EPS && x.t < e - EPS).length;
  for (let n = 1; n * STEP <= window / 2 + EPS; n++) {
    const p = n * STEP;
    let ok = true;
    for (const e of events) {
      if (e.t + p >= window - EPS) continue;
      if (!at.has(`${round(e.t + p)}|${e.key}`)) {
        ok = false;
        break;
      }
    }
    if (ok && count(0, window - p) === count(p, window)) return p;
  }
  return null;
}

// One loop of a layer's material. Two layers with the same content are the same
// music with different sound design (a tweak, not new material).
function contentKey(events, period) {
  if (period === null) return null;
  return events
    .filter((e) => e.t < period - EPS)
    .map((e) => `${round(e.t)}|${e.key}`)
    .sort()
    .join(';');
}

const short = (text) => {
  const one = text.replace(/\s*\n\s*/g, ' ');
  return one.length > 70 ? one.slice(0, 67) + '...' : one;
};
const norm = (text) => text.replace(/\s+/g, ' ').trim();
const nextTick = () => new Promise((r) => setTimeout(r, 0));

// Content keys of a compiled program's layers, stored with each queued segment so
// the next edit can tell new material from a tweak of what is already there.
export async function analyzeLayers(layers) {
  const out = [];
  for (const layer of layers) {
    try {
      const events = onsets(layer.pattern, 0, WINDOW);
      const period = findPeriod(events);
      out.push({ events, period, content: contentKey(events, period) });
    } catch (err) {
      out.push({ error: err });
    }
    await nextTick(); // the audio scheduler shares this thread
  }
  return out;
}

// code: the new program. layers: [{ pattern }] as the repl registered them, in order.
// program: the stacked pattern. from: cycle it lands on. base: { code, contents } of
// what plays just before it. sounds: names the player can play (skip check if empty).
// mixed: names of tracks the user has set by hand in the mixer.
export async function lintEdit({ code, layers, program, from, base, sounds, phrase = 4, mixed = [] }) {
  const errors = [];
  const warnings = [];
  const blocks = splitBlocks(code);

  // Tracks are named so the mixer can follow them from one program to the next.
  const seen = new Set();
  for (const b of blocks) {
    if (b.label.includes('$')) {
      errors.push(`unnamed layer \`${short(b.text)}\`: write \`name: ...\` instead of \`$: ...\` (e.g. \`bass:\`, \`kick:\`) so the mixer can follow it`);
    } else if (/^S./.test(b.label)) {
      errors.push(`track name "${b.label}" starts with S, which Strudel reads as "solo": use lowercase names`);
    } else if (seen.has(b.label)) {
      errors.push(`two tracks are named "${b.label}": Strudel would play only the last one`);
    }
    seen.add(b.label);
  }
  for (const name of mixed) {
    if (!seen.has(name)) warnings.push(`track "${name}" has the user's mixer settings, but this edit has no track by that name`);
  }
  const texts = blocks.length === layers.length ? blocks.map((b) => b.text) : null;
  const name = (i) => (texts ? `layer ${i + 1} \`${short(texts[i])}\`` : `layer ${i + 1}`);
  const units = parseDirectives(code);
  const known = sounds && sounds.size ? new Set([...sounds, ...BUILTIN]) : null;
  const start = Number.isFinite(from) ? Math.max(0, Math.floor(from)) : 0;

  // The whole program must play cleanly through the phrase it lands in.
  try {
    query(program, start, start + phrase);
  } catch (err) {
    errors.push(`throws when played: ${err?.message || err}`);
  }

  const analysis = await analyzeLayers(layers);
  const baseContents = new Set((base?.contents ?? []).filter(Boolean));
  analysis.forEach((a, i) => {
    if (a.error) return errors.push(`${name(i)} throws when played: ${a.error?.message || a.error}`);
    let landing = [];
    try {
      landing = onsets(layers[i].pattern, start, start + phrase);
    } catch (err) {
      return errors.push(`${name(i)} throws when played from cycle ${start}: ${err?.message || err}`);
    }

    // Broken values: a sound that is not loaded plays nothing; NaN plays nothing or noise.
    const bad = new Set();
    for (const { value } of [...a.events, ...landing]) {
      if (!value || typeof value !== 'object') continue;
      if (known && typeof value.s === 'string') {
        const s = (value.bank ? `${value.bank}_` : '') + value.s.split(':')[0];
        if (!known.has(s)) bad.add(`unknown sound "${s}"`);
      }
      for (const [k, v] of Object.entries(value)) {
        if (typeof v === 'number' && !Number.isFinite(v)) bad.add(`${k} is ${v}`);
      }
    }
    for (const b of bad) errors.push(`${name(i)}: ${b}`);

    const p = a.period;
    if (p === null) return;

    // Loops off the phrase grid must be declared.
    if (!fitsPhrase(p, phrase) && !units.some((u) => multipleOf(p, u) || multipleOf(u, p))) {
      errors.push(
        `${name(i)} repeats every ${fmtBars(p)} bars, which does not fit the ${phrase}-bar phrase. ` +
          `If that is intended (an odd meter or a polymeter), declare it with a comment line ` +
          `\`// dj: loop ${fmtBars(p)}\` (or \`// dj: meter A/B\`). Otherwise make it loop in 1, 2, 4, 8 or 16 bars.`,
      );
    }

    // Patterns run on absolute cycles: new material lands wherever its loop happens to be.
    if (p > 1 + EPS && Number.isFinite(from) && !baseContents.has(a.content)) {
      const offset = ((from % p) + p) % p;
      if (offset > EPS && p - offset > EPS) {
        const prev = round(from - offset);
        warnings.push(
          `${name(i)} is new material that loops every ${fmtBars(p)} bars; landing at cycle ${round(from)} ` +
            `starts it ${fmtBars(offset)} bars into its loop. Its loop starts at cycles ${prev} and ${round(prev + p)}.`,
        );
      }
    }

    // Shifting a loop by a whole number of loops does nothing.
    if (texts) {
      for (const m of texts[i].matchAll(/\.(late|early)\(\s*(-?\d+(?:\.\d+)?)\s*\)/g)) {
        const n = Math.abs(Number(m[2]));
        if (n > 0 && multipleOf(n, p)) {
          warnings.push(
            `${name(i)}: .${m[1]}(${m[2]}) is a whole number of its ${fmtBars(p)}-bar loops, so it does nothing. ` +
              `Patterns run on absolute cycles and do not restart when an edit lands.`,
          );
        }
      }
    }
  });

  // What changed against the code playing before it lands.
  let changes = null;
  if (base?.code !== undefined) {
    const before = splitBlocks(base.code).map((b) => b.text);
    const after = blocks.map((b) => b.text);
    const beforeSet = new Set(before.map(norm));
    const afterSet = new Set(after.map(norm));
    changes = {
      unchanged: after.filter((t) => beforeSet.has(norm(t))).length,
      added: after.filter((t) => !beforeSet.has(norm(t))).map(short),
      removed: before.filter((t) => !afterSet.has(norm(t))).map(short),
    };
  }

  return { errors, warnings, changes, contents: analysis.map((a) => a.content ?? null) };
}

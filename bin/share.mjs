#!/usr/bin/env node
// share: put sets on the static player (share/), which needs no server and no agent.
//   share add <name> [--title T]             the program playing now, as an endless loop,
//                                            with the mixer written into its code
//   share add <name> --file F [--title T]    a saved set as it is (the whole take, played once)
//   share remove <name>
//   share list
//   share build                              write the site to share/dist, ready for any static host
// The first set in share/sets/index.json is the one the page opens with; a link
// ending in #<name> opens that set.
import { readFileSync, writeFileSync, mkdirSync, rmSync, cpSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitBlocks } from '../web/lint.mjs';
import { bakeable, bakeCode, trackName, TRACK_DEFAULTS } from '../web/mix.mjs';
import { parseSet, FORMAT, VERSION } from '../web/set.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SHARE = path.join(ROOT, 'share');
const SETS = path.join(SHARE, 'sets');
const INDEX = path.join(SETS, 'index.json');
const DIST = path.join(SHARE, 'dist');
const BASE = `http://127.0.0.1:${process.env.DJ_PORT || 4321}`;

const LOCAL_SAMPLES = /https?:\/\/(?:localhost|127\.0\.0\.1):\d+\/samples\//g;

const [cmd, ...args] = process.argv.slice(2);
const VALUED = ['title', 'file'];
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const positional = args.filter((a, i) => !a.startsWith('--') && !VALUED.includes(args[i - 1]?.slice(2)));

const readIndex = () => (existsSync(INDEX) ? JSON.parse(readFileSync(INDEX, 'utf8')) : []);
const writeJson = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n');

// Write the mixer (as `dj state` reports it) into a program, so it sounds the same
// with no mixer at all. Same maths as "bake": see web/mix.mjs.
export function bakeMix(code, mix) {
  const tracks = mix?.tracks ?? {};
  const solo = Object.values(tracks).some((t) => t.solo);
  const names = splitBlocks(code).map((b) => trackName(b.label)).filter(Boolean);
  for (const name of names) {
    const settings = bakeable({ ...TRACK_DEFAULTS, ...tracks[name] });
    if (solo && !tracks[name]?.solo) settings.mute = true;
    if (Object.keys(settings).length) code = bakeCode(code, name, settings) ?? code;
    const master = {};
    if (mix?.master && mix.master.gain !== 1) master.gain = mix.master.gain;
    if (mix?.master?.filter) master.filter = mix.master.filter;
    if (Object.keys(master).length) code = bakeCode(code, name, master) ?? code;
  }
  return code;
}

function build() {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });
  for (const f of ['index.html', 'player.js']) cpSync(path.join(SHARE, f), path.join(DIST, f));
  for (const f of ['timeline.mjs', 'lint.mjs', 'set.mjs', 'viz.mjs', 'mix.mjs']) cpSync(path.join(ROOT, 'web', f), path.join(DIST, f));
  const strudel = path.join(ROOT, 'node_modules/@strudel/web/dist');
  cpSync(strudel, path.join(DIST, 'strudel'), { recursive: true, filter: (src) => path.basename(src) !== 'index.js' });
  cpSync(SETS, path.join(DIST, 'sets'), { recursive: true });
  // only the local samples (web/samples) that a shared set plays
  const used = new Set();
  for (const e of readIndex()) {
    const set = JSON.parse(readFileSync(path.join(SETS, `${e.name}.json`), 'utf8'));
    for (const seg of set.segments) for (const m of seg.code.matchAll(/['"`]samples\/([\w.-]+)['"`]/g)) used.add(m[1]);
  }
  for (const f of used) cpSync(path.join(ROOT, 'web/samples', f), path.join(DIST, 'samples', f));
  return readIndex();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    if (cmd === 'add') {
      const name = positional[0];
      if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error('usage: share add <name> [--title T] [--file F]   (name: lowercase letters, digits, hyphens)');
      let set;
      if (opt('file')) {
        set = JSON.parse(readFileSync(opt('file'), 'utf8'));
        parseSet(set);
        // samples the take loaded from the local player are published beside the page
        set.segments = set.segments.map((seg) => ({ ...seg, code: seg.code.replace(LOCAL_SAMPLES, 'samples/') }));
      } else {
        const s = await fetch(`${BASE}/state`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json());
        if (!s.live?.code) throw new Error('nothing is playing: open the player, or pass --file <set.json>');
        const code = bakeMix(s.live.code, s.mix);
        // endCycle is only where other players stop; this page loops it for good
        set = { format: FORMAT, version: VERSION, strudel: s.strudel, loop: true, endCycle: 32, segments: [{ from: 0, cps: s.cps, code }] };
        parseSet(set);
        console.log(code);
      }
      const title = opt('title') ?? set.title ?? name;
      set = { ...set, title };
      mkdirSync(SETS, { recursive: true });
      writeJson(path.join(SETS, `${name}.json`), set);
      writeJson(INDEX, [...readIndex().filter((e) => e.name !== name), { name, title, loop: !!set.loop }]);
      console.log(`\nadded "${title}" as #${name} (${set.loop ? 'loop' : `${set.segments.length} segments, ${Math.round(set.endCycle)} bars`}). Run "share build" and deploy share/dist.`);
    } else if (cmd === 'remove') {
      const name = positional[0];
      if (!readIndex().some((e) => e.name === name)) throw new Error(`no shared set named "${name}"`);
      rmSync(path.join(SETS, `${name}.json`), { force: true });
      writeJson(INDEX, readIndex().filter((e) => e.name !== name));
      console.log(`removed ${name}`);
    } else if (cmd === 'list') {
      for (const e of readIndex()) console.log(`#${e.name}  ${e.title}${e.loop ? '  (loop)' : ''}`);
    } else if (cmd === 'build') {
      const sets = build();
      console.log(`built ${path.relative(process.cwd(), DIST) || DIST} with ${sets.length} set(s): ${sets.map((e) => e.name).join(', ')}`);
    } else {
      console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 10).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    }
  } catch (err) {
    const down = err?.cause?.code === 'ECONNREFUSED';
    console.error(down ? 'dj server is not running (npm start), or pass --file <set.json>' : `error: ${err.message}`);
    process.exit(1);
  }
}

#!/usr/bin/env node
// share: put sets on the static player (share/), which needs no server and no agent.
//   share add <name> [--title T]             the program playing now, as an endless loop,
//                                            with the mixer as it is set now
//   share add <name> --file F [--title T]    a saved set as it is (the whole take, played once)
//   share remove <name>
//   share list
//   share build                              write the site to share/dist, ready for any static host
// The first set in share/sets/index.json is the one the page opens with; a link
// ending in #<name> opens that set.
import { readFileSync, writeFileSync, mkdirSync, rmSync, cpSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeMix } from '../web/mix.mjs';
import { parseSet, FORMAT, VERSION } from '../web/set.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SHARE = path.join(ROOT, 'share');
const SETS = path.join(SHARE, 'sets');
const INDEX = path.join(SETS, 'index.json');
const DIST = path.join(SHARE, 'dist');
const BASE = `http://127.0.0.1:${process.env.DJ_PORT || 4321}`;

const LOCAL_SAMPLE = /https?:\/\/(?:localhost|127\.0\.0\.1):\d+\/samples\/([\w.-]+)/g;

const [cmd, ...args] = process.argv.slice(2);
const VALUED = ['title', 'file'];
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const positional = args.filter((a, i) => !a.startsWith('--') && !VALUED.includes(args[i - 1]?.slice(2)));

const readIndex = () => (existsSync(INDEX) ? JSON.parse(readFileSync(INDEX, 'utf8')) : []);
const writeJson = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n');

const LOAD_CSS = `      /* load set: the one control kept from the bottom bar (added by bin/share.mjs) */
      #open { position: fixed; left: 2.5vw; top: 2.5vw; font-size: max(11px, 0.85vw); color: #8a8a96; cursor: pointer; }
      #open:hover, #open:focus-within { color: #ededf2; }
      #open.failed { color: #ff7ab6; }
      #file { position: absolute; width: 1px; height: 1px; opacity: 0; }`;
const LOAD_HTML = `    <label id="open"><span>load set</span><input id="file" type="file" accept=".json,application/json" /></label>`;

function build() {
  rmSync(DIST, { recursive: true, force: true });
  mkdirSync(DIST, { recursive: true });
  // The page is the live player's own, so the two cannot drift apart. Only its bottom
  // bar (stop, new set, save, load, log: all of them need the server) is taken out.
  const page = readFileSync(path.join(ROOT, 'web/index.html'), 'utf8');
  const shared = page
    .replace(/\n *<footer id="bar">[\s\S]*?<\/footer>/, '')
    .replace(/\n *\/\* controls: shown while stopped[\s\S]*?(?=\n *<\/style>)/, '')
    .replace('src="/app.js"', 'src="./player.js"')
    // "load set" lived in that bar; here it sits alone in the top left corner
    .replace(/\n *<\/style>/, `\n${LOAD_CSS}$&`)
    .replace(/\n *<script type="module"/, `\n${LOAD_HTML}$&`);
  if (shared.includes('id="bar"') || shared.includes('#bar') || !shared.includes('./player.js') || !shared.includes('id="file"')) {
    throw new Error('web/index.html no longer has the bottom bar where share build expects it: update build() in bin/share.mjs');
  }
  writeFileSync(path.join(DIST, 'index.html'), shared);
  cpSync(path.join(SHARE, 'player.js'), path.join(DIST, 'player.js'));
  for (const f of ['timeline.mjs', 'lint.mjs', 'set.mjs', 'viz.mjs', 'mix.mjs', 'mixer-ui.mjs']) cpSync(path.join(ROOT, 'web', f), path.join(DIST, f));
  const strudel = path.join(ROOT, 'node_modules/@strudel/web/dist');
  cpSync(strudel, path.join(DIST, 'strudel'), { recursive: true, filter: (src) => path.basename(src) !== 'index.js' });
  cpSync(SETS, path.join(DIST, 'sets'), { recursive: true });
  // Samples a shared set loads from the local player (web/samples). The page plays the
  // ones listed in share/samples.json from their public home; any other is published
  // beside the page, so it has to be committed.
  cpSync(path.join(SHARE, 'samples.json'), path.join(DIST, 'samples.json'));
  const known = JSON.parse(readFileSync(path.join(SHARE, 'samples.json'), 'utf8'));
  const used = new Set();
  for (const e of readIndex()) {
    const set = JSON.parse(readFileSync(path.join(SETS, `${e.name}.json`), 'utf8'));
    for (const seg of set.segments) for (const m of seg.code.matchAll(LOCAL_SAMPLE)) if (!known[m[1]]) used.add(m[1]);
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
      } else {
        const s = await fetch(`${BASE}/state`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json());
        if (!s.live?.code) throw new Error('nothing is playing: open the player, or pass --file <set.json>');
        // endCycle is only where other players stop; this page loops it for good.
        // mix: where the sliders start on the page (the code stays as written)
        set = { format: FORMAT, version: VERSION, strudel: s.strudel, loop: true, endCycle: 32, mix: s.mix, segments: [{ from: 0, cps: s.cps, code: s.live.code }] };
        parseSet(set);
        console.log(describeMix(s.mix) || 'mixer: all neutral');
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

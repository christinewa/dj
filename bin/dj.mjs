#!/usr/bin/env node
// dj: talk to the running player.
//   dj state [--full]            what is playing, the clock, the queue
//   dj mark [--hook]             stamp "the prompt arrived now" (used by the prompt hook)
//   dj queue <timing> < code     queue a full replacement program (code on stdin or --file F)
//       --in N      N bars after the last mark   (default: --next)
//       --at C      at absolute cycle C
//       --next      at the next bar line
//       --now       immediately
//       --quantize Q   if the target was missed, slip to the next multiple of Q bars (default 4)
//       --note TEXT    label shown in the queue
//   dj cancel <id|all>
//   dj save [name]               write the set played so far to sets/<name>.json
//   dj load <file>               replace what is playing with a saved set, from cycle 0
//   dj reset [--file F]          stop, drop the queue, start a fresh set (silence, or the code in F)
//   dj bake <track>              write a track's mixer settings into the code, reset its sliders
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describeMix, settingsLiteral } from '../web/mix.mjs';

const BASE = `http://127.0.0.1:${process.env.DJ_PORT || 4321}`;
const DJ = `node ${fileURLToPath(import.meta.url)}`;
const [cmd, ...args] = process.argv.slice(2);

const flag = (name) => args.includes(`--${name}`);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

async function call(method, route, payload) {
  const res = await fetch(BASE + route, {
    method,
    body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  return res.json();
}

const f2 = (n) => Number(n).toFixed(2);
const FULL = process.argv.includes('--full') ? Infinity : 3; // queued programs printed in full

function clockLine(s) {
  if (!s.connected) return `no player tab connected (open ${BASE.replace('127.0.0.1', 'localhost')})`;
  const cpm = s.cps * 60;
  return `${s.started ? 'playing' : 'stopped'} | cycle ${f2(s.cycle)} | ${f2(cpm)} cycles/min (1 bar = ${f2(1 / s.cps)}s)`;
}

function printState(s, out = console.log) {
  out(clockLine(s));
  if (!s.connected) return;
  if (s.mark) out(`last prompt arrived at cycle ${f2(s.mark.cycle)}`);
  out(`\n--- playing now (#${s.live?.id}) ---\n${s.live?.code ?? ''}`);
  const mix = describeMix(s.mix, s.mixLog);
  if (mix) out(`\n--- mixer (set by hand by the user, applied on top of the code; read-only for you) ---\n${mix}`);
  if (!s.queue?.length) return out('\n--- queue: empty ---');
  // A loaded set queues every one of its programs: print the next few in full.
  s.queue.forEach((q, i) => {
    const head = `queued #${q.id} at cycle ${q.from} (in ${f2(q.from - s.cycle)} bars)${q.note ? ` — ${q.note}` : ''}`;
    if (!q.code) out(`\n--- ${head} ---`);
    else if (i < FULL) out(`\n--- ${head} ---\n${q.code}`);
    else out(`${i === FULL ? '\n' : ''}--- ${head} --- (${q.code.split('\n').length} lines; "dj state --full" shows it)`);
  });
}

try {
  if (cmd === 'state') {
    printState(await call('GET', '/state'));
  } else if (cmd === 'mark') {
    const s = await call('POST', '/mark');
    if (!s.connected) {
      if (!flag('hook')) console.log(clockLine(s));
    } else if (flag('hook')) {
      // Everything the agent needs to queue an edit in one command, no lookups.
      // Emitted as hook JSON: Codex parses any stdout starting with "[" or "{" as
      // JSON and fails the hook on plain text like "[dj] ...". Claude Code reads the same shape.
      const lines = [];
      const out = (l) => lines.push(l);
      out(`[dj] The player is ${s.started ? 'playing' : 'stopped'}. This prompt arrived at cycle ${f2(s.cycle)}; "--in N" counts from there.`);
      out(`[dj] If this prompt asks for a musical change, queue it straight away with ${DJ} queue (see AGENTS.md). Current state:\n`);
      printState(s, out);
      console.log(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: lines.join('\n') },
      }));
    } else {
      console.log(`marked cycle ${f2(s.cycle)}. ${clockLine(s)}`);
    }
  } else if (cmd === 'queue') {
    const file = opt('file');
    const code = (file ? readFileSync(file, 'utf8') : readFileSync(0, 'utf8')).trim();
    if (!code) throw new Error('no code given (pipe it on stdin or use --file)');
    let spec;
    if (flag('now')) spec = { mode: 'now' };
    else if (opt('in') !== undefined) spec = { mode: 'in', bars: Number(opt('in')) };
    else if (opt('at') !== undefined) spec = { mode: 'at', cycle: Number(opt('at')) };
    else spec = { mode: 'next' };
    if (opt('quantize')) spec.quantize = Number(opt('quantize'));
    if (Number.isNaN(spec.bars ?? spec.cycle ?? 0)) throw new Error('--in / --at need a number');
    const r = await call('POST', '/queue', { code, spec, note: opt('note') });
    if (!r.ok) {
      console.error(`REJECTED, nothing changed: ${r.error}`);
      process.exit(1);
    }
    const when = r.from <= r.now ? 'live now' : `lands at cycle ${f2(r.from)} (in ${f2(r.from - r.now)} bars)`;
    console.log(`queued #${r.id}: ${when}`);
    if (r.slipped) console.log(`NOTE: wanted cycle ${r.wanted} but it had already passed; slipped to the next phrase boundary.`);
    for (const w of r.warnings ?? []) console.log(`WARNING: ${w}`);
    if (r.changes) {
      const { unchanged, added, removed } = r.changes;
      console.log(`layers vs what plays before it: ${unchanged} unchanged, ${added.length} new or changed, ${removed.length} gone`);
      for (const t of added) console.log(`  + ${t}`);
      for (const t of removed) console.log(`  - ${t}`);
    }
  } else if (cmd === 'save') {
    const r = await call('POST', '/save', { name: args[0] });
    if (!r.ok) throw new Error(r.error);
    console.log(`saved ${r.segments} segments, ${f2(r.endCycle)} bars: ${r.file}`);
  } else if (cmd === 'load') {
    if (!args[0]) throw new Error('usage: dj load <file>');
    const r = await call('POST', '/load', { set: JSON.parse(readFileSync(args[0], 'utf8')) });
    if (!r.ok) throw new Error(`REJECTED, nothing changed: ${r.error}`);
    console.log(`loaded ${r.segments} segments, ends at cycle ${f2(r.endCycle)}. ${r.started ? 'Playing from cycle 0.' : 'Press play in the player tab.'}`);
  } else if (cmd === 'reset') {
    const code = opt('file') ? readFileSync(opt('file'), 'utf8').trim() : '';
    const r = await call('POST', '/reset', { code });
    if (!r.ok) throw new Error(`REJECTED, nothing changed: ${r.error}`);
    console.log('reset: the old set is stopped (and autosaved if it was edited), the queue is empty. Press play in the player tab.');
  } else if (cmd === 'bake') {
    if (!args[0]) throw new Error('usage: dj bake <track>');
    const r = await call('POST', '/bake', { track: args[0] });
    if (!r.ok) throw new Error(`REJECTED, nothing changed: ${r.error}`);
    console.log(`baked ${args[0]} into ${r.programs} program(s): .djmix(${settingsLiteral(r.settings)}); its sliders are back to neutral`);
  } else if (cmd === 'cancel') {
    const id = args[0];
    if (!id) throw new Error('usage: dj cancel <id|all>');
    const r = await call('POST', '/cancel', { id });
    if (!r.ok) throw new Error(r.error);
    console.log(r.removed.length ? `cancelled ${r.removed.map((i) => '#' + i).join(', ')}` : 'nothing cancelled (unknown id, or it already landed)');
  } else {
    console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 16).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  }
} catch (err) {
  // The prompt hook must never block or add noise when the server is down.
  if (flag('hook')) process.exit(0);
  const down = err?.cause?.code === 'ECONNREFUSED';
  console.error(down ? 'dj server is not running. Start it with: npm start' : `error: ${err.message}`);
  process.exit(1);
}

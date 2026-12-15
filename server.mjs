#!/usr/bin/env node
// Relay between the dj CLI and the player page. No dependencies.
//   page  <- GET /events (SSE)      commands
//   page  -> POST /report, /result  state and command results
//   cli   -> GET /state, POST /mark, /queue, /cancel, /save, /load
// Saved sets are written to sets/.
import http from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.DJ_PORT || 4321);
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(ROOT, 'web');
const STRUDEL = path.join(ROOT, 'node_modules/@strudel/web/dist');
const SETS = path.join(ROOT, 'sets');
const strudel = JSON.parse(await readFile(path.join(STRUDEL, '../package.json'), 'utf8')).version;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript' };

let page = null; // the SSE response of the connected player tab
let state = null; // last snapshot the page reported
let mark = null; // { cycle, t } when the last prompt arrived
let nextReq = 1;
const waiting = new Map(); // reqId -> resolve

// The page reports a few times a second; in between, run the clock forward.
function cycleNow() {
  if (!state) return 0;
  if (!state.started) return state.cycle;
  return state.cycle + ((Date.now() - state.t) / 1000) * state.cps;
}

// A mark only counts if a prompt hook set it recently and the clock has not
// been restarted since; otherwise "in N bars" counts from the moment of queueing.
const freshMark = () => (mark && Date.now() - mark.t < 120000 && mark.cycle <= cycleNow() ? mark : null);

const pageAlive = () => page && state && Date.now() - state.t < 3000;

function ask(msg) {
  if (!pageAlive()) {
    return Promise.resolve({ ok: false, error: `no player tab connected. Open http://localhost:${PORT}` });
  }
  const reqId = nextReq++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiting.delete(reqId);
      resolve({ ok: false, error: 'player tab did not answer within 15s' });
    }, 15000);
    waiting.set(reqId, (result) => {
      clearTimeout(timer);
      resolve(result);
    });
    page.write(`data: ${JSON.stringify({ ...msg, reqId })}\n\n`);
  });
}

async function body(req) {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data ? JSON.parse(data) : {};
}

async function writeSet(name, set) {
  if (!/^[\w.-]+$/.test(name) || name.startsWith('.')) throw new Error(`bad set name: ${name}`);
  await mkdir(SETS, { recursive: true });
  const file = path.join(SETS, name.endsWith('.json') ? name : `${name}.json`);
  await writeFile(file, JSON.stringify(set, null, 2) + '\n');
  return file;
}

async function serveFile(res, dir, rel) {
  const file = path.join(dir, rel);
  if (!file.startsWith(dir + path.sep)) return send(res, 403, { error: 'forbidden' });
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    send(res, 404, { error: 'not found' });
  }
}

function send(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = `${req.method} ${url.pathname}`;
  try {
    if (route === 'GET /events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': hello\n\n');
      page?.end(); // newest tab wins
      page = res;
      req.on('close', () => {
        if (page === res) page = null;
      });
      return;
    }
    if (route === 'POST /report') {
      state = await body(req);
      return send(res, 200, {});
    }
    if (route === 'POST /result') {
      const result = await body(req);
      waiting.get(result.reqId)?.(result);
      waiting.delete(result.reqId);
      return send(res, 200, {});
    }
    if (route === 'GET /state') {
      return send(res, 200, { ...state, strudel, connected: !!pageAlive(), cycle: cycleNow(), mark: freshMark() });
    }
    if (route === 'POST /mark') {
      mark = { cycle: cycleNow(), t: Date.now() };
      return send(res, 200, { ...state, connected: !!pageAlive(), cycle: mark.cycle, mark });
    }
    if (route === 'POST /queue') {
      const { code, spec, note } = await body(req);
      const result = await ask({ type: 'queue', code, spec, note, mark: freshMark()?.cycle });
      return send(res, 200, result);
    }
    if (route === 'POST /cancel') {
      const { id } = await body(req);
      return send(res, 200, await ask({ type: 'cancel', id }));
    }
    if (route === 'POST /autosave') {
      const { name, set } = await body(req);
      await writeSet(name, set);
      return send(res, 200, {});
    }
    if (route === 'POST /save') {
      const { name } = await body(req);
      const r = await ask({ type: 'save' });
      if (!r.ok) return send(res, 200, r);
      const file = await writeSet(name || r.name, r.set);
      return send(res, 200, { ok: true, file, segments: r.set.segments.length, endCycle: r.set.endCycle });
    }
    if (route === 'POST /bake') {
      const { track } = await body(req);
      return send(res, 200, await ask({ type: 'bake', track }));
    }
    if (route === 'POST /reset') {
      const { code } = await body(req);
      return send(res, 200, await ask({ type: 'reset', code }));
    }
    if (route === 'POST /load') {
      const { set } = await body(req);
      return send(res, 200, await ask({ type: 'load', set }));
    }
    if (req.method === 'GET') {
      if (url.pathname === '/') return serveFile(res, WEB, 'index.html');
      if (url.pathname.startsWith('/strudel/')) return serveFile(res, STRUDEL, url.pathname.slice('/strudel/'.length));
      return serveFile(res, WEB, url.pathname.slice(1));
    }
    send(res, 404, { error: 'not found' });
  } catch (err) {
    send(res, 500, { error: String(err?.message || err) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`dj: open http://localhost:${PORT} and press play`);
});

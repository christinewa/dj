// A saved dj set: the programs that played and the cycle each one took over at.
// Replaying it means putting the same segments back on the timeline.
//
//   { format: 'dj-set', version: 1, endCycle, segments: [{ from, cps?, note?, code }] }
//
// segments[0].from is 0 and always carries a cps; a later segment carries one
// only if its program sets the tempo.

export const FORMAT = 'dj-set';
export const VERSION = 1;

// history: every segment of the take, sorted by `from` (the base has -Infinity).
// Only what had landed by `endCycle` is kept.
export function buildSet(history, endCycle, { startCps, ...meta } = {}) {
  const segments = [];
  for (const s of history) {
    if (s.end || s.from > endCycle) continue;
    const seg = { from: Math.max(s.from, 0) };
    if (s.cps !== undefined) seg.cps = s.cps;
    if (s.note) seg.note = s.note;
    seg.code = s.code;
    // an edit at cycle 0 replaces the base, but the base's tempo still holds
    const prev = segments.at(-1);
    if (prev?.from === seg.from) {
      segments.pop();
      if (seg.cps === undefined && prev.cps !== undefined) seg.cps = prev.cps;
    }
    segments.push(seg);
  }
  if (!segments.length) throw new Error('nothing to save');
  if (segments[0].cps === undefined) segments[0] = { from: 0, cps: startCps ?? 0.5, ...segments[0] };
  return { format: FORMAT, version: VERSION, ...meta, endCycle, segments };
}

// Validate a parsed set file. Returns { segments, endCycle } or throws.
export function parseSet(set) {
  if (set?.format !== FORMAT) throw new Error('not a dj set file');
  if (set.version !== VERSION) throw new Error(`unsupported dj set version ${set.version}`);
  const { segments, endCycle } = set;
  if (!Array.isArray(segments) || !segments.length) throw new Error('set has no segments');
  let last = -1;
  segments.forEach((s, i) => {
    const where = `segment ${i + 1}`;
    if (!Number.isFinite(s?.from) || s.from <= last) throw new Error(`${where}: "from" must be a cycle after the previous segment's`);
    if (typeof s.code !== 'string' || !s.code.trim()) throw new Error(`${where}: no code`);
    if (s.cps !== undefined && !(Number.isFinite(s.cps) && s.cps > 0)) throw new Error(`${where}: bad cps`);
    last = s.from;
  });
  if (segments[0].from !== 0) throw new Error('the first segment must start at cycle 0');
  if (!Number.isFinite(endCycle) || endCycle <= last) throw new Error('"endCycle" must be after the last segment');
  return {
    segments: segments.map(({ from, cps, note, code }, i) => ({ from, cps: cps ?? (i ? undefined : 0.5), note, code })),
    endCycle,
  };
}

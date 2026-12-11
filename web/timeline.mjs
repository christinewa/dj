// The temporal layer: one stable Pattern that plays a list of "segments",
// each a compiled Strudel pattern that takes over at a given cycle.
//
// The scheduler queries this pattern in small windows. A window that straddles
// a segment boundary is split at the boundary, so a queued edit lands exactly
// on its cycle no matter when JS timers fire.
//
// Strudel classes are passed in so the same code runs in the browser bundle
// and in Node tests.

export function createTimeline({ Pattern, TimeSpan, Fraction }) {
  // sorted by `from` (a cycle number); segs[0].from is -Infinity once set
  let segs = [];

  const activeAt = (cycle) => {
    let found = segs[0];
    for (const s of segs) {
      if (s.from <= cycle) found = s;
      else break;
    }
    return found;
  };

  const pattern = new Pattern((state) => {
    if (!segs.length) return [];
    const { begin, end } = state.span;
    const b = begin.valueOf();
    const e = end.valueOf();
    const cuts = segs.map((s) => s.from).filter((f) => f > b && f < e);
    const points = [begin, ...cuts.map((c) => Fraction(c)), end];
    const haps = [];
    for (let i = 0; i < points.length - 1; i++) {
      const seg = activeAt(points[i].valueOf());
      haps.push(...seg.pattern.query(state.setSpan(new TimeSpan(points[i], points[i + 1]))));
    }
    return haps;
  });

  return {
    pattern,
    segments: () => segs,
    activeAt,
    // Add a segment. The first one ever added becomes the base (plays from the start).
    add(seg) {
      if (!segs.length) seg = { ...seg, from: -Infinity };
      // a new edit at the same cycle replaces the old one
      segs = segs.filter((s) => s.from !== seg.from);
      segs.push(seg);
      segs.sort((a, b) => a.from - b.from);
      return seg;
    },
    remove(id) {
      const hit = segs.find((s) => s.id === id && s.from !== -Infinity);
      if (hit) segs = segs.filter((s) => s !== hit);
      return hit;
    },
    // Forget segments that can no longer be heard: everything before the one
    // active at `cycle`.
    prune(cycle) {
      const live = activeAt(cycle);
      const dropped = segs.filter((s) => s.from < live.from);
      segs = segs.filter((s) => s.from >= live.from);
      return dropped;
    },
    // Replace everything with `list` (sorted by `from`); its first segment becomes the base.
    load(list) {
      segs = list.map((s, i) => (i ? s : { ...s, from: -Infinity }));
      return segs;
    },
  };
}

// Decide which cycle an edit lands on.
//   spec.mode: 'now' | 'next' | 'in' | 'at'
//   horizon: cycles the scheduler has already queried; nothing can land before it
// Returns { from, slipped }.
export function resolveTarget(spec, { now, horizon, mark }) {
  const quantize = spec.quantize > 0 ? spec.quantize : 4;
  if (spec.mode === 'now') return { from: horizon, slipped: false };
  let target;
  if (spec.mode === 'next') target = Math.floor(now + 1e-9) + 1;
  else if (spec.mode === 'in') target = Math.round((mark ?? now) + spec.bars);
  else if (spec.mode === 'at') target = spec.cycle;
  else throw new Error(`unknown timing mode: ${spec.mode}`);
  if (target > horizon) return { from: target, slipped: false };
  // Missed it: land on the next phrase boundary instead of mid-phrase.
  const from = (Math.floor(horizon / quantize) + 1) * quantize;
  return { from, slipped: true, wanted: target };
}

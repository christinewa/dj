# dj

Live-code Strudel by talking to a coding agent (Claude Code or Codex). The user describes a musical change; you write
Strudel and queue it to land on a bar line while the music keeps playing.

## Pieces

- `server.mjs`: relay, `npm start`, serves the player at http://localhost:4321.
- `web/`: the player tab. It runs Strudel and owns the clock and the edit queue
  (`web/timeline.mjs` is the deterministic timing layer).
  `web/set.mjs` is the saved-set format.
- `bin/dj.mjs`: the CLI you use to read state and queue edits.
- Prompt hook: `.claude/settings.json` (Claude Code) and `.codex/hooks.json` (Codex) both
  run `bin/dj.mjs mark --hook` when a prompt arrives. It stamps the cycle and prints the
  live state into your context.

The Strudel code never contains the arrangement. It only describes what plays now;
future changes live in the queue.

## Making a musical change

1. `node bin/dj.mjs state` to read the live code, the clock and the queue.
2. Write the **complete new program** (not a diff) and queue it:

   ```sh
   node bin/dj.mjs queue --in 8 --note "drop the bass" <<'EOF'
   setcpm(120/4)
   $: s("bd*4")
   EOF
   ```

3. Read the reply. `REJECTED` means the code failed to compile or failed a check (see
   "Checks" below) and nothing changed: fix it and queue again. A `slipped` note means
   the target bar had passed and the edit moved to the next phrase boundary: tell the
   user. `WARNING` lines and the layer summary (`+` new or changed, `-` gone) are there
   to read: make sure you only changed what you were asked to.

Timing flags:

- `--in N`: N bars after the user's prompt arrived (the prompt hook stamps that
  moment, so your thinking time does not push the edit late). Use this for "in 8 bars".
- `--next`: the next bar line. The default, and right for "now"-style requests.
- `--at C`: absolute cycle C.
- `--now`: immediately, mid-bar.
- `--quantize Q`: phrase length used when a missed target slips (default 4).

`node bin/dj.mjs cancel <id|all>` removes queued edits that have not landed.

`node bin/dj.mjs reset` starts a fresh set: it stops the player (autosaving the old
take if it was edited), drops the queue and replaces the program with silence
(`--file F` to start from other code). Only run it when the user asks for a new set.

## Transitions

- Size the transition to the change. Adding or tweaking one layer: one edit on the
  next bar. Replacing several layers, changing key or changing tempo by more than
  ~8 bpm: stage it as several queued edits, one every 4 bars.
- Default to gradual: fade layers out before removing them, bring new ones in quiet
  and filtered, change harmony last and on a phrase boundary.
- Only hard-cut when the user asks for a drop or a cut. Then land on an 8- or 16-bar
  boundary and set it up in the bar before (drop the kick, filter sweep or fill).
- Say in the reply how long the transition takes and when it finishes.

## Saving and replaying a set

A set is one take, from start to stop: every program that landed and the cycle it
landed on (`web/set.mjs` describes the JSON). Prompts, rejected edits and cancelled
edits are not in it.

- `node bin/dj.mjs save [name]` writes the take so far to `sets/<name>.json`. The
  "save set" button in the player downloads the same file.
- Any take that was edited is also autosaved to `sets/set-<start time>.json` every few
  seconds and on stop. `sets/` is gitignored.
- `node bin/dj.mjs load <file>` (or "load set" in the player) stops what is playing and
  replays the set from cycle 0. A set with a program that does not compile is rejected
  whole. If the reply says to press start, ask the user to: the tab needs a click first.
- A loaded set is ordinary queue entries ending in an "end of set" marker, where
  playback stops. To take over partway, `cancel all` and queue as usual; the result is
  a new take and is saved as its own set.
- With a long queue, `state` prints only the next 3 programs in full; `state --full`
  prints all of them.

## Checks

Every queued edit is checked before it can land (`web/lint.mjs`).

Rejected, because none of these are ever a creative choice:

- the program throws when played through the phrase it lands in;
- a sound name that is not loaded (it would play nothing);
- a NaN or infinite value.

Rejected unless declared: a layer whose loop (its rhythm, notes and sounds, ignoring
effects) does not line up with the 4-bar phrase. A loop lines up if it divides 4 bars
(1/8, 1/4, 1/2, 1, 2, 4) or is a whole number of phrases (8, 12, 16). Odd meters and
polymeters are welcome. Declare them with a comment line, and keep it while they play:

- `// dj: meter 10/4`: allows loops that are whole bars of 10/4 (2.5, 5, 10 cycles).
- `// dj: loop 3`: allows a 3-bar loop (and its multiples).

Warnings:

- new material lands partway through its own loop (the warning names its loop starts);
- `.late(N)` or `.early(N)` is a whole number of the layer's loops, so it does nothing.

Time in Strudel is absolute: a pattern is a function of the cycle number and does
**not** restart when an edit lands. A loop of N bars starts from the top only on cycles
divisible by N. To bring a 4-bar progression in from its first chord, land on a
multiple of 4; to bring a 2.5-bar loop in from the top, land on a multiple of 5 (the
first whole bar where it restarts) or accept starting mid-loop.

## Rules

- One bar means one Strudel cycle. Keep it that way: set tempo with `setcpm(bpm/4)`
  and write patterns so one cycle is one 4/4 bar.
- Base each edit on the code that will be playing when it lands: the last queued
  program before your target cycle, or the live code if the queue is empty.
- Keep every `$:` line the user did not ask to change exactly as it is.
- Be quick. Long deliberation is how targets get missed.
- A queued `setcpm` takes effect at the edit's cycle, to within one scheduler tick.
- Drum samples come from the dirt-samples set (`bd sd hh cp lt mt ht`; the open hat
  is `ho`, closed `hc`; there is no `rim` or `oh`); synths are
  `sawtooth square triangle sine`. An unknown name is rejected.

## Tests

`npm test` covers the timing layer and the checks.

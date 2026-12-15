# dj

Live-code Strudel by talking to a coding agent (Claude Code or Codex). The user describes a musical change; you write
Strudel and queue it to land on a bar line while the music keeps playing.

## Pieces

- `server.mjs`: relay, `npm start`, serves the player at http://localhost:4321.
- `web/`: the player tab. It runs Strudel and owns the clock and the edit queue
  (`web/timeline.mjs` is the deterministic timing layer).
  `web/set.mjs` is the saved-set format.
  `web/mixer-ui.mjs` draws the mixer into the code view: marks at the right of each
  track's row, sliders that open under it, and a Cmd-K palette to open a track by name.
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
   kick: s("bd*4")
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

You can queue many future edits in one turn, even while earlier edits are pending.
For example, if cycle 120 is still ahead, you can issue three queue commands now
with `--at 120`, `--at 124` and `--at 144`. Each takes a complete program and
lands independently at its target cycle.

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
  whole. If the reply says to press play, ask the user to: the tab needs a click first.
- A loaded set is ordinary queue entries ending in an "end of set" marker, where
  playback stops. To take over partway, `cancel all` and queue as usual; the result is
  a new take and is saved as its own set.
- With a long queue, `state` prints only the next 3 programs in full; `state --full`
  prints all of them.

## The mixer

The player has a mixer the user drives by hand: per track volume, a one-knob filter
(left low-pass, right high-pass), reverb amount, delay amount, mute and solo; master
volume and filter. It is applied on top of the code as notes play, so it reaches every
program, including ones queued before the move. `dj state` and the prompt hook show
it under "mixer" with the user's recent moves.

- Reverb and delay above ×1 add to the track, even one whose code has none. The filter
  sweeps from the track's own cutoff, so the Hz figure shown is what an unfiltered
  track gets; a track with `.lpf(500)` ends up lower.
- It is read-only for you. Do not copy its values into the code (a track at volume
  ×0.6 with `.gain()` lowered to match would play at 0.36), and do not undo it.
- Treat the moves as taste: if the user keeps pulling the reverb down, write drier new
  material; if they muted the hats, bring hats back sparingly or ask.
- "Bake" (a button per track, or `node bin/dj.mjs bake <track>` when the user asks)
  writes a track's settings into the code of the playing and queued programs as
  `.djmix({...})` and sets its sliders back to neutral, without changing the sound.
  Keep `.djmix(...)` calls as they are when you edit a track.
- Removing or renaming a track the user has mixed loses their settings for it: the
  queue reply warns. Do it only when the user asked for that track to go.

## Checks

Every queued edit is checked before it can land (`web/lint.mjs`).

Rejected, because none of these are ever a creative choice:

- an unnamed (`$:`) layer, a name starting with `S`, or two tracks with one name;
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
- Name every layer: `bass: note(...)`, not `$: note(...)`. Lowercase names (Strudel
  reads a name starting with `S` as solo), one track per name, and keep a track's
  name from one program to the next: the mixer follows tracks by name.
- Keep every track the user did not ask to change exactly as it is.
- Be quick. Long deliberation is how targets get missed.
- A queued `setcpm` takes effect at the edit's cycle, to within one scheduler tick.
- Drum samples come from the dirt-samples set (`bd sd hh cp lt mt ht`; the open hat
  is `ho`, closed `hc`; there is no `rim` or `oh`); synths are
  `sawtooth square triangle sine`. An unknown name is rejected.

## Sharing a set

`share/` is the player as a static site: the page is `web/index.html` itself with its
bottom bar taken out at build time ("load set" moves to the top left corner), running `share/player.js` in place of `web/app.js`.
Same wheel, code view and mixer (bake included); no queue commands and no server. Do
not give it a look of its own: what changes in `web/` is what gets shared. `bin/share.mjs` puts sets on it.

- `node bin/share.mjs add <name> [--title T]` publishes the program playing now as an
  endless loop (`loop: true` in the set). The mixer as it is set now goes into the set
  as `mix`: the page's sliders start there and each listener can move them. The code
  stays as written and the live sliders are not touched.
- `node bin/share.mjs add <name> --file sets/x.json` publishes a whole saved take, played
  once. A saved take does not carry the mixer.
- Samples a set loads from `http://localhost:4321/samples/` exist only on this machine.
  `share/samples.json` maps a local file name to the public URL of the same file (the
  `orbit*` piano notes are Salamander samples hosted by Tone.js); the page plays those
  from there, for published sets and for files opened with "load set". Add to the map
  rather than publishing audio. A sample with no public home has to be committed in
  `web/samples/` to be heard: ask the user first.
- `node bin/share.mjs build` writes the site to `share/dist` (gitignored): deploy that
  folder to any static host. `list` and `remove <name>` manage `share/sets/`.
- The page opens the first set in `share/sets/index.json`; a link ending in `#<name>`
  opens that one. "load set" in the top left corner (or dropping a file on the page)
  plays a set file of the listener's own.
- Deploying makes the set public: do it only when the user asks.

## Tests

`npm test` covers the timing layer and the checks.

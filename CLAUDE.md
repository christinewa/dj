# dj

Live-code Strudel by talking to Claude. The user describes a musical change; you write
Strudel and queue it to land on a bar line while the music keeps playing.

## Pieces

- `server.mjs`: relay, `npm start`, serves the player at http://localhost:4321.
- `web/`: the player tab. It runs Strudel and owns the clock and the edit queue
  (`web/timeline.mjs` is the deterministic timing layer).
- `bin/dj.mjs`: the CLI you use to read state and queue edits.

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

3. Read the reply. `REJECTED` means the code failed to compile and nothing changed:
   fix it and queue again. A `slipped` note means the target bar had passed and the
   edit moved to the next phrase boundary: tell the user.

Timing flags:

- `--in N`: N bars after the user's prompt arrived (the prompt hook stamps that
  moment, so your thinking time does not push the edit late). Use this for "in 8 bars".
- `--next`: the next bar line. The default, and right for "now"-style requests.
- `--at C`: absolute cycle C.
- `--now`: immediately, mid-bar.
- `--quantize Q`: phrase length used when a missed target slips (default 4).

`node bin/dj.mjs cancel <id|all>` removes queued edits that have not landed.

## Transitions

- Size the transition to the change. Adding or tweaking one layer: one edit on the
  next bar. Replacing several layers, changing key or changing tempo by more than
  ~8 bpm: stage it as several queued edits, one every 4 bars.
- Default to gradual: fade layers out before removing them, bring new ones in quiet
  and filtered, change harmony last and on a phrase boundary.
- Only hard-cut when the user asks for a drop or a cut. Then land on an 8- or 16-bar
  boundary and set it up in the bar before (drop the kick, filter sweep or fill).
- Say in the reply how long the transition takes and when it finishes.

## Rules

- One bar means one Strudel cycle. Keep it that way: set tempo with `setcpm(bpm/4)`
  and write patterns so one cycle is one 4/4 bar.
- Base each edit on the code that will be playing when it lands: the last queued
  program before your target cycle, or the live code if the queue is empty.
- Keep every `$:` line the user did not ask to change exactly as it is.
- Be quick. Long deliberation is how targets get missed.
- A queued `setcpm` takes effect at the edit's cycle, to within one scheduler tick.
- Drum samples come from the dirt-samples set (`bd sd hh cp rim lt mt ht` and more);
  synths are `sawtooth square triangle sine`.

## Tests

`npm test` covers the timing layer.

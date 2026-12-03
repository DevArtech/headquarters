# A pilot's log

A canvas window, `pilotlog {session}`, showing what the pilot on a session is thinking, saying and doing, beside its `desktop` window.

## Running a pilot

```
node ~/cua-win/pilot.mjs <session> goal.txt
node ~/cua-win/pilot.mjs <session> < goal.txt
```

`<session>` is the short name `x` of the VM `HQ-Session-x`, already running. The runner starts `claude -p` with only the desktop tools, a clean
environment (`HOME`, `PATH`, `USER`, `MCP_TOOL_TIMEOUT`, `HQ_PILOT_SOCKET`) and an empty working folder, so the pilot inherits no tokens and no project's
instructions or memory. It reads `HQ_DATA_DIR`, `HQ_SECRETS_DIR` and `HQ_PILOT_SOCKET` from its environment and then HQ's `.env`, and nothing else from
that file. It prints the final report and token totals, and exits 0 if the pilot succeeded. Ctrl-C or SIGTERM stops the pilot and still ends the log.

## Who can run one

G.A.R.T.H.'s pilot tools (`apps/hq/src/pilot.ts`) are `pilot_start`, `pilot_status`, `pilot_message`, `pilot_stop` and `pilot_close`. Since
2026-11-26 they run in any of its own turns: the operator's, an `[event]` and a `[scheduled]` one. In every one of those turns they work as in
the operator's: the same session names, the same goal, and logins fill. A card still needs the operator's phone tap, because that step is in
`credentials.ts`, not in this gate. The tools don't run outside a turn, and they don't run for a caller without the bridge key. Every other
integration tool is gated as before. A guest's channel keeps its own rules (`guests.ts`). Those rules are: `guest-<random>` sessions, one at a
time, every fill refused, the operator told by push, and no `pilot_message`.

## Changing a running pilot's job

`pilot.mjs` reads its goal once, at the start, with stdin closed, so nothing can reach a pilot while it runs. `pilot_message {session, message}`
does the nearest thing without changing the runner. It stops the pilot by its PID and waits up to 10 s for it to end its log. Then it adds the
message to `<session>-goal.txt` as "Update n" and starts a fresh pilot on the same session. The screen stays as the old pilot left it. The update
wins over anything above it that it disagrees with, and the new pilot is told to look at the screen first. The new pilot knows the goal and every
update, but nothing else of the earlier run, such as what it read or tried. `pilot_status` then reports only the new run. Updates stop being
accepted once the goal file passes 16,000 characters.

A real message into a running pilot would mean changing `pilot.mjs`: run `claude -p --input-format stream-json`, keep its stdin open, and feed it
messages from a file or a socket that HQ writes to. That runner isn't in this repo.

## Pieces

| File | Part |
|---|---|
| `~/cua-win/pilot.mjs` | The runner, which writes the log |
| `apps/hq/src/pilot-events.ts` | The stream to simple events, and the filter on every piece of text |
| `apps/hq/src/pilot-log.ts` | Reading the log, by cursor |
| `GET /api/canvas/desktop/:session/log` | `api.ts`. Cookie only, and only for a session a `pilotlog` window names |
| `PilotLogWindow` in `Canvas.tsx`, `PilotLogView.tsx`, `apps/web/src/pilot-log.ts` | The window |

Files are `<data>/pilot-logs/<session>.jsonl` (lower case, mode 600), and `<session>.pid` while the runner is alive. A log at half its 5 MB cap
moves to `<session>.1.jsonl` when the next run starts. Otherwise a new run adds to it. Past the cap, only the last event is written.

## What gets in

Only what `pilot-events.ts` lists: the pilot's text, real thinking text if the stream has any (often it has none), each tool's readable arguments, failures
and refusals, what a fill said, and the outcome, turns, time and tokens. Not images, signatures, session ids or stray arguments. A fill's action holds its
name alone. Text shaped like a token or a card number becomes `[hidden]`, by pattern, so that's a net and not a guarantee.

**Typed text is in the log**, up to 200 characters, unless the call is marked `sensitive`, which `mcp.mjs`'s `type` has no way to do yet. The pilot's own
audit file keeps only a length. So a password put in a goal for the pilot to type would show here, and in `pilot-logs/`.

The "waiting for your approval" line is written when a card's fill is asked for, from HQ's names and kinds. HQ checks the page first, so a refusal can follow
it straight away without the phone having been asked.

A pilot that meets a human check (a CAPTCHA, Cloudflare's box, "press and hold") hands it over with its `human_check` tool and writes
`HUMAN CHECK NEEDED: <address> | <what>`. Its input tools are refused until the check ends. The runner logs a `humancheck` event and the
tool call. The window shows it as a **HUMAN CHECK** row with a banner. HQ pushes to the phone and gives the operator's page control of
the session until it clears: [pilot-human-check.md](pilot-human-check.md).

## When a run ends

However a run ends, HQ tells G.A.R.T.H. and the operator exactly once. That covers a report of success or failure, a stop, a runner that
died without writing a last event (a crash), and a run that never started. `PilotLogWatch` (`apps/hq/src/pilot-human-check.ts`) looks
every 2 seconds. `pilotEndMessages` writes what's said:

| Outcome | Notification | Push |
|---|---|---|
| success | info, "Pilot finished: x" | no |
| stopped (pilot_stop, pilot_close, Ctrl-C) | info, "Pilot stopped: x" | no |
| error (the pilot failed, ran out of turns, exited without a report) | warn, "Pilot failed: x" | yes |
| crashed (the runner died with no last event, including before its first one) | warn, "Pilot crashed: x" | yes |
| unstarted (the gate couldn't be set up, or `pilot_start`'s session browser never came up) | warn, "Pilot didn't start: x" | yes |
| success, but a human check timed out during the run (in the log, or the gate file closed as timed out during the run) | warn | yes |

**Which runs.** `pilot-launch.sh` appends a line to `<session>.launches.jsonl` (mode 600) for every run it starts, before anything can
fail: an id (`<ms>-<pid>`), the time, its PID (which becomes the runner's) and the channel that asked. A failed start adds
`{"id", "failed": "gate" | "browser"}`. The log's `start` events add any run started some other way. A start belongs to the newest launch
before it that has none yet. A run has ended when its log has an `end`, a later run has begun, its launch failed, or its process is gone.

**Which channel.** The one recorded at launch: `HQ_PILOT_CHANNEL`, which `pilot_start` sets, or else `HQ_CHANNEL`, which G.A.R.T.H.'s own
shell has (`garth-cc.ts`), so a skill it runs, such as `lunch.sh`, passes it on. `pilot_close` deleting the session's `.hq.json` doesn't
lose it. A run started some other way uses `pilot_start`'s record if there is one. Only when no channel is known, or the one known has
been deleted, does it go to General. The [event] says the session, the outcome, the turns and time, the report and `(run <id>)`. A report
over 2000 characters is cut, with a pointer to the pilotlog window and `pilot_status`. The notification shows the first 300 characters.

**Exactly once.** Each run is told in two steps, the [event] and the notification, and each step is marked in `<session>.announced.jsonl`
(mode 600): `sending`, then `done`, each line flushed (`fsync`). A step is delivered and HQ's state saved between the two lines,
synchronously, with `world.saveNowOrThrow`: unlike `saveNow`, which logs a failed write and carries on (and still does for everything
else), it throws, so a step whose state didn't reach the disk isn't marked `done`. A run is told until both steps are `done`; a step that
throws is tried again at the next look, and the steps already done aren't repeated. Before sending a step marked `sending`, the watcher
asks whether it landed: this HQ handed it over already, the [event] is still queued or running with its `(run <id>)`, or a notification
carries the run's id (`runId`). If so, the state is saved again (strictly) and it is marked done; if not it is sent. A restart finds
every run not yet done, in every session, however many and however long ago, whether `pilot-launch.sh` started it or not.

**History, once.** The first time the watcher looks (no `_announce-history.json` yet), the runs already ended in `pilot-logs/` aren't told
one by one: each is marked in its ledger as `done` with `historical: true`, and the operator gets one info notice, "N earlier pilot runs
marked as history", naming the sessions. `_announce-history.json` goes `marking` → `marked` → `done`, each written whole and flushed, so a
crash resumes where it stopped and the notice goes once (it carries `runId: history-<time>`, which is how it's found again). Which runs
are history is decided once, at that first look, and saved in `marking` by their run ids (`keys`, per session) before any ledger is
touched: exactly the runs whose end was already known then. A resumed marking marks those ids and no others. If that first save
fails, the set worked out at the first look is kept in memory and the same set is saved on the next try, not worked out again. So a
run still going at the first look is never history, even if it crashes before the marking is saved or finished (its end would then
date from its start, before the first look): it is told on its own when it ends. Until this is done, nothing is told one by one.

`pilot-logs/` also holds the handoff's audit file, `_handoff-audit.jsonl`, named so that no session can have it, and the input workers'
control tokens, `_handoff-control/<session>`, with each running pilot's `_handoff-control/<session>.alive` (its runner's PID and start
time, tidied away after it exits, though the worker checks the process itself; [pilot-human-check.md](pilot-human-check.md)). It also holds each session's gate file, `<session>.gate.json`, and `<session>.gate-proxy`,
which says when the gate last came up.

## Text is untrusted

The pilot reads whatever is on a screen, so all of this is shown as React text: no HTML, no links, nothing that opens. The route filters each line again.

## On the canvas

A tap focuses the window, as a frame's does, and only then do the wheel and a finger scroll it; press Release or tap the strip to go back. It follows the
newest line until scrolled up. "Session ended" means a report has been written, the runner has died without one, or a `desktop` window's capture has found the
VM gone. Without a `desktop` window nothing watches the VM itself.

If neither window is given a place, each page puts the log directly to the right of the screen when it fits. If the graph's corner is in the way it goes just
below that, made shorter if need be, down to 360 pixels. Otherwise it's scattered like any other window.

## Proof

`apps/hq/test/pilot-log.test.ts`, with a stand-in `claude`. `apps/hq/test/browser/pilot-log-check.ts [screenshot-dir]` shows the window in Windows Edge with
fake events, on a sandbox HQ. The end of a run is tested in `apps/hq/test/pilot-human-check.test.ts`:
- the messages for each outcome;
- one announcement over many polls and a restart;
- a second run told again;
- a crash with its pid file kept or removed;
- a restart mid-run that finds the end with the pid file gone;
- a check the gate timed out during the run, which makes the end a pushed warning;
- the first boot: the runs already there marked as history in one notice, once, a cut-short first boot resumed, and every run after it
  told, launch record or not; a run alive at the first look that crashes while the marking is cut short told on its own, not as history;
- a step whose save failed: not marked told, found again by the run's id, not sent twice; and `saveNowOrThrow` throwing where `saveNow`
  doesn't;
- a sandbox HQ posting "Pilot crashed" exactly once, with the run's id in the notice.

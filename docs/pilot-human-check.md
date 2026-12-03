# Human checks: the pilot hands them over

When a pilot meets a human-verification challenge, it never tries to solve it. That covers a Cloudflare "Verify you are human" box or
Turnstile, a CAPTCHA, "press and hold", and any other bot check. It hands the check to the operator. Until the check ends, code refuses
the pilot's input tools, so it can only look at the screen and wait.

## How it goes

1. **Every pilot starts the same way.** `pilot_start` (`apps/hq/src/pilot.ts`) and the order-lunch skill
   (`.claude/skills/order-lunch/lunch.sh`, its `launch()`) both start a pilot through `apps/hq/src/pilot-launch.sh`. It records the run
   and the channel that asked in `<session>.launches.jsonl` ([pilot-log.md](pilot-log.md), "When a run ends"), then runs
   `pilot-gate.ts prepare`, which does four things:
   - puts `PILOT_HUMAN_CHECK_RULES` at the top of the goal, once;
   - closes any check a last run left open;
   - ends any skip of a page a last run's check timed out on;
   - writes a small `claude` into `~/cua-win/run/<session>-gate-bin/`.

   The launcher then writes its PID and becomes the runner (`~/cua-win/pilot.mjs`), with that folder first on `PATH`. If any of this
   fails, no pilot starts, and the run is recorded as never started, so it's told. Just before, it writes the runner's PID and start
   time (field 22 of `/proc/<pid>/stat`, which `exec` keeps) to `pilot-logs/_handoff-control/<session>.alive` as `<pid> <start>` (mode
   600, by rename) and leaves a small watcher behind that waits for that PID to end (woken by the kernel through a pidfd when `python3`
   has one, else looking every 100 ms). When it ends, the watcher deletes the alive file with a plain `rm` if the file still names that
   PID (a newer run's is left alone). That is tidying only: the operator's input worker looks at the named process itself, by PID, before
   every step, so input stops with the runner itself, not when the file goes. Then it runs `pilot-gate.ts ended`: the run's open check
   closes as ended and the operator's control token is revoked, without waiting for HQ.
2. **The gate sits between the pilot and its tools.** The runner starts `claude` with `--mcp-config`. Our `claude` rewrites that config so
   the `desktop` server (`~/cua-win/mcp.mjs`) is reached only through `pilot-gate.ts proxy`. Then it starts the real `claude`. The pilot
   has no other tools (`--tools ""`, `--strict-mcp-config`), so every tool call goes through the proxy. The proxy:
   - adds a `human_check` tool;
   - while a check is open, answers every call except `screenshot`, `wait`, `list_credentials` and `human_check` with a refusal. The
     call never reaches the tool server;
   - caps `wait` at 15 s, the tool server's own cap;
   - closes the check as timed out once it has been open for 10 minutes.
3. **The pilot signals.** It calls `human_check {action: "needed", url, what}`, which opens the check in
   `data/pilot-logs/<session>.gate.json`. It also writes `HUMAN CHECK NEEDED: <address> | <what>`. If it only writes the line, the runner
   logs a `humancheck` event and HQ opens the gate itself, at the watcher's next look (within 2 s).
4. **The pause and the timeout are code.** Each `human_check` call blocks in the proxy for up to a minute, well inside the runner's
   200 s tool timeout. It returns when the check ends, with one of these answers:
   - `CLEARED`: carry on;
   - `TIMED OUT`: skip the page and say so in the report;
   - `STILL OPEN`: call `wait` again.

   The pilot may close the check itself with `action: "cleared"`, but only after a screenshot it asked for since the check opened has
   come back with a picture: the proxy notes it from the tool server's answer, not the request, so one that failed, errored or hasn't
   returned yet doesn't count. A `HUMAN CHECK TIMED OUT` line from the pilot ends nothing.

   **The skip is code too.** A timeout leaves `skip` in the gate file, with the page's address. Until it's gone, the proxy refuses
   every tool but screenshot, wait, list_credentials and human_check, except the one way off the page: `key` `ctrl+l` (or `alt+d`, `f6`)
   to focus the address bar, `ctrl+a`, `type` of a web address on another page (a different host or path from the skipped one), then
   `key` `enter` (or a newline at the end of the typing). The pilot can also just finish and report. What it can't do is act on the page
   that timed out.

   Each step of the way out goes on to the tool server, but the skip moves on only when the tool server answers that step with a
   success: a failed or errored focus, typing or Enter leaves it where it was, and while a step waits for its answer nothing else that
   acts goes. When the focus key has worked, the proxy notes the page the browser shows (`skip.from`), which is the timed-out page. After
   Enter has worked the skip is `entered`, not gone: it ends only once the browser shows another page, neither the timed-out address nor
   `skip.from`. The proxy learns which page shows from the browser itself, through the session's censor daemon (op `page`, the top
   page's origin and path as the debugging protocol reports it, in `censor-finder.ts` `topPage`). It looks a few times after Enter, and
   again at each screenshot or wait. If the typed address went into the page rather than the bar, the page doesn't change and the skip
   holds; the address bar's key starts the way out again. If the page can't be told (no daemon, or one older than the `page` op), the
   skip holds too, and the pilot finishes and reports. A newer check on the same page, and the pilot's own `cleared` of it, keep the skip;
   the operator's **Done** ends it, as does the next run's `prepare`.
5. **HQ acts on it.** `PilotLogWatch` (`apps/hq/src/pilot-human-check.ts`) reads each running pilot's log and gate file every 2 s. On a
   new check it sends:
   - a warn notification, **"Human check needed: <session>"**, which pushes;
   - an `[event]` to G.A.R.T.H. in the channel the run's launch recorded (else General), telling it never to try the check;
   - the check's state to the `desktop` window (an amber strip) and the `pilotlog` window (a banner and a **HUMAN CHECK** row).

   After an HQ restart, an open check is picked up again. It pushes again only if it's under a minute old. A check closed before the
   restart stays closed.
6. **The operator does it**, from either place:
   - **On the PC:** **Open on PC** runs `apps/hq/src/desktop-console.ps1`, which opens `vmconnect.exe` for the session on the PC's desktop.
   - **From anywhere:** while control is on (during the check only), a layer over the `desktop` window sends input to the VM:
     - a quick tap or click is a left click at the same point of the VM's screen;
     - a press held still for 0.35 s is a press and hold: the button goes down, and up when the finger or mouse button lifts;
     - a right mouse button, or **Right** then a tap on a phone, is a right click;
     - the bar sends Enter, Tab, Esc, Backspace, Space and up to 64 characters of text.

   The picture is the same censored live view.
7. **It ends** with any of these:
   - the operator's **Done**;
   - the pilot's `cleared` after a screenshot;
   - the end of the run, or its runner dying;
   - 10 minutes.

   The gate opens and the operator's control goes off at the same moment. On a timeout, the phone gets an info notification and
   G.A.R.T.H. an `[event]`. The run's end is then a pushed warning ([pilot-log.md](pilot-log.md)).

**Control exists only during a check, for that session.** There is no other way to get it: **Take control** with no check open is
refused (409), and the button only shows during one. **Hand back** during a check turns control off, but the check and the gate stay as
they are; **Take control** turns it on again. Control ends with the check, whichever way it ends, and HQ doesn't wait for its watcher to
notice: every read of the state, the last look before an input goes included, checks that the gate file is still open with the check's
epoch and that the session's runner is still alive (`runnerAlive`), and ends the check there if not.

```
none ──pilot: human_check / NEEDED──▶ needed, gate shut, control on ──Done / pilot cleared / run ended / runner gone / 10 min──▶ none, gate open, control off
                                        └─Hand back─▶ needed, control off ─Take control─▶ needed, control on
none ──Take control──▶ refused
```

## Routes

All of these take the signed-in page's cookie and nothing else, from the page's own fetch, and only for a session a canvas window shows.

| Route | |
|---|---|
| `GET /api/canvas/desktop/:session/censor` | Also returns `handoff` (with `maxHoldMs` and `holding`), so the desktop window learns of a check from the poll it already makes |
| `GET /api/canvas/desktop/:session/log` | Also returns `handoff`, for the log window's banner |
| `POST /api/canvas/desktop/:session/control` `{on}` | Take control or Hand back, during an open check only (409 otherwise) |
| `POST /api/canvas/desktop/:session/done` | The operator has done the check: it closes, and the pilot's tools work again |
| `POST /api/canvas/desktop/:session/input` | `{kind:"click",x,y,button?}`, `{kind:"down",x,y,button?}`, `{kind:"up",button?}`, `{kind:"key",keys}` or `{kind:"type",text}` |
| `POST /api/canvas/desktop/:session/console` | Open the Hyper-V console on the PC |

## Getting input to the VM

Input goes through `apps/hq/src/handoff-input.ps1`, one long-running process per session. It finds `HQ-Session-<name>` and works the
VM's synthetic mouse and keyboard from the host, through Hyper-V's WMI classes (`Msvm_SyntheticMouse`: `SetAbsolutePosition`,
`ClickButton`, `SetButtonState`; `Msvm_Keyboard`: `TypeText`, `PressKey`, `TypeKey`, `ReleaseKey`). Nothing listens in the guest. HQ
gives it one JSON line at a time, with the button numbers and Windows key codes already worked out, and waits for `ok` or `err` before
the next. It stops after 2 idle minutes.

**Each input is bound to the control it was allowed under.** Every change that could turn control on or off adds one to the session's
control epoch: a check opening or ending, Take control, Hand back, a deadline. An input records the epoch it was accepted under. It is
looked at again three times:
- when its turn in the queue comes;
- in the worker host, right before its line is written to the worker;
- **in the worker itself, before every step.** Each line carries its epoch. `pilot-logs/_handoff-control/<session>` says
  `on <epoch> <until>` while control is on, `<until>` being the check's deadline in ms since 1970, and `off` otherwise; it is always
  written whole, by rename. `handoff-input.ps1` reads it again right before each thing it puts into the VM: the pointer move, the button
  press, each modifier, the key, the typing. If it doesn't name the line's epoch, or `<until>` has passed by the worker's own clock, the
  rest of the line isn't done and the worker answers `err revoked`, which HQ counts as dropped. So a check that clears between a click's
  pointer move and its button stops the click there.

  **The runner itself, by its PID, too.** Before each of those steps the worker also reads `-AliveFile`, the session's
  `_handoff-control/<session>.alive`, and then looks at the process it names in WSL's `/proc`, which Windows reaches as
  `\\wsl.localhost\<distro>\proc` (`-ProcDir`, from `wslpath -w /proc`): it goes on only if `<pid>\stat` can be read, the process isn't
  a zombie (`Z`) or dead (`X`), and its start time is the one the file names, so a PID reused by something else doesn't count. Anything
  unreadable counts as gone. So the moment the runner exits, input stops, whether or not the watcher has deleted the file yet, and the
  time the watcher takes to wake, or the Node that revokes the token takes to start, is no window: a click whose pointer has moved when
  the runner exits doesn't get its button. Once the runner is gone the worker lets go of what it holds and exits, and a new one won't
  start (`fail`) without a live runner. HQ gives the worker both paths (`aliveFile` in `pilot-gate.ts`) as it starts it. A watcher
  killed by hand leaves the file behind, which is harmless now, and HQ's own look at the runner (`runnerAlive`, below) still ends control.
  The `/proc` read through the share hasn't been tried on the real Windows host yet: if it doesn't work there, the worker fails closed
  (it won't start, saying the runner isn't running), and nothing goes in.

  **Revoked where it happens, not at HQ's next look.** The token is written by `pilot-gate.ts`, under the gate's own lock. `on` is
  written only while the gate file is open with the check's epoch and before its deadline. Every change that takes a gate out of open
  (or to a newer check) writes `off` first, in the same lock, whoever makes it: the pilot's `cleared` in its proxy, HQ, a deadline found
  by whoever looks first, the next run's `prepare`, and the runner's exit (the launcher's watcher). If `off` can't be written, the gate
  isn't changed either. HQ's own idea of control looks at the deadline at the moment it's asked, not at its next sweep. If HQ can't write
  the token, it stops the worker instead.

  Letting go (a button up, a modifier up) never waits for the token. But the worker sends a button up only for a press it made itself,
  under the token, and still holds; it refuses any other, and writes every let-go (asked, at its limit, or as its input ends) to stderr,
  which HQ logs.

  **A let-go is done only when the device says so.** The worker tries a button up 3 times, 100 ms apart. If all fail, the button stays
  in its held set (so no new click or press goes over it), stderr gets `release of button N failed (why, round R of 5): ...`, never
  `released`, and a page's up is answered `err` (HQ answers the page 502). The worker tries again by itself once a second, 5 rounds in
  all, and a fresh up from the page starts the rounds again. Every let-go's CIM call has its own deadline: it runs on a small runspace
  pool and is given up on (counted as a failure) if it hasn't answered within 700 ms (`$CallMs`), so a stuck device can't hold the
  worker. When its input ends it tries 3 more rounds, 150 ms apart, all inside one cleanup budget of 3 s (`$CleanupMs`): each call's
  deadline is cut to what's left, and the waits count too. That is well inside the 5 s HQ waits (`HANDOFF_EXIT_WAIT_MS`), so the worker
  always gets to finish and say how it went: if the button is still down it says so (`exiting with button(s) N still down`) and exits
  with code 3. HQ logs both lines as warnings.

If control is off, or the epoch has changed, it is dropped and nothing is sent. This holds even if control is back on again, so an old
input from the queue can't slip through. Only one line is ever with the worker, so nothing waits in a pipe where HQ can no longer stop it.

**The audit comes first, for every input, releases included.** Every attempt goes in `pilot-logs/_handoff-audit.jsonl` (mode 600),
whether it went through, was refused, dropped or failed. Each entry says who asked, the kind of input, the control epoch, where a click
or press landed, and which keys were pressed. For typed text only the length is kept. An input's line is appended and flushed (`fsync`)
before the input goes to the worker. If that write fails, the input isn't sent and the page gets a 503. Take control and the console need
their audit line too. Lines that record something that sends nothing (refusals, a check's end, the "sent" and "failed" follow-ups) don't
stop anything if they fail.

A release is an input like any other: its line must be on disk before it goes. If it can't be written, HQ doesn't send the release.
Instead control goes off (the check is handed back and the token revoked) and the session's worker is stopped. A stopping worker lets go
of every held button itself, and that let-go was audited in advance: the press's own line says `maxHoldMs` and `workerLetsGo: "at
maxHoldMs, or when it stops"`. So no release is delivered without a record, and no button stays down past the worker's own limit.

Stopping a worker never cuts that let-go short: HQ closes its input, which is the worker's signal to let go and exit, and waits up to
5 s for it to go, against the worker's own 3 s budget. Only a worker still there after that is killed, and HQ logs a warning that a
button it held may still be down.

**Press and hold is bounded three times over:**
- the page lets go after `maxHoldMs` (20 s);
- HQ lets go at 20 s, as soon as control goes off, and when the page asks;
- the worker lets go at its own `-MaxHoldMs`, and when its input ends (HQ stopped or gone).

While a button is down, clicks, keys and a second press are refused until it's let go. A release goes even with control off, once it is
audited. One sent while its press is still on the way queues behind the press. The page also lets go when the pointer is lost or cancelled, the page
is hidden, or the window loses focus.

## Why this is safe enough

- **The pilot can't use it, and can't get past the gate.** The pilot runs with a clean environment: no HQ token, no cookie and no shell,
  only the tools the proxy passes on. While a check is open those are screenshot, wait and the credential list. If the gate file is there
  but can't be read, the proxy refuses as if a check were open. Every pilot started through `pilot-launch.sh` is gated. If a pilot's run uses a tool
  and no proxy came up for it, HQ pushes a warning, **"Pilot without its human-check gate"**, and tells G.A.R.T.H.
- **No tool reaches the handoff.** G.A.R.T.H., tasks and guests have no tool for control, input, Done or the console. A test checks that
  no tool's name or description points at these routes.
- **Only the operator's page.** `handoffCaller` in `api.ts` names everyone else, and `HumanChecks` refuses them and logs the refusal:
  - a bearer token counts as `agent`, even alongside the cookie. That's what the MCP bridge, tasks and scripts hold;
  - the car's credential counts as `car`;
  - no cookie counts as `guest`. Guests only ever come in by phone or Signal;
  - frames, cross-site pages and anything that isn't the page's own fetch are refused too.

  This doesn't hold against code already running as the same user on this machine: such code could write the gate file or run Hyper-V
  itself. The pilot is the one that matters here, and it can do neither.
- **Only while it's needed.** Control is on only during a check of that session, and goes off with it, on time at the latest. The
  control epoch drops anything allowed before a change, in HQ and in the worker.
- **Bounded.** The page can send:
  - at most 4 inputs a second, 60 a minute and 3 waiting, sent one at a time;
  - a click or press: two whole numbers;
  - a key: letters, digits, Enter, Tab, Esc, Space, Backspace, Delete, arrows, Home/End or Page Up/Down, with Ctrl, Alt or Shift. The
    Windows key and Ctrl+Alt+Del aren't on the list;
  - text: at most 64 letters, digits, spaces or common punctuation.
- **The censor stays on.** Nothing here changes what the censor does. The pilot's screenshots go through `censor-client.ts` as before,
  and the operator's view is the same censored live view, with its own toggle.

## Opening the console on the PC, and elevation

HQ runs in WSL, and `powershell.exe` started from WSL runs in the Windows logon session that WSL was started from. If the operator
started WSL himself, that session is his desktop, and `vmconnect` simply appears there. After an unattended boot, the boot task starts
WSL elevated (a known issue, not a safeguard), in a session with no desktop anyone sees. A window started directly from there would never
show. So `desktop-console.ps1`:

1. checks that `HQ-Session-<name>` exists and is running;
2. if an `explorer.exe` runs in its own Windows session, starts `vmconnect.exe localhost HQ-Session-<name>` directly;
3. otherwise, if it's elevated, rewrites the scheduled task `\HQ\Console` and starts it. The task runs `vmconnect` as the user who owns
   the console's `explorer.exe`, "only when logged on", at the highest run level. The window then opens on his desktop with no UAC
   prompt. The task stays registered, because removing or stopping a task can close what it started. It allows parallel runs, so a
   console that's still open doesn't block the next;
4. otherwise it says it can't, and suggests Hyper-V Manager.

`vmconnect` needs administrator rights or membership of Hyper-V Administrators. A direct start from a session that isn't elevated may
show a UAC prompt on the PC.

If the VM offers an enhanced session, `vmconnect` may ask for a display size and sign in over RDP. That can take the guest's console
session away from the pilot's screenshots and the live view. Choose the basic session: close the size dialog, or untick View → Enhanced
session.

## Gaps

- **Nothing here has been run against a real VM.** This task had no approval to run `powershell.exe`, so these haven't been seen
  working:
  - `handoff-input.ps1`. It rests on Hyper-V's documented WMI methods and their parameter names. It also rests on
    `SetAbsolutePosition` taking the VM's screen pixels, the live view's natural size, as the pilot's screenshots do. Its token check
    reads `-ControlFile` and `-AliveFile` through the `\\wsl.localhost` paths `wslpath -w` gives, a few milliseconds a step. The suite
    checks its shape and runs its protocol against a stand-in worker, not PowerShell itself, so its release retries haven't run either;
  - `desktop-console.ps1`, including its elevation check;
  - the censor daemon's `page` op against a real browser. Running daemons started before it was added answer "unknown request", so a
    skip they serve holds until the pilot finishes; restart a session's censor to get it.

  Try both once on a throwaway session before relying on them. Until then, a failure shows on the page as "it didn't reach the
  session", and **Open on PC** is the way round it.
- **A pilot that says only the marker line** is gated from HQ's next look, up to 2 s later. The rules tell it to call `human_check`,
  which shuts the gate before the call returns.
- **A double click** from the page is two taps, each a click. `{kind:"click", double:true}` sends a real double click, but the page has
  no gesture for it yet.
- The runner and the tool server (`~/cua-win/pilot.mjs`, `mcp.mjs`) live outside the repo and weren't read or changed. The gate wraps
  them from the outside: our `claude` on `PATH`, and the proxy in front of `mcp.mjs`. The suite checks this against the real runner when
  it's on the machine.

## Proof

`apps/hq/test/pilot-human-check.test.ts` covers:

- the marker, and the cleaner;
- `prepare`: the rules once, a stale check and a stale skip closed, the real `claude` found;
- `pilot-launch.sh`: the rules, `PATH`, the PID, the launch record and its channel, and no pilot without a gate (recorded as never
  started, as is `pilot_start`'s browser that never came up);
- **`lunch.sh` itself, run** (`start --resume`, with a stand-in runner and `claude`, `HOME` in a temp folder): its pilot starts through
  the launcher, with the rules on top, the gate's `claude` first on `PATH`, its own PID, and the channel from `HQ_CHANNEL` recorded;
- `pilot_start` passing its channel to the launcher;
- the real `~/cua-win/pilot.mjs` started by the launcher: it runs our `claude`, and the `claude` after it sees a gated desktop server;
- the gate file, and the proxy in-process:
  - refusals while a check is open;
  - the wait cap;
  - `cleared` only after a screenshot came back with a picture: not on the request, a failed one or an error;
  - the skip after a timeout: every acting tool refused on that page; the address-bar way out, each step counted only on a successful
    answer (a failed or errored one moves nothing on); after Enter the skip held while the browser still shows the same page, or one
    that can't be told, and ended only when another shows; a newer check keeping it, Done ending it;
  - an unreadable gate counted as shut;
- the control token: `on` only while its gate is open with that check and before the deadline; `off` written as the gate closes, by
  the proxy's `cleared`, its deadline, or the runner's end; and **`pilot-launch.sh` itself**, with a stand-in runner: its exit closes the
  check and revokes the token with no HQ looking;
- **no input after the runner's exit, through real processes**: `pilot-launch.sh` with a stand-in runner, a watcher that takes 6 s to
  see the exit and a Node that takes 3 s more to start for `ended`, and the stand-in worker, which looks at the process by PID as the
  real one does. The alive file names the runner and its start time while it lives; right after it exits, with the file still there
  and the token still `on`, a click whose pointer had moved never gets its button, input sent straight away is not delivered, and a new
  worker won't start. The file is tidied and the token revoked after;
- **a real pause and resume through real processes**: our `claude` → a `claude` stand-in speaking MCP → the proxy → a tool server
  stand-in. The refused click never reaches the tool server, `wait 20` arrives as 15, and the operator's Done ends the wait and the
  next click goes through;
- the timeout in code;
- the state machine, the refusals for a guest, an agent or the car, and the rate limit;
- control only during that session's check: Take control refused without one, and control ending with a clear, a gate closed elsewhere,
  the run's end, a dead runner and the timeout;
- the control epoch: queued and in-flight inputs dropped when a check clears, after control goes off and on again, and at a timeout;
- the worker host: one line at a time with its epoch, a last look that says no means nothing is written, and a stale epoch refused by
  the worker;
- **the worker's own check, through real processes**: the real host and a stand-in worker keeping `handoff-input.ps1`'s protocol; a
  check cleared between a click's pointer move and its button stops it after the move, whether HQ clears it, the pilot's proxy closes the
  gate with no HQ sweep, or the deadline passes by the worker's own clock. And the script's shape: every device call that puts something
  in goes through the token check, which also checks the deadline and, first, the runner's process by PID and start time; only let-go
  calls don't; a button up only
  for a press it holds; no start without a live runner, and a stop once it's gone; a let-go taken out of the held set and logged as
  released only after the device took it, a failure said as one, retried from the loop (bounded) and before exit, and exit code 3 if
  still down;
- a let-go the device refuses (the stand-in, keeping that protocol): the page's up fails and says so, the button stays held (a new
  press is refused), the worker's retry lets it go; at the input's end it's retried before exit; if every try fails, it's never logged
  as released and the exit code says still down;
- a slow device at the input's end: every let-go call has a deadline and the cleanup a 3 s budget, shorter than HQ's 5 s wait (checked
  against the script); with every call hanging, the stand-in gives up within its budget, unkilled, says the button is still down and
  exits 3, and HQ's log names the button;
- stopping a worker: its input closes and it lets go of a held button by itself, with nothing killed; a worker that won't go is killed
  only after the wait; a button up for no press of its own refused;
- the audit first: no send when the audit fails, a real audit line flushed before the worker hears, and an unwritable file stopping input;
- a release whose audit fails (from the page, at control's end, at the limit): not sent, control off, the worker stopped;
- press and hold: the limits, letting go when control goes, a release queued behind its press, and the page's gesture;
- the watcher: restarts, a closed check that stays closed, and an ungated pilot reported once;
- the routes, against a sandbox HQ with a stand-in worker: press and hold, Done, a crash told in General when no channel was recorded,
  and runs told in the channel their launch recorded, or General when it's gone;
- a run's end: told exactly once, including when HQ restarts mid-run; every untold run after a restart, however old or many; a launch
  whose runner died before its first event; a failed step tried again without repeating the other; a crash after a delivery found and
  not repeated; a step whose save failed not marked told, and found again by its run's id; a gate timeout making it a pushed warning;
  the first boot marking the runs already there as history in one notice, once, resumed if cut short, and a run alive at the first
  look that crashes while the marking is cut short told on its own, not as history, as is one that dies after a failed first save of
  the history, before its retry ([pilot-log.md](pilot-log.md)).

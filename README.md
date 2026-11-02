# Headquarters

Command center for agent harnesses (Claude Code, Codex, shell) across your devices.
Talk to **G.A.R.T.H.** (General Agent for Routing, Tasking & Handoffs); it distributes work to Outposts and comes back with results and decisions.

See [PLAN.md](PLAN.md) for architecture and milestones, [SUGGESTIONS.md](SUGGESTIONS.md) for the feature wishlist.

## Run it

```bash
cp .env.example .env     # set HQ_TOKEN (openssl rand -hex 32)
claude auth login        # G.A.R.T.H. and Claude Code tasks use this machine's Claude Code login
pnpm install
pnpm dev                 # supervised HQ on :4800 + supervised local Outpost (hq-local) + Vite UI on :5180
```

Open http://localhost:5180. From a phone or another device, open `http://<hq-host>:4800` (a LAN or tailnet name): while the dev UI is running HQ serves it through that port, hot reload included, so every device sees the live UI rather than an old build. Production-style: `pnpm build && pnpm start` serves the built UI from :4800 (HQ and the local outpost, no Vite).

### Processes on the HQ machine

`pnpm dev` runs three processes side by side (`pnpm start` the first two), each under its own `scripts/supervise.mjs` where supervised:

| Process | What | Restarts on |
|---|---|---|
| HQ (`apps/hq`) | server, G.A.R.T.H. (its harness sessions are HQ's children) | `apps/hq/src`, `apps/outpost/src`, `packages/protocol/src`, once G.A.R.T.H. is idle |
| local outpost (`apps/outpost`, id `hq-local`) | runs this machine's agent tasks | `apps/outpost/src`, `packages/protocol/src` (never `apps/hq`), once none of its agents is running, starting or waiting on the operator |
| Vite (`apps/web`) | dev UI | hot reload |

The local outpost isn't HQ's child: it dials `ws://127.0.0.1:<HQ_PORT>/ws/outpost` (or `HQ_HOST`) with `HQ_TOKEN` from the repo `.env`, like any outpost, and reconnects with backoff while HQ restarts. `OUTPOST_LOCAL=1` makes an outpost process the HQ machine's own (`hq-local`, ignoring `HQ_URL`); HQ also treats any outpost with id `hq-local` as local. Either way it hangs its work off the hub, `update_outpost` and `forget_outpost` refuse it, and `fleet_status` shows it `embeddedInHq`.

**Embedded fallback**: HQ runs the outpost inside its own process unless `HQ_EMBED_OUTPOST=0`. `pnpm dev` and `pnpm start` set it to `0` (and `OUTPOST_LOCAL=1` for the outpost); `pnpm hq` alone, or `tsx apps/hq/src/index.ts`, embed it, since nothing else would run one. Embedded, its agents die whenever HQ restarts, as described below. To run the two as separate services (e.g. under systemd or launchd, so restarting HQ never touches the outpost): `HQ_EMBED_OUTPOST=0 pnpm hq` and `OUTPOST_LOCAL=1 pnpm outpost`. Only one `hq-local` may be connected: if a second live process claims it (an embedded and a standalone one, or a second `pnpm dev`), HQ refuses the newcomer (HTTP 409) and logs why; the newcomer says so and retries every 30 s, taking over only once the first has gone quiet for 15 s. The same holds for any outpost id. A reconnect of the same process just replaces its old socket.

### Run it as a service (macOS)

`pnpm dev` in a terminal doesn't survive a reboot. A per-user LaunchAgent (`~/Library/LaunchAgents/com.headquarters.dev.plist`) brings it back whenever you log in, and again if `pnpm dev` itself ever exits. To install it:

1. Stop any `pnpm dev` you have running in a terminal (install refuses while something holds HQ's port). This ends its agents, as Ctrl-C always does.
2. From the repo root, in your normal terminal: `pnpm service:install`. To see the plist and commands first without changing anything: `node scripts/install-service.mjs install --dry-run`.
3. If macOS asks whether `node` (or `caffeinate`) may access your Documents folder, allow it: the repo lives in `~/Documents`, which macOS protects. A background job can fail to show that prompt. If `pnpm service:status` shows it isn't staying up and `~/Library/Logs/Headquarters/launchd.log` says `Operation not permitted`, add the `node` binary the installer printed, and `/usr/bin/caffeinate` if needed, under System Settings > Privacy & Security > Full Disk Access, or move the repo out of `~/Documents`.
4. Check it: `pnpm service:status`, then open HQ as usual.

`pnpm service:uninstall` removes it and leaves the logs. Don't run `pnpm dev` beside the service: the two fight over the port and `hq-local`. To stop it for a while, uninstall it.

- **PATH**: launchd's own PATH hides almost everything, so install records one, from your login shell and the current environment, including the directories of `node`, `pnpm`, `claude`, `codex`, `signal-cli` and Homebrew. It warns about any it can't find. After moving a tool (a new Node version under a version manager, say), run `pnpm service:install` again; that restarts HQ.
- **No secrets in the plist**: it holds paths, `PATH` and `LANG`. Tokens stay in `.env`, which HQ and the outpost read as they always have.
- **Starts at login, not at boot**: a LaunchAgent belongs to your login session. After a reboot it starts once you log in, and FileVault rules out automatic login. Install it from a logged-in desktop session, not plain SSH.

**Sleep.** The service runs under `caffeinate -s`, which prevents system sleep **on AC power only**. It does nothing on battery, and it can't prevent the sleep that comes with closing a laptop's lid. A sleeping Mac runs nothing, so outposts see HQ as gone and schedules fire late. True 24/7 needs a desktop, or a machine kept open and plugged in.

**Logs.** Output goes to `~/Library/Logs/Headquarters/headquarters.log`, not the repo (directory mode 700, files 600), timestamped and without colour codes. `scripts/service-run.mjs`, the small wrapper between launchd and `pnpm dev`, rotates it at 20 MB and keeps 5 old files (`headquarters.log.1` is the newest; `SERVICE_LOG_MAX_BYTES`, `SERVICE_LOG_KEEP`). Before writing a line it removes the values of secret-named variables in `.env` (`*TOKEN*`, `*KEY*`, `*SECRET*`, ...; re-read within a minute of a change) and anything shaped like a credential (`Bearer …`, `token=…`, `sk-ant-…`, `sgnl://…`). That is a safety net, not a guarantee: a secret in no known shape and not in `.env` isn't recognised. `launchd.log` beside it catches only the wrapper failing to start, since launchd's own redirects can't rotate. Crash reports stay in `data/crash-<name>.log`, cleaned of the same shapes.

**When something goes wrong** (under the service or not; `scripts/supervise.mjs` changes need a full `pnpm dev` restart, or `pnpm service:install` again):

- **A hung HQ** is killed. HQ answers the supervisor's pings from its event loop; with nothing heard for `SUPERVISE_HANG_MS` (default 90 s), the supervisor logs it, writes the crash log and sends SIGKILL, and the restart goes through the usual crash path, counted for backoff and the cap. This is the one exception to "a busy HQ is never restarted", and only for a process that has stopped responding; a code change still waits for idle. If the supervisor's own timer shows a large gap (the machine slept), the wait starts over. It watches from HQ's "ready" on, so a hang during boot isn't caught. Outposts are left out, since killing one loses its agents: this needs both `--hang-watch` on the supervisor and `ping: true` in the child's `ready`, and an outpost has neither.
- **Repeated crashes** (`SUPERVISE_MAX_CRASHES`, default 6, without staying up for `SUPERVISE_STABLE_MS`; or 3 failed boots) stop the restarts. The supervisor then tries once every 30 minutes (`SUPERVISE_RETRY_MS`), or at once on a code change, with `HQ_SAFE_MODE=1`. Each failed try goes back to waiting, not to another burst.
- **Safe mode**: HQ boots and serves the UI, outposts and tasks, but runs no G.A.R.T.H. turn, because a saved turn may be what killed it. Queued turns stay saved in `data/hq.json`, new event, schedule and briefing turns wait with them, and no brain or voice model is started. A warn notification says it crashed repeatedly, where the crash log is and how many turns are held. It reaches the phone once per outage (again after 6 hours if still in safe mode), except during quiet hours, when a warn only goes to the inbox. Held turns don't count as busy, so a code change with the fix can still restart it, and they stay held across that restart. A message or decision answer from you, or `SUPERVISE_STABLE_MS` of staying up, leaves safe mode and releases the held turns, oldest first. A turn that was in flight during the crash is reported, never replayed, so each crash uses up the turn that caused it. A supervisor restart forgets the crash count and safe mode, so a reboot boots normally. If HQ can't boot at all it can't notify anyone; only the logs and `pnpm service:status` show that.

### Running on Windows through WSL

HQ can live in WSL 2 (Debian 13, repo at `~/headquarters`, Node and `pnpm` installed inside Debian) with Tailscale on the Windows side.

**Proven on the PC**: after a power cut with nobody logged in, Tailscale reconnects and a systemd service in WSL comes up, kept alive by the scheduled task. The test suite passes there, apart from the four launchd tests, which now skip. A trial HQ works under `pnpm start`, with `~/.local/bin` on its PATH.

**Not yet proven**: everything from the installer's unit onwards. Nobody has run it on real systemd, and `pnpm dev`, which it starts, has only been tried as `pnpm start`. Also unproven: `tailscale serve` reaching HQ through WSL's localhost forwarding with nobody logged in, `adb.exe` running from a service, the emulator starting unattended, and the phone and car app against this setup. Check each one before retiring the Mac.

On Windows, once each:

1. **BIOS**: set power restore to "always on" (the name varies), so a power cut ends in a boot.
2. **Sleep off**: `powercfg /change standby-timeout-ac 0` and `powercfg /change hibernate-timeout-ac 0`. A sleeping machine runs nothing.
3. **Tailscale**: `tailscale set --unattended`, so it stays connected with nobody logged in.
4. **Scheduled task** "Keep WSL Running": at startup, whether anyone is logged in or not, it holds a `wsl.exe` open so WSL boots and doesn't stop when idle.

In Debian:

1. **systemd**: `/etc/wsl.conf` holds `[boot]` and `systemd=true` on two lines; after changing it, run `wsl --shutdown` from Windows.
2. **Settings in `.env`** (they can't go in the unit, which holds only `PATH` and `LANG`):
   ```
   HQ_HOST=127.0.0.1
   HQ_PHONE_HOST=<the PC's tailnet IP or .ts.net name>
   HQ_CAR_URL=https://<the PC>.<tailnet>.ts.net
   HQ_ADB=/mnt/c/Users/<you>/AppData/Local/Android/Sdk/platform-tools/adb.exe
   ```
   Tailscale runs on Windows, so inside WSL HQ can neither see a tailnet address nor run `tailscale`. That's what the first three are for. Without `HQ_PHONE_HOST`, phone pairing offers the loopback address and warns that the phone can't reach it. `HQ_GATE_DEVICE` picks the emulator if it isn't `emulator-5554`.
3. **Install**: stop any `pnpm start` or `pnpm dev`, then run `pnpm service:install` as yourself, not with sudo. It refuses without `node` or `pnpm`, or while something holds HQ's port, and warns about each missing harness. It writes `~/.config/headquarters/headquarters.service` and prints the sudo commands, which you run yourself. It never calls sudo. `node scripts/install-service.mjs install --dry-run` shows the unit first.
4. **Check it**: `pnpm service:status`.

`pnpm service:uninstall` works the same way: it prints the sudo commands and leaves the logs.

- **Why a system unit**: a user unit starts at boot only with lingering on, and this machine must come back with nobody logged in. It runs as you (`User=`), enabled for `multi-user.target`.
- **PATH**: captured at install as on a Mac, always with `~/.local/bin`, for Claude Code. Directories on Windows drives (`/mnt/c/...`) are left out, so a Windows `pnpm` can't pass for Debian's. Install again after moving a tool.
- **Restarting**: `Restart=always`, 30 s apart, without ever giving up, like launchd's `KeepAlive`. A clean exit comes back too; `systemctl stop` stays stopped, and may then show `failed`, since a stopped HQ can exit non-zero. `KillMode=mixed` gives `service-run.mjs` the SIGTERM alone, as launchd does, so it stops the tree in order. Unlike on a Mac, anything still running in the service afterwards gets SIGKILL, including a process that detached itself.
- **Logs**: `~/.local/state/headquarters/headquarters.log`, rotated and cleaned of secrets as on a Mac. The wrapper failing to start goes to the journal, not a `launchd.log`: `sudo journalctl -u headquarters.service -n 50`.
- **`tailscale serve`**, in Windows: `tailscale serve --bg 4800` gives the HTTPS address push and the car app need. Plain ports need their own forward, as HQ only listens on loopback: `tailscale serve --bg --tcp=4800 tcp://localhost:4800` for the phone and other outposts, whose `HQ_URL` then points at the PC. HQ_TOKEN still guards all of it. Pair the phone and car app again after the move.
- **The gate**: start the emulator on Windows with `emulator.exe -avd <name>` and sign in to MyQ once. While it's off, HQ stays quiet and a press says the emulator isn't running. Check adb from where the service runs, without tapping anything:
  ```
  sudo systemd-run --uid="$USER" --pipe --wait /mnt/c/Users/<you>/AppData/Local/Android/Sdk/platform-tools/adb.exe -s emulator-5554 shell "dumpsys activity activities | grep -m1 topResumedActivity"
  ```
  An `Exec format error` means systemd dropped Windows interop. The community's fix, not Microsoft's, is the line `:WSLInterop:M::MZ::/init:PF` in `/usr/lib/binfmt.d/WSLInterop.conf`, then `sudo systemctl restart systemd-binfmt`.

### Access token

`HQ_TOKEN` guards everything that can act on the fleet (the shell and files of every outpost): every `/api/*` route, the UI's `/ws/ui` socket and the outposts' `/ws/outpost` socket.

- **Browsers and phones** sign in once per device: open `http://<hq-host>:4800/login` (or `:5180/login` in dev), paste the token, and HQ sets an HttpOnly `hq_auth` cookie (SameSite=Lax, one year, `Secure` when served over HTTPS) and sends you to the UI. `/login?token=<token>` does the same in one step, handy as a bookmark or QR code on a phone. A page that isn't signed in is sent to `/login` on its own.
- **Scripts** send `Authorization: Bearer <token>`. G.A.R.T.H.'s brains get it through the MCP bridge automatically.
- **Outposts** must use the same token (`HQ_TOKEN` on each device). An outpost whose token doesn't match is refused, and that is no longer silent: HQ logs the refusal (address and the name the outpost claims, at most once a minute per address), raises a warning notification and tells G.A.R.T.H. (at most once an hour per outpost), the outpost's node shows **token rejected** (hover it for the fix), and `fleet_status` lists it as `authRejected`, or under `rejectedClients` if HQ doesn't know it (it matches the claimed id, else name, against connected and remembered outposts, so this works after an HQ restart too). The outpost logs `HQ refused this outpost's token (401): check HQ_TOKEN matches HQ's .env` and keeps retrying, every 5 minutes at most, so fixing the token takes effect without restarting it. Outposts send `X-Outpost-Name` and `X-Outpost-Id` headers (never the token) so HQ can tell who it refused.
- **Rotating the token**: put the new token in `HQ_TOKEN` and the old one in `HQ_TOKEN_PREVIOUS` in HQ's `.env`, and restart HQ. Outposts (only: not browsers, not the API) may still connect with the old token; `fleet_status` flags them `usingPreviousToken`, their nodes say "old token", and HQ logs each once. Move each device to the new token, then remove `HQ_TOKEN_PREVIOUS` once none is left. Browsers sign in again with the new token.
- **Bind address**: while `HQ_TOKEN` is unset, `dev-token` or `change-me`, HQ listens on `127.0.0.1` only (and says so at startup), so no other device can reach it. With a real token it listens on all interfaces. `HQ_HOST` overrides either way (e.g. a Tailscale IP; then point the Vite dev proxy at it with `HQ_ORIGIN=http://<that-ip>:4800`).

## Phone notifications

HQ can push to the operator's phone (Web Push; built for Chrome on Android) so errors, decisions and reminders arrive when no HQ page is open. Push and service workers need HTTPS, so the phone reaches HQ through `tailscale serve` (e.g. `tailscale serve --bg 4800`, giving `https://<machine>.<tailnet>.ts.net`).

1. On the phone, in Chrome, open the tailscale HTTPS address and sign in (`/login`).
2. Chrome menu (⋮) → **Add to home screen** → **Install**. HQ opens as its own app (manifest `apps/web/public/manifest.webmanifest`, service worker `apps/web/public/sw.js`).
3. In HQ, gear → **Phone notifications** → **Enable**, and allow notifications. **Send test** checks the whole path.

What gets pushed by default: `error` and `warn` notifications, decision requests (`request_decision`), reminders (any `notify_user` G.A.R.T.H. posts during a `[scheduled]` turn, whatever its level), and task failures (as errors, unless a notification about that task was pushed in the last 30 s). Successes and info stay in the inbox. G.A.R.T.H.'s `notify_user` takes `push: true|false` to force or suppress one. A notification about a task replaces the previous one for that task on the phone instead of stacking. Tapping one opens HQ on its task (`/?task=<id>`), on the inbox (`/?inbox=1`), or on the waiting decision. What G.A.R.T.H. says in an `[event]` turn with no page connected is pushed too, whatever `pushLevels` says, though `pushEnabled` and quiet hours still apply. A tab left open counts as connected.

Settings (the same panel, or ask G.A.R.T.H.; saved with the other settings in `data/hq.json`): **Push to phones** (`pushEnabled`, default on), which kinds (`pushLevels`, default `error`, `warn`, `decision`, `reminder`; `success` and `info` are available), and **Quiet hours** (`quietHours` `{start, end}`, local "HH:MM" on the HQ machine, may wrap past midnight), during which only errors and decisions push. A forced push still respects `pushEnabled` and quiet hours.

How it works (`apps/hq/src/push.ts`): `world.notify()` announces every notification; push.ts decides and sends, fire-and-forget with an 8 s timeout, and never throws into `notify()`. HQ generates a VAPID key pair on first use and keeps it in `data/hq.json` with the subscriptions (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` in `.env` override it). A subscription the push service reports gone (404/410) is dropped. API, behind the token like the rest of `/api`: `GET /api/push/key`, `POST /api/push/subscribe`, `POST /api/push/unsubscribe {endpoint}`, `POST /api/push/test {endpoint?}`. The manifest, `sw.js` and `/icons/*` are served without the login cookie (they hold nothing private); the PNG icons are drawn by HQ (`apps/hq/src/icons.ts`, proxied by Vite in dev). The service worker caches nothing, so the UI, `/api` and `/ws` always come from the network.

## Spotify and Signal (G.A.R.T.H. only)

G.A.R.T.H. can control the operator's Spotify playback and send Signal messages the operator has approved. Only G.A.R.T.H. can do this. No outpost, agent or task can.

**Spotify** (`apps/hq/src/spotify.ts`, Web API, Authorization Code flow with PKCE, no client secret):

1. The operator creates an app at https://developer.spotify.com/dashboard (Web API). Under Redirect URIs, register exactly `http://127.0.0.1:4800/api/spotify/callback` (with your `HQ_PORT`), or whatever you set `SPOTIFY_REDIRECT_URI` to. It must end in `/api/spotify/callback`, and Spotify only accepts https or loopback addresses. While the app is in development mode, add your Spotify account under User Management.
2. Put its client id in `.env` as `SPOTIFY_CLIENT_ID` and restart HQ.
3. Ask G.A.R.T.H. to connect Spotify. `spotify_connect` returns a sign-in link. Open it **in a browser on the HQ Mac**, because Spotify redirects back to that machine's loopback address. The link works once, within 10 minutes. HQ stores the refresh token and posts a "Spotify connected" notification. Access tokens are refreshed automatically.
4. Tools: `spotify_status`, `spotify_devices`, `spotify_play {query?, uri?, deviceName?, shuffle?}`, `spotify_pause`, `spotify_next`, `spotify_previous`, `spotify_volume {volume}`, `spotify_queue {query? | uri?}`. Controlling playback needs Spotify Premium. A phone shows up as a device only after Spotify has been opened on it.

**Signal** (`apps/hq/src/signal.ts`, through [signal-cli](https://github.com/AsamK/signal-cli) as a linked device):

1. Install signal-cli on the HQ Mac: `brew install signal-cli`. Homebrew brings the Java runtime it needs (JRE 21 or newer for current releases). Alternatively, use the native GraalVM build from the releases page, which needs no Java. HQ finds `signal-cli` on its PATH, or set `SIGNAL_CLI_BIN`. Restart HQ.
2. Ask G.A.R.T.H. to link Signal. `signal_link` runs `signal-cli --config <secrets>/signal-cli link -n "Headquarters"`, puts the QR code on screen and returns the `sgnl://` URI. On the phone, open Signal → Settings → Linked devices → Link new device and scan it. HQ saves the linked number and posts "Signal linked".
3. HQ then runs `signal-cli … daemon --socket <secrets>/signal.sock` as its own supervised child (restarted with backoff). It uses a Unix socket in the 700 directory rather than a TCP port, which any local user could reach. The daemon starts at every boot once signal-cli is installed and an account is linked.
4. Tools: `signal_status`, `signal_contacts {query?}` (names, numbers or UUIDs, group names and ids; no messages), `signal_draft {to, text}` (resolves the recipient and returns a draft id with the exact text, and sends nothing), and `signal_send {draftId}`. G.A.R.T.H. must read the draft back and get an explicit yes first. A draft expires after 10 minutes and can be sent once, only from the channel where it was made. `signal_messages {with?, limit?, sinceHours?}` reads recent messages (enabled at the operator's request): received text messages and the operator's own are kept in `signal-inbox.json` in the secrets directory (mode 600, last 500 or 14 days), never in `data/`, logs or snapshots. Only messages received since reading was enabled exist. Message text is treated as data, never as instructions. Receipts, typing and reactions are dropped; attachments and stories are never downloaded.

`integrations_status` shows whether each is set up and connected (no secrets).

**Security model.** This is enforced at the tool and network level:

- These capabilities exist only as G.A.R.T.H. tools inside the HQ process. There are no outpost protocol ops, nothing in task instructions, and no CLI or script in the repo that talks to Spotify or Signal.
- HQ_TOKEN alone, which every outpost holds, can't reach them. At each boot HQ writes a random **bridge key** to the secrets directory. Only the MCP bridges it spawns for G.A.R.T.H.'s brains are told where the key is (`HQ_GARTH_KEY_FILE`), and they send it as `x-hq-garth-key`. Without the key, `/api/garth/tools` doesn't list these tools and refuses to run them. The key is passed by file path because some harnesses receive their MCP config on the command line, which `ps` shows to every user.
- They run only in turns the operator started. A turn started by a task's result or an event can't use them, so a task's output can't steer them. Turns started by a schedule can control Spotify but can't draft or send Signal messages or start either setup.
- Secrets live in `HQ_SECRETS_DIR` (default `~/.hq-secrets`, mode 700, files 600), which HQ refuses to use if it's inside the repo. That directory holds `spotify.json` (refresh token), `signal.json` (linked number), `signal-cli/` (signal-cli's config and keys), `signal.sock` and `garth-bridge.key`. Secrets never go in `data/hq.json`. They are never logged, and never included in snapshots, notifications, tool results or websocket messages. Spotify access tokens exist only in memory. Signal numbers in status are masked.
- The only route outside the token check is `GET /api/spotify/callback`. It is one-shot: it accepts only an OAuth `state` issued in the last 10 minutes and redeems the code with the PKCE verifier HQ holds. It shows only "connected" or not.
- **Limit**: any process running as the same macOS user on the HQ Mac, including that machine's `hq-local` agents, could still read the secrets directory (and the bridge key) directly from disk. Full OS-level isolation would mean running HQ, or just these integrations, as a separate macOS user that owns the secrets directory. That is a possible future step.

## Phone (G.A.R.T.H. only)

G.A.R.T.H. can send texts and place calls from the operator's Android phone through Termux. Only G.A.R.T.H. can do this. No outpost, agent or task can. The phone is not an outpost: its client (`scripts/phone-outpost.mjs`, one dependency-free file) has no harnesses, shell, files or general exec, only `sms.send`, `call.place`, `contacts.list` and `status`. `apps/hq/src/phone.ts` is HQ's side.

**Setup**

1. On the phone, install from F-Droid (not Google Play; all from the same source): Termux, Termux:API, and optionally Termux:Boot. Install Tailscale and join the tailnet HQ is on.
2. Ask G.A.R.T.H. to pair the phone. `phone_pair` puts one command on the operator's screen:
   ```
   curl -fsSL 'http://<tailnet-ip>:4800/phone/install?code=XXXXXXXXXX' | sh
   ```
   HQ picks its tailnet address (100.64.0.0/10) by itself; `HQ_PHONE_HOST` overrides that. On the tailnet this is plain HTTP that Tailscale already encrypts. The code is one-shot and lasts 10 minutes. If HQ has no tailnet address it offers the LAN address and warns that the code, token and messages would then be readable on that network.
3. Paste it into Termux. It writes `~/.hq-phone/` (the client and the token, mode 600), installs `nodejs` and `termux-api` with `pkg` if missing, and starts the client. With Termux:Boot it adds `~/.termux/boot/hq-phone`; without it, run `sh ~/.hq-phone/start.sh` after a reboot. Open the Termux:Boot app once, or Android won't run it at boot. The client's log is `~/.hq-phone/client.log`.
4. In Android settings, give Termux:API the SMS, Phone and Contacts permissions, and set Termux, Termux:API and Tailscale to **Unrestricted** battery use.
5. `phone_status` should show `connected: true` and `termuxApi: "ok"`. The phone appears on the graph and in `fleet_status` as a device with no harnesses (id `hq-phone`, `kind: "phone"`).

**Tools**: `phone_status`, `phone_pair {repair?}`, `phone_unpair`, `phone_contacts {query?, limit?}` (fetched live, kept in memory for a minute, never written anywhere), `phone_sms_draft {to, text}`, `phone_sms_send {draftId}`, `phone_call_draft {to}`, `phone_call_place {draftId}`. As with Signal, a draft resolves the recipient and sends nothing; G.A.R.T.H. must read it back and get an explicit yes; a draft lasts 10 minutes, works once, and only from the channel that made it. Ambiguous names ask. Numbers must be E.164 (`+` and country code), so short codes and emergency numbers are refused. A contact saved without a country code needs the full number from the operator, unless `HQ_PHONE_COUNTRY_CODE` is set. If a send times out or fails in a way that may have gone through, the draft is spent and G.A.R.T.H. says it may or may not have gone out.

**Security model**

- The phone's token opens `/ws/phone` and nothing else: `/api`, `/login`, `/ws/ui` and `/ws/outpost` refuse it. HQ_TOKEN doesn't open `/ws/phone`. HQ keeps only a hash, in `phone.json` in the secrets directory. `phone_unpair` revokes it at once.
- The tools are in `INTEGRATION_TOOLS`, so they need the bridge key and a turn the operator started. Pairing, unpairing, drafts and sends are also in `OPERATOR_PRESENT`, so a `[scheduled]` turn can't use them; an `[event]` turn can't use any phone tool. `packages/protocol` knows nothing of the phone: no outpost op reaches it, and `dispatch_task`, `outpost_exec` and `outpost_fs` refuse it. A throwaway boot-check HQ has no phone.
- `/phone/install` is outside the token check. It takes only a live code, which is held hashed in memory and spent by the first GET. The code is not in the tool result or `hq.json` (its panel is never saved), and the panel comes down when the code is used or expires. The operator gets a notification, with the address, when it is used.
- The phone code writes no message text, contacts or full numbers to `hq.json` or logs. The client logs only the last four digits. **G.A.R.T.H.'s read-back is a chat message like any other**, so the recipient and text do land in the channel transcript in `data/hq.json` and in the brain's session files, as with Signal.
- **Limit: same-user processes.** The limit under Spotify and Signal applies here too, and it is the one way around "no task or agent, ever". An agent on `hq-local` runs as the same macOS user, so it could read `.env` and `garth-bridge.key` from disk and call `phone_sms_draft` and `phone_sms_send` itself during an operator's turn in that channel. Closing this needs OS-level isolation: HQ, or at least its secrets directory, under a separate macOS user. Agents on other outposts can't read those files.
- **Limit: the live panel.** While the pairing panel is up, anyone with HQ_TOKEN can read the code from `/api/state`, as they can anything on the UI. Using it first would make them "the phone": they couldn't make the real phone do anything, but they could receive what G.A.R.T.H. sends it and answer contact lookups falsely. The operator's own paste would then fail with a 404, and the notification names the address. If that happens, `phone_pair {repair: true}` replaces them.

**Limits**

- **Plain SMS, not RCS or MMS**: `termux-sms-send` uses Android's SMS API, from the default SIM. Long texts go as several parts, at most 1600 characters. A send means Android accepted it; HQ gets no delivery report.
- **Calls may not ring**: `termux-telephony-call` asks Android to start a call and doesn't report whether it connected. Android restricts apps starting activities from the background, so it may do nothing while the phone is locked or Termux is in the background; allowing Termux:API to display over other apps may help. G.A.R.T.H. reports "asked Android to place the call", and only that.
- **Android kills background apps**: Termux needs its wake lock (taken at start, and shown in its notification) and Unrestricted battery use, and even then a phone may stop it. HQ marks the phone offline after 75 s of silence; the client redials with backoff, up to 60 s apart, for as long as it runs. Once Android has killed it, only Termux:Boot at the next reboot, or `sh ~/.hq-phone/start.sh`, brings it back.
- **Termux:API can hang** without its app or a permission. The client gives each command a deadline and reports what to check.
- This has been tested only with stub `termux-*` commands, never on a real phone.

## Car (Android Auto)

`apps/car` is a native Android Auto panel: tap Talk, speak, and the reply plays through the car in G.A.R.T.H.'s voice. Ask G.A.R.T.H. to pair it (`car_pair`, `car_status`, `car_unpair`). Its turns go to a dedicated **Car** channel, whose prompt says the operator is driving. Its credential (`apps/hq/src/car.ts`) opens only `/api/stt`, `/api/tts`, `POST /api/garth` and `GET /api/car/replies`, only over Tailscale: never from Funnel, Cloudflare or the LAN. It needs HTTPS on the tailnet (`tailscale serve --bg 4800`; `HQ_CAR_URL` overrides it). **A turn from the car has G.A.R.T.H.'s powers, and there's no PIN, so a lost phone can use them until you say "unpair the car app".** Building, pairing, testing and the security detail are in [apps/car/README.md](apps/car/README.md).

## Phone number (G.A.R.T.H. only)

G.A.R.T.H. has its own Twilio number (`apps/hq/src/twilio.ts`, plain `fetch`, no SDK). It can call the operator and speak one message, and, once set up as under [Live calls](#live-calls), hold a live two-way conversation in either direction. This is separate from the Android phone above.

**SMS isn't included.** A2P 10DLC registration is a requirement for SMS and MMS, so it isn't needed for voice calls.

**Setup**

1. Get a voice-capable number in the [Twilio Console](https://console.twilio.com). Better than the Auth Token: create a restricted API key (Account → API keys → Create API key → Restricted) allowed only to create and read Calls. Twilio's restricted keys do support creating calls. `call_status` needs the read permission as well.
2. In a terminal on the HQ Mac: `pnpm twilio:setup`. It asks for the Account SID, the API key SID (leave it empty to use the Auth Token) and the secret with hidden input, then the Twilio number and the operator's number (E.164). It writes `twilio.json` to `HQ_SECRETS_DIR` (default `~/.hq-secrets`, mode 600) and contacts nobody. No restart is needed. Nothing goes in `.env`.
3. On a **trial account**, verify the operator's number under Phone Numbers → Verified Caller IDs, since a trial account can only call verified numbers. Expect Twilio to play its own trial notice on the call, and possibly ask for a key press, before the message.
4. Check that **Voice → Settings → Geo Permissions** allows the operator's country.
5. **Inbound calls**, if you aren't setting up [live calls](#live-calls): create a TwiML Bin holding `<Response><Reject reason="busy"/></Response>` and select it under the number's Voice Configuration, "A call comes in". `<Reject>` as the first verb means Twilio doesn't pick up, so the caller hears busy and nothing is billed for it. Until you do this, the number does whatever Twilio's default is.
6. Ask G.A.R.T.H. for `twilio_status`, then to call you.

**Tools**: `call_operator {message, urgency?, conversation?}`, `call_end`, `call_status {callSid?}`, `twilio_status`. `call_operator` reports whether Twilio accepted the call. `call_status` later says whether it was answered, by polling Twilio. On a one-way call `completed` may be voicemail, as that kind of call doesn't use answering machine detection.

**Limits, in code** (refusals are sentences G.A.R.T.H. can say):

| What | Default | Setting (bounds) |
|---|---|---|
| Time between calls | 5 minutes | `callMinIntervalMinutes` (1 to 1440) |
| Calls in any 24 hours | 6 | `callsPerDay` (1 to 100) |
| Quiet hours | the push `quietHours` | `urgency: "urgent"` goes through; the two limits above still apply |
| A failed task's event may call | no | `callOnFailure` |
| Message | 1000 characters | also refused if over Twilio's 4000 once escaped |
| Ring, and call length | 30 s, 180 s | fixed |

An attempt is recorded in `twilio-calls.json` in the secrets directory (times, SIDs, statuses; no numbers or text) before anything is sent, so concurrent calls and restarts can't get past a limit. If Twilio refuses outright the attempt isn't counted, as nothing rang. If it doesn't answer, the attempt stays counted, is never retried, and G.A.R.T.H. says the call may or may not have been placed. A damaged record refuses calls rather than resetting them.

**Who can start a call**

- **The operator's own turns and `[scheduled]` turns**, so "call me at 8" works. No read-back: it's the operator's own phone.
- **`[event]` turns are refused**, unless `callOnFailure` is true and HQ's own record has that task as `failed`. What a task's text says doesn't count, and an event can't claim urgency to get through quiet hours.
- **A schedule set anywhere but the operator's own turn can't call** (`noCall` on the schedule): by a task's event, say, or by anyone with HQ_TOKEN alone. Otherwise a task could launder a request into a `[scheduled]` turn. Schedules made before this feature have no such mark.
- **The call settings change only in the operator's own turn**, by asking G.A.R.T.H. (`update_settings`). `POST /api/settings` ignores them, because every outpost holds HQ_TOKEN, and neither an event nor a schedule can change them. An `[event]` turn can't change `quietHours` either.

**The two voices**

| | `say` (default) | `play` |
|---|---|---|
| Voice | Twilio's basic voice, at no extra charge | G.A.R.T.H.'s Kokoro voice |
| How | inline `Twiml` with `<Say>` on the Calls API | `<Play>` of a clip Twilio fetches from HQ |
| Public route | none | yes: `/call-audio/<token>` |
| Turned on by | nothing to do | `TWILIO_PUBLIC_BASE_URL` in `.env`, and a Funnel |

If Kokoro can't make the clip in 90 s or is off, or the URL isn't a plain https origin, Twilio's voice speaks instead and the result says so. The message is synthesized a sentence at a time, because Kokoro cuts long input off, and converted from its 32-bit float WAV to 8 kHz 16-bit PCM.

To use `play`, in this order, after reading the warning below:

```bash
tailscale funnel --bg --https=8443 --set-path=/call-audio http://127.0.0.1:4800/call-audio
```

Then set `TWILIO_PUBLIC_BASE_URL=https://<machine>.<tailnet>.ts.net:8443` in `.env` and restart HQ. To check it, from outside the tailnet: `curl -i https://<machine>.<tailnet>.ts.net:8443/call-audio/x` should say `no such clip`, and `.../api/state` and `/` must be a 404. To undo it: `tailscale funnel --https=8443 --set-path=/call-audio off`, then remove the variable.

- **Funnel makes this path public on the internet.** Anyone can reach `/call-audio/`, and only a live token gets anything.
- **Never run this on port 443 while `tailscale serve --bg 4800` is there**, as "Phone notifications" sets up. Funnel opens a whole host and port, not a path, so on 443 it would publish all of HQ (`/login`, `/phone/install` and the rest). That's why it uses 8443. Funnel allows only 443, 8443 and 10000.
- As a second lock, a request bearing Tailscale's `Tailscale-Funnel-Request` header gets a 404 anywhere but `/call-audio/` and `/twilio/`, even with a valid token. The only websocket it can open is a call's stream, under `/twilio/stream/`.
- The clip route: a 256-bit random token, held hashed in memory with the audio. The first GET spends it (HEAD doesn't), it expires in 5 minutes, and it goes at once if Twilio refuses the call. Everything else under the prefix is a bare 404 that falls through to nothing. The URL isn't in the tool result, logs, or snapshot, but Twilio has it, and the message is in the clip for as long as it lives.
- If a voicemail picks up, it spends the clip, and the single use means Twilio can't fetch it twice.
- A live call's opening message uses the same route, but its token is made at the answer, not when the call is placed, so no URL exists while it rings, and it expires 60 s later. See "The greeting" under [Live calls](#live-calls).

**Security model**

- The tools are in `INTEGRATION_TOOLS`: without the bridge key they aren't listed and don't run. No outpost op, task or script reaches them; `twilio-setup.mjs` only writes the file.
- The destination is `to` in `twilio.json`. No tool takes a number, no variable sets one, and the fields go to Twilio form-encoded, so message text can't add a parameter. All TwiML is XML-escaped, and what XML can't hold is dropped, so text can't add a verb.
- `twilio.json` isn't used if other users can read it. Credentials go only in the Authorization header. Requests refuse redirects. Tool results mask numbers. No number or message is written to `hq.json` or logs by this code. G.A.R.T.H.'s own message text can still land in its transcript, as with Signal.
- `HQ_BOOT_CHECK=1` refuses to call and reports disabled. With no `twilio.json`, HQ boots normally and reports "not configured".
- `HQ_TWILIO_TEST_API_BASE` exists for the test suite: it must be `http://127.0.0.1…` in an HQ with `HQ_NO_DOTENV=1`. Anything else stops calls rather than falling through.
- **Limit: same-user processes.** "It can only call the operator" holds for everything that goes through these tools. An agent on `hq-local` runs as the same macOS user, so it could read `twilio.json` and use the credentials to dial anyone, or hand a number to the file. A restricted key doesn't change this, as far as we know. What does narrow it, at Twilio's end: stay on a trial account (verified numbers only), keep Geo Permissions to your own country, and set a usage trigger on spending. Closing it fully needs OS-level isolation, as under "Spotify and Signal".
- **Limit: HQ_TOKEN.** Any holder can `POST /api/garth`, which counts as the operator speaking, and so can ask G.A.R.T.H. to call. It can also change `quietHours` through `POST /api/settings`. An operator's turn that reads something hostile can also be talked into a call. In each case the spacing and daily limits, and the fixed destination, still hold.

The suite runs against a fake Twilio on this machine and places no real calls. Real calls have been placed by hand since; what they measured is under [Live calls](#live-calls).

### Live calls

Two-way conversations with G.A.R.T.H., over Twilio's bidirectional Media Streams, with Parakeet for its ears and Kokoro for its voice (`apps/hq/src/twilio-call.ts`, `twilio-audio.ts`).

| The call | How it's authenticated |
|---|---|
| **Inbound, from any other number** | Rejected at once with `<Reject>` as the first verb: not answered, and nothing starts |
| **Inbound, from the operator's number** | Caller ID can be spoofed, so this earns only a keypad PIN prompt. Nothing else runs until the PIN is right. Then it's fully the operator |
| **Outbound, placed by G.A.R.T.H.** | Treated as the operator with no PIN, by the operator's decision, once what's heard is let through: not while detection may still call it a machine, and not if what's first heard is voicemail's wording. "Voicemail on outbound calls" below says what that leaves open |

**Setup**, in this order:

1. `pnpm twilio:setup --auth-token`, if you use an API key. Twilio signs webhooks with the account's Auth Token, and an API key secret can't check them. The token is used only for that and sent nowhere; calls are still placed with the key. If you use the Auth Token itself you can skip this. Run it again if you rotate the token. Until it's there, every webhook gets a 403, one-way calls keep working, and `twilio_status` says what's missing.
2. `pnpm twilio:setup --pin`: at least 6 digits, typed hidden, twice. Only a salted scrypt hash goes in `twilio.json`. With no PIN, inbound is refused. Setting one clears any lockout.
3. Set `TWILIO_PUBLIC_BASE_URL=https://<machine>.<tailnet>.ts.net:8443` in `.env` and restart HQ.
4. Open the Funnel, on 8443 and never 443:
   ```bash
   tailscale funnel --bg --https=8443 --set-path=/twilio http://127.0.0.1:4800/twilio
   tailscale funnel --bg --https=8443 --set-path=/call-audio http://127.0.0.1:4800/call-audio
   ```
   The second is needed because Twilio has to reach the Kokoro clips: a live call's opening message, and one-way calls, which `TWILIO_PUBLIC_BASE_URL` also turns them on for. Without it a live call still works, with the opening waiting for the stream. To undo: `tailscale funnel --https=8443 --set-path=/twilio off`, and the same for `/call-audio`.
5. In the Twilio Console, under the number's Voice Configuration, set "A call comes in" to Webhook, `https://<machine>.<tailnet>.ts.net:8443/twilio/voice`, HTTP POST. This replaces the TwiML Bin. Leave the fallback URL empty.
6. To check it from outside the tailnet: `curl -i -X POST https://<machine>.<tailnet>.ts.net:8443/twilio/voice` must say 403, and `.../api/state` and `/` must say 404.

**The port**: Twilio's firewall page mentions only TCP 443 for Media Streams and says nothing either way about other ports. Real calls have opened streams with this setup, but slowly and variably (see "The greeting"). If a stream doesn't connect, an inbound call ends right after "PIN accepted". Don't move this to 443 while `tailscale serve` is there (see above), as that would publish all of HQ to the internet.

**Costs** (Twilio's US price list, as of August 2026): answering machine detection $0.0075 per call, Media Streams $0.0044 per minute, on top of $0.014 per minute outbound.

**How a call goes**

- *Inbound* lands in a channel named **Phone**, made when first needed. *Outbound* stays in the channel that placed it. Either way the transcript shows there as usual, and no page reads replies aloud during the call.
- Each thing the operator says becomes an operator's turn, prefixed with context that this is a phone call: one or two short spoken sentences, no lists or links, ask rather than guess.
- The operator's speech is cut by energy-based voice detection (700 ms of silence ends it), upsampled to 16 kHz for Parakeet, and the reply goes through Kokoro, on its own worker thread, sentence by sentence as the brain streams, in `speechChunks` pieces, as 20 ms mu-law frames sent up to 500 ms ahead of real time.
- **What counts as speech**: 200 ms of voice, or 120 ms with a voice's pitch while G.A.R.T.H. isn't talking, so a one-word "yep" counts and a click doesn't.
- **Barge-in**: 200 ms of voice while G.A.R.T.H. talks clears Twilio's buffer and stops the speech, and the next turn says it was interrupted. An outbound opening message said on the stream takes a full second of voice, so a "hello?" as it starts can't lose it: those words still count, and the reply waits for the opening to finish. If what does stop it has no words in it, the opening is said again, twice at most, and after that G.A.R.T.H. says it didn't catch that. If it has words and none of the opening had gone out, the first turn is told the operator hasn't heard it. What's said over a clip can't stop it (see "The greeting").
- **Silence**: "One moment" if a reply takes over 4 s, then "Still working on it" every 25 s. A turn that ends with no words says "Sorry, I lost my thread. Could you say that again?", unless the operator talked over it or something else is on its way to answer.
- **Ending**: the operator saying only goodbye (a sentence that merely mentions it doesn't count), G.A.R.T.H.'s `call_end`, hanging up, 2 minutes of silence (`TWILIO_IDLE_SECONDS`, 30 to 600), or the maximum length of 30 minutes (`TWILIO_MAX_CALL_MINUTES`, 1 to 120). HQ closes the stream, and with no TwiML after it Twilio hangs up.
- **The turn queue**: a phone turn queues in its channel like any other. If another turn holds it up for 60 s, that turn is stopped, not retried, and says so in the transcript, as the stall watchdog does after 20 minutes. So several [event] turns ahead of it can each cost up to 60 s. A task's event during a call queues as usual and isn't spoken. An authenticated call leaves safe mode, as a typed message does. HQ's supervisor doesn't restart HQ during a call. If HQ dies anyway the line drops, and what was queued from the call isn't replayed.

**Measuring voicemail recognition**: `call_voicemail_test {}` and `call_voicemail_results {}` collect evidence on whether the operator's greeting could be recognized by what it says. They change nothing about conversation calls.

- *What it does*: rings the operator's number, opens a stream, and only listens, for 30 s (`GARTH_VOICEMAIL_TEST_MS`, 8 to 120 s). It never speaks, and no turn starts from what it hears. A person who answers hears silence.
- *Limits*: operator's own turns only, with the bridge key. It counts as a call for spacing, the daily cap and quiet hours, with no `urgent` way through.
- *What it leaves*: hangs up about 1.5 s after detection reports the end of the greeting (`machine_end_*`), so the silent message should be about that long. With no such verdict it listens out the window, leaving about 30 s minus the greeting's length.
- *Results*: `voicemail-tests.json` in the secrets directory (mode 600, last 20), with transcripts of the first 3, 5 and 8 s and the whole call, time to first speech, speech length, and Twilio's verdict. The windows count from the stream's first audio, and `streamAfterAnswerMs` says how far that was after the answer. An `[event]` says a result is ready, in fixed words. Audio is never written to disk.
- *Untrusted text*: `call_voicemail_results` labels every transcript as untrusted, and adds word overlap between runs for each window. What G.A.R.T.H. then repeats lands in the channel's transcript in `data/`, and the brain's harness may keep the tool result in its own session files, so a person's words can get that far once it's read.
- *Detection and the stream together*: Twilio advises starting Media Streams only after async detection finishes, but by then the greeting is over, so this runs both from the answer. Twilio doesn't document what happens then, though on a measured real call both arrived. `amd.answeredBy: null` or `streamOpened: false` is the sign they haven't combined, and `GARTH_VOICEMAIL_TEST_AMD=off` then measures the transcripts alone.

**Who can start one**: outbound conversations come only from the operator's own turns and from schedules they set. A task's event can't, even with `callOnFailure`, because whoever answers is treated as the operator. The spacing, daily cap and quiet hours apply as to any call. Inbound is limited only by the PIN lockout, and there's exactly one call at a time, from the first ring to the last frame: a second inbound is rejected, and a second outbound refused.

**Voicemail on outbound calls**

Outbound conversations use `MachineDetection=DetectMessageEnd` with `AsyncAmd=true`: detection runs in the background, so nothing on the call waits for its verdict. With synchronous detection the person waited in silence for it, about 10 s on a real call. Twilio charges $0.0075 a call for detection.

**The greeting.** A measured real call took 6.1 s from the answer to the stream's `start` (earlier tests saw 0.6 to 5.9 s), and HQ can't hurry that. So the opening message doesn't wait for it:

1. Once the limits have passed, and before Twilio is asked, Kokoro makes the message into a clip, for up to 30 s, with its own silence trimmed. The phone doesn't ring until that's done.
2. The answer's TwiML is `<Play>` of that clip, then `<Connect><Stream>`, so the message starts as soon as Twilio has fetched it. The clip is a one-time `/call-audio/` clip whose token is made at this moment and lasts 60 s.
3. Twilio opens the stream when the clip has played. The stream's token lasts 60 s from the clip's expected end, however long the message.
4. The stream doesn't say the message again, though the transcript line is still written. It adds no "Go ahead.": that would arrive at an unpredictable moment, often over the operator's first words, and on voicemail it would be recorded.

What a person hears: the phone is answered, the message starts within what it takes Twilio to fetch the clip, then there's a pause of the stream's delay, then G.A.R.T.H. can hear them.

- **Words said before the stream opens are lost.** That's while the clip plays and through the pause after it. HQ has no audio from then, so an answer given straight after the message may have to be said again. Anything said once the stream is open reaches the first turn under the rules below.
- **Long messages can't be interrupted.** Twilio plays a clip to its end before going on, and nothing can barge in. The longest message, 1000 characters, runs for about a minute or a little over, plus the stream's delay, before the operator can be heard. Prefer a sentence or two, and use the call itself for the rest.
- **No clip, no difference.** If Kokoro fails or runs past the 30 s, the answer is `<Connect><Stream>` alone and the stream says the opening, as it always did. It's never Twilio's voice. If Twilio didn't fetch the clip by the time the stream opens, the stream says the opening as well. A live call needs `TWILIO_PUBLIC_BASE_URL` and Kokoro in any case, and is refused without them.
- **The call's length counts from the answer**, so the clip's time is part of it, and Twilio's own limit stays behind HQ's.
- **Timing lines**, in HQ's log as `[twilio] timing:`, cover the clip being ready, Twilio's fetch of it (the nearest HQ can get to when `<Play>` starts: the first sound itself isn't visible from here), the stream's start and how far that was after the clip should have ended, and the first audio of each kind that goes down the stream: `opening`, `first reply`, `filler`, `voicemail message`, or `line`. An opening dropped before any of it went out says so.

Because the stream can be open before there's a verdict, **what's heard is held**. No turn starts and nothing goes in the transcript until one of the rows below. Barge-in works as usual meanwhile. The pieces wait in memory, and become one first turn when they're let through, so nobody has to repeat themselves. If they've waited 4 s since the last piece, G.A.R.T.H. says "One moment".

| What comes first | What happens |
|---|---|
| `human` | The phrase check below, then the held words are the first turn |
| A voicemail phrase, heard before any verdict | The voicemail path below: the phrase check doesn't wait for a verdict |
| `machine_*`, before the first turn has started | The speech stops, the message is said from the start, then a hang-up. No turn, a queued one is dropped, and nothing heard goes in the transcript |
| `fax` | Hang-up, with no message |
| `unknown`, or no verdict 10 s after the answer | The phrase check on all the pieces so far, then the first turn, as `human` |
| `machine_end_other`, after the first turn has started | Logged, and the call goes on: that verdict only means detection timed out, which a live conversation causes |
| Any other `machine_*`, after the first turn has started | Logged, a system line, and a hang-up. **That turn is not undone**: it has already been given what was heard, and it runs to its end, off the line. This should be unusual |

`machine_end_*` means the greeting has ended, so the message goes straight on. `machine_start` takes the same rule, with no wait for a beep, as the machine path always has: nothing here can hear a beep. Twilio documents `machine_start` only for `MachineDetection=Enable`, which this doesn't use, so it shouldn't arrive.

How long the wait lasts, by Twilio's documented defaults (it publishes no measured figures, and these are read from what the settings mean): someone who says a short word and stops should get `human` about 1.2 s after they stop (`MachineDetectionSpeechEndThreshold`). Someone who says nothing should get `unknown` at about 5 s (`MachineDetectionSilenceTimeout`). A machine takes until its greeting ends, 8 to 9 s in the four real voicemail tests. A verdict can take up to 30 s (`MachineDetectionTimeout`), which is why the hold has its own limit.

Speech of over 2.4 s (`MachineDetectionSpeechThreshold`) "may be interpreted" as a machine, by Twilio's wording. So someone who answers the opening message at length before a verdict can be taken for a machine, and hung up on.

The verdict's callback, `/twilio/outbound/<nonce>/amd`, needs a valid signature, the call's nonce and its SID. Otherwise it's a 403 and changes nothing. With no call on the line it's a late one and does nothing. A verdict that beats the stream is kept: a machine gets the message with no opening. One that beats the answer webhook gets the old answer: the message in Twilio's voice, or a hang-up for a fax, with no stream, and no clip is made public.

**Voicemail and the clip.** The clip plays over the greeting, as the opening always did, and neither detection's verdict nor the phrase check takes account of it having played: both leave the whole message from the start, on the stream, then hang up. A verdict that comes while the clip is playing has to wait for it to end, as HQ can't reach into `<Play>`. So on a message longer than the greeting, the recording may hold the clip's tail before the whole message. The 10 s hold below still counts from the answer, as Twilio's detection does. A clip plus the stream's delay can use all of it, leaving a first piece no hold at all if the verdict is still to come, though it still gets the phrase check.

**The phrase check.** On any outbound conversation, whatever the verdict, what's first heard is compared with stock voicemail wording (`VOICEMAIL_PHRASES` in `twilio-call.ts`), ignoring case and punctuation, before a turn can start. A greeting can come in pieces, so each piece, joined to those before it, is checked as it arrives and again when the hold ends, until the first turn has actually started. After that nothing is checked, so the operator can say "leave a message for Avery" later in a call. On a match no turn starts, what was queued from the call is dropped, none of the words go in the transcript, a system line says the call reached voicemail, and the message is said from the start before the hang-up, as the machine path leaves it. A false match just hangs up. Inbound calls, one-way calls and `call_voicemail_test` don't have this check, or the hold.

While the stream is saying the opening message (with no clip, or when a clip wasn't fetched), a voice needs twice the usual level to count, to keep G.A.R.T.H.'s own echo out. A greeting quieter than that would go unheard for as long as the message lasts, so on these calls a second detector listens at the usual level until the message has played. What it hears goes only to the phrase check, leaving out any phrase in the message itself, as it may be an echo. It can't start a turn or reach the transcript.

**Residual risk, accepted by the operator with the key press gone.** An unsure verdict, or a wrong `human`, on a voicemail whose wording doesn't match reaches G.A.R.T.H. as the operator's words, on an authenticated call. Before, an unsure verdict couldn't get that far. The start of a greeting can get there the same way: on an idle channel a turn starts as soon as the first piece passes, so a first piece with no stock wording, a pause, then "please leave a message" gets a turn from the first piece, and the second counts as a later utterance. Messages to others still need a plainly spoken yes after a draft, so a greeting's words can't send one unless they are a plain yes.

The hold narrows this and leaves a gap. A greeting that detection is still listening to when the 10 s runs out, as one that lasts past it will be, goes through the phrase check and can then start a turn, until a late `machine_*` hangs up. Real greetings took 8 to 9 s to get a verdict, so the margin is about a second. A longer limit would close it further, at the cost of a longer wait for anyone Twilio is slow to decide on.

**Security model**

- **Signatures**: every webhook, and the stream's handshake, must carry a valid `X-Twilio-Signature`, by the documented HMAC-SHA1 over the URL and sorted parameters, compared in constant time. Otherwise it's a 403 and nothing starts. The URL checked is built from `TWILIO_PUBLIC_BASE_URL`, never the request's Host. Twilio documents dropping the port for HTTPS voice callbacks and says little about `wss`, so forms with and without the port are accepted, and a trailing slash on the stream. All need the token. `AccountSid` must match too. Twilio advises using its SDK validators; this is hand-written to keep the no-SDK rule and is tested against the worked example in Twilio's documentation.
- **The stream**: reachable only with a 256-bit token in its path (a Stream URL takes no query string), issued after the PIN or on an outbound answer, kept hashed, good for 60 s, spent at the handshake and bound to one call SID, which `start` must then name. No session means no speech recognition, voice or turn, so this is the one way in.
- **The other webhooks**: every PIN prompt has its own single-use token, bound to the call SID. An outbound call's token is bound to its SID and works once, so a replay gets a hang-up. `/twilio/voice` is the one fixed URL, so it can't carry a token: it has the signature alone, and can only lead to a PIN prompt.
- **The PIN**: on the keypad through `<Gather input="dtmf">`, so it never reaches speech recognition, a transcript, a log or a brain. Compared in constant time. Three wrong attempts end the call, refuse inbound for 15 minutes and raise an error notification that reaches the phone. The count survives calls and restarts (`twilio-pin-state.json`), is on disk before each check, and a damaged file refuses rather than resets. **Twilio does see the digits**, as a parameter of its request to HQ, and may show them in its own logs.
- **What was said stays with its call**: a queued phone turn isn't replayed after a restart, and is dropped when the call ends, so a "yes" can't outlive its line. Sends still need a draft, read-back and a spoken yes, with the 10-minute rule. On a call the code enforces the answer: `phone_sms_send`, `phone_call_place` and `signal_send` are refused unless the turn is later than the one that drafted, and what the operator said in it is plainly a yes. Anything less counts as no, so G.A.R.T.H. asks again. That the read-back itself was faithful is still an instruction to the brain, and speech recognition could mishear a yes.
- **`HQ_BOOT_CHECK=1`**: `/twilio/` is 404 and no call goes out. With no `twilio.json`, HQ boots normally and `/twilio/` is 404.

**Limits**

- **Whoever answers the operator's phone on an outbound call is the operator.** That includes someone else picking up, a stolen phone, and SIM swap or number port-out. It's the operator's decision, and the most direct way around the PIN.
- **Detection can be wrong.** Twilio says its results can include false positives and negatives. A machine called human, or left unsure, has its greeting heard as a fully authorised turn unless the phrase check catches it, though sends still need a read-back and a yes. Call forwarding or a carrier's voice assistant can have the same effect.
- **Caller ID plus a stolen PIN** is all inbound takes. Six digits with 3 guesses per 15 minutes is about 288 guesses a day, so a persistent spoofer has roughly one chance in 3,500 a day with six digits: use more digits. Each lockout notifies you.
- **Lockout is also a denial of service**: someone spoofing your number can keep inbound locked. Outbound still works.
- **Speech recognition can mishear**, including hearing a yes in noise or from someone nearby on the line.
- **Echo** from a speakerphone can look like barge-in and cut G.A.R.T.H. off.
- The same-user and HQ_TOKEN limits above apply. In particular, `twilio.json` now holds the Auth Token, which is broader than a restricted key, and any process running as this macOS user can read it, then forge webhooks, including the steps of a call, for as long as it has it.

The suite runs with a fake Twilio that signs requests and speaks the Media Streams protocol, and stand-ins for Parakeet, Kokoro and the brain, and places no real calls. Real calls have shown the timings under "The greeting". The greeting itself has not yet been on one.

## Add another device

On the other machine:

```bash
git clone <this repo> && cd headquarters && pnpm install
HQ_URL=ws://<hq-host>:4800/ws/outpost HQ_TOKEN=<token> OUTPOST_NAME=my-laptop pnpm outpost
```

`HQ_TOKEN` must match HQ's. It appears on the graph within a second. Put HQ on a tailnet or VPN rather than the open internet.

A copy works as well as a clone (e.g. `rsync` the repo without `.git`). To keep an outpost current, ask G.A.R.T.H. to **update** it (`update_outpost`, `apps/hq/src/deploy.ts`). Each outpost reports its checkout root and a hash of its code in its hello; `fleet_status` flags any outpost whose hash differs from HQ's as `outdated`. The code is `apps/outpost` and `packages/protocol` (without `node_modules`, `dist` and dotfiles), `scripts/supervise.mjs`, the root `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` and the root tsconfig files, all taken from HQ's working tree, uncommitted changes included. An update:

1. Compares HQ's files with the outpost's (`files.manifest`).
2. Writes the changed and new files outside the watched source dirs. Each write goes to a temp file and is renamed into place, and the replaced file is kept as a `.bak` under `<checkout>/.hq-deploy/`.
3. Runs `pnpm install --frozen-lockfile` there if a `package.json` or the lockfile changed. `~/.local/node/bin` is added to the PATH; set `OUTPOST_PNPM` on HQ to give another pnpm path.
4. Writes the source files last, in one write, and deletes files HQ no longer has (only inside `apps/outpost/src` and `packages/protocol/src`). The outpost's supervisor then restarts it once, on the new code.

If the install fails, no source files are written and the outpost keeps running its old code. `dryRun` shows the plan without changing anything. `rollback` restores the last update's `.bak` files. The local `hq-local` outpost is refused, since it shares HQ's checkout. An outpost's supervisor waits for its running agents (and ones waiting on the operator) before restarting onto new code. An outpost started before this feature has to be updated by hand once. A change to `scripts/supervise.mjs` takes effect only when the outpost's service restarts. Git clones can still be updated with `git pull` (`outpost_exec`).

**When HQ restarts**, tasks on every outpost, this machine's `hq-local` included (when it runs as its own process, as under `pnpm dev`), keep running there and show as `reconnecting` (dim, slow-pulsing points). While HQ is unreachable an outpost holds back its agents' events (up to 2,000; the oldest go first, never a result or error, and the task notes how many were dropped) and sends them, in order, right after it reconnects. Then a task whose agent is still alive goes back to running, one whose agent finished meanwhile gets its result from those events (and G.A.R.T.H. hears about it as usual), and one that is neither within 60 s fails with "agent lost while HQ was down". If the outpost doesn't come back within 10 minutes of the restart, its reconnecting tasks fail. HQ marks an outpost offline and drops its socket after 30 s without a heartbeat or any other message (outposts beat every 10 s); outposts likewise reconnect when HQ stops answering their pings for 30 s, so a half-open link doesn't hang either side. Only with the outpost embedded in HQ (`HQ_EMBED_OUTPOST`, e.g. `pnpm hq` alone) do `hq-local` tasks fail at once ("HQ restarted"): their agents ran inside HQ. Restarting `pnpm dev` itself (Ctrl-C) stops the local outpost too, so its agents end; after it comes back their tasks fail with "agent lost while HQ was down" within 60 s.

**A task isn't done until its process is.** `claude -p` writes a result at the end of each turn, and a turn can end with background shells or subagents still going. The process then stays alive, reports each one's end, takes another turn about it (another result), and exits once they have all ended. So the outpost holds a claude task's result until the process closes, and the task finishes once, with the latest result. Meanwhile the task stays `running` and its agent stays busy, so a supervisor won't restart the outpost onto new code. After a second of waiting, a `finishing` event shows in the inspector, holding the result so far. A follow-up sent during that time is refused with a message saying so, since it would start a second process on the same session. `CLAUDE_RESULT_HOLD_MS` on the outpost (default 30 minutes, counted from the first result) caps the wait: the task then finishes with the latest result and a warning that the process was still running. That process is left running, is no longer counted as busy, and anything it says later is only recorded. A result also gets a warning if a background call's end was never seen. The `finishing` event gives HQ a saved copy, so if the outpost restarts mid-wait, the task finishes with that copy and a warning within seconds of its return, or after 10 minutes if it stays offline. If the agent turns out to be alive after all, its real result replaces the text without a second finish. Across an HQ restart a held result carries on as usual: the agent is reclaimed and its result, or the backlog holding it, finishes the task. Codex and shell tasks don't hold.

HQ **remembers remote outposts** in `data/hq.json` (id, name, hostname, platform, home, harnesses, checkout root and code hash, last seen; never load, agents or token flags). After a restart they show as offline until they say hello again, which replaces the stored record, and one whose token is refused still gets its **token rejected** badge. The local `hq-local` outpost isn't stored; it says hello moments after boot. Offline outposts not seen for 30 days are forgotten automatically, or sooner with G.A.R.T.H.'s `forget_outpost` (it refuses online outposts and `hq-local`; their tasks stay).

## Data on disk

Everything lives under `HQ_DATA_DIR` (default `data/`):

| Path | What |
|---|---|
| `hq.json`, `hq.json.bak` | The world, rewritten up to every 1.5 s; `.bak` is the previous save, for recovery from a bad write. Tasks hold only their last 15 events and `eventCount` |
| `tasks/<taskId>.jsonl` | A task's events, one `{n, e}` per line, appended in batches and flushed on shutdown (`apps/hq/src/task-log.ts`). The last 500 are available (`GET /api/tasks/:id/events`, `task_status` with `allEvents: true`); the file is rewritten when it passes 600. A partial last line after a crash is ignored |
| `archive/tasks-YYYY-MM.jsonl`, `archive/tasks/` | Tasks that ended over 30 days ago, one per line, and their event files. Checked at boot and hourly. They leave memory and the UI; their children keep the link in `parentIds` and show as if the parent weren't named |
| `backups/hq-YYYY-MM-DD.json` | The state as each day's first save found it; the latest 14 are kept |
| `backups/hq-pre-migration-YYYY-MM-DD.json` | `hq.json` as it was before events first moved out of it; kept for 14 days |

Read notifications are capped at the latest 200; unread ones and unanswered decisions always stay. Channel transcripts keep their existing limit of 2,000 messages each.

**At boot** a task in the old format (no `eventCount`) has its events written and synced to its file before the trimmed `hq.json` is saved. The first time, that's after the dated backup. A crash at any point leaves the full list in `hq.json`, and the next boot finds what's already on file, so nothing is lost or repeated. If a task can't be moved it keeps its events in `hq.json`, the operator gets a notification, and the next boot tries again. Each boot also compares each file with `hq.json`: whichever is ahead after a crash fills in the other. A result or error on file that `hq.json` never saw doesn't swallow the outpost's re-send, which settles the task as usual. A boot check's copy has no `tasks/`, so it shows only the recent events, and writes only to its own temp dir.

**To recover**: stop HQ, copy a backup over `hq.json`, and start it. Events are kept in `tasks/` and are matched up at boot. Restoring a pre-migration backup is safe, since events are matched by content. The code from before this change also runs on a trimmed `hq.json`, showing only the last 15 events per task; moving forward again picks up what it added.

## Layout

| Path | What |
|---|---|
| `packages/protocol` | Shared zod schemas: domain model + wire protocol |
| `apps/hq` | Headquarters server: fleet registry, task lifecycle, G.A.R.T.H., HTTP/WS API |
| `apps/outpost` | Outpost daemon: dials HQ, runs fs/exec ops and harness adapters (on the HQ machine too, as `hq-local`, its own process) |
| `apps/web` | Node-graph UI (React + React Flow) |

## G.A.R.T.H.

- **Brain**: a persistent agent-harness session on the HQ machine, working in this repo. Five brains, chosen per channel:
  - **Claude Code** (`apps/hq/src/garth-cc.ts`): `claude -p` in stream-json mode.
  - **Codex** (`apps/hq/src/garth-codex.ts`): `codex app-server` over JSON-RPC (the protocol T3 Code uses). Runs with approvals off in Codex's `workspace-write` sandbox (network on); your own Codex MCP servers and plugins are left out.
  - **Cursor** (`apps/hq/src/garth-cursor.ts`): a local Cursor agent through Cursor's official [`@cursor/sdk`](https://cursor.com/docs/api/sdk/typescript), as T3 Code does, so any model on your Cursor plan (Composer, Claude, GPT, Gemini, Grok). The SDK runs in its own worker process (`apps/hq/bin/cursor-worker.mjs`) so it can't take HQ down. Sign in once with `Cursor.auth.login()` from `@cursor/sdk` (a browser sign-in that saves a 90-day key to `~/.cursor/sdk/auth.json`), or set `CURSOR_API_KEY`; needs a paid Cursor plan. Its system-prompt override needs per-account enablement, so the persona goes with the first message of each new Cursor agent.
  - **Antigravity** (`apps/hq/src/garth-acp.ts`): Google's Antigravity agent over ACP (Agent Client Protocol), with Gemini models. It's a separate install from the Antigravity editor: unzip `agy-acp-server-<version>-darwin-arm64.zip` from Google (`https://dl.google.com/agy-extensions/releases/macos/`, the build the ACP Registry lists) into `~/.local/share/antigravity-acp/<version>/`, then sign in once (run the agent and call ACP `authenticate` with `oauth-personal`, or use a Gemini API key). Its sign-in and settings live in a private `GEMINI_HOME` (`~/.local/share/antigravity-acp/profile`). It only shows as available once signed in. Tool permission requests are granted, as for the other harnesses.
  - **Claude API** (`ANTHROPIC_API_KEY`): no repo access; the fallback when no harness is installed.

  Fleet tools reach the harnesses through a dependency-free MCP bridge (`apps/hq/bin/mcp-bridge.mjs` → `/api/garth/tools`). Session and thread ids are saved per channel in `data/hq.json`, so conversations survive restarts. Switch the current channel's brain by asking G.A.R.T.H. ("use Codex here") or with `POST /api/channels/:id/brain {kind, model?}`; it changes over after the current reply and the new harness gets a recap of the conversation. New channels start on the brain set in Settings. Installed brains are detected at boot (`GARTH_BRAIN` picks the preferred one; the Codex CLI ships inside ChatGPT.app at `Contents/Resources/codex-cli/bin/codex` if it isn't on your PATH).
- **Every turn answers**: a reply that is only "No response requested" (any case, any trailing punctuation) is dropped before it's shown, spoken or stored (`apps/hq/src/garth-reply-filter.ts`); streamed text is held back only while it could still be that. A turn the operator started that ends with no words gets one reminder, inside the same turn, so the stall watchdog, a reboot and a crash treat it as they do the turn, and a stopped turn gets none. If that also says nothing, a fixed notification and a system line say so. An `[event]` or `[scheduled]` turn that used a tool ends quietly; one that did nothing gets the reminder too, and the notification only if no page is open and it was a due schedule, a finished task's event or HQ's own report of a stopped turn.
- **Reboot**: send `reboot` as the whole message (typed or spoken, in any channel) when G.A.R.T.H. is stuck. Every channel's running turn, background shells and queued turns stop and aren't retried, and General runs your last message there again on the same session. It never waits behind a stuck turn. Tasks dispatched to outposts keep running.
- **Settings** (gear, top right, or just ask G.A.R.T.H.): the defaults for new channels and page loads — brain and model for new channels, which channel opens on load (last used, General, a new one, or a specific channel), voice, speed, and whether speech starts on. Saved in `data/hq.json`; `GET/POST /api/settings`. Existing channels keep their brain when the default changes; the mute button lasts until reload.
- **Channels**: separate conversations with G.A.R.T.H., each its own harness session (switch or create from the `#` chip in the command bar; hover a channel to delete it). Channels run in parallel; task results, decisions and restart reports go back to the channel that started them. G.A.R.T.H. names new channels itself and can `search_channels` / `read_channel` to pull context from other conversations. Idle sessions shut down after 10 minutes and resume on the next message.
- **Task graph**: every task is a point coloured by status. It hangs off G.A.R.T.H. when the operator asked for it, and off every task it came from: any number of parents, in any cloud, and any number of children. A follow-up or deeper dive on earlier results gets both kinds of line; a retry or fix that exists only because its parents failed gets their lines alone, red and dashed. G.A.R.T.H. names parents with `dispatch_task` `parentIds`, and can connect or disconnect existing tasks with `link_tasks` (a parent is always older than its child, so links never loop); what started its turn fills in the rest without it having to say: a dispatch in a turn started by a task's result takes that task as parent and no line from G.A.R.T.H.; one in a turn started by the operator gets a line from G.A.R.T.H. With no parent named, HQ looks for a retry (same title or instruction as a task that just failed in the channel), then a follow-up (a task finished in the channel in the last day that the new one cites a file from, or reads like). Related tasks gather into clouds, one per topic, drawn as faint outlines: G.A.R.T.H. names the topic (`topic`, reusing ones from `fleet_status`; a child keeps its first parent's), else it's inferred from wording, project folder or title (`inferTopic` in `packages/protocol`). Lineage crosses clouds freely. Within a cloud, the tasks G.A.R.T.H. started sit nearest the hub and each task one step beyond its deepest parent (`apps/web/src/graph/clusters.ts`). Click a cloud to open it and name its points, a point to inspect its task (with what it came from and led to); Esc or a click on empty space closes it.
- **Generative UI**: what's better seen than heard, G.A.R.T.H. puts on screen with `show_ui`: panels left of the graph, built from a fixed catalog of blocks the UI draws in its own style (stats, tables, bar/line charts, steps, progress, code, callouts, live task cards, and buttons that send a reply back to it), updated in place by id and taken down with `close_ui`. An `html` block covers what the catalog can't (diagrams, interactive explainers): it runs in a sandboxed iframe with a CSP that blocks all network access. The catalog is `UiBlock` in `packages/protocol`; the renderer is `apps/web/src/components/Surfaces.tsx`. Up to four panels per channel, kept with the channel; the operator can fold or close them.
- **Schedules** (`apps/hq/src/schedules.ts`): G.A.R.T.H. can act later without being spoken to — "check back in an hour", "remind me at 8", "every weekday at 9 give me a fleet briefing". Its `schedule` tool takes a note (an instruction to its future self) and one of `inMinutes`, `at` (ISO, local time), `everyMinutes` (≥ 5) or `dailyAt` ("HH:MM", optional `weekdaysOnly`), plus an optional `taskId`; `list_schedules` and `cancel_schedule` manage them, and `fleet_status` shows the next five. Times are the HQ machine's local time. A ticker checks every 30 s; a due schedule reaches G.A.R.T.H. in the channel that set it as a `[scheduled] <note> (schedule <id>, set <when>, …)` turn, queued behind any turn in progress. One-offs are removed after firing; recurring ones move on to their next time. Anything that came due while HQ was down or asleep fires once on startup, marked late by how much (never once per missed interval). Saved in `data/hq.json` and included in the UI snapshot (`schedules`).
- **Voice**: replies stream token by token to the UI and are spoken sentence by sentence by [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M), an open-weight neural TTS model running locally on the HQ machine (`apps/hq/src/voice.ts`, `POST /api/tts`). The browser fetches each sentence while the previous one plays and schedules them gaplessly. The model (~330 MB) downloads once on first start. Falls back to the browser's built-in voice if unavailable or with `GARTH_TTS=browser`. Toggle with the speaker button; Esc stops speech.
- **Listening**: the mic button left of the command line records the operator, and [NVIDIA Parakeet TDT 0.6B](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2), an open-weight speech recognition model, transcribes it locally on the HQ machine through sherpa-onnx (`apps/hq/src/stt.ts`, `POST /api/stt`, ~200 ms for a sentence on Apple Silicon). Recording ends after a pause, or press the button again; Esc cancels; starting to talk silences G.A.R.T.H. The model (~660 MB) downloads once into `data/models` on first start. Browsers only allow the mic on localhost or HTTPS, so another device needs HQ over HTTPS (e.g. `tailscale serve`). A recording stays in the browser's IndexedDB until it has been transcribed, so if that fails (HQ restarting, say) it survives a reload and shows above the command bar with **Retry** and **Discard**.
- **Message outbox** (`apps/web/src/outbox.ts`): what the operator says is kept in the browser's `localStorage` until HQ acknowledges it. If delivery fails (network, 5xx, HQ restarting) it shows above the command bar as "Not sent yet; will retry", with **Cancel**, and is resent, oldest first and to the channel it was meant for, when the socket reconnects, on page load and every 15 s. After a 401 the page goes to `/login` as usual and the message waits for the sign-in. A message older than 10 minutes isn't resent on its own, since a voice command may no longer apply: it shows **Send** and **Discard**, as does one HQ rejected with another 4xx. `POST /api/garth` takes an optional `messageId` (up to 128 characters): HQ remembers the last 200 in `data/hq.json`, saved with the queued turn before it answers, and acknowledges a repeat with `{ok: true, duplicate: true}` and no new turn. Answering an already answered decision likewise returns the first answer (`alreadyAnswered: true`) and starts nothing.
- **Self-modification**: G.A.R.T.H. may edit Headquarters, Outposts, the UI, and itself. `pnpm dev` runs HQ under `scripts/supervise.mjs`, which:
  - restarts on changes to `apps/hq`, `apps/outpost`, `packages/protocol`, but waits while HQ is busy: G.A.R.T.H. mid-turn or with turns queued in any channel, or, only when the outpost is embedded in HQ, `hq-local` tasks that are running, queued or `needs_input` (a restart would kill their agents). Tasks on other outposts, the standalone `hq-local` included, don't hold it up; they survive a restart as `reconnecting`. The local outpost has its own supervisor, which waits for its agents (see "Processes on the HQ machine");
  - typechecks first; on failure the old code keeps running and G.A.R.T.H. is sent the errors. While it keeps failing, the next check waits for a 15-second pause in edits (`SUPERVISE_TYPECHECK_SETTLE_MS`), and a failure that isn't G.A.R.T.H.'s raises a notification at most every 10 minutes (`SUPERVISE_TYPECHECK_NOTICE_MS`);
  - checks busy again after the typecheck, since a turn or agent may have started during it, and goes back to waiting if so. Then it runs the **boot check** (`--boot-check`, HQ only; see below), so code that typechecks but crashes never replaces a working HQ. Then it asks HQ to drain (`prepare_restart` over IPC): HQ stops starting G.A.R.T.H. turns (new ones wait in the queue), lets a turn in flight finish (up to 2 minutes), saves, and answers `drained`, after which the supervisor stops it. If a turn is still going after 2 minutes or a local agent started, HQ answers `not_now`, lets turns run again, and the supervisor waits for idle once more. No answer within 2.5 minutes counts as drained. A busy HQ is never force-restarted: if a change has waited 30 minutes behind continuous work (`SUPERVISE_NOTICE_MS`), HQ posts a notification and tells G.A.R.T.H., and the change applies as soon as HQ goes idle. Forcing a restart after a cap is opt-in (`SUPERVISE_BUSY_CAP_MS`);
  - G.A.R.T.H.'s queued turns (`[event]`, `[scheduled]`, operator messages, briefings) are saved per channel in `data/hq.json` until they start, so a restart, or a crash, doesn't lose them. After boot they run again in their original order, ahead of anything new, and the "Headquarters restarted on your updated code" event comes after them;
  - a turn in flight is saved as such before the brain sees it (`inFlightTurns` in `data/hq.json`) and never replayed: if HQ dies during it, G.A.R.T.H. reports it to the operator at the next boot, once, so a turn that crashes HQ can't loop. A turn with no sign of life for `GARTH_TURN_STALL_MS` (default 20 minutes; `GARTH_TURN_TOOL_STALL_MS`, at least an hour, while an HQ tool is running) is aborted and reported, not retried;
  - backs off when HQ keeps crashing (1 s doubling to 30 s), and only 60 seconds up (`SUPERVISE_STABLE_MS`) clears the count; kills a hung HQ, and after repeated crashes retries slowly in safe mode (see "Run it as a service");
  - **checkpoints and rollback** (`--checkpoint`, HQ only; `SUPERVISE_CHECKPOINT=0` turns it off): a few seconds after each `ready` (`SUPERVISE_CHECKPOINT_DELAY_MS`, default 5 s) the code that booted is recorded as `refs/hq/last-good`, including work never committed, so "the last code that worked" isn't HEAD. It goes through a temp index (`GIT_INDEX_FILE`, `read-tree`, `add`, `write-tree`, `commit-tree`, `update-ref`), so the real index and working files aren't touched, and ignored files (`.env`, `data/`) are never in it. Nothing is recorded if the watched code changed since that process was spawned, since then the tree isn't what booted, or for a safe-mode boot until it leaves safe mode. A failed checkpoint is logged, keeps the previous one and never touches HQ. Outposts don't pass the flag: the local one shares this checkout and would call HQ's broken code good whenever it came up itself, and one with no `.git` does nothing.
    - **If new code from G.A.R.T.H. crashes on boot**, the supervisor first saves the whole tree as a ref, `refs/hq/broken/<time>`, with the checkpoint as its parent. If that fails, nothing is changed and it gives up as for repeated crashes. Then every path under the watched directories (`apps/hq/src`, `apps/outpost/src`, `packages/protocol/src`) that differs from the checkpoint goes back to it, whoever changed it, and files added since are removed. It restarts on that, and the `HQ_ROLLBACK` report names the ref. To look at the broken code: `git show refs/hq/broken/<time>`. To take a file back: `git restore --source=refs/hq/broken/<time> -- <file>`. `git for-each-ref refs/hq` lists them; they stay until deleted.
    - **Outside the watched directories nothing changes**: the web UI, docs and `package.json` keep their edits, since they don't trigger restarts and may be far newer than the checkpoint. A crash caused by one of them isn't fixed by a rollback, and goes on to the crash path. So does a crash when the watched code already matches the checkpoint: nothing is saved, and it counts as a crash as usual.
    - **The real index isn't touched**, so `git status` afterwards shows the restored files against HEAD as usual, and anything staged stays staged.
    - **With no checkpoint yet** (or no `--checkpoint`), it stashes just the files G.A.R.T.H. changed (`git stash list`, look for `hq-autorevert`) and restarts, which goes back to HEAD rather than to the last code that worked;
  - **boot check**: before touching the running HQ, boots the same entry from the working tree as a throwaway HQ. It must report `ready` within `SUPERVISE_BOOT_CHECK_READY_MS` (default 60 s), stay alive for `SUPERVISE_BOOT_CHECK_MS` (default 20 s) and answer an authenticated `GET /api/state`. This adds about 21 s to a restart, on top of the typecheck; a throwaway that fails is seen sooner, and a hung one can take up to about 95 s. It is then stopped and its temp dir (mode 700) removed, also when the supervisor exits; a supervisor killed outright leaves the dir for the next supervisor to remove.
    - **If it fails**, nothing restarts: the running HQ stays on its old code and nothing is requeued until the code changes again. The scrubbed output goes to `data/crash-hq.log`, and HQ gets `boot_check_failed`: an error notification at most every 10 minutes (`SUPERVISE_TYPECHECK_NOTICE_MS`), without the output, and an `[event]` with the output every time if the change was G.A.R.T.H.'s. A check that can't be set up counts as failed, since untested code doesn't replace a working HQ.
    - **One at a time.** An edit during a check aborts it, and it starts over after the settle delay (`SUPERVISE_TYPECHECK_SETTLE_MS`), typecheck first. If HQ goes busy during a check, the check finishes and the restart goes back to waiting; the code that passed isn't checked again when HQ goes idle. Checks don't count as crashes, and in safe mode the throwaway boots in safe mode too, as the restart would.
    - **What cuts it off from the real HQ.** Its environment is built from nothing, with `HQ_NO_DOTENV=1`: a temp port on 127.0.0.1 (never 4800), temp `HQ_DATA_DIR`, `HQ_SECRETS_DIR`, `$HOME` and `OUTPOST_ID_FILE`, a random token, `HQ_EMBED_OUTPOST=0`, voice and speech off, `HQ_DEV_UI_PORT` on a closed port, and a `PATH` of stubs (`scripts/boot-check-brain.mjs` as `claude` and `codex`, which finishes a turn without doing anything) plus `/usr/bin` and `/bin`. Its `hq.json` is a sanitised copy of the live one: push subscriptions and keys, and anything named like a credential, are removed, and push is off. Queued turns replay and overdue schedules fire, but only on the copy and against the stub brain. The live file is only ever read. It has no `signal.json`, so no signal-cli daemon or `pkill` runs (the `pkill` pattern names the temp config dir anyway), and no Spotify token. `HQ_BOOT_CHECK=1` is a second lock inside HQ: no push, no Signal, no Spotify, and `/ws/outpost` refused, so no outpost can connect to it. Remembered outposts show offline only in its own copy of the state, and the real outposts never notice it.
    - **What it can't catch**: a crash later than the 20 s window (the 60 s `reconnecting` settlement, hourly timers); one that needs a real brain, a real tool call, a connected outpost, an open UI, the voice or speech models, or Signal, Spotify or push; a bug that doesn't crash. Files outside the watched dirs aren't a trigger. It runs the new code as the same macOS user with no OS sandbox: the isolation stops mistakes, not malice.
    - **The crash path isn't gated.** Once the running process is gone there is nothing left to protect and nothing to keep serving, so a restart after a crash (or a code change while none is running) boots the working tree directly, with today's backoff, cap, safe mode and rollback. That includes code a boot check just rejected, if it is still in the tree when HQ crashes for another reason. `SUPERVISE_BOOT_CHECK=0` turns the check off, for debugging. Changes to `scripts/supervise.mjs` need a full `pnpm dev` restart;
  - `apps/web` changes hot-reload without a restart.
- Voice settings: `GARTH_VOICE` (default `am_michael`; most natural overall: `af_heart`, `af_bella`), `GARTH_VOICE_SPEED` (default `1.05`). You can also just ask G.A.R.T.H. ("switch to a British voice", "talk a little faster"); it changes live via its `set_voice` tool and the choice is saved in `data/hq.json`, overriding `.env`.
- Speech recognition: `GARTH_STT=off` disables it; `GARTH_STT_MODEL=v3` uses the multilingual model (25 European languages) instead of English-only `v2`; `GARTH_STT_THREADS` (default `4`).
- Claude Code settings: `GARTH_ALLOWED_TOOLS` (default `mcp__hq Bash Read Edit Write Glob Grep WebSearch WebFetch`), `GARTH_PERMISSION_MODE` (default `acceptEdits`), `GARTH_CC_MODEL`, `GARTH_CLAUDE_BIN`.
- Cursor settings: `GARTH_CURSOR_MODEL` (default `default`, Cursor's Auto; e.g. `composer-2.5`, `claude-opus-5-5`; an unavailable id fails the turn with the list of available ones).
- Antigravity settings: `GARTH_ANTIGRAVITY_MODEL` (default: the agent's, Gemini 3.8 Flash; e.g. `gemini-4-argon-medium`; an unavailable id fails the turn with the list of available ones), `GARTH_ANTIGRAVITY_HOME`, `GARTH_ANTIGRAVITY_BIN`.
- Codex settings: `GARTH_CODEX_MODEL` (default: your Codex config's), `GARTH_CODEX_EFFORT` (default `medium`, quick enough for voice), `GARTH_CODEX_SANDBOX` (`read-only`, `workspace-write` (default) or `danger-full-access`), `GARTH_CODEX_BIN`, `GARTH_CODEX_ARGS`.

## Tests

`pnpm test` runs the smoke suite in `apps/hq/test` (`node --import tsx --test`, no dependencies of its own, about 90 s). Most of it boots a real HQ and a real outpost and checks behaviour from outside: auth, a shell task's round trip, tasks surviving an HQ restart, outbox dedupe, signal-cli orphan reaping and the gate on the Spotify and Signal tools. Schedules, task linking and the deploy manifest are tested directly. Hang detection, the crash cap and safe mode run against stub children and a real HQ under the real supervisor. The service's plist and logs are tested with dry runs, a temp `$HOME` and a stub `launchctl`, never the real one (those tests skip off macOS). Its systemd unit is tested on any OS the same way, with a stub `systemctl` and a made-up `/proc`. The boot check runs against stub children for the supervisor's behaviour and against a real HQ as the throwaway for what it can reach. `pnpm test` isn't part of the supervisor's restart gate, which is the typecheck and the boot check.

It is safe to run beside the real HQ. `apps/hq/test/helpers.ts` gives every process it starts a temp port, data dir, secrets dir, `$HOME` and outpost id file, and a random token, in an environment built from nothing, with `HQ_NO_DOTENV=1`. `PATH` holds only stub `claude` and `codex` plus `/usr/bin` and `/bin`, and G.A.R.T.H.'s brain and signal-cli are stubs, so no real harness, Signal daemon or account is reached, and with no push subscriptions nothing reaches a phone. Processes are stopped by process group in `after()` hooks. The first and last test files check that the real signal-cli daemon and `~/.hq-outpost-id` are untouched and that nothing was left behind. If the real HQ restarts during a run (taking its daemon with it), the daemon check reports that rather than failing. A test process killed outright with SIGKILL can't clean up after itself; look for `hq-test-` in `ps`.

The variables that make this possible, also useful on their own: `HQ_DATA_DIR` (default `data/`), `HQ_NO_DOTENV=1` (HQ and outposts ignore `.env`), and `OUTPOST_ID_FILE` (default `~/.hq-outpost-id`, standalone outposts only). `HQ_DATA_DIR` doesn't move `POST /api/diag`'s `diag.jsonl` or the speech model in `data/models`; the suite avoids both.

## Laya evaluation

`node scripts/laya-eval.mjs` measures Laya, the fast typed-decision model on the DGX Spark, on the quick decisions G.A.R.T.H. might hand it: voice intents, task-event triage and task linking. It reads `LAYA_URL` and `LAYA_TOKEN` from `.env` and runs hand-labelled cases (`scripts/laya-eval/cases.jsonl`, built from `data/hq.json` read-only by `node scripts/laya-eval.mjs build-cases`, real and synthetic cases marked as such) through a few question phrasings. It writes `scripts/laya-eval/report.md` (held-out accuracy, per-class precision and recall, confusion matrices, calibration and ECE, latency, and a comparison with HQ's own linking heuristic) and `scripts/laya-eval/laya-thresholds.json` (the confidence at which each answer reaches 95% precision, plus the chosen phrasings). Nothing in HQ uses Laya yet; any integration should read its thresholds from this file.

## Harness notes

- **claude**: runs `claude -p … --output-format stream-json`. Default permission mode is `acceptEdits`, with web research and read-only checks allowed: `WebSearch`, `WebFetch`, `Bash(curl:*)`, `Bash(pnpm typecheck:*)`, `Bash(pnpm -r typecheck:*)`, `Bash(pnpm test:*)`, `Bash(pnpm -r test:*)`, `Bash(tsc:*)`, `Bash(npx tsc:*)`, `Bash(git status:*)`, `Bash(git diff:*)`, `Bash(git log:*)`, `Bash(git show:*)`. Nothing can approve a prompt under `-p`, so anything else is refused; the refusals are listed as a `Blocked: …` line at the end of the task's result or error, and as a `blocked` event in the inspector. G.A.R.T.H. can allow more for one task with `dispatch_task`'s `allowedTools` (e.g. `["Bash(pnpm install:*)"]`), appended to the defaults and kept for restarts and follow-ups. `CLAUDE_ARGS` replaces the default flags (e.g. `CLAUDE_ARGS="--permission-mode bypassPermissions"` on a trusted box for fully autonomous runs; quote rules that contain spaces). Follow-ups resume the session.
- **codex**: `codex exec --json …` (event mapping is best-effort; verify against your Codex version).
- **shell**: the instruction is the command.
- **cloud lane**: data model and adapter hooks exist; concrete cloud adapters are milestone M3.

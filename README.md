# Headquarters

Command center for agent harnesses (Claude Code, Codex, shell) across your devices.
Talk to **G.A.R.T.H.** (General Agent for Routing, Tasking & Handoffs); it distributes work to Outposts and comes back with results and decisions.

See [PLAN.md](PLAN.md) for architecture and milestones, [SUGGESTIONS.md](SUGGESTIONS.md) for the feature wishlist.

## Run it

```bash
cp .env.example .env     # set HQ_TOKEN
claude auth login        # G.A.R.T.H. and Claude Code tasks use this machine's Claude Code login
pnpm install
pnpm dev                 # supervised HQ on :4800 (with embedded local Outpost) + Vite UI on :5180
```

Open http://localhost:5180. From a phone or another device, open `http://<hq-host>:4800` (a LAN or tailnet name): while the dev UI is running HQ serves it through that port, hot reload included, so every device sees the live UI rather than an old build. Production-style: `pnpm build && pnpm hq` serves the built UI from :4800.

## Add another device

On the other machine:

```bash
git clone <this repo> && cd headquarters && pnpm install
HQ_URL=ws://<hq-host>:4800/ws/outpost HQ_TOKEN=<token> OUTPOST_NAME=my-laptop pnpm outpost
```

It appears on the graph within a second. Put HQ on a tailnet or VPN rather than the open internet.

## Layout

| Path | What |
|---|---|
| `packages/protocol` | Shared zod schemas: domain model + wire protocol |
| `apps/hq` | Headquarters server: fleet registry, task lifecycle, G.A.R.T.H., HTTP/WS API |
| `apps/outpost` | Outpost daemon: dials HQ, runs fs/exec ops and harness adapters |
| `apps/web` | Node-graph UI (React + React Flow) |

## G.A.R.T.H.

- **Brain**: a persistent agent-harness session on the HQ machine, working in this repo. Five brains, chosen per channel:
  - **Claude Code** (`apps/hq/src/garth-cc.ts`): `claude -p` in stream-json mode.
  - **Codex** (`apps/hq/src/garth-codex.ts`): `codex app-server` over JSON-RPC (the protocol T3 Code uses). Runs with approvals off in Codex's `workspace-write` sandbox (network on); your own Codex MCP servers and plugins are left out.
  - **Cursor** (`apps/hq/src/garth-cursor.ts`): a local Cursor agent through Cursor's official [`@cursor/sdk`](https://cursor.com/docs/api/sdk/typescript), as T3 Code does, so any model on your Cursor plan (Composer, Claude, GPT, Gemini, Grok). The SDK runs in its own worker process (`apps/hq/bin/cursor-worker.mjs`) so it can't take HQ down. Sign in once with `Cursor.auth.login()` from `@cursor/sdk` (a browser sign-in that saves a 90-day key to `~/.cursor/sdk/auth.json`), or set `CURSOR_API_KEY`; needs a paid Cursor plan. Its system-prompt override needs per-account enablement, so the persona goes with the first message of each new Cursor agent.
  - **Antigravity** (`apps/hq/src/garth-acp.ts`): Google's Antigravity agent over ACP (Agent Client Protocol), with Gemini models. It's a separate install from the Antigravity editor: unzip `agy-acp-server-<version>-darwin-arm64.zip` from Google (`https://dl.google.com/agy-extensions/releases/macos/`, the build the ACP Registry lists) into `~/.local/share/antigravity-acp/<version>/`, then sign in once (run the agent and call ACP `authenticate` with `oauth-personal`, or use a Gemini API key). Its sign-in and settings live in a private `GEMINI_HOME` (`~/.local/share/antigravity-acp/profile`). It only shows as available once signed in. Tool permission requests are granted, as for the other harnesses.
  - **Claude API** (`ANTHROPIC_API_KEY`): no repo access; the fallback when no harness is installed.

  Fleet tools reach the harnesses through a dependency-free MCP bridge (`apps/hq/bin/mcp-bridge.mjs` → `/api/garth/tools`). Session and thread ids are saved per channel in `data/hq.json`, so conversations survive restarts. Switch the current channel's brain by asking G.A.R.T.H. ("use Codex here") or with `POST /api/channels/:id/brain {kind, model?}`; it changes over after the current reply and the new harness gets a recap of the conversation. New channels start on the brain set in Settings. Installed brains are detected at boot (`GARTH_BRAIN` picks the preferred one; the Codex CLI ships inside ChatGPT.app at `Contents/Resources/codex-cli/bin/codex` if it isn't on your PATH).
- **Settings** (gear, top right, or just ask G.A.R.T.H.): the defaults for new channels and page loads — brain and model for new channels, which channel opens on load (last used, General, a new one, or a specific channel), voice, speed, and whether speech starts on. Saved in `data/hq.json`; `GET/POST /api/settings`. Existing channels keep their brain when the default changes; the mute button lasts until reload.
- **Channels**: separate conversations with G.A.R.T.H., each its own harness session (switch or create from the `#` chip in the command bar; hover a channel to delete it). Channels run in parallel; task results, decisions and restart reports go back to the channel that started them. G.A.R.T.H. names new channels itself and can `search_channels` / `read_channel` to pull context from other conversations. Idle sessions shut down after 10 minutes and resume on the next message.
- **Task graph**: every task is a point coloured by status. It hangs off G.A.R.T.H. when the operator asked for it, and off every task it came from: any number of parents, in any cloud, and any number of children. A follow-up or deeper dive on earlier results gets both kinds of line; a retry or fix that exists only because its parents failed gets their lines alone, red and dashed. G.A.R.T.H. names parents with `dispatch_task` `parentIds`, and can connect or disconnect existing tasks with `link_tasks` (a parent is always older than its child, so links never loop); what started its turn fills in the rest without it having to say: a dispatch in a turn started by a task's result takes that task as parent and no line from G.A.R.T.H.; one in a turn started by the operator gets a line from G.A.R.T.H. With no parent named, HQ looks for a retry (same title or instruction as a task that just failed in the channel), then a follow-up (a task finished in the channel in the last day that the new one cites a file from, or reads like). Related tasks gather into clouds, one per topic, drawn as faint outlines: G.A.R.T.H. names the topic (`topic`, reusing ones from `fleet_status`; a child keeps its first parent's), else it's inferred from wording, project folder or title (`inferTopic` in `packages/protocol`). Lineage crosses clouds freely. Within a cloud, the tasks G.A.R.T.H. started sit nearest the hub and each task one step beyond its deepest parent (`apps/web/src/graph/clusters.ts`). Click a cloud to open it and name its points, a point to inspect its task (with what it came from and led to); Esc or a click on empty space closes it.
- **Generative UI**: what's better seen than heard, G.A.R.T.H. puts on screen with `show_ui`: panels left of the graph, built from a fixed catalog of blocks the UI draws in its own style (stats, tables, bar/line charts, steps, progress, code, callouts, live task cards, and buttons that send a reply back to it), updated in place by id and taken down with `close_ui`. An `html` block covers what the catalog can't (diagrams, interactive explainers): it runs in a sandboxed iframe with a CSP that blocks all network access. The catalog is `UiBlock` in `packages/protocol`; the renderer is `apps/web/src/components/Surfaces.tsx`. Up to four panels per channel, kept with the channel; the operator can fold or close them.
- **Voice**: replies stream token by token to the UI and are spoken sentence by sentence by [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M), an open-weight neural TTS model running locally on the HQ machine (`apps/hq/src/voice.ts`, `POST /api/tts`). The browser fetches each sentence while the previous one plays and schedules them gaplessly. The model (~330 MB) downloads once on first start. Falls back to the browser's built-in voice if unavailable or with `GARTH_TTS=browser`. Toggle with the speaker button; Esc stops speech.
- **Listening**: the mic button left of the command line records the operator, and [NVIDIA Parakeet TDT 0.6B](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2), an open-weight speech recognition model, transcribes it locally on the HQ machine through sherpa-onnx (`apps/hq/src/stt.ts`, `POST /api/stt`, ~200 ms for a sentence on Apple Silicon). Recording ends after a pause, or press the button again; Esc cancels; starting to talk silences G.A.R.T.H. The model (~660 MB) downloads once into `data/models` on first start. Browsers only allow the mic on localhost or HTTPS, so another device needs HQ over HTTPS (e.g. `tailscale serve`).
- **Self-modification**: G.A.R.T.H. may edit Headquarters, Outposts, the UI, and itself. `pnpm dev` runs HQ under `scripts/supervise.mjs`, which:
  - restarts on changes to `apps/hq`, `apps/outpost`, `packages/protocol`, but waits while G.A.R.T.H. is mid-turn or agents are running on this machine;
  - typechecks first; on failure the old code keeps running and G.A.R.T.H. is sent the errors;
  - if new code from G.A.R.T.H. crashes on boot, stashes just the files it changed (`git stash list`, look for `hq-autorevert`) and restarts on the previous code.
  - `apps/web` changes hot-reload without a restart.
- Voice settings: `GARTH_VOICE` (default `am_michael`; most natural overall: `af_heart`, `af_bella`), `GARTH_VOICE_SPEED` (default `1.05`). You can also just ask G.A.R.T.H. ("switch to a British voice", "talk a little faster"); it changes live via its `set_voice` tool and the choice is saved in `data/hq.json`, overriding `.env`.
- Speech recognition: `GARTH_STT=off` disables it; `GARTH_STT_MODEL=v3` uses the multilingual model (25 European languages) instead of English-only `v2`; `GARTH_STT_THREADS` (default `4`).
- Claude Code settings: `GARTH_ALLOWED_TOOLS` (default `mcp__hq Bash Read Edit Write Glob Grep WebSearch WebFetch`), `GARTH_PERMISSION_MODE` (default `acceptEdits`), `GARTH_CC_MODEL`, `GARTH_CLAUDE_BIN`.
- Cursor settings: `GARTH_CURSOR_MODEL` (default `default`, Cursor's Auto; e.g. `composer-2.5`, `claude-opus-5-5`; an unavailable id fails the turn with the list of available ones).
- Antigravity settings: `GARTH_ANTIGRAVITY_MODEL` (default: the agent's, Gemini 3.8 Flash; e.g. `gemini-4-argon-medium`; an unavailable id fails the turn with the list of available ones), `GARTH_ANTIGRAVITY_HOME`, `GARTH_ANTIGRAVITY_BIN`.
- Codex settings: `GARTH_CODEX_MODEL` (default: your Codex config's), `GARTH_CODEX_EFFORT` (default `medium`, quick enough for voice), `GARTH_CODEX_SANDBOX` (`read-only`, `workspace-write` (default) or `danger-full-access`), `GARTH_CODEX_BIN`, `GARTH_CODEX_ARGS`.

## Harness notes

- **claude**: runs `claude -p … --output-format stream-json`. Default permission mode is `acceptEdits`; set `CLAUDE_ARGS="--permission-mode bypassPermissions"` on a trusted box for fully autonomous runs. Follow-ups resume the session.
- **codex**: `codex exec --json …` (event mapping is best-effort; verify against your Codex version).
- **shell**: the instruction is the command.
- **cloud lane**: data model and adapter hooks exist; concrete cloud adapters are milestone M3.

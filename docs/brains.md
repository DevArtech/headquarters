# G.A.R.T.H.'s brains: one channel, one context, whichever brain

The operator's wish (2026-12-02): "I would ideally want all brains to get equivalent context and capabilities. So if I
transferred to codex, it has the same BCL history and CC. If not all can support it, CC and Codex at minimum."

Built behind the **`bclShare`** setting (Settings → Brains → "Share a channel's context across brains"; on unless set
false; `POST /api/settings {"bclShare": false}` turns it off). Off, everything is as it was before: a switch gets the last
20 messages (600 characters each), and only Claude Code has a bcl key and `bcl_recall`.

## What each brain gets (bclShare on)

| | Context pack on a switch | `bcl_recall` | Own requests elided and folded by bcl | HQ tools |
|---|---|---|---|---|
| Claude Code | yes (12K budget) | yes (unchanged) | yes (unchanged) | full list, native deferred loading |
| Codex | yes (12K) | **yes, new**: MCP over HTTP, the channel's key as bearer | **yes, new**, on threads on HQ's provider (below); old threads: no | same bridge, tool search (core + `find_tools`/`use_tool`) |
| Claude API | yes (8K: it pays per token, uncached) | **yes, new**: a tool HQ runs against bcl's MCP endpoint | **yes, new**: the channel's key on its requests | `TOOLS` directly, same runner |
| Cursor | yes (12K) | no (not tried) | no: not routed through bcl | same bridge, tool search |
| Antigravity | yes (12K) | no (not tried) | no: not routed through bcl | same bridge, tool search |
| Local | yes (6K) | no (an existing test keeps it out, a past decision) | no: not routed through bcl | Claude Code harness, same bridge, tool search |

The same for every brain, by construction, since it all happens in HQ before or around the brain: the timestamp on every
turn (`nowStamp`), `[event]`, `[scheduled]` and `[briefing]` turns, operator-turn-only gating and the refusals for tasks
and event turns (`turnCause`, per channel, in `garth-tools.ts`), the bridge key for personal-data tools, the system prompt
(`PERSONA`; the Local brain's variant; Cursor and Antigravity take it in their first message). The bridge returns text only
to every brain, so images are the same everywhere. Steering: Claude Code (instant) and Codex (`turn/steer`); the others
queue the message as the next turn. New with bclShare: Codex's shell gets `HQ_CHANNEL` as Claude Code's does.

## The context pack (`apps/hq/src/brain-pack.ts`)

Built when a switch takes effect (`Garth.setBrain`), given ahead of the new brain's first message as a `[context]` block:

1. **bcl's fold summaries for the channel**, from `data/bcl/folds.db` opened read-only (`node:sqlite`; never created,
   never written), but only in the background (see "Latency" below), never on the swap. The store keys every fold by channel (`session`), whatever brain's conversation it came from, so this
   is one channel view of both brains' folds. Index folds are skipped (their folds are there themselves). At most 35% of
   the budget, newest first; ids of those left out are listed so `bcl_recall` can open them.
2. **The channel's transcript**, word for word: the operator's and G.A.R.T.H.'s messages (HQ's own system lines left out),
   newest first in the rest of the budget, one message at most 8,000 characters, with local times.
3. Budget: `GARTH_BRAIN_PACK_TOKENS` (default 12K, hard cap 200K, about 3.5 characters a token), less per brain as in
   the table; the text is capped at the budget whatever happens. Small on purpose (see "Latency"): the rest of the
   channel stays one `bcl_recall`, `search_channels` or `read_channel` away.

A brain **coming back** to a session of its own (Claude Code's `sessionId`, a Codex thread, …) gets only what happened
since it left (`channel.brainLeft`, stamped when the switch was asked for). The operator's messages sent after a switch is
asked for are left out: they reach the new brain as turns. So Claude Code → Codex → Claude Code is one continuous history:
Claude Code resumes its session plus the gap, and every fold either brain made stays readable by both with the
channel's key.

The pack is text in the first message, not an injected pseudo-history. For a **new** Claude Code session it sits in the
first user message, which bcl never folds (that message keys the conversation), so it stays at its size for that
session's life. For Codex it lands after Codex's own `<environment_context>` user turn, so bcl can fold it later.

## Latency: the swap is no slower than before

The operator's hard requirement (2026-12-02 10:45): sharing adds no time to a swap.

- **Ready ahead of time.** `FoldCache` (`brain-pack.ts`) reads bcl's store in the background, on a timer after each
  turn (folds happen during turns), only when the store changed, and keeps each channel's fold summaries in memory and in
  `data/brain-pack/<channel>.json` (mode 0600) so a restart keeps them. The swap reads only that cache and builds the text
  in memory. No database read, no summary and no model call happen on the swap path.
- **Budget.** Fetching and building the pack get `PACK_BUDGET_MS` (50 ms). Over it, or not ready yet (a channel's first
  swap after its fold cache was never filled), the swap goes exactly as before, with the 20-message recap, and the pack
  comes with the channel's next turn ("was not ready when it moved to you"), never waited for.
- **No extra round trip.** The pack is a prefix of the operator's first message to the new brain, in the same request.
- **Configuration only.** Codex's key and `bcl_recall` are process arguments, environment and thread config. The only
  wait is the existing one: bcl's health, at most about 2 s, when a brain process starts through bcl, unchanged.
- **Small first request.** 12K tokens by default (today's recap is about 3K), so the first token isn't noticeably later.
- **Guard.** `test/brain-share.test.ts` "latency guard": stand-ins for both binaries, a 2,000-message channel, 30 large
  folds and a store reader that blocks 100 ms. It fails if the swap reads the store, starts any process beyond the new
  brain (a model call or a summariser), or adds 50 ms or more to the swap (p50 of 5 each way). It was checked to fail when
  the swap reads the store.

### Measured (2026-12-02, real `claude` and `codex`, throwaway channel)

A throwaway Garth (temp data dir, temp repo root, a private bcl on port 18790 with elision on), the real binaries on
HQ's own sign-ins, a channel with 2,000 synthetic messages, each swap followed at once by "Reply with just: ok". Time from
`setBrain` to the new brain's first reply, and to its process start. 5 runs each way. "Before" is today's swap: the
`bclShare: false` path, which is the pre-change code (same recap, same Codex arguments, no key, no recall; only
`HQ_CHANNEL` is added to Codex's environment).

| p50 | Claude Code → Codex, reply | Codex → Claude Code, reply | process start after the command |
|---|---|---|---|
| before | 2,357 ms (2,307 to 3,311) | 1,003 ms (952 to 1,103) | 5 ms / 13 ms |
| after (bclShare on, pack of up to 12K tokens) | 2,105 ms (1,656 to 4,014) | 1,003 ms (904 to 1,155) | 4 ms / 5 ms |

Equal within the models' own noise (one reply varies by 1 to 2 s run to run). Every "after" swap carried the pack (no
"not ready" fallback was logged). The HQ side alone, with stand-ins (the guard test): swap to process start p50 13 ms
without and 13 to 14 ms with bclShare.

## Codex: HQ's own provider (`HQ_CODEX_PROVIDER = "hq_bcl"`, `bcl.ts`, `garth-codex.ts`)

Facts proven against codex-cli 0.166.0 on 2026-12-02 (stand-in servers on loopback, a throwaway bcl on another port with
its own secret and store, and real runs on the ChatGPT sign-in):

- **Proven limit:** the built-in provider pointed at a custom base URL speaks only the Responses **WebSocket** (two
  attempts, then an error; no HTTPS fallback), and bcl tunnels WebSocket frames untouched. So the old route
  (`openai_base_url` → bcl) is measured only, never elided or folded.
- A **custom provider** with `supports_websockets=false` and `requires_openai_auth=true` speaks HTTPS POST `/responses`:
  the whole input every time, `store: false`, **no `previous_response_id`**. Codex still sends its own sign-in (ChatGPT
  token and account id), and the same tools as the built-in. `env_http_headers` adds `x-bcl-key` from the environment,
  so the key is never an argument. Real runs: elision of stale output and `bcl_recall` from Codex (`codex exec`), and
  through HQ's `CodexBrain` (provider kept, key accepted on every request, stable conversation key, `bcl_recall`
  answered, pack carried forward). Codex's app-server shortens shell output to about 1 KB before the model sees it, so
  there is less to elide than in Claude Code.
- **Proven limit:** a thread is pinned to its provider's **name**. Resuming it under another fails ("This chat uses px,
  but your current provider is py"), and a per-thread `modelProvider` isn't honoured for turns: the provider is
  process-wide. HQ runs one app-server per channel, so:
  - HQ's provider is defined at every start of a process whose thread is on it: through bcl over HTTPS when bcl is
    healthy (with the key and `bcl_recall` if elision is on), else **direct** to the same upstream (WebSocket on, as
    built-in; checked live). A thread never becomes unresumable because bcl is down or bclShare was turned off.
  - `channel.codexProvider` records each thread's provider. Threads made before bclShare stay on the built-in and
    resume as before (they get `bcl_recall`, not elision).
  - **Switching a channel into Codex** with bclShare on starts a fresh thread on HQ's provider, seeded with the pack.
- Folds of Codex conversations need the openai summary family (`GARTH_BCL_SUMMARY_MODEL_CODEX`, set in .env). Folding
  of the Responses format is covered by bcl's Rust tests (`the_other_formats_fold_too`); **not yet seen live for Codex**
  (it needs a conversation past 300K tokens).
- The key is kept out of the shells Codex runs (`shell_environment_policy.exclude`): proven, without it a shell read it.
  Claude Code's process has `BCL_RECALL_TOKEN` in its environment as before this change (not checked whether its Bash
  sees it; the key opens only its own channel's folds, on loopback).

No Rust change was needed: bcl already reads session ids from the path, authorises `x-bcl-key` on any route, and its
recall is per channel.

## Gaps left, and why

| Gap | Kind | Note |
|---|---|---|
| Cursor and Antigravity: no `bcl_recall`, not routed | not tried | Cursor's SDK and the ACP agent talk to their own backends; whether their MCP clients take an HTTP server with a bearer wasn't tried. The pack works for both. |
| Local brain: no `bcl_recall`, not routed | past decision / hard but possible | `bcl-elide.test.ts` keeps `bcl_recall` from the local brain on purpose; routing needs a run-time route (bcl phase 1 notes). |
| A new Claude Code session's pack is never folded | proven bcl rule | The first user message keys the conversation. At most 12K of a 1M window by default. |
| Codex channels on old threads aren't folded | by design | They move at the next switch into Codex (switch to Claude Code and back to move one now). |
| Tool search for every brain but Claude Code | earlier decision | `GARTH_TOOL_SEARCH=off` gives everyone the full list. |
| API brain's history is in memory only | existing | It starts empty after a restart; the pack covers a switch, not a restart. |

## Undo

Settings → Brains → untick "Share a channel's context across brains" (or `bclShare: false`). New switches get the old
recap; new Codex threads go on the built-in provider; the API brain stops sending the key and offering `bcl_recall`.
Codex threads already on HQ's provider keep it, so they still resume.

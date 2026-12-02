# billion-context-lite (`bcl`): one context-folding proxy for every brain, in Rust

Draft, 2026-11-25 (rev. 2: brain-agnostic, all sessions). Status: phase 1 (pass-through) built in `tools/bcl`, behind
the `bcl` setting; phase 2 (elision, fold store, `bcl_recall`) built behind a second setting, `bclElide`, and live;
phase 3 (folding with summaries, old images elided, and a one-time retry upstream) built behind a third, `bclFold`
(off); results at the end.

## The problem

Every long-running agent session in Headquarters eventually hits its model's context limit. For G.A.R.T.H. on Claude
Code this showed on 2026-11-12: General went from 966K to 17K tokens in one compaction, about 90 s with replies
paused. Codex, Cursor and the local brain compact differently but share the costs: a stall at a random moment, a
memory cliff with no way back to the detail, and slow, heavy turns for a long time before it. Long tasks on outposts
have the same problem.

[billion-context](https://github.com/ranxianglei/billion-context) solves this with a local API proxy that folds old
history into summaries the model can reopen. We keep the idea and write our own: it sits in the request path of every
session and sees every credential, so it must be small, readable, pinned and ours. Theirs is ~2,150 TypeScript files
and self-updates from npm by default.

## Goals

- **Brain-agnostic:** one folding engine; a thin adapter per wire format. Claude, Codex, the local models and any
  future brain that speaks one of the supported formats get the same behaviour.
- **All sessions:** every G.A.R.T.H. channel and every task on every outpost goes through it by default, with a
  per-session and global off switch.
- **Fail open:** an error in `bcl` forwards the original request unchanged; `bcl` down means HQ and outposts connect
  directly, as today.

## Shape

```
any harness --base URL--> bcl (loopback, on that machine) --HTTPS--> the brain's real API
 (claude, codex,                 |  adapters: anthropic / openai-responses / openai-chat
  local, future)                 |  fold engine (format-neutral)
                                 |  fold store (SQLite) + summariser (local model on the Spark)
                                 └─ MCP: bcl_recall
```

- One static Rust binary (`tokio`, `hyper`/`axum`, `rustls`, `serde_json`, `rusqlite`), target **< 4,000 lines**,
  built from this repo for x86_64 and aarch64 (the PC, the Spark, the Mac, the uConsole).
- **Runs on every machine that runs a harness**: HQ starts one for G.A.R.T.H.'s brains; each outpost daemon starts
  one for its tasks (shipped with the outpost, updated by `update_outpost`, like everything else).
- Loopback only, no self-update, no telemetry; outbound only to the configured upstreams and the summariser.
  Credentials are forwarded untouched, never logged, never stored.

## Adapters (wire formats)

The fold engine works on a neutral model: `turns[]` of `{ role, parts[] }`, where a part is text, a tool call, a
tool result (with its call id) or an opaque block it must not touch. Each adapter maps a format to that model and back
exactly, preserving unknown fields byte-for-byte.

| Adapter | Used by | Routed via | Notes |
|---|---|---|---|
| `anthropic` (`/v1/messages`) | Claude Code (G.A.R.T.H., claude tasks); the local brain (already behind an HQ proxy that speaks this) | `ANTHROPIC_BASE_URL` (+ `ANTHROPIC_CUSTOM_HEADERS` for the session id) | thinking blocks and their signatures kept intact with their turn |
| `openai-responses` (`/v1/responses`) | Codex (G.A.R.T.H. brain, codex tasks) | the provider `base_url` in Codex's config, plus `http_headers` | when a request chains server-side state (`previous_response_id`) there is nothing to fold: pass through |
| `openai-chat` (`/v1/chat/completions`) | vLLM/llama.cpp servers, most future brains | `OPENAI_BASE_URL` or the brain's own setting | simplest format |
| none: pass-through only | anything unrecognised | any | logged once, never modified |

**Brains that can't be routed** (no configurable endpoint, e.g. Cursor's agent, which talks to Cursor's own backend,
or an ACP agent with its own transport) get the **no-proxy fallback** below, so every session still benefits.

## Session identity

Folds must stick to one conversation. HQ and the outpost set a header per session (`x-bcl-session: <channel or task
id>`) through each harness's custom-header setting. Without it, `bcl` derives a key from a hash of the system prompt
and the first user turn. One session's folds never leak into another's.

**Subtasks and sub-agents use it too.** Tasks started by other tasks, and reviewer tasks, are ordinary outpost tasks,
so they get their own `bcl` session. Sub-agents a harness spawns inside a session (for example Claude Code's own
helpers) inherit the parent's base URL and header, so their requests also pass through `bcl`; since they share the
parent's header but have their own conversation, the conversation key is **the session header plus a hash of that
conversation's system prompt and first user turn**. A helper's folds therefore never mix with its parent's, and short
helpers that never reach the soft limit simply pass through.

## What it does to a request

1. **Measure**: a fast byte-based token estimate, calibrated per session against the `usage` each API reports in its
   response stream (read as it streams; responses are relayed byte-for-byte).
2. **Elide stale tool output**: large tool results older than the last few turns are cut to their first lines plus
   `[elided · bcl_recall F12/t7]`. Usually the biggest win, and the safest.
3. **Fold** past the soft limit (default **300K tokens**, or a share of the brain's window for smaller models, e.g.
   60% of a 128K local model): the oldest unfolded run, in ~60K chunks, becomes one compact message with its fold id,
   time range, summary and how to reopen it. Originals go to the fold store.
4. **Never touch** the system prompt, tool definitions, the last N turns (default 12), or an unfinished tool call and
   result pair, so no API ever sees a malformed conversation.

## Prompt caching

Folds are **sticky**: once a range is folded, the identical replacement text is reused on every later request, so the
prefix stays byte-stable and the provider's prompt cache keeps working. A new fold is added only at the boundary, at
most once per ~60K tokens of growth.

## Summaries

- Written **in the background, ahead of need**, so a fold is instant when the limit arrives.
- By the local Inkling/Qwen on the Spark (free, private), and only by it. When it is busy or unreachable, nothing new
  is folded; when it fails, the request goes unfolded (fail open). Never a blocking wait. (Rev. 3, after phase 3's
  review: the extractive fallback first planned here was dropped.)
- Fixed format: decisions made, promises open, facts (names, numbers, ids), files and tasks touched.

## Reopening: `bcl_recall`

`bcl` serves one MCP tool, `bcl_recall(fold, query?)`: no query returns the fold's original turns (capped, paged); a
query returns only matching passages. Every harness that takes MCP servers (Claude Code, Codex, Cursor, the local
brain via Claude Code) gets it, alongside its existing tools. The fold index stays in context, so the model knows what
exists.

## No-proxy fallback (for brains that can't be routed)

HQ or the outpost rolls the session over **while idle** at ~400K: the new session starts with exact state from
`hq.json` (open tasks, decisions, schedules), the last turns verbatim, the fold index, and a handoff written by the old
session with its full context still present. Folds are reopened with `bcl_recall` (served by the same binary in
store-only mode) or `read_channel`. Less saving per turn, nothing in the request path.

## Side effect we want

Harnesses decide to compact from the usage their API reports. With requests held near the soft limit, Claude Code's
and Codex's own compaction should never trigger: no more long stalls. (Verify in phase 1; if a harness also counts
locally, raise its own auto-compact threshold above ours.)

## Measure, before and after

- Compaction stalls per week per brain (target: zero); longest reply pause.
- Median and p95 time to first token; input tokens and cache-hit share per turn.
- **Recall eval** per brain: questions about facts from 1, 3 and 7 days earlier, answered with and without `bcl`.
  Any fact today's compaction keeps but `bcl` loses is a bug.
- Proxy overhead per request (target < 5 ms p95, excluding upstream).

## Phases

1. **Pass-through** (1-2 days): the binary, all three adapters parsing and re-serialising with byte-identical output
   (property test: decode then encode equals the input), session headers, usage logging. Route G.A.R.T.H. (Claude and
   Codex brains) through it for a day: zero behaviour change, measured overhead.
2. **Elision + fold store + `bcl_recall`** (2-3 days), all brains.
3. **Folding with background summaries** (2-3 days), sticky folds, recall eval per brain.
4. **All sessions**: outposts start `bcl` and route their tasks through it; the no-proxy fallback for Cursor/ACP;
   defaults settled; a Settings switch (global and per session).

## Risks

- **Lost nuance in a fold**: recent turns verbatim, exact state elsewhere, reopenable originals, the recall eval.
- **A format change upstream breaks an adapter**: unknown fields preserved; any parse failure means pass-through for
  that request, logged; byte-identical round-trip tests on recorded traffic in CI.
- **Cache churn**: sticky folds; watched through cache-hit share.
- **A bug in the request path stops every brain at once**: fail-open, per-session and global kill switch, and
  automatic direct connection when `bcl` doesn't answer.
- **Credential exposure**: our own audited code, loopback only, no header logging, no self-update.

## Phase 1 results (2026-11-25)

Built: `tools/bcl` (Rust 1.100 pinned, about 2,700 lines of source with its unit tests, and 870 of integration tests), with HQ's `bcl` setting (off
by default), its supervisor (`apps/hq/src/bcl.ts`) and the wiring for the Claude Code, Codex and API brains (Cursor's agent
and ACP have no configurable endpoint: out of scope for phase 1). How to build,
run and read the log: [tools/bcl/README.md](../../tools/bcl/README.md). The figures below are from after the third
review round's fixes: a turn aborted while bcl's health check is pending never goes on to start a process; a request
over the inspection cap still gets its own conversation key, read from the bytes as they stream (`keyscan.rs`, with an
8 MiB bound on what it copies); strings from bodies reach the log only as sanitised ids (`^[A-Za-z0-9._:/@+-]{1,64}$`,
else `"other"`); and hyper's automatic `Date` header is off, so a client gets only the upstream's headers. The fourth
round: the API brain's SDK client goes through bcl too; the stream scanner decodes escaped member names; a body's
framing (Content-Length or chunked) is kept for any method, so a GET with a chunked body is no longer sent bodiless;
and with the setting off HQ gives the brains no bcl link at all, so they launch exactly as before (a warm-up is
synchronous again).

Request bodies are buffered by design, up to the 64 MiB inspection cap, before the upstream is contacted: later phases
rewrite the whole JSON body, and phase 1 measures its size and hashes the conversation. Responses are never buffered.

**Tests.** `cargo test` runs 48 tests, all passing (26 unit, 14 adapter round trips, 8 end to end), plus two
ignored measurements (overhead, scan speed). Clippy (`-D warnings`) is clean.
- *Round trips* run over realistic fixtures:
  - Claude Code turns with thinking signatures, redacted thinking, images, documents, server tools, cache_control and stream.
  - Codex Responses turns with reasoning items, function and custom tool calls and outputs, item_reference and previous_response_id.
  - vLLM chat with tool_calls and multimodal parts.
  - For each format, fixtures where every field an adapter reads is absent, `null`, a string, a list or the wrong type.
- *Property tests:* 2,000 generated requests per format, with fields randomly dropped, nulled or of the wrong type, plus
  arbitrary JSON. Each must round-trip exactly or be refused, never changed. Decode then encode gives byte-identical
  compact JSON: key order, unknown fields, absent-versus-null and number text are all kept. The one caveat is that
  serde_json writes an exponent as `1e+3`, on both sides, and the proxy forwards the original bytes, so this never
  reaches an API.
- *SSE framing* is tested against the spec (multi-line `data:`, comments, CR/LF/CRLF, BOM, unterminated events) with the
  stream split at every byte, once and twice.
- *The WebSocket reader* is tested on masked, fragmented and control frames and permessage-deflate (with and without
  context takeover), split at every byte, plus a prewarm and overlapping exchanges.
- *End to end*, against a fake upstream:
  - bodies byte-identical both ways
  - SSE relayed with no buffering
  - request trailers kept, buffered and streamed
  - the inspection cap, and the conversation key of a request over it (two conversations in one session stay
    apart, the hash alone without a session, the same key as when buffered)
  - exactly the upstream's response headers minus hop-by-hop ones, with no `Date` added when it sends none
  - a model value holding a secret, a non-string model and a non-JSON body: nothing from them in the log
  - only `x-bcl-session` stripped
  - credentials absent from the log
  - usage from SSE, JSON and WebSocket events
  - 404 and 502 handling
  - a WebSocket exchange logged with its usage
- *Framing:* POST, GET, PUT and DELETE bodies, chunked and with Content-Length, over the cap and under it, arrive
  byte-identical with the client's framing; a GET without a body stays bodiless.
- *HQ:* 27 tests cover the setting off (no link; warm-up synchronous and a stop right after it, as before; no health
  check), the API brain (through bcl's `/anthropic` with its session header when on and healthy; the direct client
  when off or unhealthy; never for a guest), the setting, the routing, Codex's arguments, the supervisor (restart with backoff; a spawn
  that fails with only an `error`, faked and with a real EACCES; no double start), and, for both brains, a turn
  aborted or a warm-up stopped while bcl's health check is pending (no process, the turn rejects with the abort's
  reason), with the unaborted turn as the control. The full HQ suite and
  `pnpm -r typecheck` also run.

**Overhead** (200 requests after 20 warm-ups, release build, fake upstream on loopback, the PC):

| Request | Direct p50 / p95 | Through bcl p50 / p95 | Added p50 / p95 | bcl's own time p50 / p95 |
|---|---|---|---|---|
| tiny (60 B) | 0.13 / 0.16 ms | 0.20 / 0.26 ms | 0.07 / 0.10 ms | 0.011 / 0.012 ms |
| 300 KB conversation | 0.23 / 0.29 ms | 0.60 / 0.66–0.78 ms | 0.37 / 0.38–0.49 ms | 0.29 / 0.31–0.35 ms |

That is well inside the 5 ms p95 target. Most of the 300 KB cost is buffering and parsing the request for its
conversation key.

**Live checks** (one tiny request each, through the release binary, on the existing logins; nothing secret in the log):
- **Claude Code** (`claude -p "say ok"`, haiku) replied "ok".
  - Usage: input 2, output 4, cache read 14,170, cache creation 15,778. Overhead 0.32 ms against 1,026 ms upstream.
  - The key `live-check/4ec58cc003b3` was the same across runs.
  - Anthropic gzips its SSE, so usage is read from a decompressed copy.
  - The bytes/4 estimate (21K) is low against 30K reported, about 2.8 bytes a token: calibration matters for phase 2.
- **Codex** (`codex exec "say ok"`, ChatGPT sign-in) replied "ok" through
  `-c openai_base_url="http://127.0.0.1:8790/chatgpt@…"`. Authentication is unchanged: the same tokens go to the same
  backend.
  - Codex talks Responses over a **WebSocket** with permessage-deflate (28.7 KB on the wire for 85.8 KB of messages).
  - bcl logs each exchange inside it. The prewarm (`generate: false`, 1.5 KB, ends at `response.created`) and the real
    request (84 KB, previous_response_id, usage input 16,515, cached 13,696, output 5, 0.67 ms overhead) each get a
    record, matched by response id.
  - Before bcl tunnelled upgrades, Codex retried 5 times (about 8 s) and fell back to HTTPS.

**What phase 1 found for later phases:**
- **Codex's prewarm and its real request get different conversation keys.** The prewarm has no input, so its first
  user turn is empty. Phase 2 should key on the session plus the instructions, or follow previous_response_id.
- **The local brain is not routed.** Its HQ proxy (`garth-local.ts`) already sits in front of a server whose address
  changes with each config and start, while bcl's routes are fixed when it starts. Routing it safely needs a route bcl
  can be told about at run time.
- **Outposts** are untouched (phase 4). `apps/outpost/src/harness/proc.ts` deletes `ANTHROPIC_BASE_URL` for hosted
  runs: mind it when tasks are routed.
- **Not measured yet:** a day of G.A.R.T.H. through bcl. Turn the setting on, and each brain process joins at its next
  restart. Then read `data/bcl/requests.jsonl` for overhead, key stability, and whether the harnesses' own compaction
  still triggers as before (it should: phase 1 changes nothing).

## Phase 2 results (2026-11-26)

Built: stale tool-output elision (`src/elide.rs`), the fold store (`src/store.rs`, SQLite via rusqlite, bundled) and
`bcl_recall` over MCP (`src/recall.rs`), with HQ's `bclElide` setting (off by default, under Settings → Brains, needing
`bcl`). Source is 4,081 lines without its unit tests after round 2's review fixes (3,976 after round 1), so 81 over
the 4,000 target: mostly the on-disk pruning and the recall auth. How it works, its flags and its log
fields: [tools/bcl/README.md](../../tools/bcl/README.md#elision-phase-2). Nothing has been switched on in HQ and HQ
was not restarted.

**Decisions beyond the brief, and why.**
- *Only requests that ask are elided.* bcl elides a request only if it carries `x-bcl-key`, an HMAC of its session
  under a secret HQ makes for each bcl it starts. HQ gives the key only to the Claude Code processes it also gives
  `bcl_recall`, so a brain is never shown a stub it can't open: Codex (WebSocket, and no recall tool), the API brain
  (no MCP) and any process started before the switch go unelided. The same key is bcl_recall's bearer token (below).
- *The switch reaches a running bcl.* Restarting bcl would cut G.A.R.T.H.'s streaming turns, so HQ switches it with
  `POST /__bcl/control` (authorised by the secret), and passes `--elide` at each start while the setting is on. With
  it off, bcl's arguments are exactly phase 1's; the fold store's path and the secret go in its environment.
- *The soft limit is checked against the request after its existing elisions*, not the client's size, so a
  conversation already held small doesn't add a batch every 40K tokens for nothing.
- *Calibrated estimate.* The log showed G.A.R.T.H.'s General at 7.36 MB for 930K tokens (7.9 bytes a token,
  screenshots probably) and Car at 1.35 MB for 415K (3.3). Bytes/4 is wrong both ways. bcl calibrates a
  bytes-per-token per conversation from the usage each response reports, starting at 3.0.
- *Pruning* (round 2, made hard in round 3): past the 2 GB cap on the disk, or a million rows, the oldest folds
  older than the batch being saved go whole, then the space is given back to the disk and the file is measured again;
  a batch that can't fit is refused. A request whose stubs name a pruned fold goes unelided, and the conversation's
  results are elided afresh on the next one.
- *Concurrent requests of one conversation* decide a batch under the store's lock and reuse each other's elisions, so
  no result is ever numbered twice.

**Round 2: the review's five findings, fixed (2026-11-26).**
1. *Fail open means the original.* Any error in the elision path now sends the client's bytes unchanged, including a
   fold store that fails while only the conversation's earlier stubs would apply (round 1 applied those). Errors are
   fixed codes (`store_read_failed`, `store_write_failed`, `encode_failed`, `no_session`, `panic`), never content.
2. *Folds are versions.* The store is unique on conversation + call id + content hash, so a changed tool result gets a
   new fold and never deletes or overwrites an earlier one. Earlier recall ids and stubs stay valid, and the same
   content coming back reuses its stub byte for byte. Fold numbers come from a per-session counter that never goes
   back, so a pruned number is never handed out again.
3. *Recall auth, as decided.* The scope is the HQ channel (`x-bcl-session`), by design: a fresh Claude Code process of
   a channel may recall what an earlier one of the same channel folded, and other channels never can. HQ makes a
   random secret at each launch, gives it to bcl in `BCL_SECRET` (environment only, never logged), and gives each
   brain process its channel's key, HMAC-SHA256(secret, channel). The process uses it as bcl_recall's bearer token,
   `Authorization: Bearer ${BCL_RECALL_TOKEN}` in the MCP config, which Claude Code expands from its environment (the
   live check proved it), so the token is never in an argument. bcl serves a recall only when the token is the key of
   the channel it names; anything else is a 403. **Standalone** (no `BCL_SECRET`): recall is off for every caller,
   `--elide` is refused at start, and control is closed.
4. *The cap is on the disk.* The file is made with `auto_vacuum=INCREMENTAL`. Over the byte cap (file plus WAL) or the
   row cap (`--fold-max-rows`, default 1,000,000), the oldest folds are deleted until under 90%, then
   `incremental_vacuum` and a WAL truncate give the space back (a full `VACUUM` for a file still far over, as one made
   before the pragma). A test inserts 2,000 folds of 4 KB under a 512 KB cap and checks the file after every one.
5. *Multi-block results keep their structure.* The array keeps its length, order and block types: the first text
   block takes the stub, later ones `[bcl: elided, see above]` (not empty: Anthropic refuses empty text blocks), and
   images stay in place. Golden tests cover Anthropic, Responses and Chat.

**Round 3: the review's three findings, fixed (2026-11-26).**
1. *The cap is a hard guarantee.* After pruning to 90% and vacuuming, the store measures the file itself
   (`page_count × page_size`, or the file's length if larger, plus the WAL) and goes on pruning while it is over,
   then drops the pruned-number rows of channels with no folds left. Fold numbers now come from one store-wide
   counter that never goes back (per-session counters are migrated: the counter starts above every number given), so
   nothing about numbering has to be kept per channel for ids to stay unique. If the store still can't get under the
   cap (a fold larger than the cap), the save deletes its batch again and fails (`store_write_failed`): the request
   fails open. A batch whose text alone is over the cap, or with more folds than the row cap, is refused before it is
   written, so it can't push out older folds for nothing.
2. *A save never prunes its own batch, and no stub dangles.* Pruning deletes only folds numbered below the batch (the
   store-wide number is the insertion order). Before an elided request goes, every fold number its stubs name, the
   earlier ones from memory included, is checked in the store; if any is missing (pruned by this batch or another
   conversation's), the original bytes go with `stub_unresolved` and the conversation's stubs are reloaded from the
   store, so the next request elides those results afresh.
3. *Every text block is shortened in place.* A text block with `cache_control` or other fields used to be skipped,
   leaving its full text in an elided result. Now every text block (`text`, `input_text`, `output_text`) of an elided
   result has only its `text` value replaced (the first by the stub, the rest by the marker); every other field, the
   key order, and the block count and order are kept. The content hash already ignored `cache_control`, so a marker
   moving off the block keeps the same fold and stub.

**Round 4: the review's three findings, fixed (2026-11-26).** The rule they share: when the store can't promise its
invariants, the request goes with its original bytes.
1. *Cap enforcement that fails is a failure.* The configured cap has a floor, 8 MiB (`store::MIN_CAP_BYTES`): a
   smaller one is raised to it at startup, with one line on stderr. At open (no request of the process holds a fold
   yet, so anything may be pruned) a store that can't be brought under its cap, or whose enforcement errors, isn't
   used: elision is off for the process, logged once, every request goes as it came (`store_unavailable`), and
   `/__bcl/health` says `"fold_store_ok": false`. After a batch's commit, an enforcement that errors or can't fit fails
   the batch the same way as a refusal (taken back out, compacted); the refusal path then measures the file again and,
   if it is still over or the cleanup itself failed, the store is given up as above.
2. *The counters migration can't lose the high-water mark.* The move from per-session counters (and the new `used`
   column) runs in one SQLite transaction, with the store-wide counter written before the old table is dropped. A test
   fails it at each step (after the column, the high-water mark, the pruned rows and the drop, the transaction
   dropped uncommitted as a crash would leave it): every reopen finishes the move and gives number 9, never one already
   given, and 10 after a restart.
3. *No prune under a request in flight.* Checking a request's stubs and sending it were not atomic with other
   requests' pruning: request A checked its folds, then B's batch pruned them, and A's model recalled ids that were
   gone. Every fold now has a creation time and a held time; checking a request's stubs *holds* them (one transaction:
   check, then stamp), and only folds held before a grace window (15 minutes, far longer than any request) may be
   pruned. A creation time alone wouldn't do: A's folds may be hours old and still in A's request, so the window runs
   from the last time a request was checked to carry them. When the cap can't be met without pruning inside the
   window, the new batch is refused (`store_write_failed`): its request goes as it came. A batch plainly without room
   (more than what's left once every fold that may go is gone) is refused before it is written, so a store full of
   held folds isn't written and vacuumed for every refused batch. A hold's own writes are in the WAL, which the cap
   counts, so a hold that puts the file over truncates the WAL (and prunes what may go, or gives the store up).

**Tests.** `cargo test`: 93 pass (47 unit, 14 adapter round trips, 8 phase-1 end to end, 20 elision, 4 elision end
to end), plus 5 ignored measurements. Round 4 added:
- store: folds inside the window are never pruned (the new batch is refused instead), and once past it they go,
  except one a request held again 2 minutes before; an enforcement after commit that says "can't fit" or errors fails
  the batch (gone, number not reused, store under its cap and still working); a cleanup that fails too gives the store
  up; a store whose bare schema is over a tiny cap isn't opened, and one just over is pruned at open; the counters
  migration interrupted at each of its four steps;
- elision: request A checked and in flight with folds made an hour before, then B's batch that only fits by pruning
  them: B is refused and every id A sent recalls (and with no window, the same steps leave A's ids dangling, so the
  test sees the race); two threads, two conversations, a 160 KB cap, 40 rounds each, every request's ids recalled only
  after the other thread's request ran, all folds aged half way: no id ever dangles, the cap pressed, the file under
  it; a store that can't keep its cap turns elision off (`store_unavailable` on every request, recall an error);
- config: a cap below the floor (flag or environment) is raised to 8 MiB with one note; 16 MiB is kept.

Round 3 added:
- store: 2,000 inserts across 40 sessions under a 512 KB cap, checking the measured file after every one; 300
  inserts then a fold over the cap (refused before writing, nothing older pruned) and one just under it as text but
  over it once stored (written, then taken back out; file under the cap; its number never reused; the store keeps
  working); a 45-fold batch that needs most of the cap keeps every one of its folds; a batch over the row cap refused;
  a round-2 store with per-session counters migrated (numbers and "pruned" answers kept);
- elision: an oversize fold fails open (`store_write_failed`, nothing to recall, again on the next request); two
  conversations growing under a 160 KB cap for 60 rounds, where every elided request that goes names only folds that
  recall, the rest fail open with a fixed code (`stub_unresolved` seen), and the file never passes the cap; a
  conversation whose folds another one's batch pruned fails open once, then elides afresh with ids that all resolve;
- golden tests per format (Anthropic, Responses, Chat) for mixed results whose text blocks carry `cache_control` and
  unknown keys, compared byte for byte (so key order too), with the marker moved off afterwards giving the same stub;
  the "never touched" test now expects a `cache_control` text block elided with its marker kept.

Round 2's tests (78 then), all still passing. Clippy (`--all-targets -D warnings`) and rustfmt are clean. Round 2 added:
- a store that can't be read after earlier elisions, and a batch that can't be saved (another writer holds the store)
  with earlier stubs in memory: both send the original, with their codes; no session, no folds;
- a changed result per format: a new fold, F1 still reads the old text, the old content gets its old stub back, the
  same after a restart; in the store, two versions side by side and a duplicate version refused;
- the file under the cap after every insert, the row cap, the numbering going on past pruned folds, and an old file
  without `auto_vacuum` brought under the cap at open;
- multi-block golden tests per format;
- through the proxy: the bearer form for the right channel; another channel's token, a token for another channel, an
  empty token, no channel, and a non-bearer scheme all 403; a standalone bcl refusing recall to every caller (on a
  store with folds in it), and `--elide` refused without a secret; the fail-open code for a broken store.

Round 1's tests, all still passing:
- *Golden, per format* (Anthropic, Responses, Chat): old large results elided; small, recent and odd ones untouched;
  top-level fields, turn count, keys and their order, ids, thinking blocks and signatures, images and every other
  field identical; the original back from `bcl_recall`, and not from another session.
- *Never touched:* a result with no call before it, a call id used twice, an unfinished call at the end, redacted
  thinking; `is_error` kept (a text block with `cache_control` is elided in place since round 3).
- *Sticky:* 160 growing requests per format. Every stub is byte-identical from its first appearance on, and with no
  new batch every earlier turn goes byte for byte as before. A batch happens only over the soft limit with at least
  the batch threshold waiting. After a restart (a new engine on the same store), the same request is elided
  byte-identically.
- *Concurrency:* a second request of the same conversation reuses the first's elisions and gives the same bytes.
- *Fold store:* save and recall, across a reopen, mode 0600; scope isolation.
- *Recall:* paging covers the original exactly (and at character boundaries); a query returns its passage with
  context, in order, best first under the cap; bad or missing ids are errors. MCP: initialize (version negotiation),
  notifications (202), tools/list, tools/call, unknown method, bad JSON, GET (405).
- *End to end through the proxy:*
  - Elision off (with a secret, a fold store named, and a key on the request): the body arrives byte-identical, bcl's
    headers are stripped, no `elide` in the log, no store made.
  - On: no key, a wrong key and another session's key all pass the original. Its own key gives an elided body with a
    correct `Content-Length`. The same request again gives identical bytes, and the estimate is calibrated from the
    response's usage.
  - Over HTTP MCP: recall works for the owner; another session's key reads nothing; no key or a wrong one is a 403;
    nothing from the body, not even the fold id, reaches the log.
  - Control: refused without the secret, or when bcl has none; switching on and off at run time works, and folds stay
    readable while it is off.
  - Fail open: truncated JSON, a non-object, a wrong shape, a fold store that can't be made, and a compressed body
    are all forwarded unchanged with a fixed reason.
- *HQ:* `test/bcl-elide.test.ts`, 11 tests (round 2: the bearer token in the MCP config, held in the environment and
  never in an argument; each channel its own token), with the phase-1 tests still passing (38 in all). They cover:
  - bclElide off: the launch is exactly phase 1's.
  - On and healthy: the key in the custom headers, the `bcl` HTTP MCP server with its headers, and `mcp__bcl` allowed.
  - Unhealthy, or an endpoint already chosen: none of it.
  - The local brain, guests and contact calls: none of it.
  - The session key: the same test vector in TypeScript and Rust.
  - The supervisor: phase 1's arguments while off, with the secret and store path in the environment; `--elide` when
    on; a switch told to the running bcl once; a bcl found out of step on a health check told again.
  - The setting: validated, and cleared by null.
  - `pnpm -r typecheck` is clean.

**Overhead** (release build, the PC, a 3.05 MB synthetic Claude Code request of 761 turns, 3% with a screenshot):

| | p50 | p95 |
|---|---|---|
| Phase 1 reading (decode for the key), engine only | 3.0 ms | 3.7 ms |
| Elision, first batch (146 results, SQLite writes included), engine only | 8.4 ms | 9.1 ms |
| Elision, sticky steady state, engine only | 7.4 ms | 8.4 ms |
| bcl's own time through the proxy (log `overhead_ms`), elision off | 6.2 ms | 9.6 ms |
| bcl's own time through the proxy, elision on (sticky) | 8.8 ms | 9.6 ms |

So elision adds about 3 to 5 ms to a 3 MB request, against upstream times of seconds. That misses the design's 5 ms
p95 target for bcl as a whole at this size, but phase 1 missed it too: most of it is decoding and re-encoding the
JSON, which a later phase could cut by not cloning the conversation in the adapters.

**Tokens saved** (an ignored test: a synthetic session shaped like the log, about 1,200 tokens an exchange, results
mostly small with a long tail, 3% screenshots; default settings; one request per exchange):

| Exchange | Without bcl | With elision |
|---|---|---|
| 156 (first batch) | 210K tokens | 124K |
| 300 | 393K | 223K |
| 500 | 664K | 327K |
| 700 | 958K | 467K |

- 12 batches in 760 exchanges, rebuilding 0.64M tokens of cache in all.
- 46% fewer input tokens over the session (388M down to 209M).
- Prompt-cache read share 0.995 without elision and 0.988 with it.
- Elision alone doesn't hold a session at the soft limit, as the small results, the model's own turns and the
  screenshots keep growing (that is phase 3's folding). It halves the size: at this shape, the 1M limit comes at
  about twice as many exchanges.

**Live check** (a throwaway release bcl on port 8799, elision on, tight limits: soft 100 tokens, batch 100, keep 1;
`claude -p --model haiku` with `bcl_recall` in its `--mcp-config`):
- Claude Code ran four Bash steps (three of them about 7 KB of output each).
- Its requests from the third on went to the real API elided: 74 KB to 66 KB, then 83 KB to 67 KB and 84 KB to 58 KB,
  with 1, 2 and 3 stubs. Every one was answered 200.
- The model then called `bcl_recall` with the id from the stub and a query. It reported the line it found
  ("line 1234 … in the 1232–1236 passage") and named the other two stubs' ids correctly.
- Cache-read share was 0.80 on the requests that added a stub (the cache rebuilt from it on). It was 0.98 to 0.99 on
  the sticky ones after.
- The store's three files (`folds.db`, `-wal`, `-shm`) were mode 0600.
- A synthetic conversation shaped like G.A.R.T.H.'s was replayed through the proxy against a fake upstream (the end to
  end tests and the measurements above), not against the real API: that would need credentials outside Claude Code.

**Live check, round 2** (the same throwaway setup, now with a random `BCL_SECRET`, the channel's key in
`ANTHROPIC_CUSTOM_HEADERS` and in `BCL_RECALL_TOKEN`, and the MCP config's `Authorization: Bearer ${BCL_RECALL_TOKEN}`):
- Every request was answered 200. From the third on they went elided: 91 KB to 83 KB, 100 KB to 84 KB and 101 KB to
  75 KB, adding one stub each, then 103 KB to 78 KB and 106 KB to 80 KB with all three sticky and none new.
- Three `bcl_recall` calls all succeeded, so Claude Code expanded the token from its environment. The model found
  "line 1234 … in the 1232–1236 passage" in F1/t3 and named all three ids (F1/t3, F2/t5, F3/t7).
- Cache-read share was 0.84 on the requests that added a stub, and 0.98 to 0.99 on the sticky ones.
- Neither the key nor any output was in bcl's log or stderr. `folds.db` was mode 0600, and its WAL had been
  checkpointed away when bcl stopped.

**Live check, round 3** (the same throwaway setup, on port 8798, with a round-3 release build, default
fold cap; `claude -p --model haiku`, three 400-line Bash outputs then `echo done`):
- Every request was answered 200. The third to fifth went elided, adding one stub each (109 KB to 99 KB, 120 KB to
  98 KB with one sticky, 123 KB to 92 KB with two sticky), then 136 KB to 105 KB with all three sticky and none new.
  No fail-open code.
- Three `bcl_recall` calls, none an error. The model quoted line 234 from each log and named F1/t3, F2/t5, F3/t7.
- Cache-read share 0.88 to 0.89 on the requests that added a stub, 0.98 on the first sticky one after the recalls.
- No key (no 64-hex string) and no output text in bcl's log or stderr. `folds.db` was mode 0600, its WAL gone when
  bcl stopped.

**Live check, round 4** (a throwaway round-4 release build on port 8797, a random `BCL_SECRET`, elision on with
soft 100, batch 100, keep 1, and `--fold-cap-bytes 1048576` to see the floor; `claude -p --model haiku`, three 400-line
Bash outputs, `echo done`, then a recall of each):
- stderr said once that the cap was below the floor and 8388608 was used; `/__bcl/health` showed `fold_store_ok: true`.
- Every request was answered 200. The third to fifth went elided, adding one stub each (113 KB to 100 KB, 127 KB to
  101 KB with one sticky, 127 KB to 89 KB with two), then 129 KB to 91 KB and 131 KB to 93 KB with all three sticky and
  none new. No fail-open code.
- Three `bcl_recall` calls, none an error: the model gave line 234 of each log exactly and named F1/t3, F2/t5, F3/t7.
- Cache-read share 0.86 to 0.87 on the first two requests that added a stub, 0.98 to 0.99 after.
- No key (no 64-hex string) and no output text in bcl's log or stderr; `folds.db` mode 0600.

**Before switching it on:**
1. Run `tools/bcl/build.sh` in the checkout HQ runs from: a phase-1 binary refuses `--elide`.
2. Restart HQ (bcl's arguments and secret come from its start).
3. Turn on `bclElide`.
4. G.A.R.T.H.'s Claude Code process is elided from its next start. The one running now, near 860K, is not.

Then read `data/bcl/requests.jsonl`: `elide.new` and `sticky`, `bytes_after` against `bytes_before`, the calibrated
`bytes_per_token`, `cache_read_share` before and after a batch, and the `usage` falling well below the 1M limit. The
`results`/`eligible` counts show how much of a real session is old tool output.

**For phase 3:** most of what is left after elision is small results, the model's own text and thinking, and
screenshots. Folding old exchanges into summaries is what will hold a session near the soft limit. Images in old tool
results are worth eliding too (they are most of General's bytes, but few of its tokens).

## Phase 3 results (2026-11-27)

Built: the one-time upstream retry (`src/proxy.rs`), folding with sticky folds and index folds, old tool-result images
elided, and model summaries handed over by HQ (`src/fold.rs`), with HQ's `bclFold` setting (off by default, under
Settings → Brains, needing `bclElide`). How it works, its flags and log fields:
[tools/bcl/README.md](../../tools/bcl/README.md#folding-phase-3). Nothing was switched on in HQ, HQ was not restarted,
and `dist/bcl` was not rebuilt (it isn't committed; `build.sh` runs in the checkout HQ runs from).

### A. The upstream retry

The brief's figures (about 10 of ~700 requests a day: `BadRecordMac` on 2 to 8 MB bodies, 100 to 600 ms in) are a
pooled TLS connection gone bad under a request. I couldn't read `data/bcl/requests.jsonl` from this task's worktree
(permission), so they are the brief's, not re-counted.
- **The rule (round 2):** one retry, only when the failure came before *any* byte of a response, headers included,
  was received; never after headers, never twice. hyper's client also fails after part of a status line or of the
  headers (an incomplete message), so where it failed proves nothing. Each upstream connection now counts the
  response bytes it reads (after TLS), the count rides in the connection's metadata (`capture_connection`), and each
  request notes it when hyper first polls its body, before any of it is on the wire. A request whose connection read
  a byte since is never sent again; an unknown connection isn't either (a failed connect is: nothing was sent).
- With nothing read, the connection's failures are retried (couldn't connect, a TLS error or alert, a reset, an
  abort, a broken pipe, an early end, a close), with the same bytes and framing, on a new connection from a second
  client that keeps no idle connections. Never for an answer bcl couldn't parse, a time-out, a body error, or a body
  that streamed through over the inspection cap (its bytes have gone). WebSocket handshakes the same.
- Logged as `"retried": "<why>"` with `retry_after_ms`.
- Tests (`tests/retry_e2e.rs`, 9), against a fake upstream on raw TCP:
  - The first connection killed (and, separately, reset with SO_LINGER 0) after reading part of a 3 MB request: one
    retry on a second connection, the body arrives whole and identical, the client gets 200, and the log has the
    retry and the usage.
  - The same for a 100-byte request.
  - Every connection killed: two tries, then 502.
  - Headers and part of the body sent, then a close: no retry, and the client gets the cut-off body.
  - A body over the inspection cap: no retry.
  - Nothing listening: `retried: connect`, then 502.
  - The boundary (round 2): the whole request read, then a close with zero bytes of an answer: retried. One byte
    (`H`), part of a status line, part of a 200's headers, a 400's headers without their end: never retried (502, one
    connection, nothing served).
  - On a pooled connection that served a whole answer first: a silent close of the next request is retried, a partial
    status line on it is not (the earlier answer's bytes don't count, its own do).
  - The classifier itself: the same error is retryable with nothing read and never with something read.

A real TLS `BadRecordMac` isn't reproduced in the tests (that would need a TLS server and certificates in them). It
reaches bcl as an `io::Error` wrapping rustls' alert under hyper's connection error, which is retried as `tls_error`,
or as `io_error` if the wrapping differs. Either way it is retried.

### B. Folding

**The summariser, as decided.** The rules were no heavy use of the subscription and no data leaving the operator's
machines, with a local model preferred.
- **The local model on the DGX Spark, and nothing else** (round 2: the extractive summaries of the first build are
  gone, from the request path and the code). HQ hands bcl its own loopback proxy to the local brain's server
  (`LocalServer.summariserTarget()`), with the proxy's key, never the server's. bcl refuses any summariser URL that
  isn't `http://` on loopback. Summaries are written in the background, ahead of need, one at a time.
- **No summariser, no new folds.** HQ never starts the Spark for summaries. With no local model up, nothing new is
  folded (`held: no_summariser`); folds already made still apply.
- **A summariser that fails fails open.** An error, a refusal, too short an answer, or none within 180 s: the request
  that needed it goes as the client sent it (`fold.error: summary_failed`), and so does every one needing it until it
  is asked for again, 5 minutes later.
- **Cost.** Zero paid tokens; Spark GPU time only while the Spark is already up.
- **No paid fallback.** A summary is never sent to Claude or any hosted model.
- *Not yet measured:* the quality of the Spark's summaries. The handover, the background writer and their use in
  folds are tested end to end with a fake model. The Spark wasn't called from this task or round 2's.

**Decisions beyond the design, and why.**
- *The first user turn is never folded.* Claude Code puts its reminders and the operator's task there, and it keys the
  conversation.
- *All folds sit in one user message after it, one text block each.* Appending a fold leaves every earlier block
  byte-identical. The next turn is always the model's, so the API sees a valid conversation: Anthropic merges the two
  user turns, and no tool call is split from its result (the boundary rule).
- *The folds have a budget of their own.* The first long replay showed fold texts piling up (70 folds of summaries)
  until no boundary could bring the request back under the limit. Now, past an eighth of the soft limit,
  the oldest folds merge into an index fold listing each one's id, turns and gist. That happens only alongside a new
  fold, so it shares that fold's cache rebuild, and every id ever sent still recalls.
- *The chunks whose summaries are written fold at once*; at the first one not written, folding stops there and the
  rest of what is due is asked for at once (round 2: before, one chunk a request, so a request far over the limit
  took a request per chunk to catch up).
- *A folded request the API refuses (400) gets its 400* (round 2: the first build sent the client's bytes again after
  the 400's headers, which breaks the retry rule). That conversation isn't folded for 30 minutes, so the next request
  goes as the client sent it. The operator would see one failed turn: the live check is there to find such a refusal
  first.
- *Images*: Anthropic base64 images in old tool results only, which is where the screenshots are. Images the operator
  sent in messages are kept, unless their turn is folded; then they are in the fold's exact original.
- *The fold store keeps the turns exactly as sent* (round 2): each turn's bytes sliced from the client's body, in a
  JSON array, nothing re-encoded or cut. bcl_recall reads them through a lossless text view (every field, strings as
  plain text, images as markers), or gives them byte for byte with `exact: true`.
- *Recall search ranks lines, with rarer words counting more.* The recall eval lost 2 of 100 facts at first. In a long
  noisy transcript, common words ("bed", and "22" inside "220") matched nearly every line, the passage windows joined
  into one block that filled the 20,000-character cap, and the line asked for was cut off. The fix scores each line by
  its query words weighted by rarity (and the whole phrase most of all), then shows the best lines with context. It
  helps phase 2's recalls too. A unit test covers the case.
- *Phase 2 is unchanged when folding is off.* With folding on, phase 2 runs on what is left after the folds, encoded
  once with everything else. The health check now says `"phase": 3` (one phase-2 test updated for that).

**Size.** Source is about 6,320 lines without its unit tests (4,081 after phase 2): `fold.rs` is 1,252 and the proxy
1,333, which includes the retry with its connection byte count, control and the summary writer. Round 2 took out the
extractive summariser and the 400 resend and added the byte count, the exact originals and their view. That is well
over the design's 4,000 target. The biggest cut available is the decode/encode duplication across the adapters and
folding (a later clean-up).

**Round 2: the review's findings, fixed (2026-11-27).** An independent review rejected the first build. Each finding,
what changed, and its test:
1. *A folded POST was sent again after its 400's headers, and the retry treated an incomplete response as retryable
   even after part of its headers.* The 400 resend is gone: the 400 goes to the client, the conversation is held
   unfolded for 30 minutes (`fold_rejected: true`). The retry now needs proof that not one response byte came
   (the connection byte count above). Tests: `retried_only_before_any_byte_of_an_answer` and
   `on_a_reused_connection_only_this_requests_answer_counts` (both sides of the boundary, fresh and pooled
   connections), `the_classifier_needs_nothing_read`, and in `fold_e2e.rs`
   `a_refused_folded_request_gets_its_400_and_is_never_sent_again` (one upstream request, the client gets the 400, the
   next request goes byte-identical and `held: rejected`).
2. *An extractive fold when the summariser failed.* Removed, from the request path and the code: only a model's
   summary makes a fold; a failure (an error, or no answer within the wait) sends the client's original bytes
   (`summary_failed`); no summariser means nothing new is folded. Tests: `a_failed_summary_sends_the_original`
   (after folds were made with good summaries, the failing ones send the original three times running, nothing
   folded, never "extractive"), `a_summary_that_never_comes_is_a_failure`, `without_a_summariser_nothing_is_folded`.
3. *The store kept a lossy transcript (redacted thinking's and reasoning items' payloads dropped, other opaque blocks
   cut at 2,000 characters).* The original is now each turn's bytes exactly as the client sent them. Test:
   `a_fold_keeps_the_exact_bytes_and_recall_gives_them_back`: a turn with redacted thinking (3 KB), thinking and its
   signature, a server tool call, a 5,000-character opaque block and a number written `1.50`, then a user turn with an
   image, in a body whose bytes have escapes serde wouldn't write (`é`, `\/`). Recall with `exact` paged and
   joined gives a JSON array whose every element is a slice of the client's bytes, in order, with each of those in it,
   equal as values to the client's turns. The view has every field whole and no image bytes, and a query finds a line.
   `the_other_formats_fold_too` checks the same for Responses (reasoning items) and Chat.
4. *A store failure in the image stage could send a request the fold stage had already rewritten.* Any error in any
   stage now sends the original. Test: `an_image_store_failure_after_folding_sends_the_original` (folds and sticky
   image stubs, then the stubs' rows deleted under bcl: the fold stage rewrote the request, the image stage's hold
   fails, and the result is the fail-open with that stage's code). `a_store_that_fails_sends_the_original` covers the
   fold stage.
5. *The results were measured on a synthetic replay only.* See "Recorded traffic" below: what was and wasn't
   measured.
6. *Only this task's files are staged.* The unrelated `.pyc` the first build carried isn't in the change.

**Round 3: the second review's findings (2026-11-27).**
1. *The planner stopped at the first pending summary, so a later planned summary that had already failed went
   unseen and the request could still go with earlier folds.* Now every summary planned for the request is checked
   before any fold is applied: one failed anywhere in the plan (or a store or fold step failing, as before) sends the
   client's original body unchanged. Test: `a_later_failed_summary_sends_the_original` (folds made first; then a
   request plans several new folds, the first summary is still being written and the last has failed: the original
   goes, nothing applied, earlier folds included; the same once the first is written). It fails on round 2's code.
2. *Exact recall rebuilt the turns with bare commas, losing the client's whitespace between turns.* The parser now
   records each turn's byte offsets in the body, and a fold's original is the one span from its first turn's first
   byte to its last turn's last byte, inside `[` `]`. Test: `exact_recall_keeps_the_whitespace_between_turns` (a body
   with spaces before commas, tabs and blank lines between turns: `exact` equals `[` + the client's span + `]`, byte
   for byte, and still parses to the turns). It fails on round 2's code.
3. *No recorded-shape results.* The replay is extended (below), but again not run on the real log: see "Recorded
   traffic".

**Tests.** `cargo test`: 130 pass, with 9 ignored measurements. Clippy (`--all-targets -D warnings`) and rustfmt are
clean. Every test that needs folds now has a summariser: `tests/common` has a stand-in for the local model
(`fake_summary`, deterministic, from the chunk's brief: the operator's lines and the model's first line under the four
headings), which writes what was asked for before the next request.
- `tests/fold.rs` (17 tests; the two round 3 and five round 2 tests above, and):
  - Under the soft limit, nothing changes.
  - A 300-exchange session is held under the soft limit plus two chunks. Every request stays valid for the API (each
    result follows its call, each call is answered). The first user turn and the turns after the folds are the
    client's, byte for byte.
  - With no new fold, every fold goes byte for byte as before. With one, the earlier folds are kept; with a merge, the
    index names every merged fold, and every fold ever sent still recalls.
  - Recall of a fold gives its view (calls, results, thinking and signatures), a query finds the operator's words,
    and another session reads nothing; index folds are followed down to the turns.
  - Responses and Chat fold validly too.
  - A changed history keeps the folds before the change, and the old fold stays readable.
  - A restart gives the same folds from the store.
  - Old images: none below the batch; three at the batch, the bytes cut by more than two thirds, the stub in the
    image's place, recall giving the image back byte-identical, sticky on the next request, and the last exchanges'
    images never touched.
  - A model summary is used once written (the job carries the turns without thinking).
  - Phases 2 and 3 together for 150 requests, every id in every request recalling.
- `tests/fold_e2e.rs` (4 tests):
  - Folding off is phase 2 exactly.
  - On through the proxy: folds and old images read back over MCP (the image as MCP image content), and nothing
    from the body (not even a fold id) in the log.
  - A refused folded request: its 400 to the client, never sent again, the next request held `rejected`.
  - HQ hands over a summariser at run time:
    - A non-loopback URL is refused (400), and control without the secret is refused (403).
    - The model's summary, with its `<think>` stripped, is in the fold.
    - The proxy key is sent as `Bearer`.
    - Neither the key nor the address is in the log.
    - `null` takes the summariser away.
- `tests/fold_measure.rs`: the recall eval at a size CI runs (240 exchanges, nothing lost), the shape replay run on a
  made-up log (that the tool works, not a measurement), plus the ignored measurements below.
- `tests/retry_e2e.rs` (9 tests), above.
- Unit tests: the cache-insensitive hash, image measuring, the date, loopback-only summarisers, and the noisy-text
  search.
- *HQ:* `test/bcl-fold.test.ts`, 5 tests, plus the 38 phase 1 and 2 tests (43 pass):
  - Folding off starts bcl exactly as phase 2 does and never hands over a summariser.
  - `--fold` is passed at start; a switch is told at once, and a bcl that missed it is told again.
  - The local model's proxy is handed over when it comes up, not told twice, and taken away with folding off; its
    key and address never appear in HQ's log.
  - The real arguments, and the setting (validated, cleared by null).
  - `pnpm -r typecheck` is clean.

**Recorded traffic: what was and wasn't measured (rounds 2 and 3).** Nothing below is measured on recorded traffic.
- *No recorded bodies exist.* bcl never logs a body, by design, and phase 2 used none: its measurements are the
  synthetic replay (a session *shaped* like the log: sizes and bytes-per-token read from it), not a replay of real
  requests. Any replay of the log is of bodies *synthesised* to the recorded shapes.
- *The log wasn't read in round 3 either.* `data/bcl/requests.jsonl` is in the main checkout; from this task's
  worktree every read of it (a file read, a copy, and the replay run itself) needed an approval the task couldn't get.
  So there are still no recorded-shape results here. The operator reports about 732 eligible requests in it, three
  conversations over the 50-request threshold.
- *The replay, extended in round 3 and ready to run where the log can be read* (from `tools/bcl`):
  `BCL_REPLAY_LOG=/home/devartech/headquarters/data/bcl/requests.jsonl cargo test --release --test fold_measure --
  --ignored recorded_shapes --nocapture`. It reads the log only (no writes; its fold stores are in the temp folder).
  For each Anthropic conversation with 50 requests or more (status 200, with usage), a synthetic conversation grows,
  request by request, to each logged request's shape:
  - its turn count and body size;
  - its tool results: as many as phase 2 counted (`elide.results`), the share over 2 KB as phase 2 counted it
    (`elide.eligible` of the results before the last 12 exchanges), the rest under 2 KB; the bytes the exchanges' own
    text doesn't take go to the large ones;
  - its screenshots, *estimated*: what the logged bytes have over the conversation's text bytes per token (its tenth
    percentile of bytes per real token, held between 2.5 and 4.5) is counted as 132 KB, 1,600-token screenshots. The
    log has no image count, so this is the weakest part of the shape.

  It goes through phase 2 alone and phases 2+3 (the stand-in summariser, written before the next request), and prints
  per conversation: requests and restarts; the synthesised shape (results, large ones, screenshots and their share of
  the largest request); the largest request and the input tokens (real from the log, phase 2, phases 2+3, the real
  ones scaled by the bytes bcl would send); the cache-read share (real from the log; modelled for phase 2 and phases
  2+3 as the prefix identical to the last request's, with the caveat below); batches (cache rebuilds), folds made,
  merged and images elided; fail-opens; and recall checks: a fact planted in a tool output every 20 exchanges, looked
  for at the end of each stretch (before a restart, and at the end) in the request, then with `bcl_recall` and a query
  from the ids the request names, and every fold id named recalled with `exact` (a JSON array of turns). Real in it:
  the number and order of requests, turns, sizes, result counts and usage. Not real: the content, the screenshot
  count, and the summaries. `the_shape_replay_runs_on_a_log` runs it in CI on a made-up log (folds made, no fact
  lost, every exact recall good); that is a check of the tool, not a measurement.

**Measured on the synthetic replay** (round 2's build, rerun; phase 2's synthetic session shaped like G.A.R.T.H.'s
logged traffic: about 1,200 tokens an exchange, 3% screenshots, the operator speaking every 25 exchanges; one request
per exchange; default settings; the API's usage fed back for calibration; summaries from the stand-in model, written
before the next request, which is the best case for timing; `cargo test --release --test fold_measure -- --ignored
--nocapture`). Synthetic content throughout: not recorded traffic.

| Exchange | No bcl | Phase 2 | Phases 2+3 |
|---|---|---|---|
| 300 | 393K tokens | 223K | 219K |
| 500 | 664K | 327K | 208K |
| 700 | 958K | 467K | 220K |
| 1,000 | 1.38M | 656K | 230K |
| 1,500 | 2.09M | 965K | 196K |

| Over 1,500 requests | No bcl | Phase 2 | Phases 2+3 |
|---|---|---|---|
| Largest request | 2.09M tokens | 965K | 304K |
| Input tokens sent | 1,557M | 753M | 308M (80% less than no bcl, 59% less than phase 2) |
| Cache-read share | 0.998 | 0.994 | 0.981 |
| Batches (cache rebuilds) | 0 | 27, rebuilding 1.28M | 33, rebuilding 2.36M |
| Mean request body | 6.07 MB | 4.46 MB | 0.77 MB |

- **Held near the soft limit:** from about exchange 400 on, between about 180K and 305K tokens, however long the
  session.
  Claude Code's own compaction (near 1M) should then never trigger, to be confirmed live.
- **Request bodies are an eighth of their size.** That should also make the large-body TLS failures above rarer.
- **The cache caveat** is phase 2's: the share uses the same prefix model, and Anthropic reads a cache only at its
  breakpoints (with a 20-block lookback). A batch rebuilds from its earliest change, so the real share after a batch
  may be lower than modelled.

**Overhead** (round 2's build, engine only, release build, the PC, a synthetic 3.11 MB request of 855 turns going out
as 0.90 MB, its summaries asked for on a first sight and written before the second): 19.0 ms for the request that
saves its folds (now the client's exact turn bytes) and images to SQLite; 12.8 ms p50 and 13.5 ms p95 sticky, against
phase 2's 7.4 / 8.4 ms and the first build's 10.7 / 11.5 ms. Round 2 added the slicing of the client's raw turns
(only when a new fold is made) and the summary bookkeeping; the sticky path's extra 2 ms over the first build wasn't
profiled. Against upstream times of seconds, on a body that then uploads in a third of the time.

**Recall eval** (`recall_eval`, ignored, release). 150 facts planted over 1,500 exchanges, one every 10, a third of
each kind:
- the operator's words ("the locker code for job 17 is LK-4821-QX");
- the model's decisions ("the bed temperature for job 22 stays at 246 C");
- a line deep inside a tool output ("serial number of unit 5: SN…").

The session (synthetic) is replayed one request per exchange with the default settings and the stand-in model. Then
each fact is looked for in the final request (round 2: 198,341 tokens, naming 90 recall ids once index folds are
opened): first in the request itself, then in a fold's summary, then with `bcl_recall` and a query naming it, trying
the request's ids in order as a model without other clues would:

| Fact's age | In the request | In a fold's summary | Found with bcl_recall | Lost |
|---|---|---|---|---|
| Newest third | 24 | 1 | 25 | 0 |
| Middle third | 0 | 0 | 50 | 0 |
| Oldest third | 0 | 0 | 50 | 0 |

- Nothing lost, now from the exact originals.
- The "summary" column says little: the summaries are the stand-in's, and in a session this long most folds sit
  inside index folds, whose lines carry only the first 220 characters of each summary. (The first build's figures, 38
  of 100 older facts in view, were for its extractive summaries, now removed.) How many facts the Spark's summaries
  keep in view is not measured.
- Finding the 125 facts not in view took 867 recall calls, about 7 each, by trying ids in order. A model reads the
  fold index (turn ranges and gists) first, so it should need fewer.
- *What this eval is not:* a model answering questions with and without bcl, as the design's eval asks, or a check
  against what Claude Code's own compaction keeps. It is the mechanical half of that eval: is each fact still
  reachable from the request. The model-in-the-loop half is the live check below.

**Live check: not run.** `tools/bcl/live-check-fold.sh` runs one:
- a throwaway release bcl on 8796 with a random secret, folding on and tight limits (soft 10K, chunk 2K, keep 1), and
  a summariser handed over from `BCL_LIVE_SUMMARISER` (HQ's loopback proxy to the local model, so the Spark must be
  up; the script refuses to run without one, as nothing would fold);
- `claude -p --model haiku` reads six 400-line logs one by one, then is asked for a tracking number from the second,
  which by then is folded away.

Running it needs the operator's approval (it uses a few small haiku requests on the Claude Code login, and the Spark),
so it waits for that. It is also the first time Anthropic's API sees a folded request; a refusal now reaches the
client as a 400 (once per 30 minutes per conversation), so the check should come before `bclFold` is switched on for
G.A.R.T.H.

**Before switching it on:**
1. Run `tools/bcl/build.sh` in the checkout HQ runs from (a phase-2 binary refuses `--fold`).
2. Restart HQ (it should restart anyway, for the binary).
3. With the Spark up, run `BCL_LIVE_SUMMARISER='{"url": …, "model": …, "key": …}' bash tools/bcl/live-check-fold.sh`.
   Expect the answer ZQ-55817-K on line 234 of log2.txt, `fold.new` in `target/live/requests.jsonl`, and no
   `fold_rejected` and no `fold.error`.
4. Run the recorded-shapes replay on `data/bcl/requests.jsonl` (above), the measurement rounds 2 and 3 couldn't make,
   and add its per-conversation results here.
5. Turn on `bclFold` (needs `bcl` and `bclElide`). It is off by default and stays off until then.
6. It applies at once to the Claude Code processes elision already covers, and only while the Spark is up. General,
   near 1M, would ask for every chunk it needs at once on its first request over the limit, then fold them in one
   batch once the Spark has written them all (one at a time; at a minute or so each, several minutes), its requests
   going unfolded meanwhile.
7. Know the trade the fail-open rule makes: if the Spark's summaries fail while folds are holding a conversation
   small, that conversation's requests go at the client's full size (which may be past Claude Code's view of it)
   until a summary comes, retried every 5 minutes. Watch `fold.error: summary_failed`.

Then read `data/bcl/requests.jsonl`:
- `fold.est_before` and `fold.est_after`, `folds`, `new`, `merged`, `held`, `error`, and the `usage` staying near 300K;
- `cache_read_share` on the requests after a batch;
- `retried` (connection retries) and `fold_rejected`;
- `by_model` (every new fold).

**For phase 4:**
- Outposts and their tasks (the same engine).
- Codex's WebSocket exchanges are still never rewritten, and the API brain has no recall.
- The local brain itself isn't routed.
- Summaries from the Spark only while it is up, so folding only then. If the operator wants folding always, starting
  a small summary model there is a separate decision.
- The source is over its size target. Folding and the adapters each decode and encode the conversation; doing that
  once would cut lines and milliseconds.


## Update 2026-11-29: summaries are always Claude Haiku

The local-model-on-the-Spark summariser above (and the Claude-plan fallback once planned) is replaced: HQ runs its own
loopback summary service (`apps/hq/src/bcl-summary.ts`) that answers bcl's chat-completions request with one Claude
Haiku call (`claude -p`, safe mode, no tools, no bcl in its environment), whether or not the local model is up. bcl is
unchanged (Rust and its summary prompt untouched). Details: tools/bcl/README.md, "The summariser". Check:
`node scripts/bcl-summary-check.mjs`. Not measured yet: Haiku's summary quality and cost over a long session.

Amendment (15:09): each brain family writes its own summaries: Haiku for the anthropic route (done and checked against the real `claude` CLI), a Codex model for openai/chatgpt (backend built and tested against a fake `codex`, model id unverified, off until `GARTH_BCL_SUMMARY_MODEL_CODEX` is set). bcl now takes a target per route family and a summary job carries its family (Rust: `fold::Targets`, `fold::family`). Cursor and Antigravity brains do not go through bcl, so nothing of theirs is folded or summarised.

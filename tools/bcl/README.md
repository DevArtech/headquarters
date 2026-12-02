# bcl: billion-context-lite

A loopback proxy between Headquarters' brains and their APIs. The design is in
[docs/research/billion-context-lite.md](../../docs/research/billion-context-lite.md).

**Phase 1 is a pure pass-through.** Every request and response goes on byte for byte: bodies, trailers, status codes,
headers (minus hop-by-hop ones and `x-bcl-session`), and streaming SSE, flushed chunk by chunk as it arrives. bcl adds
no headers of its own to a response: hyper's automatic `Date` is turned off, so a client sees exactly the upstream's
header set minus hop-by-hop ones (hyper still writes the connection's own framing: `content-length` as the upstream
sent it, or `transfer-encoding: chunked`).
WebSocket upgrades (Codex's Responses transport) are tunnelled. bcl only reads copies of what passes, to write one log
line per model request.

**Phase 2 adds stale tool-output elision, behind `--elide` (off by default).** With it off, everything above holds
byte for byte. With it on, a request that asks for it (`x-bcl-key`, below) and is over the soft limit has the content
of its large, old tool results replaced by a short stub; the originals go to a fold store, and the model reads them
back with the `bcl_recall` MCP tool that bcl serves.

**Phase 3 adds folding, behind `--fold` (off by default), for the same requests elision is on for.** Over the fold
soft limit, the oldest exchanges are folded, about 60K tokens at a time, into short summaries in one message after the
first user turn; their turns go to the fold store and `bcl_recall` gives them back. Images in old tool results become
one-line stubs that `bcl_recall` turns back into the image. Each fold is sticky (never rewritten once sent), so the
prompt cache keeps working. [Below](#folding-phase-3).

**Upstream retry.** A request whose connection to the API breaks before any answer comes (a stale pooled TLS
connection's `BadRecordMac`, a reset, a close) is sent once more on a new connection, with the same bytes.
[Below](#the-one-retry).

**What is buffered.** Request bodies, on purpose and by design: later phases must read and rewrite the whole JSON
body, and phase 1 needs its size and hash now, so a request is read in full before the upstream is contacted. A body
is buffered up to `--max-inspect-bytes` (64 MiB by default). Above that, or when its `Content-Length` says it will be,
it is streamed through untouched and not inspected: the log line says `"inspected": false` and counts the bytes as
they pass. Its conversation key is still worked out from the bytes as they go by (below). Responses are never
buffered.

## Build

```sh
tools/bcl/build.sh          # release build for this machine -> tools/bcl/dist/bcl (what HQ runs)
cd tools/bcl && cargo test  # adapters' round trips, property tests, end-to-end tests with a fake upstream
cargo clippy --all-targets -- -D warnings
# phase 3 on recorded shapes: bodies synthesised to each logged request's turns, sizes, result counts and estimated
# screenshot share (the log holds no content), through phase 2 and phases 2+3
BCL_REPLAY_LOG=/path/to/data/bcl/requests.jsonl cargo test --release --test fold_measure -- --ignored recorded_shapes --nocapture
```

Rust is installed per user with rustup (`~/.cargo`). `rust-toolchain.toml` pins the toolchain and `Cargo.lock` pins
the dependencies (`--locked`). TLS is rustls with ring and built-in webpki roots: no OpenSSL. The binary links only
glibc dynamically ("static-ish"). Run `build.sh` in the checkout HQ runs from: `dist/` isn't committed.
`TARGET=aarch64-unknown-linux-gnu ./build.sh` is the way to cross-build later (phase 4; it needs that target's linker).

## Run

```sh
tools/bcl/dist/bcl [--listen 127.0.0.1:8790] [--route NAME=URL]... [--log PATH] [--watch-parent] [--elide --fold-db PATH]
```

| Flag | Env | Default |
|---|---|---|
| `--listen` | `BCL_LISTEN` | `127.0.0.1:8790`. Loopback only: anything else is refused. |
| `--route NAME=URL` (repeatable) | `BCL_ROUTES=a=url,b=url` | `anthropic=https://api.anthropic.com`, `openai=https://api.openai.com/v1`, `chatgpt=https://chatgpt.com/backend-api/codex`. A route of the same name replaces the default. |
| `--log PATH` | `BCL_LOG` | stdout (`-`). HQ uses `data/bcl/requests.jsonl`. |
| `--watch-parent` | `BCL_WATCH_PARENT=1` | off. Exit when the parent process goes, so a bcl never outlives HQ holding the port. |
| `--max-inspect-bytes N` | `BCL_MAX_INSPECT_BYTES` | 67108864 (64 MiB). The largest request body bcl buffers and reads; larger ones stream through uninspected. |
| `--elide` | `BCL_ELIDE=1` | off. Elide stale tool output (below). Needs a fold store. |
| `--fold-db PATH` | `BCL_FOLD_DB` | none. The fold store (SQLite). Made, mode 0600, only when something is first elided. HQ: `data/bcl/folds.db`. |
| `--fold-cap-bytes N` | `BCL_FOLD_CAP_BYTES` | 2147483648 (2 GiB): the store's size on disk (file and WAL); past it the oldest folds not held go first. At least 8388608 (8 MiB): a smaller value is raised to it, with one line on stderr at startup. |
| `--fold-max-rows N` | `BCL_FOLD_MAX_ROWS` | 1000000 folds at most; past it the oldest go first. |
| `--soft-limit-tokens N` | `BCL_SOFT_LIMIT_TOKENS` | 200000. Elide only in a request estimated above this. |
| `--elide-min-bytes N` | `BCL_ELIDE_MIN_BYTES` | 2048 (at least 1024). Only tool results with more text than this. |
| `--keep-turns N` | `BCL_KEEP_TURNS` | 12. The last N exchanges are never touched. |
| `--batch-tokens N` | `BCL_BATCH_TOKENS` | 40000. New elisions only once this much old output is waiting. |
| `--fold` | `BCL_FOLD=1` | off. Phase 3: fold old exchanges and elide old tool-result images, in requests elision is on for. Needs a fold store and `BCL_SECRET`, as `--elide` does. |
| `--fold-soft-limit-tokens N` | `BCL_FOLD_SOFT_LIMIT_TOKENS` | 300000 (at least 10000). Fold in a request estimated above this. |
| `--fold-chunk-tokens N` | `BCL_FOLD_CHUNK_TOKENS` | 60000 (1000 to half the soft limit). About this much per fold; folding goes down to the soft limit less one chunk. |
| `--image-batch N` | `BCL_IMAGE_BATCH` | 8. New image stubs once this many old images wait, or with any other batch. |
| (env only) | `BCL_SECRET` | none. HQ's secret (32+ characters, random per launch): elision and recall need a session's key made from it, and it opens `/__bcl/control`. Never a flag, as arguments are visible to other processes. Without it (standalone), `--elide` is refused and recall is off. |

`GET /__bcl/health` answers `{"ok":true,"name":"bcl","version":…,"phase":3,"elide":false,"fold":false,"summariser":false,"fold_store_ok":true,"routes":[…]}`.

## Routing

The first path segment picks the route and the rest is appended to the route's URL:

```
/anthropic/v1/messages?beta=true  ->  https://api.anthropic.com/v1/messages?beta=true
/chatgpt/responses                ->  https://chatgpt.com/backend-api/codex/responses
/local/v1/chat/completions        ->  (a --route local=http://127.0.0.1:PORT)/v1/chat/completions
```

Point a harness at it with its base-URL setting: `ANTHROPIC_BASE_URL=http://127.0.0.1:8790/anthropic` for Claude
Code, `-c openai_base_url="http://127.0.0.1:8790/chatgpt"` for Codex signed in with ChatGPT (`/openai` with an API
key).

**Sessions.** `x-bcl-session: <id>` (for Claude Code, through `ANTHROPIC_CUSTOM_HEADERS`) names the session. A
harness that can't add headers, like Codex's built-in provider, can name it in the path instead: `/chatgpt@<id>/...`.
bcl removes both before forwarding: they are for bcl, not the API. It removes no other header: other `x-bcl-*`
headers go on like any other. The conversation key is
`<session>/<hash>`, the hash being sha256 of the system prompt and first user turn, with `cache_control` markers and
Claude Code's per-request billing line taken out. So sub-agents that share their parent's header still get keys of
their own, and without a session the key is the hash alone.

A request over the inspection cap gets its key the same way, without being buffered (`src/keyscan.rs`): as the body
streams through, a small resumable JSON scanner copies out only the top-level `system` / `instructions` value and the
`messages` / `input` items up to the first user turn, wherever they are in the body (Claude Code puts `system` after
`messages`), and stops reading once it has them. Member names are decoded per JSON's rules before they are
compared (`\uXXXX` escapes, surrogate pairs and all), so `"m\u0065ssages"` is `messages`, as it is to a JSON parser. The copies are hashed by the same code, so a conversation gets the
same key buffered or streamed. **The bound:** at most 8 MiB of copied values per request (and, for a zstd body, which
can't be decoded as it streams, its first 8 MiB, decoded at the end). A system prompt and first user turn bigger than
that leave a key made of what was complete, still stable across the conversation, and the line says
`"conv_partial": true`. The scanner reads about 0.9 GB/s (`cargo test --release --lib -- --ignored --nocapture
scan_speed`), so even a body it reads to the end costs well under a second per 100 MB.

**Credentials.** `authorization`, `x-api-key` and `cookie` headers go on untouched. They are never logged or stored,
and no header value is logged at all.

**Trailers.** Request trailers (HTTP/1.1 chunked bodies) are kept in their place, whether the body was buffered or
streamed. `Trailer` is forwarded, since hyper sends only the trailer fields it names, and so is `TE: trailers`, though
`TE` is otherwise hop-by-hop. The client's framing is kept too, for any method and whether the body was buffered or not:
a body sent with `Content-Length` goes on with it, and a chunked one stays chunked (bcl says the client's
`Transfer-Encoding` again upstream; without it hyper would send a GET's body of unknown length as no body at all). The harnesses don't send request trailers today, but nothing stops them.

**Absent is not null.** The adapters write a field back only where the typed value differs from what was decoded.
A field that was absent stays absent, `null` stays `null`, and a value of an unexpected type is never replaced by a
default. The round-trip fixtures and property tests check this for every field each adapter reads.

**Fail open.** If reading a request fails (not JSON, an unknown shape, a compression bcl can't read, even a panic),
the request is forwarded as it came and the log line gets a `parse_error`. An upstream that can't be reached (after
the one retry, below) gets a 502 with a JSON error. If bcl is down, HQ starts brains direct (see the setting below).

## The one retry

A day of real traffic had about 10 of ~700 requests fail with `502 upstream: client error (SendRequest): connection
error: received fatal alert: BadRecordMac`, mostly 2 to 8 MB bodies, 100 to 600 ms in: a pooled TLS connection that
had gone bad. Now:
- **The rule:** retried once only when the failure came before *any* byte of a response, headers included, was
  received. hyper's client also fails when part of a status line or of the headers came and then the connection
  closed, so bcl doesn't rely on where hyper failed: every upstream connection counts the response bytes it reads
  (after TLS, so HTTP bytes only), the count rides in the connection's metadata, and each request notes the count at
  the moment it starts on its connection (when hyper first asks its body for data, before any of it is on the wire).
  A failed request whose connection's count has moved since is never sent again, whatever the error; one whose
  connection can't be told is not either (a connection that couldn't be made is always safe: nothing was sent).
- **When, then:** nothing of an answer came, and the failure is the connection's: one that couldn't be made, a TLS
  error or alert (BadRecordMac on a stale pooled connection is one: the bad record never yields a byte), a reset, an
  abort, a broken pipe, an unexpected end, or a close.
- **Not:** after one byte of an answer (a cut-off status line or header block is the client's 502, not a retry), an
  answer bcl couldn't parse, a time-out, anything of bcl's own making (a body error, a bad request), and a body that
  streamed through over the inspection cap (its bytes have gone, so there is nothing to send again).
- **How:** once, never twice, with the same bytes (trailers and framing too), on a new connection from a second
  client that keeps no idle ones. The same for a WebSocket handshake. A second failure is the usual 502.
- **Logged:** `"retried": "<why>"` (`connect`, `tls_error`, `connection_reset`, `connection_aborted`, `broken_pipe`,
  `unexpected_eof`, `closed_before_answer`, `connection_closed`, `io_error`) and `retry_after_ms`, the time to the
  first failure. Timings after it (`upstream_headers_ms`...) are from the first try's start.
- Once any of a response has come, nothing is ever sent again, with no exception: a body cut off mid-stream reaches
  the client cut off, and a folded request the API refuses gets its 400 ([below](#folding-phase-3)).
- **Tests** (`tests/retry_e2e.rs`): a close after the whole request with zero bytes of an answer is retried; one byte
  (`H`), part of a status line, part of the headers, and a 400's headers cut off are each never retried (502, one
  connection); on a pooled connection that had served a whole answer before, a silent close of the next request is
  retried and a partial status line on it is not (its earlier bytes don't count, its own do); the classifier alone
  refuses any error once a byte was read.

## Elision (phase 2)

**Who asks.** Only requests with `x-bcl-key` set to their session's key are elided:
`hex(HMAC-SHA256(secret, "bcl-session:" + session))`, the session being `x-bcl-session` as bcl cleans it (the HQ
channel). HQ gives the key only to the Claude Code processes it also gives `bcl_recall`, so no brain is shown a stub it
can't open. Codex, the API brain and anything else send no key, and bcl only measures them. bcl removes `x-bcl-key`
(and `x-bcl-session`) before forwarding.

**Standalone (no `BCL_SECRET`).** bcl is a pass-through only: `--elide` is refused at start (a stub could never be
opened), `/__bcl/mcp` answers 403 to every caller, loopback or not, and `/__bcl/control` is closed. There is no
token printed or accepted in its place.

**What is elided.** In an Anthropic `/v1/messages`, OpenAI Responses or Chat Completions request (plain JSON; a
compressed body is left alone), estimated above the soft limit after the elisions it already has: the content of each
tool result
- with more than `--elide-min-bytes` of text (a string, or the text blocks of a list),
- older than the last `--keep-turns` exchanges (an exchange is a run of user-side turns, user messages and tool
  results, counted from the end),
- whose call id appears exactly once as a call before it and once as a result (anything odd or unfinished is left).

The content becomes its first 6 lines (at most 400 characters), then
`[bcl: elided N bytes · recall id F<n>/t<m> with the bcl_recall tool]` and one sentence on how to call it. `F<n>` is
the fold number, from one store-wide counter (a fold is still read only by its own session); `t<m>` is the turn's
index. In a list, the array keeps its length, order and block types: the first text block's `text` becomes the stub
and each later text block's becomes `[bcl: elided, see above]` (not empty, as Anthropic refuses empty text blocks).
Only the `text` value changes: a text block's other fields (`cache_control`, citations, unknown keys) stay, in their
order; images and documents stay as they are, where they are. Never touched: the system prompt, tool definitions, thinking blocks and their signatures, tool calls and
their ids, `cache_control` markers, any field other than the result's content. A Responses request that chains
`previous_response_id` holds only new items: nothing to elide. Codex's WebSocket exchanges are never rewritten (bcl
tunnels their frames untouched).

**Sticky, for the prompt cache.** An elided result (conversation key + call id + sha256 of its content, `cache_control`
stripped) gets the identical stub on every later request, from memory or, after a restart, from the fold store, so the
earlier turns go byte for byte as before. A result whose content changes under the same call id is a new version
with a fold (and number) of its own: the earlier version's row, stub and recall id stay as they were, and if the
earlier content comes back it gets its earlier stub, byte for byte. New elisions come in **batches**: only when the request is over the soft
limit *and* the old, not yet elided output is at least `--batch-tokens`; each batch rebuilds the cache only from its
first newly elided result on. Two requests of one conversation at once can't number the same results twice: a batch
is decided under the store's lock and reuses whatever another request saved meanwhile.

**The estimate.** Tokens are estimated as bytes over a per-conversation bytes-per-token, which starts at 3.0 and is
calibrated after each response from the usage the API reports (all input, cached or not). G.A.R.T.H.'s real traffic
runs from 3 to 8 bytes a token (images in base64 are large and cheap), so calibration matters. Tokens saved are
estimated at 3 bytes a token of removed text.

**The fold store.** SQLite (bundled), one row per elided version, unique on conversation key + call id + content hash:
session, fold number, conversation key, call id, hash, turn, stub, original text, size, creation time, and held
time (`used`, below). Fold numbers come from
one store-wide counter (`meta.next_no`) that never goes back, so a number is never reused, even once its fold is
pruned, and numbers follow the order folds were saved in. A small `pruned` table keeps, per session, the highest
number pruned, so a recall of it says "pruned" rather than "no fold" (another session's number is still "no fold"). A
store from before (per-session counters, or no `used` column) is moved over at open in one SQLite transaction: the
counter (the high-water mark) is set above every number given *before* the old counters are dropped, and an
interruption anywhere leaves the old store as it was, to be moved again on the next open, so no number is ever given
twice. The file
and its WAL files are mode 0600; originals are never logged.

**The cap is a hard limit on the disk.** After each save, if the file and its WAL are over `--fold-cap-bytes` (or the
table over `--fold-max-rows`), the oldest folds *older than the batch just saved* and *not held* (below) are deleted,
rows and originals,
until the data is under 90% of the cap. The free pages then go back to the disk: the file is made with
`auto_vacuum=INCREMENTAL`, so `incremental_vacuum` shrinks it, and the WAL is truncated (a full `VACUUM` when still
over). Then the file is measured again (its pages, or its length if larger, plus the WAL); while still over, older
folds keep going, and once none is left the `pruned` rows of sessions with no folds go too. If even then it doesn't
fit, the batch is deleted again and the save fails, so the request goes as the client sent it; a batch plainly too
large (its text alone over the cap, more folds than the row cap, or more than the room left once every fold that may go
is gone) is refused before anything is written. A batch is never pruned to make room for itself. If the enforcement
after the commit errors, the batch is failed the same way (taken back out, the file compacted and measured again).

**A store that can't keep its cap isn't used.** At open, no request of this process holds a fold yet, so the open
prunes without the grace window; if even then the store can't be brought under its cap, or later a failed batch can't
be cleaned up (or the file is still over after it), elision is off for the rest of the process: one line on stderr,
every request goes as it came (`store_unavailable`), recall says the store can't be read, and `/__bcl/health` shows
`"fold_store_ok": false`. A restart (with a larger cap, or a repaired file) tries again.

**No dangling ids.** A pruned fold's stub can still be in a conversation bcl holds in memory. So before an elided
request goes, every fold number in its stubs (earlier ones and the new batch's) is checked against the store and
*held* there, in one transaction: its held time is set to now (rewritten only once a third of the window has passed).
Only folds held before the grace window (15 minutes, far longer than any request) may be pruned, so a request checked
here never goes upstream with a fold another request's batch prunes under it while it is in flight; when the cap
can't be met without pruning inside the window, the *new* batch is refused instead (`store_write_failed`) and its
request goes as it came. If a fold isn't there, the original request goes (`stub_unresolved`) and the conversation's stubs are reloaded from the store,
so the next request elides those results afresh under new numbers (one cache rebuild). A store too small for a
conversation's old output therefore means fail-open requests, never a recall id that reads nothing.

**Fail open.** Any error in elision sends the client's original bytes, never a partly elided request: not even the
conversation's earlier stubs are applied. The log's `elide.error` is a fixed code: `store_read_failed` (the store
couldn't be opened or read, its earlier stubs included), `store_write_failed` (a new batch couldn't be saved, or
couldn't fit under the cap), `stub_unresolved` (a stub would name a fold no longer in the store), `store_unavailable` (the store can't keep its
cap: elision off for the process), `encode_failed`, `no_session`, `panic`; or, for a body that wasn't read, one of bcl's fixed sentences.

## Folding (phase 3)

**Who.** The requests elision is on for (`x-bcl-key`, elision on), with `--fold` or `{"fold": true}` from HQ as well.
Nothing else changes in what a brain is given: the same key and the same `bcl_recall`. Off, a request is exactly
phase 2's. Source: `src/fold.rs`.

**Order, per request.** Folds first (on the client's turns), then phase 2's elision of what is left, then old images;
the result is encoded once. The request goes rewritten only if every fold, stub and image id it names is in the store
and held there. **Any error in any stage sends the client's original bytes**, even after an earlier stage has changed
the conversation: a store that fails (read, write, hold, or one given up), a summariser that failed, a shape bcl can't
fold, an error in phase 2. Never a partly rewritten request.

**What is folded.** A request estimated over `--fold-soft-limit-tokens` is cut, from the oldest turn not yet folded,
into chunks of about `--fold-chunk-tokens`, until its estimate is under the soft limit less one chunk (so a new fold
comes at most once per chunk of growth). Never folded: the system prompt, tool definitions, the first user turn
(Claude Code's reminders and the task are in it), and the last `--keep-turns` exchanges. A chunk ends only where the
next turn is the model's, after one of the user's side, with no tool call before it whose result comes after it, so
the API never sees a call without its result (or a result without its call).

**What the request gets.** One user message, right after the first user turn, holding one text block per fold, in
order:

```
[bcl fold F12: turns 1-143 of this conversation (about 61K tokens), folded by bcl on 2026-11-27 18:02 UTC; summary by the local model]
<the summary>
[To read the original turns, call bcl_recall with id "F12" (add a query to get only the passages that match).]
```

The turn after it is the model's (Anthropic merges the two user turns). Thinking blocks of folded turns go with them:
the API needs only the last assistant turn's, and the last exchanges are never folded. `cache_control` markers are
neither added nor moved.

**The original is kept exactly.** A fold's original in the store is its turns exactly as the client sent them: the
one span of the request body from the first byte of its first turn to the last byte of its last, sliced by the byte
offsets the parser found (not re-encoded, so the client's escapes, number text, and the commas and whitespace between
turns all stay), inside `[` and `]` so it reads as a JSON array. Thinking and its signature, redacted thinking, Responses' reasoning items, server tool blocks and any
other block, of any size, and images all stay as sent. The summary may leave things out; the original never does.

**Sticky.** A fold is the range of turns it covers and a hash of their content (`cache_control` left out), kept in the
store under the call id `bcl-fold:<first>-<end>`. Every later request applies, in order from the first user turn, the
folds whose turns are still there unchanged, with the identical text: the request's prefix is byte-stable and the
prompt cache keeps hitting; a fold is never rewritten. A history that changed under a fold (a rewound conversation,
another process of the channel) keeps the folds before the change and folds afresh after it; older versions stay
readable. After a restart the same folds come from the store.

**The folds' own budget.** Fold texts would grow without end in a long enough session, so when they pass an eighth of
the soft limit, the oldest ones (about half the budget) are merged into one *index fold*, which lists each one's id,
turns and gist (`- F3 (turns 1-40): ...`). Only alongside a new fold, whose cache rebuild it shares. Its recall gives
the merged folds' texts whole, and every id ever sent still recalls its own turns. Index folds merge in turn, so the
folds stay within the budget however long the session.

**Summaries.** Only by a model, and since 2026-11-29 by the cheap model of the brain family the conversation arrived in
(Haiku for the `anthropic` route, a Codex model for `openai`/`chatgpt`), through HQ's own summary service (never the
local model or the Spark; the fold marker's "summary by the local model" wording predates that and is unchanged). There
is no other kind (an extractive fallback existed in the first build of phase 3 and was removed: a fold is never made
from anything but a model's summary).
- **Where from:** only while HQ has handed bcl one: `POST /__bcl/control {"summariser": {"url", "model", "key"}}`
  with an `http://` URL on loopback only (or one such target per route family: `{"summariser": {"anthropic": {…}, "openai": {…}}}`, `chatgpt` meaning `openai`, a null one meaning none, no other family standing in for it; the single form serves every family; bcl picks by the format a conversation arrived in, so a job carries its family to the writer) (refused otherwise: the summariser sees conversation text), which HQ sets to
  its own loopback Haiku summary service, with that service's random key; `{"summariser": null}`
  takes it away. Asked for in the background, one at a time (OpenAI chat completions, temperature 0.2, thinking off
  where the template allows, 180 s limit), from one chunk below the soft limit on, for the chunks the next fold will
  take; when a fold is due, every chunk it needs that isn't asked for yet is asked for at once.
- **Checked first, all of them:** before any fold is applied, every summary planned for the request is looked at. If
  any has failed (below), wherever it is in the plan, the request goes as the client sent it.
- **Written:** otherwise, the chunks whose summaries are written fold now, in order. At the first one still being
  written, folding stops there (`held: summaries_pending`, the earlier folds still applied), for up to 180 s.
- **No summariser** (HQ's service not listening, or folding off): nothing new is folded (`held: no_summariser`); the folds already made still apply.
- **Failed** (an error, a refusal, an answer under 40 characters, or none within the wait): the request that needed it
  goes **as the client sent it**, unfolded (`fold.error: "summary_failed"`), and so does every request that needs it
  until it is asked for again, 5 minutes after the failure. Note what that means for a conversation folds were holding
  small: its unfolded request is the client's full size, so a summariser that keeps failing makes that
  conversation's requests as large as they would be without bcl, until a summary comes.
- Neither the address, the key, the text nor the answer is ever logged.

**Images.** In a tool result older than the last `--keep-turns` exchanges (Anthropic's base64 `image` blocks), each
image becomes a text block in its place, `[bcl: image elided (image/png, 412 KB) · recall id F40/t9 with the
bcl_recall tool to see it again]` (its `cache_control`, if any, kept), stored under `bcl-img:<call id>` with a hash of
the image. In batches: `--image-batch` waiting, or with any other batch (whose cache rebuild they share). Sticky like
the rest. Images in folded turns stay in the fold's exact original (recall with `exact: true` gives their bytes).

**The estimate.** Per turn: text bytes over a text bytes-per-token calibrated per conversation from the usage the API
reports (images taken out at 1,600 tokens each), plus 1,600 per image in the last exchanges and 40 per old one (a
stub). Phase 2's elisions already made are subtracted.

**A refused fold.** If the API answers a folded request with a 400, that answer goes to the client as it is: its
headers have come, so the request is never sent again (the retry rule above has no exception). The line says
`"fold_rejected": true`, and that conversation isn't folded for 30 minutes (`held: rejected`), so the client's next
request goes as it sent it. The client sees one failed turn; the live check (below) is there to find such a refusal
before folding is switched on.

**The log.** A `fold` object on each request phase 3 ran for: `folds` (in the request), `new`, `merged` (into a new
index fold), `turns_folded`, `est_before` and `est_after`, `by_model` (new folds; every one is the model's),
`queued` (summaries asked for), `images_new` and `images_sticky`, `held` (why nothing new was folded: `no_boundary`,
`summaries_pending`, `no_summariser`, `rejected`, `previous_response_id`), or `error` (the original bytes went:
`summary_failed`, `store_read_failed`, `store_write_failed`, `stub_unresolved`, `store_unavailable`, `no_session`,
`shape`). Never a fold's text or id.

## bcl_recall (MCP)

`POST /__bcl/mcp` is an MCP server on the streamable HTTP transport, answering each JSON-RPC message with plain JSON
(202 for a notification; GET is 405, as there is no event stream). One tool, `bcl_recall(id, query?, page?, exact?)`:
- no query: the original text, 20,000 characters a page (`page`, from 1), cut at a line end where one is near;
- a query: only the passages with its words (case-insensitive), each matching line with two lines either side,
  overlapping ones joined, best lines first up to 20,000 characters, shown in their order with line numbers. A line
  scores by the query's words in it, a rarer word counting for more (a word on most lines of a long log says little),
  and the whole phrase most of all (phase 3: before, windows were ranked whole, and in a long noisy transcript they
  joined into one block that filled the cap and could hide the line asked for; the recall eval found it).
- a fold (`[bcl fold F12: ...]`): by default its original turns as readable text, losing nothing but image bytes:
  `=== turn N · role ===`, then every block with every field, strings as plain text (`[thinking]` with `thinking:` and
  `signature:`, `[redacted_thinking]` with `data:`, `[tool_use]` with `id:`, `name:` and `input:`, `[tool_result]`,
  unknown blocks the same way, whole), and an image as `[image, 412 KB of base64: ...]`. Pages and queries work on
  that text. With `exact: true`, the stored original itself: `[`, then the client's bytes from the fold's first turn to
  its last, whitespace and separators between them included, then `]`, paged (the pages join to it byte for byte),
  images included. An index fold gives the texts of the folds it merged.
- an elided image: the image itself (MCP `image` content), after a line of text naming it.

**Who may recall.** The scope is the HQ channel, by design: one channel is one operator conversation, so a fresh
Claude Code process of a channel, continuing it, may recall what an earlier process of the same channel folded, and
no other channel can. The caller names its channel in `x-bcl-session` and proves it with a bearer token,
`Authorization: Bearer <key>` (or `x-bcl-key: <key>`), the key being that channel's: HMAC-SHA256 under HQ's per-launch
secret, which only HQ and bcl hold. A missing, wrong or other channel's token, or no channel named, is a 403; so is
every call to a standalone bcl. An id of another channel's fold is "No fold". The log gets one line per call
(`"kind":"mcp","recall":true,"is_error":…`), never its id, query or text.

**Control.** `POST /__bcl/control` with `x-bcl-secret: <secret>` and any of `{"elide": true|false, "fold": true|false,
"summariser": {"url": "http://127.0.0.1:…/v1/chat/completions", "model": "…", "key": "…"} | null}` switches a running
bcl (HQ uses it when a setting changes, and for the summariser as the local model comes and goes); without a secret
configured it is refused. The answer is the health JSON. The log gets a `"kind":"control"` line with what changed
(for the summariser only whether there is one).

## The log

One JSON line per model request. That means per HTTP request, or per exchange inside a WebSocket (below), plus one
line per tunnel when it closes. No line holds a body, a header value or a credential.

**Only numbers, enums and sanitised ids.** The model name is never logged (any body-derived string could carry a credential). The few strings a line takes
from a response or the transport (`content_type`, `content_encoding`, `req_content_encoding`, `upgrade`) are logged only if the whole value matches
`^[A-Za-z0-9._:/@+-]{1,64}$`; anything else is logged as `"other"`, never cut or cleaned into shape. `path` (from the
URL, not a body) follows the same rule up to 200 characters, the session is cleaned as above, and `parse_error` is a
fixed message (a JSON error gives only its kind and position, as serde's own text can quote the input). Everything
else is a number, a boolean, a timestamp, or one of bcl's own words.

```json
{"ts":"2026-11-26T05:49:14.448Z","route":"anthropic","method":"POST","path":"/v1/messages","format":"anthropic",
 "stream":true,"session":"live-check","conv":"live-check/4ec58cc003b3","turns":2,
 "req_bytes":84234,"est_tokens":21059,"status":200,"upstream_headers_ms":897.656,"content_type":"text/event-stream",
 "content_encoding":"gzip","upstream_first_byte_ms":897.748,"upstream_ms":901.234,"resp_bytes":698,
 "usage":{"input_tokens":2,"output_tokens":4,"cache_read_tokens":29892,"cache_creation_tokens":0},
 "overhead_ms":0.375,"complete":true}
```

| Field | Meaning |
|---|---|
| `path` | The path upstream, without its query. |
| `format` | `anthropic`, `openai-responses`, `openai-chat` or null (another endpoint: logged, never read). |
| `conv` | The conversation key (above). `turns` is the number of turns the adapter read. |
| `req_bytes`, `est_tokens` | Request body size, and bytes/4 as a rough token estimate (calibrated against `usage` in later phases). |
| `inspected` | `false` when the body was over `--max-inspect-bytes` and streamed through unread. `conv` is then the streamed key (above); `turns` and `stream` are null. |
| `conv_partial` | `true` when a streamed key was made from less than the system prompt and first user turn (over the 8 MiB bound). |
| `req_content_encoding` | Set when the request body is compressed (Codex sends zstd). bcl reads a decompressed copy. |
| `usage` | What the upstream reported, normalised across formats. It is read from the SSE events (framed per the spec: multi-line `data:`, comments, CR/LF/CRLF, any chunk boundary), from the JSON body, or from WebSocket events as they pass. When a response is compressed (Anthropic gzips SSE), bcl reads a decompressed copy and the client still gets the original bytes. |
| `upstream_headers_ms`, `upstream_first_byte_ms`, `upstream_ms` | From sending upstream to its headers, to its first body byte (first event, for an exchange), and to the end. |
| `overhead_ms` | bcl's own time: reading the request and building the upstream one, plus scanning the response. For an exchange, reading its request and its events. For a tunnel, all its frame reading. |
| `complete` | false if the client went before the end, the upstream body failed, or an exchange had no end event before the tunnel closed. |
| `cache_read_share` | With usage: the share of the input read from the prompt cache (Anthropic: cache reads over input + cache reads + cache writes). |
| `retried`, `retry_after_ms` | The request was sent again, once, after a connection-level failure before any byte of an answer ([above](#the-one-retry)). |
| `fold_rejected` | `true`: the API answered a folded request with a 400, which went to the client as it was; the conversation isn't folded for 30 minutes. |
| `fold` | Phase 3, on a request it ran for: [Folding](#folding-phase-3). |
| `elide` | Only on a request that asked for elision with elision on. `bytes_before` (the client's), `bytes_after` (what went upstream), `new` and `sticky` (results elided for the first time, and again as before), `est_tokens_saved`, `est_tokens` (the request after its earlier elisions), `pending_tokens` (old output not yet elided), `bytes_per_token`, `results` and `eligible` (tool results seen, and old large ones), and `held` when new ones were waited for (`under_soft_limit`, `below_batch`, `previous_response_id`). Or `{"error": …}`: a fixed reason code (see Fail open), and the original went. |

**WebSockets.** Codex sends each model request as a `response.create` message and gets the Responses events back as
messages. bcl reads the frames passively: it unmasks client frames, joins fragments, and inflates permessage-deflate
messages (RFC 7692, with or without context takeover). It never changes a byte. Each `response.create` becomes one
record (`"method":"WS","transport":"websocket"`) with its key, size, estimate, usage, timing and overhead.

A request is matched to the `response.created` that follows it. Its end event (`response.completed`, `failed`,
`incomplete`, or `error`) is then found by response id, so overlapping requests on one connection each get their own
usage. Codex's prewarm (`"generate": false`) gets only `response.created`, and its record ends there with
`"generate": false`. The tunnel's own record (`"kind":"tunnel"`) has the bytes each way, the message and exchange
counts, and how it closed.

If the frames can't be read (a message over 64 MiB with compression context carried over, an unknown extension,
corrupt data), bcl stops reading that tunnel: the tunnel's record gets a `parse_error`, and the bytes still flow
untouched.

## In Headquarters

Settings → Brains → **Through bcl (context proxy)**: the `bcl` setting, off by default. Below it, **Elide stale tool
output (bcl phase 2)**: the `bclElide` setting, off by default, needing `bcl` on.

- **On:** HQ starts `tools/bcl/dist/bcl` (or `HQ_BCL_BIN`) on `127.0.0.1:8790` (or `HQ_BCL_PORT`) as a supervised
  child, with `--watch-parent`. After an exit, or a start that fails outright (EACCES, ENOENT), it is restarted with
  a backoff of 1 s up to 60 s. Its stderr goes to HQ's log as `[bcl] …`. HQ polls `/__bcl/health` every 10 s, and checks it before any brain process (or API brain turn) starts.
- A **Claude Code** brain process starting while bcl is healthy gets `ANTHROPIC_BASE_URL=http://127.0.0.1:8790/anthropic`
  and `ANTHROPIC_CUSTOM_HEADERS=x-bcl-session: <channel id>`. A **Codex** one gets
  `-c openai_base_url="http://127.0.0.1:8790/chatgpt@<channel id>"` (or `/openai@…` with an API-key sign-in). Codex
  is left alone if its own config picks a base URL or provider. The **API** brain (HQ's own Anthropic SDK client)
  makes its turn's requests with `baseURL` `http://127.0.0.1:8790/anthropic` and an `x-bcl-session` default header.
  An `ANTHROPIC_BASE_URL` already in HQ's environment is someone's choice of endpoint: left alone, direct.
- **Not healthy or no binary:** brains start as before, direct, after the health check.
- **Off:** HQ gives the brains no bcl link at all, so they take exactly the path they took before bcl existed: no
  health check, no wait (a warm-up starts its process synchronously), the same client and environment.
- Running processes are never moved. A brain goes through bcl, or stops going through it, from its next normal
  restart. Turning the setting off doesn't stop bcl, so processes already using it keep working; bcl stops with HQ.
- Not routed in phase 1, by decision (next phases): the local brain (its proxy's upstream changes per start, so bcl
  needs runtime routes first), guests' channels and contact calls (separate, short-lived brains), and tasks on outposts
  (phase 4). Over-cap bodies are forwarded unchanged; only a streamed copy is scanned for the conversation key.
- Out of scope for phase 1: brains with no configurable model endpoint, Cursor's agent and ACP agents (Antigravity).
  They always go direct.
- The log rotates to `requests.jsonl.1` once it passes 50 MB.

**bclElide (phase 2).**
- HQ makes a random secret for each bcl it starts and gives it `BCL_SECRET`, with `BCL_FOLD_DB=data/bcl/folds.db`,
  in its environment. Its arguments are phase 1's, plus `--elide` while the setting is on.
- Switching the setting tells a running bcl at once (`/__bcl/control`); a health check that finds bcl's elision
  different from the setting (bcl restarted, say) tells it again.
- A **Claude Code** brain process starting while both settings are on and bcl is healthy gets `x-bcl-key: <its
  channel's key>` in `ANTHROPIC_CUSTOM_HEADERS`, the same key in `BCL_RECALL_TOKEN`, the `bcl` MCP server
  (`{"type":"http","url":"…/__bcl/mcp","headers":{"x-bcl-session":"<channel>","Authorization":"Bearer
  ${BCL_RECALL_TOKEN}"}}`, which Claude Code expands from its environment, so the token is never in an argument) in
  its `--mcp-config`, and `mcp__bcl` in its allowed tools. Its sub-agents share them.
- Off, or bcl unhealthy: none of that; the launch is exactly phase 1's.
- As with `bcl`, a running process is never moved: it is elided (and has `bcl_recall`) from its next start. Switching
  elision off stops new stubs at once for every process; the next request of a conversation then goes whole (one cache
  rebuild, and its full size), and its folds stay readable with `bcl_recall`.
- Not elided: Codex (WebSocket frames are never rewritten, and it has no `bcl_recall`), the API brain (no MCP), the
  local brain, guests, contact calls.
- **The binary must be phase 2's** before `bclElide` is switched on: a phase-1 bcl refuses `--elide` (and restarts with
  backoff, brains going direct). Run `tools/bcl/build.sh` in the checkout HQ runs from.

**bclFold (phase 3).** Settings → Brains → **Fold old exchanges into summaries (bcl phase 3)**: the `bclFold`
setting, off by default, needing `bclElide`.
- bcl starts with `--fold` while it is on; switching it tells a running bcl at once (`{"fold": …}`), and a health check
  that finds bcl's folding different tells it again. A brain process needs nothing new: phase 3 applies to the
  requests elision already covers, from the switch on (no restart), and bcl_recall reads folds and images.
- **The summariser.** With folding on, bcl is handed HQ's summary service (`apps/hq/src/bcl-summary.ts`) whether or not
  the local model is up: `http://127.0.0.1:<ephemeral port>/v1/chat/completions`, the model id and a random key made at
  each HQ start. HQ hands it over when the service starts listening, whenever folding is switched on, and again to a
  restarted bcl (the next health check finds `"summariser": false`). Folding off takes it away.
- **Per brain family** (table `SUMMARY_BACKENDS` in `bcl-summary.ts`, env-overridable): `anthropic` (Claude Code, the API
  brain) → `claude-haiku-5-5` (`GARTH_BCL_SUMMARY_MODEL`) via `claude -p`; `openai` (Codex) → `codex exec --sandbox
  read-only --ephemeral` with `GARTH_BCL_SUMMARY_MODEL_CODEX`, **no default until a model id is verified** (nothing new is
  folded for Codex conversations meanwhile). Cursor and Antigravity brains never go through bcl (it proxies only the
  anthropic, openai and chatgpt routes), so nothing of theirs is summarised and no backend exists for them. The service
  gives each family its own path (`/v1/chat/completions` for Claude, `/openai/v1/chat/completions`); one key.
- **The service** answers bcl's OpenAI-style request (the same `POST /v1/chat/completions`; bearer key checked, 401
  otherwise) with one Claude Haiku call per request, one at a time: `claude -p --model claude-haiku-5-5 --safe-mode
  --strict-mcp-config --disable-slash-commands --tools "" --no-session-persistence --system-prompt <bcl's prompt>`,
  the prompt on stdin, run in the temp directory with HQ's long-lived plan login (`CLAUDE_CODE_OAUTH_TOKEN`) and an
  environment without `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS` and any `BCL_*`: the call never goes through bcl
  itself (it would be folded in turn), and it loads no CLAUDE.md, memory, skills or MCP servers. 60 s limit; a prompt
  over 600K characters is a 413. Any failure (usage limit, timeout, exit, empty answer) is an HTTP 5xx with a short
  message, so bcl marks that summary failed and asks again 5 minutes later. No fallback to another model. Override the
  model with `GARTH_BCL_SUMMARY_MODEL` (`.env.example`). Neither HQ's log nor bcl's has the address or the key; HQ also
  leaves them in `data/bcl/summary-service.json` (mode 0600, removed on exit) for the check script.
- **Check it after a restart:** `node scripts/bcl-summary-check.mjs` prints bcl's `summariser` flag, a timed direct
  summary call, and the recent folds in `requests.jsonl`; no secrets.
- Off: the launch and bcl's arguments are exactly phase 2's, and no summariser is ever handed over.
- **The binary must be phase 3's** before `bclFold` is switched on (a phase-2 bcl refuses `--fold` and restarts with
  backoff, brains going direct). Run `tools/bcl/build.sh` in the checkout HQ runs from, then restart HQ.
- `live-check-fold.sh` is a live check on the Claude Code login (a few small haiku requests): a throwaway bcl with
  tight limits, six logs read, a fact from the first ones asked for once it is folded. Folds need a summariser, so it
  takes one in `BCL_LIVE_SUMMARISER` (a JSON `{"url": "http://127.0.0.1:…/v1/chat/completions", "model": "…", "key":
  "…"}`, loopback only: HQ's summary service, whose target is in `data/bcl/summary-service.json`) and refuses to run without it.

### Holds, the grace window and capped storage (phase 2 decisions)

- A request's stubs are verified and **held** in one transaction just before the request is sent. The hold only has
  to cover the moment between that check and the bytes leaving bcl (milliseconds); the grace window (15 min, holds
  refreshed when under ~10 min remain) is a wide margin for that, not a promise for the request's whole lifetime.
- The store is capped, so an old fold can be pruned for space after its request has gone. A later `bcl_recall` of it
  then answers that the original was pruned. That is the intended trade-off of a bounded store, not a dangling stub:
  every request that is SENT has all its stubs resolvable at send time, or it is sent with its original bytes.
- The grace window also applies when a store is opened, so a second process (e.g. an old bcl still draining during
  an HQ restart) can't prune folds the first one holds. A store that can't get under its cap without touching held
  folds isn't used: every request fails open until it can.
- Any error while checking the cap after a hold or a save marks the store unusable for the life of the process
  (everything fails open); a restart re-checks it.

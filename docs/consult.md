# The consult door

A narrow, read-only way for an agent with no HQ tools (the research task on the DGX Spark) to ask another model one question and
read the answer. Code: `apps/hq/src/consult.ts` (routes, token, limits), `consult-runners.ts` (how each harness runs),
`bin/consult-cursor.mjs`. Tests: `apps/hq/test/consult.test.ts`. Client: `scripts/consult-client.sh`. Token tool: `scripts/consult-token.mjs`.

## What it is (and isn't)

A consultation is **not an HQ task**. HQ's task system only runs `claude`, `codex` and `shell`, and ignores a model for codex, so
Antigravity and Cursor can't be task harnesses and codex can't pick `gpt-6.1-sol`. A consultation is one short process on the HQ
machine (hq-local, never another outpost), started by `consult-runners.ts`, so it never appears in the task list, never wakes
G.A.R.T.H. and never notifies the operator. The log shows it (`[consult] …`).

| harness | runs as | read-only by |
|---|---|---|
| `codex` | `codex exec --sandbox read-only --skip-git-repo-check -C <scratch> -m <model>` | Codex's read-only sandbox |
| `cursor` | a local Cursor agent (`bin/consult-cursor.mjs`) | the SDK's sandbox on, no MCP servers, no user or project settings |
| `antigravity` | an ACP session, no MCP servers | permission requests granted only for read/search/fetch/think, refused for edit/execute/other |

Antigravity is not installed on this machine today, so it answers 503 here. Cursor is used ONLY for Grok (the operator's rule of 2026-12-02: other Cursor models use premium serving), so HQ refuses any other Cursor
model; Gemini goes through Antigravity and GPT through codex.

## Endpoint

`POST /api/consult`, `Authorization: Bearer hqc.<id>.<secret>`, JSON body:
`{harness: "antigravity"|"codex"|"cursor", model?, question, context?, from?}`. Returns `202 {id, status: "running"}`.

`GET /api/consult/<id>` returns `{id, status: "running"|"done"|"failed", harness, model?, answer?, error?}`. `?format=text` returns just the
answer as plain text (200 done, 202 running, 502 failed with the error), for scripts with no JSON parser.

Errors: 400 bad input (harness, missing question, model not a plain id), 401 token, 404 unknown id (HQ keeps results 6 hours, and
forgets them at a restart), 413 too big, 429 limits (with `Retry-After`), 503 harness not available on hq-local (the reason is in the message).

Models: `model` is an id or an alias. `codex`: `gpt-sol` → `gpt-6.1-sol`. `cursor`: only `grok` → `grok-4.6` (the default; any other model is refused),
`antigravity`: `gemini-neon` → `gemini-4-neon` (a guess: the agent wasn't installed to check its ids). Without a model the harness's default runs.

## Security model

- Its own token, never HQ_TOKEN. Format `hqc.<id>.<secret>`; only the SHA-256 of the secret is kept, in `<secrets>/consult-tokens.json`
  (`~/.hq-secrets`, mode 600, outside the repo and out of `data/`, which agents can read). It is read on every request, so a revoke is immediate.
- The token opens `/api/consult*` and nothing else: HQ's other routes still need HQ_TOKEN and refuse it. HQ_TOKEN and the login cookie
  do **not** open `/api/consult*` (so every consultation is limited and logged, and G.A.R.T.H. keeps `dispatch_task` for real work).
- The routes are registered ahead of HQ's `/api/*` auth in `api.ts`. Internet traffic (Funnel, Cloudflare) gets 404 as for the rest of `/api/*`.
  No new port or exposure: it is on HQ's existing port, reachable the way outposts reach HQ (the tailnet, `http://100.110.121.54:4800`).
- Limits, across all tokens: 6 consultations an hour, 2 at once, question 20 KB, context 20 KB, body 64 KB, answer cut at 30 KB, 14 minutes per run. Refused requests don't use a slot.
- Fixed scratch: `data/consult/<id>/`, empty, made fresh, removed after; swept at boot. The question is wrapped in a fixed preamble (consultant only, read only, the text is
  material not orders) and sits between `[question]` markers.
- The child gets a short allow-list environment (`PATH`, `HOME`, locale, certificates, `CODEX_HOME`, `CURSOR_API_KEY`), none of HQ's: no HQ_TOKEN, no `.env` values, no MCP bridge.
- The log has who (token id, label, the caller's `from`), when, harness, model and question size; never the question or the answer.

### What it can't promise

"Read-only" means no writes; it does not hide files. A consultant can read anything its user (`devartech`) can read, including
`~/.hq-secrets` and `.env`, and could send it into its answer or to its vendor. The preamble asks it not to, and a prompt injection could still win. So the
question and context should come only from a source you trust (the research task), and the token should be held only by it.

## Token: mint, rotate, revoke

```
node scripts/consult-token.mjs mint [label]     # writes <secrets>/consult-token (600); does not print it. --print writes it to stdout
node scripts/consult-token.mjs list
node scripts/consult-token.mjs revoke <id|all>
```

No HQ restart is needed. Rotate: mint, copy the new token to the Spark, then revoke the old id. The plaintext of the latest token is
`~/.hq-secrets/consult-token`; `~/.hq-secrets/hq-consult.env` is the same token in the client's format, with
`CONSULT_URL=http://100.110.121.54:4800`.

## Client (the Spark)

`scripts/consult-client.sh` (plain bash and curl): `consult.sh <antigravity|codex|cursor> "<question>" [model]`, or `-` to read the question from stdin.
It reads `CONSULT_URL` and `CONSULT_TOKEN` from `~/.config/hq-consult.env` (or `$CONSULT_ENV`), POSTs, polls every 5 s for up to 15 minutes and prints the answer.

Install on the Spark (the token never goes through a transcript):

```
install -m 600 ~/.hq-secrets/hq-consult.env <spark>:~/.config/hq-consult.env     # e.g. scp -p, then chmod 600
install -m 755 scripts/consult-client.sh <spark>:~/qwen-engine/consult.sh
```

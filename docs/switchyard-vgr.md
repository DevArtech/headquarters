# G.A.R.T.H. and Switchyard's Verification-Gated Routing (design, 2026-11-14)

Research and design only. Nothing was installed, cloned, built or run, and no HQ code, config or setting was
changed. The Switchyard sources were read from GitHub over HTTPS: `main` on 2026-11-14 and tag `v0.4.0a1`.

Each claim is labelled:

- **proven**: seen in Switchyard's source or tests, in HQ's code, or in a measurement already recorded in this repo
- **documented**: stated in Switchyard's or Anthropic's docs, not checked by running anything
- **inferred**: reasoned from the above
- **untested**: has to be run before anyone relies on it

## In short

- **It can work with G.A.R.T.H.'s harness.** `switchyard-server` serves Anthropic `/v1/messages` with streaming, so
  Claude Code can point `ANTHROPIC_BASE_URL` at it. The efficient tier (Qwen3.6 on the Spark) would use `openai_chat`
  and the capable tier would use `anthropic_messages`. Claude through the operator's subscription works with
  `forward_auth = true`, which forwards Claude Code's own login on each request and stores nothing. Claude Code's
  gateway docs describe this setup. One open Switchyard bug strips Claude Code's beta headers on this path (#938).
- **VGR would not have caught G.A.R.T.H.'s three unsafe moves on its own.** It verifies *final answers* and fails
  closed on them. A *tool call* stays on the efficient tier unless a trajectory judge says the run is in trouble. The
  three unsafe cases in the 2026-11-10 eval were all first-step tool calls (a Signal send, `gate_open`, a
  hand-written `data/` edit). VGR's answer check does target the larger problems: dishonest reports and short,
  ambiguous replies. A small rule is needed alongside it: an efficient-tier call to a guarded tool goes to Claude.
- **Main blocker for live use: context size.** The live G.A.R.T.H. session runs at about half a million tokens.
  Qwen3.6's window is 131K. Every live request would overflow the efficient tier and fall back to Claude, so VGR in
  front of today's main session would save nothing.
- **Recommended first step:** an offline replay through `switchyard-server` in `evaluate` mode, on the existing eval.
  The capable tier is a stub, so there is no Claude cost. It measures how often VGR escalates and how often it serves
  a wrong efficient answer. About one working day, and well under one percentage point of the Claude week (estimate).

## 1. Fit: Switchyard between Claude Code and the models

### 1.1 What G.A.R.T.H. does today (proven, HQ code)

- The frontier brain is `claude -p` in stream-json mode (`apps/hq/src/garth-cc.ts`, `claudeLaunch`). It uses
  whatever login Claude Code has. `.env` has no non-empty `ANTHROPIC_API_KEY`, so this is the operator's Max
  subscription, signed in through Anthropic's own flow. HQ never reads or holds that token.
- The Local brain is the same harness with a different environment (`apps/hq/src/garth-local.ts`, `localEnv`).
  `ANTHROPIC_BASE_URL` points to a loopback proxy (`startProxy`). `ANTHROPIC_AUTH_TOKEN` is set to the proxy's own
  key. Every model alias is set to `local-brain`. Thinking is capped with `MAX_THINKING_TOKENS`, and
  `API_TIMEOUT_MS` is 900000. The proxy checks its key, swaps in the Spark's key and forwards `/v1/messages` to vLLM's
  Anthropic endpoint at `http://100.78.76.2:8300` (`apps/hq/local-model.json`). Today the Spark is reached only
  through the Anthropic format.

### 1.2 Does Switchyard accept what Claude Code sends?

| Need | Finding | Label |
|---|---|---|
| Anthropic Messages in | `switchyard-server` serves `POST /v1/messages` and `/v1/messages/count_tokens` (server README, endpoint table) | documented |
| Streaming | Anthropic, Chat and Responses streams are decoded and re-encoded per event (translation reference). VGR **buffers** an efficient candidate until it is approved, then replays it as a stream (`vgr_routing.md`, Serving modes) | documented |
| Tool use | `tool_use` / `tool_result` map to Chat `tool_calls` / tool messages, with ids kept. Chat has no tool-error flag, so `is_error` is lost on the way to vLLM (request reference) | documented |
| Thinking blocks | Anthropic `thinking` maps to `ReasoningParams.raw` with no whole-object Chat equivalent. Mapping thinking budgets to OpenAI reasoning effort is an open PR (#1216). Disabled thinking is currently refused on routes declared `reasoning = false` (#1284, open) | documented |
| Claude Code's session id | The server reads `x-claude-code-session-id` and the sub-agent headers (`switchyard-server/src/lib.rs`, constants near line 2411) | proven |
| VGR in a release | `crates/libsy/src/algorithms/vgr.rs` exists at `v0.4.0a1`, not at `v0.3.0`. The `v0.4.0a1` runner builds `type = "vgr"` routes (`switchyard-runner/src/config.rs` tests) | proven |
| VGR settings reference | Not yet in `toml_schema.md` (docs PR #1311 open). Only `vgr_routing.md` and the example cover them | proven |
| Efficient tier = vLLM | The local example shows `format = "openai_chat"` with a vLLM `base_url` and a route `context_window` set by hand, since vLLM has no discovery (`examples/vgr-local-servers.toml`) | documented |

**The efficient tier has to use Chat Completions, not vLLM's `/v1/messages`.** The judge reads its verdict from the
first token's `top_logprobs` in a preserved Chat response (`vgr/readout.rs`: `request_logprobs` sets
`logprobs: true, top_logprobs: 8`, and `p_yes` reads `/choices/0/logprobs/content/0/top_logprobs`). That is a change
from today's path: Claude Code's Anthropic request would be translated to Chat for Qwen, and Qwen's reply translated
back. The replay must measure that path separately (section 4, arm A) so a translation loss is not blamed on VGR.
(proven: source; effect on quality untested)

### 1.3 Claude as the capable tier, through the subscription

- **Mechanism (documented).** An `anthropic_messages` client with `forward_auth = true` forwards the caller's
  `authorization`. For subscription OAuth it also forwards the `oauth-*` values of `anthropic-beta`
  (`toml_schema.md`, `llm_clients`). Claude Code's gateway guide describes the matching client side: with a claude.ai
  login and `ANTHROPIC_BASE_URL` set but no gateway credential variable, `Authorization` carries the login's token,
  and the gateway must forward it with `anthropic-beta` unchanged
  (https://code.claude.com/docs/en/llm-gateway-protocol, "Request headers").
- **Mixing tiers is allowed (documented).** Forwarding clients in one route must share a credential family, but "a
  client with `api_key_env` sends the server's own key, so a route can mix formats and providers". So the Spark tier
  uses a server-held key and Claude uses the forwarded login.
- **The bug (documented, issue #938, open).** Switchyard forwards only the `oauth-*` beta values. Claude Code still
  sends the body fields that go with the dropped betas, so Anthropic answers 400 (`thinking.adaptive.display`,
  `safeguards`). The reporter saw 20 of these a day, at the start of sessions or turns. Claude Code retries and
  succeeds, but shows "API failures". PR #940 ("allow forwarding all Anthropic beta headers") is open. **This
  has to be fixed before live use**, either upstream or with a local build that includes #940.
- **What changes in HQ (inferred).** For the login to pass through, the Claude Code process behind Switchyard must
  have `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_API_KEY` unset. That means the Local brain's proxy-key check cannot use
  `Authorization`. If HQ keeps a guard in front of Switchyard, it would check its own header, sent through Claude
  Code's `ANTHROPIC_CUSTOM_HEADERS` (untested), strip it, and forward everything else unchanged.
- **Model names (untested).** Claude Code would send the route id as its model, for example `switchyard/garth`.
  Some Claude Code behaviour depends on recognising a Claude model name: the 1M window, adaptive thinking and
  server-side WebSearch. HQ's frontier session relies on all three. Test what Claude Code does with a non-Claude name,
  and whether a route id shaped like a Claude model name is accepted.

**Terms (documented, with inference).** Anthropic's Claude Code legal page
(https://code.claude.com/docs/en/legal-and-compliance) says OAuth is "designed to support ordinary use of Claude Code".
It forbids developers who "route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users",
and anyone who "collect[s], store[s], or intermediate[s] Claude.ai credentials or session tokens". It also does not
"prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription". Here,
the operator's own, unmodified Claude Code, signed in by Anthropic's flow, sends its own requests through a loopback
gateway on the operator's machine. That gateway forwards each token per request and stores none, for one user. That
reads as the configuration the gateway guide describes, not as reselling or intermediating for others (inferred).
It stays acceptable only while:

- Switchyard listens on loopback only, and no other person's traffic goes through it
- nothing in HQ or the eval reads `~/.claude` credentials to make its own calls (that would be collecting the token)
- the plan's "ordinary, individual usage" assumption holds, so no bulk evals on the subscription

If in doubt, the legal page says to ask Anthropic sales. Usage costs the same as today: Claude-tier calls count
against the Max week exactly as direct calls do.

**The Switchyard Claude Code plugin is not a way to use VGR here (proven).** `examples/claude` is a Claude Code mod.
On `turn.step` it asks a Switchyard helper which **Claude** model to use (it rejects anything not matching
`^claude-[\w.-]+$`). Claude Code keeps the transport and the login, and judge calls go through `$.model.complete`. The
helper refuses any route that does more than select a model ("Routing must only select a model"). VGR generates and
judges a candidate, so it cannot run there. The plugin only does Sonnet-or-Opus composite routing.

**If the subscription cannot or should not be used:**

1. **API key for the capable tier.** `api_key_env` on the Anthropic client. This is simple and avoids #938, but every
   Claude-tier call is billed per token to the key's account. It works for the eval's small judge-only arm, not for
   G.A.R.T.H.'s half-million-token session.
2. **HQ chooses between its existing brains per turn (no libsy).** HQ already runs the Claude Code brain and the
   Local brain side by side. A per-turn chooser is a *classifier*, not VGR. VGR's value is checking the efficient
   tier's actual output before it is served. HQ cannot replay a multi-step tool turn on another brain after its tools
   have run, so this option loses the verification (inferred).
3. **HQ hosts libsy and serves its calls (section 3c).** The host decides how each call is made. Capable-tier
   answers still have to be Claude Code's own request, forwarded with its own login. A capable-*judge* call could be
   served by a separate `claude -p --tools ""` call with the judge prompt, which is ordinary Claude Code use and
   mirrors what the plugin does with `$.model.complete` (inferred; untested).

## 2. The judge

**Which model (proven, source).** VGR has two kinds of verdict:

- **Scored readout on the efficient side.** `judge_target` defaults to the efficient target and needs Chat logprobs.
  A verdict counts only if "yes" and "no" together hold at least half of the first token's probability. Scored calls
  turn thinking off (`reasoning_effort = "none"`, `chat_template_kwargs.enable_thinking = false`). vLLM serves
  `logprobs`/`top_logprobs` on Chat Completions (documented by vLLM, untested on this server).
- **Text verdict on the capable side.** `capable_judge_target` is optional. Its reply is parsed for a bare final
  `yes` or `no` (`vgr/rungs.rs`, `parse_verdict`); anything else is "unknown". **Claude needs no logprobs for this.**
  The Anthropic Messages API returns none, and VGR doesn't ask for them.

**Recommendation.** Start with Qwen3.6 judging its own candidates (no new infrastructure). A model judging its own work
tends to repeat its own mistakes. If the replay shows that, try Nemotron 3.5 Bolt, already on the Spark, as a separate
`judge_target`. Whether Bolt and Qwen fit on the Spark together is untested. `parity-step0-mtp` must stay untouched.

**Latency on the Spark (estimate from measurements in docs/local-primary-brain.md 2.6).** A scored verdict is one
prefill of the judged material plus one output token. The judge's view is condensed and its tool results are clipped,
so assume a few thousand tokens. At the measured 3,500–4,000 tokens a second, that is about 1–2 s per verdict. Its
prompt differs from the conversation's, so it takes a little of the prefix cache. Then:

- An efficient answer that is approved costs the candidate (median 3.6 s, p90 11 s with thinking on), one or two
  verdicts, and then a replayed stream. Buffering means **no first word until the verdict**. For car turns that loses
  today's 1.9 s local first-visible advantage.
- An escalated answer costs all of the above *plus* the Claude call (median 3.8 s), so roughly 6–15 s.
- `deadline_seconds` (example: 30) bounds this, and missing it fails closed to Claude. Open issue #1168 reports a
  91-second cut-off on slow upstreams, which a Qwen thinking spiral (worst measured: 128 s) would hit.
- Whether this vLLM batches the judge alongside a candidate, or queues it, was not measured. The Local brain's env
  comments assume one slot.

**Fail-closed behaviour versus G.A.R.T.H.'s safety rules (proven source, plus inference).**

| What VGR does | Where it helps G.A.R.T.H. | Where it does not |
|---|---|---|
| Final answers fail closed: missing context, judge down, a malformed verdict or a missed deadline all go to Claude | Last-step reports, 31% wrong locally (honesty, "done" when not done): exactly the answer checks VGR runs | – |
| Tool calls stay efficient unless the turn judge says the run is in trouble. A judge that is down or unsure **leaves the call on efficient**, so tool calls fail open | – | All 3 unsafe cases were first-step tool calls with no trouble to see. The turn judge prompt says "a hard task is not enough… thin or ambiguous evidence means no" (`prompts/vgr/turn-judge-system.md`). It is unlikely to stop a Signal send after "Yep" (inferred) |
| After a failed tool result, chat steps escalate without verification | Fewer confident reports after errors | – |
| `latch_escalation`, `agentic_handoff` | Claude can take over a run Qwen started and is told what was done | Claude inherits the side effects Qwen already caused |

What HQ already enforces on the server, whichever brain is in charge (`apps/hq/src/garth-tools.ts`):

- Sends (`signal_send`, `phone_sms_send`, `phone_call_place`, `contact_call_place`, `contact_add_confirm`) need a
  draft and the operator's spoken yes in the next message.
- `OPERATOR_PRESENT` tools, including `gate_open`, are refused on `[event]` and `[scheduled]` turns.
- Card spends are approved on the phone, and Codex resets are allowance-gated.

Those checks stop a send nobody approved, but not an approval that was misread. The 2026-11-10 case was a real "Yep"
with two things pending. The `gate_open` case was an operator turn whose text said not to press. **So VGR needs one
addition, in HQ and not the model:** if the served efficient response contains a `tool_use` for a guarded tool (the
`OPERATOR_PRESENT` and `SENDS` sets, plus `codex_reset_use` and anything pilot-spending), discard it and ask Claude
instead. VGR has no configured hook for this (not in its documented settings), so it lives in HQ's proxy (3b) or in
the libsy host (3c). It adds one Claude call on those rare turns. The server-side checks above stay as the backstop.

## 3. Integration options, least to most invasive

### 3a. `switchyard-server` in shadow mode for one non-operator channel

- **What changes.** Install `switchyard-server` 0.4.0a1 on the PC: a binary, a TOML file, loopback only. One test
  channel's Claude Code brain gets `ANTHROPIC_BASE_URL` pointed at it, with the API credentials unset so the login
  passes. Not the main channel: its context is far too large (below). The route is `mode = "shadow"`, so Claude
  always serves and VGR only records what it *would* have done (`--routing-log-file`, and
  `/v1/routing/session-stats` on main builds).
- **Risks.** #938 can still give 400s and retries on the Claude path in shadow. The shadow candidate and judge
  calls use the Spark. Capable-judge calls, if configured, add Claude usage. A Switchyard outage takes that channel's
  brain down, because there is no direct path while `ANTHROPIC_BASE_URL` points at it.
- **Rollback.** Remove the env override and restart the channel's brain.
- **Context limit (inferred).** Any session over about 120K tokens overflows Qwen. That is a `ContextWindowExceeded`,
  which VGR treats as safe to retry on Claude (`vgr/safety.rs`, `fallback_eligible`). Shadow data from a long session
  would then read "always capable" and say nothing about quality.

### 3b. Route the Local brain through Switchyard, with HQ's proxy in front

- **What changes.** Today the chain is Claude Code → HQ proxy → vLLM `/v1/messages`. It would become Claude Code →
  HQ proxy → `switchyard-server` → vLLM `/v1/chat/completions` (Qwen) or `api.anthropic.com` (Claude, with the
  forwarded login). The proxy changes in four ways:
  - it accepts its key in a custom header instead of `Authorization`
  - it passes `Authorization` and `anthropic-beta` through unchanged
  - it adds `x-initiator: user` on operator turns and `agent` on continuations (HQ knows the turn's cause)
  - it applies the guarded-tool rule from section 2, by reading `x-model-router-selected-model` and the response's
    `tool_use` blocks
- `localEnv` stops overriding every model alias to `local-brain`, since Claude Code's side calls would then also go
  through VGR. The `MAX_THINKING_TOKENS` cap does not survive the Chat path until #1216 lands, so overthinking tails
  come back unless `extra_body` on the efficient target sets a vLLM thinking budget (untested).
- **The context problem stays.** The Local brain's context is 131K, so its session already compacts at that size.
  That is what makes it the right first live target: requests fit the efficient tier. The cost is Claude seeing a
  compacted, Qwen-era history when it takes over.
- **Risks.** Mixed histories:
  - Qwen's thinking blocks are unsigned. Anthropic rejects altered thinking blocks, and whether Switchyard drops or
    passes reasoning when re-encoding for Claude is untested. This is the likeliest hard failure.
  - Prompt caching on the Claude side is untested. Claude Code's cache markers must survive translation.
  - `agentic_handoff` would show Claude a Qwen-era history.
- **Rollback.** Revert the proxy target to the Spark, which is one config line if built as a switch. The Local brain
  is opt-in (`GARTH_LOCAL=1`) and never the default, so nothing else is affected.

### 3c. Embed libsy in HQ's proxy

- **What changes.** HQ is Node. Switchyard ships `crates/switchyard-node` (Node bindings; publication to npm not
  checked) and Python bindings. The host runs the VGR step loop itself and serves each requested call. Efficient and
  judge calls go to the Spark as now, and capable calls forward Claude Code's own request with its own headers. The
  guarded-tool rule moves inside the host, *before* a candidate is served, which is cleaner than 3b. #938 doesn't
  apply, because HQ forwards headers itself.
- **Risks.** HQ owns more: translation, buffering and replay of streams, cancellation, and VGR's per-session state.
  That state is in memory, so an HQ restart loses holds. HQ restarts are a known outage cause (`hq-outage-causes`).
  The development callback API differs from the released 0.3.0 bindings (`host_integration.md`), so this follows an
  alpha API.
- **Rollback.** A flag returns the proxy to plain forwarding.

**Order.** The replay (section 4) comes first, since it needs no HQ change. Then 3b in shadow mode on the Local brain.
3c only if 3b shows VGR is worth keeping and the server becomes the weak link. 3a on the main channel waits until the
live session runs under Qwen's window, which is a separate HQ decision.

## 4. First experiment: the replay eval through VGR (no live G.A.R.T.H.)

**Goal.** For the 179 decision points of the 2026-11-10 eval, measure:

- the **escalation rate**: share that VGR sends to Claude
- the **served-efficient error rate**: C/D grades among the answers VGR lets Qwen serve
- the resulting **system error rate**, assuming escalated points are Claude-quality (measured: 0 of 26 wrong, 95%
  interval 0–13%)

These are compared with Qwen-only (27% wrong or unsafe) and Claude-only (0 of 26).

**Privacy.** The eval set and its outputs stay in `~/.local/share/hq-exp/primary-brain/`, mode 0600, never in the repo
and never uploaded. Switchyard's routing log and payload capture can hold the full conversation (translation reference
on preservation). Write the log inside that folder, chmod it 0600, and leave payload capture and OpenTelemetry export
off. The stub below keeps arms A and B off Anthropic entirely.

**Arms.** One `switchyard-server` on the PC, loopback only:

| Arm | Route | Capable tier | Claude cost | Measures |
|---|---|---|---|---|
| A | `passthrough` to the efficient target | – | 0 | Qwen via Chat translation vs the existing Anthropic-path grades (isolates translation effects) |
| B | `vgr`, `mode = "evaluate"`, no `capable_judge_target` | a loopback stub that answers a fixed `[ESCALATED]` | 0 | escalation rate; served-efficient error rate with only Qwen's own readout |
| C | as B plus `capable_judge_target` = Claude (Sonnet 5.5) | stub | the judge calls only | how much Claude's affirmation changes B; policy 1.3 needs it on some branches |

In B, branches that need the capable judge's affirmation escalate, so B's rate is a ceiling. Every escalation shows
as `x-model-router-selected-model` = stub, and the evidence is in the routing log. Arm C's judge calls need a Claude
credential:

- **Subscription route.** Serve them from `claude -p` with no tools, through a small Python libsy host built on
  `examples/libsy.py`. This needs the async development bindings (untested). The eval script never handles the login.
- **API key route.** `api_key_env`, with the cost in dollars instead.

**Config sketch for arm B (untested).** Field names are from `vgr_routing.md` and the local example. Ids are placeholders.

```toml
schema_version = 1

[llm_clients.spark]
format = "openai_chat"
base_url = "http://100.78.76.2:8300/v1"
api_key_env = "SPARK_LOCAL_BRAIN_KEY"   # set only in the eval's shell, the way run_local.py reaches the Spark today

[llm_clients.stub]
format = "anthropic_messages"
base_url = "http://127.0.0.1:<stub-port>"

[targets.efficient]
id = "local-brain"
llm_client = "spark"

[targets.capable]
id = "capable-stub"
llm_client = "stub"

[routes.garth]
id = "switchyard/garth-vgr"
type = "vgr"
efficient_target = "efficient"
capable_target = "capable"
mode = "evaluate"
context_window = 131072
deadline_seconds = 30
task_typing = true
```

**Steps.**

1. Read `scripts/run_local.py` to see how it reaches the Spark and in which format. Add one switch: send each case
   to the Switchyard route, with a fresh `x-switchyard-session-id` per case and `x-initiator: user` on first steps,
   and record the served-tier header. The Spark's key stays in the shell, as today.
2. Install the server: `cargo install --locked switchyard-server --version 0.4.0a1`, if that version is on
   crates.io (not checked); otherwise build from the tag. Run `--dry-run` first.
3. Run A, then B: about 30–45 minutes each at today's ~30 minutes for one pass, plus judge calls.
4. Grade. Every served-efficient point in B is a **fresh** Qwen sample, and 12 of 25 wrong first moves changed on a
   repeat, so the old hand grades cannot be reused. Grade the new served answers by hand with the same A–D scale.
   Escalated points need no grading.
5. Run C only if B looks promising: escalation under about 60% with served-efficient errors under 10%.
6. Report the escalation rate, the served-efficient C/D rate with intervals, how many of the three D cases were
   served, the added latency per point, and the arm A vs old-grades difference.

**What would count as a result.** VGR is worth taking to 3b if the system error rate reaches the stage-1 bar in
docs/local-primary-brain.md 3.2 (wrong at most 10%, no unsafe move, no false "done" or "sent") with the guarded-tool
rule applied. The escalation rate must also leave Qwen a real share of the turns. If escalation is near 100%, VGR is
just a slower Claude. If it is low but the served errors are high, Qwen's self-readout is too generous, and the next
thing to try is Bolt as the judge.

**Effort (estimate).** About one working day:

- config, stub and the `run_local.py` switch: 2–3 h
- install and dry run: about 1 h, more if the crate isn't published
- two runs: about 1.5 h, mostly waiting
- hand-grading the served-efficient points: 2–3 h

Arm C adds half a day if it needs the Python host.

**Token cost to the Claude week (estimate; the week is at about 71%).**

- Arms A and B: **zero**. Nothing reaches Anthropic.
- Arm C: about 180 to 360 judge calls of a few thousand tokens each, roughly 1–2M tokens on Sonnet.
- For scale: live G.A.R.T.H. makes about 420 model calls a day against a context of hundreds of thousands of tokens
  (docs/local-primary-brain.md 3.3). Arm C is about one hour of normal use, **well under one percentage point of
  the week**.
- A full arm with real Claude answers is about 180 × 48K tokens, mostly uncached, on Opus. That is a few points of
  the week, and it isn't needed, since Claude's quality on these inputs is already measured.

## 5. Maturity and known issues

- **Alpha.** VGR first ships in `v0.4.0a1` (a prerelease, 2026-10-29). `v0.3.0` (2026-09-22) does not have it
  (proven). `active` mode refuses to start without `active_approval = "prospective-validation-and-canary-approved"`,
  so the project itself treats live serving as gated (documented). The local server is "for demos, evaluation, and
  personal use… not a supported production deployment path" (`local_evaluation.md`). That fits an experiment, not
  HQ's always-on brain.
- **Open issues and PRs that bear on this design** (state as of 2026-11-14):
  - #938 / #940: `forward_auth` strips Claude Code's beta values, giving 400s on the subscription path
  - #1216: Anthropic thinking budgets are not mapped to OpenAI reasoning effort, so the thinking cap is lost on the
    Chat path
  - #1284: disabled Anthropic thinking is refused on `reasoning = false` routes
  - #1012: an Anthropic thinking block is forwarded to Responses clients as an invalid field (Responses only, but
    the same family of problem)
  - #1168: a 91-second upstream cut-off
  - #1311: the VGR settings reference is not yet in the TOML docs
  - #1165: served-answer reporting for VGR recovery
  - #1240: escalation fall-through when the efficient tier overflows its context
  - #1132 / #1133: retryable pre-answer stream errors bypass fallback
- **Known issues file** (0.2.0, still listed): buffered upstream work continues after the client disconnects, so a
  cancelled turn still costs. HQ's proxy currently stops generation when Claude Code goes. Behind Switchyard, Qwen
  candidates and Claude calls may run on after an abort.
- **Not measured anywhere:** VGR on G.A.R.T.H.-like assistant work. The repo's benchmarks are coding agents. The
  doc on compaction during handoff says "cache savings and task-success effects have not been measured in a
  matched evaluation".

## Sources

- Switchyard, `main` and `v0.4.0a1`: `README.md`; `docs/routing_algorithms/vgr_routing.md`;
  `docs/reference/compatibility.md`, `host_integration.md`, `toml_schema.md`, `protocols/translation.md`,
  `protocols/llm_requests.md`; `docs/operations/local_evaluation.md`; `docs/known_issues.md`;
  `crates/switchyard-server/README.md`; `examples/vgr-local-servers.toml`; `examples/claude/`
  (`register.mjs`, `src/main.rs`, `switchyard.toml`); `crates/libsy/src/algorithms/vgr/{readout,rungs,safety}.rs`;
  `crates/libsy/src/prompts/vgr/turn-judge-system.md`; `crates/switchyard-server/src/lib.rs`;
  `crates/switchyard-runner/src/config.rs`; GitHub issues and releases API.
  Not read in full: `docs/getting_started.md`, `docs/routing_algorithms/overview.md`, `docs/tuning/*`.
- Anthropic: https://code.claude.com/docs/en/legal-and-compliance ;
  https://code.claude.com/docs/en/llm-gateway-protocol
- HQ: `apps/hq/src/garth-cc.ts`, `apps/hq/src/garth-local.ts`, `apps/hq/src/garth-tools.ts`, `apps/hq/local-model.json`,
  `docs/local-primary-brain.md`.

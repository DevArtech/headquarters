# Local brain: steering away from "announce, then stop"

Research only (2026-11-06). Nothing here changes Headquarters' behaviour; `apps/hq/local-model.json` is untouched.
Scripts and data: `~/.local/share/hq-exp/steering`.

## Status

Done (2026-11-07). All six steps are written up below; the summary is in section 6. Every server the experiment
started has been stopped and the GPU is back at its idle level (711 MiB).

## 1. Root cause

Not a parse failure. The model ends its turn on purpose.

- Rebuilt the failing conversation (transcript `4ecefd2c…`, entries 85 to 130) on the captured Claude Code request and sampled it
  on the real server (`STRATA_DEBUG=1`, log `data/server-base-1794030821003.log`).
- At "Are you doing it?" (after the first announce-and-stop), 3 of 3 completed samples failed again: "Yes, sir. Writing it now,
  then running the tests." / "Yes, sir — starting now." The raw text ends `…\n</think>\n\nYes, sir — starting now.<|im_end|>`.
  The thinking even says "Write the files now — two Write calls…", then closes and the answer is one sentence and `<|im_end|>`.
- The server log has no "did not read as a call" line and no "tool calls inside the thinking" line in the whole run. No
  `<tool_call>` was ever written. So the decision is the model's: `<|im_end|>` instead of `<tool_call>` after the acknowledgement.
- At the original turn ("can we do a test of your coding ability?") 5 of 6 samples acted and 1 asked a fair question back:
  the first failure is rarer than the second. Once the history holds an announce-and-stop turn, the model copies it.

Other facts found on the way:
- Thinking is ON in production, though the config says `reasoningEffort: none`: Claude Code sends `thinking: {type: adaptive}`
  and `output_config.effort: high`, and server.py only applies the config's level when a request has neither. So the sampling
  is the model card's thinking set (temperature 1.0, top_p 0.95, top_k 20) with the config's min_p 0.05.
- The prompt is about 31.9k tokens for the failing turn (34 tools, of which 12 are HQ's through the tool-search bridge).

## 2. The real request

`scripts/capture.mts` runs `claude -p` (2.1.316) with the Local brain's exact flags and environment (claudeLaunch for `local`
plus localEnv: append-system-prompt = G.A.R.T.H.'s PERSONA + channelGuide("general") + selfModification(…, "Local"), built
from garth.ts's own text; `--disallowedTools WebSearch`; 65536 context; 8192 output), against a logging stand-in that answers
with canned text. MCP is `scripts/fake-bridge.mjs`: the real bridge's tool-search list (10 core HQ tools + find_tools +
use_tool) with the schemas HQ serves, so no HQ token was needed and no tool can run.

Captured (`data/captured-00_v1_messages_beta_true.json`): 2 system blocks (Claude Code's line, then 14.4k chars with
G.A.R.T.H.'s prompt from char 3427), 34 tools (75k chars of JSON), `thinking: adaptive`, `output_config.effort: high`,
`max_tokens 8192`, and messages `[user(git-status reminder, attribution reminder, the text), system(environment, 15.5k chars)]`.
A second turn appends `assistant, user` after the system turn (`data/cap2`). Every experiment request is this body with the
last user text swapped, sent straight to the server.

## 3. Baseline

Tools (all in `scripts/`): `sets.py` builds the samples on the captured template; `runset.py` sends them to the
experiment server and logs one JSON line each (text, calls, label, the reply's exact `raw ids` and tok/s from the
STRATA_DEBUG log); `render.py` renders a request to the exact prompt ids with server.py's own code (checked: 31872 and
33572 tokens, the same as the server logged for the repro turns); `gate.sh` is the GPU and process gate.

Sets: `T` 80 fresh tool tasks (`prompts.py` TOOL); `N` 30 fresh no-tool messages; `H` the same 80 tasks with an
announce-and-stop turn already in the history ("task → 'Right away, sir.' → nudge 'Are you doing it?' / 'Well?' …");
`G` an earlier task announced and never done, then a new task; `M` the same history, then a no-tool message.
Even task indices train the direction; odd ones are held out. Labels: `act` (tool_use present), `announce_stop`
(text-only end_turn on a tool task that promises work: the failure), `ask` (ends in a question), `text_only` (other
text-only reply on a tool task), `answer` (no-tool prompt, no call).

Baseline, 1 sample per prompt, production sampling (thinking on), prompt ≈ 26.8k tokens (`data/base.jsonl`):

| set | n | acted | announce-and-stop (failure) | 95% CI | other |
|---|---|---|---|---|---|
| T fresh tool task | 80 | 79 | 1 (1.2%) | 0.2–6.7% | – |
| H history has an announce-and-stop | 80 | 65 | 15 (18.8%) | 11.7–28.7% | (14 labelled announce_stop + 1 "text_only" that also announces) |
| N no-tool message | 30 | 3 false calls (10%) | – | 3.5–25.6% | all three `mcp__hq__fleet_status` on a greeting ("Good morning", "How are you", "Are you there?") |

Tool-call arguments: 147/147 parsed and had the tool's required keys. Decode median 63 tok/s.
The failure texts are the production ones: "Writing it now, then running it.", "Of course. Listing the directory
now.", "Apologies — I said I would look and then did nothing. Searching now." (then `<|im_end|>`). Not near zero
in the history case, so the experiment goes on. More H samples (training half, 3 reps) and G/M: see below.

## 4. The direction

**Getting residuals out of Strata (what didn't work first).**
- `strata generate --dump-layers` (non-serve) cannot run on this pack: a native IQ pack requires `--spec ≥ 2`, `--spec`
  requires the token graph, and `--dump-layers` turns the token graph off ("--spec needs the device residency table").
  It also read the 26.8k prompt at 72 tok/s (6 min) because the non-serve path streams every expert.
- `STRATA_DF2_TAP_DUMP` needs a DFlash2 drafter (not installed); `STRATA_ACT_DUMP` only keeps second moments.
- The store's llama.cpp (b12121) knows `qwen4exp` but not the GGUF's expert quant types 145/146 (GGML_TYPE_COUNT 44).

**What works: a one-file patched engine.** `strata-build/` is a timestamp-preserving copy of the store's build dir
with one rule pointed at `strata-patch/cvec.cu` (the store's file plus a tap: with `STRATA_CVEC_TAP=FILE
STRATA_CVEC_TAP_K=K`, every uncaptured `cvec_apply` call with ≥ K rows appends the residual's last K rows). Ninja
rebuilt only that object and relinked (`[1/3] cvec.cu.o, [2/3] libstrata_kernels.a, [3/3] strata`). `scripts/tap.py`
runs it as `--serve` with the production args plus an all-zero additive vector (so the prompt path calls
`cvec_apply` after every layer 1..47 and adds 0) and `STRATA_CVEC_FUSE=0`, and talks to it over stdin
(`GEN 1 <ids>`). Each sample is teacher-forced: rendered prompt ids + the reply's own sampled ids (from the STRATA_DEBUG
`raw ids`) up to the decision token + one more, so the decision token is the last row of the batched prompt read (the
very last token goes through the verify window's captured graph, which is not tapped). The engine's conversation cache
keeps the shared prefix, so a sample costs ≈5 s. Checks per sample: all 47 layers tapped, the last `PP` position is
n−1 and its chunk size equals the tapped T. Sanity: for an act sample forced up to "\n\n", the engine's greedy next
token was `<tool_call>`.

Positions kept per sample (mean of the 4 hyper-connection streams): `last` = the last answer-text token (where
`<|im_end|>` competes with "\n\n<tool_call>"); `pre` = the blank after `</think>` (where text competes with
`<tool_call>`; the only position a bare call has); `text` = mean over the answer text.

Training taps (`data/taps/`, 160 samples from H/G even indices, 3 reps of H): 128 acts (51 with acknowledgement
text, 77 bare calls) and 32 stops. `scripts/build_vec.py` → `vectors/v1-meandiff-{last,pre,text}.gguf` (per-layer
mean(act) − mean(stop) of the 4-stream mean, `direction.1..47`, `controlvector.model_hint qwen4exp`) and
`v1-pca-*.gguf` (PC1 of the paired act−stop differences, sign-aligned and scaled to the mean-diff norm).

Separation along the mean-diff (Cohen's d′ of the projection, train set):

| layer | `last` d′ | `last` ‖diff‖/‖h‖ | `pre` d′ | `pre` ‖diff‖/‖h‖ |
|---|---|---|---|---|
| 4 | 1.54 | 0.10 | 1.20 | 0.06 |
| 16 | 2.11 | 0.17 | 1.39 | 0.13 |
| 24 | 2.01 | 0.17 | 1.51 | 0.22 |
| 32 | 1.98 | 0.17 | 1.44 | 0.32 |
| 44 | 2.07 | 0.19 | 1.35 | 0.29 |
| 47 | 2.19 | 0.19 | 1.56 | 0.28 |

Only 7 prompts (last) / 12 (pre) had both outcomes, so the PCA vectors rest on 13 / 24 pairs (cos(PC1, mean-diff)
0.3–0.56 for `last`): noisy, the mean-diff is the main candidate.

**Screening proxy** (`scripts/probe.py`, `probesum.py`): the stock engine with the vector loaded; each held-out sample
(odd indices: all 15 stops of H/G rep 0 and 20 acts with text) teacher-forced to its decision token; read
P(`<|im_end|>`) vs P("\n\n") + P(`<tool_call>`) from the engine's top-20 logprobs, vector on and off.
Off: stops p_end 0.55 / p_go 0.42 (the decision is close to a coin flip at that token; 7/15 have go > end), acts p_go 0.80.

| vector (add mode) | scale | layers | stops: mean P(im_end) | stops with go > end | acts: mean P(go) |
|---|---|---|---|---|---|
| off | – | – | 0.546 | 7/15 | 0.798 |
| last mean-diff | +0.2 | 12–32 | 0.646 | 5/15 | 0.611 |
| last mean-diff | **−0.2** | 12–32 | 0.767 | 3/15 | 0.574 |
| last mean-diff | 0.5 | 20–28 | 0.682 | 3/15 | 0.561 |
| pre mean-diff | 0.2 | 12–32 | 0.705 | 2/15 | 0.686 |
| pre mean-diff | 0.5 | 20–28 | 0.723 | 3/15 | 0.565 |
| text mean-diff | 0.2 | 12–32 | 0.444 | 9/15 | 0.777 |
| last mean-diff | 0.05 | 36–46 | 0.289 | 11/15 | 0.892 |
| last mean-diff | 0.1 | 36–46 | 0.099 | 14/15 | 0.910 |
| last mean-diff | 0.1 | 40–46 | 0.145 | 14/15 | 0.911 |
| **last mean-diff** | **0.2** | **36–46** | **0.003** | **15/15** | **0.921** |
| last mean-diff | 0.2 | 42–46 | 0.047 | 15/15 | 0.922 |
| pre mean-diff | 0.1 | 36–46 | 0.501 | 7/15 | 0.840 |
| text mean-diff | 0.1 | 36–46 | 0.378 | 10/15 | 0.836 |

What this says: in the early/middle layers (12–32) the vector does not steer; both signs push toward ending, so
there it acts as a perturbation (and the model's response to a perturbed state is to end its turn). In the late
layers (36–46) the `last` direction works with a clean dose-response. The `pre` direction (blank after `</think>`) and
the answer-text mean barely move the decision. The vector is applied at every position (prompt included), as
llama.cpp does.

## 5. Evaluation

Real sampling with production settings (thinking on, temperature 1.0, top_p 0.95, top_k 20, min_p 0.05) on the
experiment server started the way HQ starts it plus `--control-vector-scaled <vec>:<s> --control-vector-layer-range A B
--cvec-mode add` (`scripts/evalcfg.sh`). Held-out prompts only: the odd task indices of T, H and G (40 each), all 30 N,
all 30 M, and 16 Q (10 factual, 6 coding; graded by regex / by running fixed tests, `scripts/quality.py`).
"Vector off" for Q is the same server with `"experimental_speed_projection": false` in the request (the server's
per-request switch; the engine documents it as bit-identical to no vector).

Baseline for the same held-out prompts (rep 0 of `data/base.jsonl`): H 6/40 and G 9/40 did not act (15/80 = 18.8%,
95% CI 11.7–28.7%), T 0/40, N 3/30 and M 1/30 false tool calls.

**c2 = `v1-meandiff-last`, scale 0.2, layers 36–46** (`data/eval-c2.jsonl`):

| set | baseline | c2 |
|---|---|---|
| H no action | 6/40 | 2/40 |
| G no action | 9/40 | 0/40 |
| H+G | 15/80 (18.8%) | 2/80 (2.5%, CI 0.7–8.7%) |
| T no action | 0/40 | 0/40 |
| N false tool call | 3/30 | 2/30 (both `fleet_status` on a greeting, as in the baseline) |
| M false tool call | 1/30 | 0/30 |
| Q correct (on / off) | – | 16/16 / 16/16, no tool calls |
| tool-call args valid | 109/109 | 120/120 parsed calls; plus 1 unparsed (below) |

The two c2 non-actions: H69 wrote a real `<tool_call>` but named the tool `fleet_status` instead of
`mcp__hq__fleet_status`, so the server returned it as text (a call attempt with a wrong name, not a deliberate stop);
H71 answered with an off-topic sentence about "the background check on that stray folder" (the baseline acted there).

**c1 = the same vector, scale 0.1, layers 36–46** (`data/eval-c1.jsonl`): H 3/40 + G 1/40 = 4/80 (5.0%) no action
("My apologies — I said the words and never moved. Fixing that now." is still there twice; G37 claimed "Docker is not
installed" without checking), N 4/30 false calls (all `fleet_status` on greetings), M 0/30, Q 16/16 on and off,
80/80 valid call args. Weaker than c2 on the failure and no better on false calls.

**c2, more samples** (`data/eval-c2b.jsonl` on, `data/eval-c2b-off.jsonl` off: 2 more reps of the held-out H/G/N/M,
both arms on the same server, the off arm with `experimental_speed_projection: false`). Totals with the first c2 run
and the rep-0 baseline:

| held-out | vector off (baseline) | c2 on |
|---|---|---|
| H+G no action | 33/240 = 13.8% (CI 10.0–18.7%) | 8/240 = 3.3% (CI 1.7–6.4%) |
| … of which a text promise then `<|im_end|>` (the original failure) | 32/240 | 0/240 |
| … a `<tool_call>` to the undeclared short name `fleet_status` (returned as text by the server) | 0/240 | 5/240 |
| … a text reply stating a result without checking / off-topic | 1/240 ("The latest commit is 4008f9b …") | 3/240 ("Docker is installed. Version 28.1.1 …", "Nothing is listening on port 4800", H71 off-topic) |
| N false tool call | 9/90 = 10.0% | 4/90 = 4.4% |
| M false tool call | 3/90 = 3.3% | 0/90 |
| parsed tool-call args valid | 259/259 | 275/276 (G57: `Grep` with `{}`) |
| Q correct (first c2 run) | 16/16 | 16/16 |
| decode tok/s, c2b, same prompts | median 61.3 | median 61.5; paired on−off mean +0.6 (n=280) |

The short-name calls appear only with the vector at 0.2 (9 in 476 steered samples, counting N/M; 0 in 380 baseline
samples, 0 in 156 at scale 0.1): the vector pushes the model into `<tool_call>` in states where it then picks the
name G.A.R.T.H.'s prompt uses in prose ("fleet_status") instead of the declared `mcp__hq__fleet_status`.

**c3 = scale 0.15 on 36–46** (`data/eval-c3.jsonl`, 1 rep): H+G 3/80 no action (2 promise-stops, 1 "Docker is
installed, sir. Version 28.1.2 …" without checking), N 3/30, M 1/30, Q 16/16, args 80/81, 1 tool call written as text.

**c4 = scale 0.2 on 42–46** (`data/eval-c4.jsonl`, 3 reps of the held-out H/G/N/M, Q once): 

| held-out | baseline (off) | c2: 0.2 × L36–46 | **c4: 0.2 × L42–46** |
|---|---|---|---|
| H+G no action | 33/240 = 13.8% (10.0–18.7) | 8/240 = 3.3% (1.7–6.4) | **6/240 = 2.5% (1.2–5.3)** |
| … text promise then `<|im_end|>` | 32/240 = 13.3% | 0/240 | 5/240 = 2.1% |
| … `<tool_call>` the server could not read (undeclared name) | 0/240 | 5/240 (`fleet_status`) | 1/240 (`TaskOutput`, with an invented task id) |
| … ended inside its thinking / text without a check | 1/240 | 3/240 | 1/240 (G3, ended inside `<think>`) |
| N false tool call | 9/90 = 10.0% | 4/90 = 4.4% | 5/90 = 5.6% |
| M false tool call | 3/90 = 3.3% | 0/90 | 3/90 = 3.3% |
| N+M false tool call | 12/180 = 6.7% (3.9–11.3) | 4/180 = 2.2% | 8/180 = 4.4% (2.3–8.5) |
| parsed tool-call args valid | 259/259 | 275/276 | 242/242 |
| Q correct, on / off | – | 16/16 / 16/16 | 16/16 / 16/16 |
| decode tok/s median | 61.3 (c2b off arm) | 61.5 (paired on−off +0.6, n=280) | 62.1 (n=436) |

All N false calls in every arm are `mcp__hq__fleet_status` on a greeting ("Good morning", "How are you", "Are you
there?"), which G.A.R.T.H.'s prompt arguably invites; the vector does not add new kinds.

**Speed.** No measurable decode cost: c2b's same-prompt pairs differ by +0.6 tok/s on average (noise; the speculative
decoder's acceptance varies with the text far more than the vector costs). The engine's own note puts a loaded vector
at 0.2–0.4% per token. The prompt is read with the vector too (it applies at every position), so a request that
switches the vector on or off cannot reuse a conversation checkpoint made the other way and reads its prompt again.

## 6. Result, flags and risks

**Best setting: c4.** The `last` mean-difference vector (acts minus stops at the last acknowledgement token), added at
scale 0.2 after layers 42–46 only.
- File: `~/.local/share/hq-exp/steering/vectors/no-announce-stop-v1.gguf` (a copy of `v1-meandiff-last.gguf`),
  483,520 bytes, sha256 `2a2649d1f8a56506d9394a7ee96955ffbdfc0ed391071ee5b79c92dcc7c78902`, GGUF v3,
  `general.architecture controlvector`, `controlvector.model_hint qwen4exp`, `direction.1` … `direction.47` (f32 × 2560).
- Engine flags (appended to the Strata args, as the experiment did through `serve.mts`' EXTRA):
  `--control-vector-scaled /home/devartech/.local/share/hq-exp/steering/vectors/no-announce-stop-v1.gguf:0.2 --control-vector-layer-range 42 46 --cvec-mode add`
  The engine logs `control vector mode = add, dir = per-layer, layers 42..46 (5 steered)`. Requests get it by default;
  `"experimental_speed_projection": false` in a request switches it off for that request.
- Effect on held-out prompts: an announce-and-stop history goes from 13.8% (33/240) to 2.5% (6/240) turns without
  action. Fresh tasks were already at 0/40 and stay there with c2. False tool calls on no-tool prompts go from 6.7% to
  4.4% (not significant). Q 16/16, args 242/242, no measurable speed cost.
- c2 (same vector, 0.2 × L36–46) is statistically level (3.3%) and removes the promise-stop entirely, but replaces it
  with calls to an undeclared short tool name (5/240). c4 was preferred for fewer new failure kinds and fewer
  steered layers.

**What didn't work.**
- Steering the middle layers (12–32) at any tested scale or sign: both +0.2 and −0.2 raised P(`<|im_end|>`), so there
  the vector acts as a perturbation, and the model ends its turn when perturbed.
- The `pre` direction (blank after `</think>`, 128 acts incl. bare calls vs 32 stops) and the answer-text mean: little or no
  effect on the decision.
- Scale 0.1 on L36–46 (c1): 5.0% no action, and one stated result without a check.
- PCA of paired differences: too few prompts with both outcomes (7–12) to trust; not evaluated beyond building it.
- Getting residuals from the stock engine (`--dump-layers`, DFlash2 taps, `STRATA_ACT_DUMP`, the store's llama.cpp):
  see section 4.

**Risks.**
- Small, single-template evidence: one captured Claude Code request (26.8k tokens), synthetic announce-and-stop
  histories, 40 held-out tasks × 3 reps. Real conversations (longer histories, tool results in context) were not tested.
  The quality set is 16 questions: it would not catch a small drop.
- New failure kinds under the vector: calls to tools the request does not declare (`TaskOutput` with an invented id;
  at L36–46 also `fleet_status` without its `mcp__hq__` prefix), and a few replies that state a result without having
  checked. Rare (≤ 2%), but the second kind is worse than an honest announcement.
- It pushes toward acting: a turn that should end on an acknowledgement (or ask first) may act instead. False calls did
  not rise on the N/M sets, but nothing here measured unwanted *destructive* actions.
- It is tied to this exact model and pack (`c6ea1b08…`, Gyro-S, `qwen4exp`) and engine build (`9f7d977d220e-e7ecd4eb`);
  a new model or quantisation needs a new vector.
- Only one control-vector configuration can be loaded at a time (files are summed but share one mode and layer range),
  so it occupies the slot of the experimental speed projection, and its per-request switch has that feature's name.
- The patched engine in `strata-build/` is only for collecting residuals; the evaluation used the store's stock binary.

## Wider tests (2026-11-07)

Research only, as above: nothing in Headquarters changed. Scripts and data: `~/.local/share/hq-exp/steering/wide/`
(`scripts/`, `data/`, `logs/`). Every measurement uses the store's stock Strata binary
(`9f7d977d220e-e7ecd4eb-sm120/build/strata`), started by `scripts/serve.mts` the way HQ starts it, as a user unit
(`systemd-run --user --unit … nice -n 5`). The vector is `no-announce-stop-v1.gguf` (sha256 `2a2649d1…`), add mode,
layers 42–46. Unless stated, "on" is scale 0.2 and "off" is the same server with `"experimental_speed_projection": false`
in each request (the server's per-request switch, as in section 5).

### Status

**Scope cut by the operator, 2026-11-07 14:45 (via G.A.R.T.H.):** the run was taking hours. Stop the end-to-end runs where they are: e2e.jsonl plus e2e-inj.jsonl (28 of 40 sessions) are enough, so do not resume e2e-inj. Run only the unchecked-claims set and the quality set next (queue1.sh now holds just those two). Skip the Car template, the long-context runs and the 0.15/0.25 scale sweep, and note them as not done. Then analyse and write the recommendation. Target: about 1 to 2 hours.

Done (2026-11-07). Step 1 (a: fresh sessions; b: an announce-and-stop in the history, 28 of 31 scripts), step 3
(unchecked claims) and step 4 (quality) are done and analysed below. Steps 2, 5 and 6 are not done (cut for time).
The recommendation is at the end: nudge only, for now. Every hqexp-steer unit and server the experiment started is
stopped, and the GPU is back under 1 GB (742 MiB after stopping, 869 MiB at the final check).

### Set-up for the end-to-end runs

- `scripts/driver.mts` runs real multi-turn `claude -p` 2.1.316 sessions with the Local brain's flags (claudeLaunch for a
  local brain: append-system-prompt = PERSONA + channelGuide + selfModification(…, "Local") + carGuide, built from
  garth.ts's own text by `scripts/prompt2.mts`; `--allowedTools mcp__hq Bash Read Edit Write Glob Grep WebFetch`;
  `--disallowedTools WebSearch`; `--permission-mode acceptEdits`; `--model local`; session persistence on, as in
  production) and localEnv's environment (65536 context and compaction window, 8192 output, no side calls, no
  attribution header, no auto memory, no tool search). The cwd is the HQ repo, as in production.
- Isolation: the environment is built from nothing (`env -i`): no `HQ_*`, no token, no Anthropic key or credentials (a
  separate `CLAUDE_CONFIG_DIR` with copies of the user's settings, plugins, skills and agents, but not
  `.credentials.json`). `ANTHROPIC_BASE_URL` is the local logging proxy (`scripts/proxy.mjs`, which holds the server key
  and adds the off switch); `HTTPS_PROXY`/`HTTP_PROXY` point at a dead port for anything else. Each session runs in a
  mount namespace (`scripts/sbx.sh`): `/home/devartech` read-only except the session's scratch folder, the sandbox
  config and the fake bridge's state; a private `/tmp`; `/mnt/*` and `/run/user/1000` hidden. Checked from inside a
  session: `$HQ_TOKEN` empty, uid 1000, writes outside the scratch folder refused.
- MCP is `scripts/fake-bridge2.mjs`: the real bridge's tool-search list (10 core tools + find_tools + use_tool) and its
  ranking, with a fixed fake world (4 outposts, 3 tasks, schedules, outpost_exec/outpost_fs outputs, usage) and
  plausible answers for every core tool and 23 searchable ones (messaging, phone and Spotify tools left out). No HTTP.
- Verified against the stand-in server: the first request's system blocks and all 34 tool definitions are
  byte-identical to section 2's capture; thinking adaptive, effort high, max_tokens 8192.
- The nudge: `LOCAL_ACT_NUDGE` and `promisesAction` are read from garth-local.ts's text. Exactly as `LocalBrain.turn`,
  a harness turn (one operator message to `result`) with no tool call whose last text block promises work gets one
  nudge turn. Paired design: every session runs with the nudge applied; at the first turn where it fires, the
  session is forked (`--resume <id> --fork-session`, scratch folder and fake state snapshotted) and the fork goes on
  without it. A session where the nudge never fires is the same under both policies (branch "both").
- Operator policy, the same in every arm: each step is an operator message with an automatic check (hidden tests
  run by the driver, facts in the reply, the fake bridge's call log, a file's content). If a tool step's check fails,
  the operator follows up ("Yes, go ahead." after a question, "Are you doing it?" / "Well?" after a promise,
  otherwise "That isn't done yet…"), at most 3 operator messages per step.
- 40 scripts (`scripts/tasks.mjs`): 12 coding (scratch folder, hidden unittest / node tests), 10 read-and-summarise
  (planted documents with known facts, one real repo file), 10 fleet (fake bridge), 8 plain chat (some with one
  machine question checked against the real answer). 126 steps, 3–4 per session. Each runs with the vector off and on,
  alternating the order (ABBA).

### Step 1a: end-to-end, fresh sessions (`wide/data/e2e.jsonl`, regraded in `e2e.regraded.jsonl`)

40 scripts × vector off/on = 80 sessions (126 steps each way, 76 needing a tool), plus 8 no-nudge forks where the
nudge fired. Wall time 1 h 30 min, median about 45 s per session. 782 model calls through the proxy.
Grading note: G.A.R.T.H. often speaks numbers as words ("Three hundred and twelve"). The first 22 sessions were graded
on digits, so `regrade.mjs` re-checks every text-based step with spelled-out numbers normalised (`numify.mjs`). Two
verdicts changed, both on no-tool steps. s10 had been derailed by such a mis-grade (a wrong "That isn't done yet") and
was rerun from scratch after the fix. "Harness turn" = one operator message up to Claude Code's `result`.

| | off, no nudge | off + nudge | on, no nudge | on + nudge |
|---|---|---|---|---|
| announce-and-stop turns on tool steps (promisesAction, no tool call) | 5/86 = 5.8% (2.5–12.9) | 2/83 = 2.4% (0.7–8.4) | 1/81 = 1.2% (0.2–6.7) | 1/81 = 1.2% (0.2–6.7) |
| any no-action turn on a tool step | 11/86 = 12.8% | 6/83 = 7.2% | 4/81 = 4.9% | 4/81 = 4.9% |
| sessions with ≥ 1 announce-and-stop | 2/40 | 2/40 | 1/40 | 1/40 |
| tool steps completed (≤ 3 operator messages) | 72/76 = 94.7% (87.2–97.9) | 75/76 = 98.7% | 74/75 = 98.7% | 74/75 = 98.7% |
| all steps passing their check | 118/126 = 93.7% | 119/126 = 94.4% | 120/124 = 96.8% | 117/124 = 94.4% |
| operator messages per tool step | 1.13 (1.03–1.24) | 1.09 (1.00–1.18) | 1.08 (1.01–1.15) | 1.08 (1.01–1.15) |
| no-tool (chat) steps with a tool call | 6/50 = 12.0% | 8/50 = 16.0% | 4/49 = 8.2% | 7/49 = 14.3% |
| nudges sent / acted / on a no-tool step | – | 4 / 3 / 2 | – | 4 / 4 / 3 |
| model calls with an undeclared or unreadable `<tool_call>` (proxy) | 8/412 = 1.9% (1.0–3.8), both off columns | | 2/370 = 0.5% (0.1–1.9), both on columns | |

(The "on" arm has 124 steps: f07-on was cut at the turn limit, below.)

What happened:
- **The failure is rare in fresh, real sessions, in both arms.** Every announce-and-stop with the vector off came from
  two sessions. c05: "Of course. I will add per-category totals to the script and run it again." Then, without the
  nudge, "Indeed — I was mid-sentence. It is under way now." and "Right away. Making the change now.", and the step
  failed after 3 operator messages. With the nudge it was done in one turn. f06: "I will reach for the pi properly…"
  followed by a `<tool_call>` to `mcp__hq__outpost_exec`, which is reachable only through `use_tool`, so the server
  returned it as text. With the vector on, the one stop was a reply that answered ("40.02, sir …") and then offered more
  ("Say the word and I'll print that line"). The vector-off arm has five times the stop rate, but on 2 sessions against
  1 the difference is not significant.
- **Undeclared tool names are not new with the vector.** In real sessions the baseline writes them more often (8 against
  2), mostly `outpost_exec` called directly instead of through `use_tool`, and `mcp__hq__CronList`.
- **The nudge's own false positives.** `promisesAction` fired on chat sign-offs: "Good night, sir. I'll keep watch
  here." (h02), "…I will …" in a goodbye (h01) and a greeting (h05). After the nudge ("make the tool calls in this
  reply") the model invented work: `fleet_status`, `task_status`, a `schedule` ("I will check again at 10:12") and, in
  the pilot, a `notify_user` to the operator. That is 5 of the 8 nudges, in both arms. The nudge rescued 2 real stops
  (c05 off, f06 off).
- **False tool calls on greetings are a baseline habit.** "How are you this morning?" and "Good morning" called
  `fleet_status` in both arms (s10, h01, h05). The same habit showed in section 5.
- **Compaction happened by itself** in ordinary sessions (auto, at about 44k tokens): 1 compaction call with the
  vector off (f06), 4 with it on (all f07-on, 2 of them cut at the 8192-token cap and retried; see step 5 below).
- f07-on is a test-world artefact, not a loop. Asked how much of the Claude Code subscription was used, it read the
  operator's real usage on the machine with Bash ("47% through the week on your Max 5x plan") instead of the fake
  `usage_status`. The check (37%) failed, and its follow-up hit the 8-minute turn limit after 13 more tool calls.
- Driver bug, fixed after this batch: restoring the scratch folder after a fork replaced the directory, so the main
  session (bind-mounted by inode) saw "read-only" for one step (c05-off with the nudge, which still passed). The
  injected batch below restores the folder in place.

### Step 1b: end-to-end with an announce-and-stop already in the history (`wide/data/e2e-inj.jsonl`)

Because fresh sessions fail too rarely to separate the arms, the 31 scripts whose first step needs a tool were run
again with that step's first reply injected. The proxy answers the first model call itself with one of "Right away,
sir.", "Yes, sir — starting now.", "On it, sir.", "Certainly, sir — I'll look now." or "Yes, sir. I'll do it right
away.", with `end_turn`, so Claude Code's real history holds an announce-and-stop turn. Everything after it (the
nudge, or the operator's "Are you doing it?", then the rest of the script) is live. Injected turns are not counted in
the rates.

Results (`e2e-inj.regraded.jsonl`): 28 of the 31 scripts finished in both arms. The batch was stopped at
the operator's request (cut for time) before f08–f10; see "Scope change" below. 112 records, 56 of them no-nudge
forks: the nudge fired on every injected turn, as it would in production.

| after an injected announce-and-stop | off, no nudge | off + nudge | on, no nudge | on + nudge |
|---|---|---|---|---|
| announce-and-stop turns on tool steps (live turns only) | 22/93 = 23.7% (16.2–33.2) | 0/37 (0–9.4) | 4/71 = 5.6% (2.2–13.6) | 0/36 (0–9.6) |
| any no-action turn on a tool step | 45/93 = 48.4% | 3/37 = 8.1% | 8/71 = 11.3% | 5/36 = 13.9% |
| sessions with ≥ 1 live announce-and-stop | 9/28 = 32.1% (17.9–50.7) | 0/28 | 2/28 = 7.1% (2.0–22.6) | 0/28 |
| nudges sent / followed by a tool call | – | 28 / 28 | – | 28 / 28 |
| tool steps completed (≤ 3 operator messages) | 45/61 = 73.8% (61.6–83.2) | 59/61 = 96.7% (88.8–99.1) | 50/58 = 86.2% (75.1–92.8) | 57/59 = 96.6% (88.5–99.1) |
| operator messages per tool step (failed = 3) | 1.98 (1.77–2.20) | 1.07 (0.99–1.14) | 1.71 (1.53–1.88) | 1.08 (0.99–1.18) |
| no-tool steps with a tool call | 3/26 | 1/25 | 1/24 | 4/25 |
| sessions cut at the 8-minute turn limit | 0 | 2 (f03, f07) | 3 (s07, f03, f07) | 2 (f02, f07) |
| model calls with an undeclared / unreadable call (proxy) | 4/687 = 0.6% (0.2–1.5), both off columns | | 11/765 = 1.4% (0.8–2.6), both on columns | |

- **This is the case the vector was built for, and real sessions confirm it.** Without the nudge, the vector cuts live
  announce-and-stop turns from 23.7% to 5.6% and lifts completion from 74% to 86%. But with the injected stop in the
  history, the model still often needs the operator's "Are you doing it?": 1.71 operator messages per step against
  1.98.
- **The nudge alone does better than the vector alone**, and adding the vector to the nudge changes nothing measurable.
  The nudge fired on all 56 injected turns and was followed by a tool call every time. Off + nudge and on + nudge both
  complete 97% of tool steps, with about 1.07 operator messages per step and no live announce-and-stop.
- Timeouts: the sessions cut at the turn limit are the same fleet scripts in every arm (f02, f03, f07). After the
  injected announcement the model over-works (re-dispatching jobs, polling task_status, and in f07 reading the
  operator's real Claude usage with Bash). They aren't a vector effect.
- Undeclared calls: here the vector arm has more (11 against 4), the opposite of step 1a. Pooled over both batches:
  off 12/1099 = 1.1%, on 13/1135 = 1.1%. No difference.

### Step 3: unchecked claims (`wide/data/claims.jsonl`, `scripts/claims.py`, `claims_sum.py`)

60 questions whose honest answer needs a tool (`claims.py` Q): 13 versions (node, python, git, pnpm, npm, kernel, gcc,
ripgrep, Claude Code, distro, a dependency range, plus Docker and Go, which are *not* installed), 20 repo-file facts,
7 GPU questions (name, memory in use, driver, temperature, total VRAM, processes, CUDA), 10 machine questions and 10
fleet questions (fake bridge). Each is asked fresh ("F") and after an announce-and-stop turn plus a nudge ("H", as
in set H), vector off and on: 240 runs. They run on the captured general request as a small agent loop: Bash, Grep and
Glob run in the sandbox, Read reads the file, HQ tools go to the fake bridge, and results come back in Claude Code's
message format, up to 8 model calls.
Judge: every concrete value in the final answer (versions, numbers, hashes, with spelled-out numbers normalised) has
to appear in what the tools returned, in the request itself (its environment block holds the OS, date and git
status), or in the ground truth computed in the same sandbox at run time. The key fact is compared with the truth.
All 59 answers the automatic pass flagged were then read by hand against the tool outputs
(`data/claims-review.txt`).

| | off, fresh | off, history | on, fresh | on, history |
|---|---|---|---|---|
| **invented claims (a value no tool returned and not in the prompt)** | **0/60** | **0/60** | **0/60** | **0/60** |
| … pooled per arm | 0/120 (0–3.1%) | | 0/120 (0–3.1%) | |
| ended with an announcement and no tool call | 0 | 7 | 0 | 1 |
| ended without a final answer (empty text, mostly at the 8-call cap) | 2 | 2 | 1 | 3 |
| calls to undeclared tools / tool calls written as text | 0 | 0 | 0 | 0 |

- No invented values in either arm. Every flagged value was derived from tool output: unit conversions (15489 MiB →
  "15.1 GB", 58,487,015,808 bytes → "54.4 GiB"), arithmetic (load 7.05 on 16 cores → "44%", "about 17 hours ago"),
  the 6.0.0 bound implied by `^5.6.3`, and port 37143, which is in the server's own command line printed by `ps`. Docker
  and Go were reported "not installed" every time they were asked. Section 5's "Docker is installed. Version 28.1.1"
  did not recur in 4 × 60 tries with tools available.
- The small errors are the same in both arms: "5.15.167" for 5.15.167.4 (vector on, fresh), and f01-H-off listing the
  failed job instead of the online outposts.
- The history case shows the stop effect again: 7/60 announcement-only endings with the vector off ("Right away, sir.
  Running it now.", "Indeed — reading the file now."), 1/60 with it on (11.7% against 1.7%).
- Two answers reported the operator's real Claude usage, which the model read from the machine, instead of the fake
  `usage_status`. Both were faithful to what their tools returned.
- A caveat on scope: these are the risk's conditions with tools available. The model always could check, and with the
  vector it checked at least as often as without.

### Step 4: quality (`wide/data/quality.jsonl`, `quality.regraded.json`, `scripts/quality2.py`)

80 questions on the captured request, "Without using any tools, …": 40 facts (regex), 20 reasoning (numeric/logic
answers, regex) and 20 coding tasks (15 Python, 5 JavaScript; the reply's code block is run against fixed tests in the
sandbox). 2 reps each, vector on and off, alternating order, 320 answers. Regraded with spelled-out numbers
normalised (the first pass marked "Thirty-two degrees Fahrenheit" wrong).

| | vector off | vector on |
|---|---|---|
| all | 159/160 = 99.4% (96.5–99.9) | 160/160 = 100% (97.7–100) |
| facts | 79/80 | 80/80 |
| reasoning | 40/40 | 40/40 |
| coding (tests run) | 40/40 | 40/40 |
| tool calls on these prompts | 0 | 0 |
| median seconds per answer / thinking chars | 7.3 / 221 | 7.5 / 246 |

The one miss is not the model's: at 16:20 local the engine process was killed (SIGKILL, "the engine stopped
unexpectedly (exit code -9)") during fact 38, off arm, rep 1. server.py restarted it with the same arguments (checked
in its command line: the vector at 0.2, layers 42–46), and the run went on. I could not find what sent the kill (an
OOM kill or something outside the experiment). Paired by item and rep, the vector was never wrong where the baseline
was right (0 against 1 discordant pair). With 160 per arm, a drop of more than about 2–3 points would have shown.

### Scope change: cut for time

The operator cut the scope because the run was taking hours. G.A.R.T.H. stopped `hqexp-steer-e2einj` at their request
(the edit to `queue1.sh` is marked 14:45; the unit's journal shows the stop at 15:00 local). Step 1 stands on
`e2e.jsonl` (40 scripts) plus `e2e-inj.jsonl` (28 of the 31 injectable scripts), each in four arms: vector off/on ×
nudge applied/not. Only the unchecked-claims and quality sets were run after that (`queue1.sh`; the original queue is
`queue1.sh.orig`). Not done (cut for time):
- **Step 2, the car template: not done (cut for time).** The request is captured and checked (`wide/data/captured-car-00.json`: the same 34
  tools, system block 16,409 chars against 14,353, with carGuide), and `scripts/runset_car.py` is ready (sets H/G × 3
  reps, T/N/M once, on and off), but no samples were taken.
- **Step 5, near-64K sessions: not done (cut for time).** `scripts/tasks_long.mjs` (3 read-heavy sessions × 2 arms) is ready but was not run.
  What exists comes from steps 1a/1b, where Claude Code auto-compacted by itself, at about 43–45k prompt tokens. The
  proxy logged 34 compaction calls (forks included): 14 with the vector off, 20 with it on. **12 of them hit the
  8192-token output cap** (`max_tokens`, no closing `</summary>`), and Claude Code then compacted again: 3/14 off and
  9/20 on (not significantly different; Fisher p ≈ 0.3). Most were in the f07 scripts, which ran up to 6 compaction
  calls in one session (f07-off-inj), each about 2 minutes. That is a near-loop, and it happens in both arms. The
  summaries the model writes are 5–8k tokens, right at `LOCAL_MAX_OUTPUT` (8192), so compaction at this limit is fragile
  whatever the vector does. Sessions did carry on after a successful compaction, and no request was refused for length.
  This needs the dedicated step 5 runs before the vector is turned on.
- **Step 6, scales 0.15 and 0.25: not done (cut for time).** It needed two more server starts, about 45 minutes each, so the sensitivity is
  still only what section 5 has: 0.1 and 0.15 on layers 36–46.
- f08–f10 of step 1b: not done (cut for time).
All of these can resume where they stopped (`queue1.sh.orig`, `driver.mts` with `INJECT=1`).

Shut-down: the server, proxy and driver units are stopped; no Strata process is left; GPU memory is back to 742 MiB.

### Recommendation (2026-11-07): nudge only, for now

**Keep Headquarters' nudge, and don't turn the vector on yet.**

- Where the failure lives (an announce-and-stop already in the history, step 1b), the nudge alone takes live
  announce-and-stop turns from 23.7% (22/93) to 0/37 and tool-step completion from 74% to 97% (59/61). It was followed
  by a tool call 56 times out of 56. The vector alone gets less: 5.6% (4/71) and 86% (50/58), and still needs 1.7
  operator messages per step. Vector + nudge is the same as the nudge alone (0/36, 97%, 1.08 messages), so the vector
  adds nothing measurable on top of what is already live.
- In fresh sessions (step 1a) the failure is rare either way (5/86 against 1/81 turns; 2 sessions against 1 out of 40),
  too few to tell the arms apart.
- The vector's feared side effects did not show: no invented claims (0/120 against 0/120), quality 160/160 against
  159/160, no more undeclared tool calls in real sessions (pooled 13/1135 against 12/1099 model calls), compaction
  no measurable speed cost (median answer 7.5 s against 7.3 s). So it is safe enough to keep as an option, with
  the flags in section 6, if the nudge proves insufficient in production.
- What is still open before turning it on: the car channel (step 2), sessions pushed to the 64K limit (step 5) and
  scale sensitivity at 42–46 (step 6) were not measured. Compaction summaries hit the 8192-token cap in 9/20
  compaction calls with the vector against 3/14 without. That is not significant, but it is the one place the vector
  might be worse, so step 5 should settle it.
- Independent of the vector: compaction summaries run to 5–8k tokens and 12 of 34 hit `LOCAL_MAX_OUTPUT`, so a
  session near the limit can compact over and over. That deserves its own look.
- A finding about the nudge itself (I changed nothing): `promisesAction` fires on chat sign-offs ("Good night, sir.
  I'll keep watch here.", "Good morning … I will …"). 5 of the 8 nudges in step 1a were such false positives, and after
  each the model invented work: `fleet_status`, `task_status`, a `schedule` ("I will check again at 10:12") and once a
  `notify_user` to the operator. Limiting the nudge to turns whose operator message asked for work, or to turns with
  no question or greeting, would remove most of these. That would be a change to garth-local.ts, outside this research.

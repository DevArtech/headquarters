# Strata speed-ups for Gyro-S on this PC

This is a read-only review of the Strata source at 9f7d977d
(`~/.local/share/hq-local-model/strata/9f7d977d220e-44bf2e7a-sm120/src`), written 2026-11-06. I did not build, run or
measure anything for it. File paths below are relative to that `src/`. The measured numbers quoted here come from
Strata's docs or from hq-lab's tuning logs in `F:\local-models\results\tuning\`. Everything I worked out myself is
labelled as an estimate.

## The setting, and what the logs already say

- **Model path.** Qwen3.8-Flash-Next Gyro-S. The routed experts are trellis types: TQK6 for gate/up (ggml type 145) and
  TQK7 for down (146), Hadamard-folded. There are 48 layers x 512 experts, with n_embd 2560 and n_ff 640. Each expert
  blob is 1,049,600 bytes (see `pack/native_experts.txt`). The engine is `strata` (`src/program/generate.cpp` and
  `src/core/*`). `src/dsv41/` is the DeepSeek engine and does not apply here.
  - GPU expert kernels: the trellis section of `src/kernels/cuda/iq_kernels.cu` (around lines 618 and 3448;
    `launch_gu`, `launch_gu_swiglu` at about 4270, `launch_down`).
  - CPU expert kernels: `src/kernels/cpu/tq_avx512.cpp`, reached from `native_expert.cpp:442`.
  - The pool is in `src/kernels/cpu/pool.cpp`, the verify window in `src/core/verify.cpp`, and the decode loop,
    PcieAuto and the adaptive tier in `generate.cpp`.
- **PC.**
  - CPU: Ryzen 7 9800X3D (Zen 5, 8 cores / 16 threads, AVX-512 with VNNI and VBMI, 96 MB L3).
  - RAM: about 30 GB in the WSL VM.
  - GPU: RTX 5060 Ti 16 GB (sm_120), on a link the start-up probe measured at 28.6 GB/s.
- **Engine log of the hq-lab base run** (`results/tuning/base/`):
  - The cache holds 8,281 slots (8.09 GiB) out of 9.24 GiB free.
  - After the first request, the cache hits **95 to 97%** of the experts it looks up, and 4 to 6% of routed experts go
    over PCIe. The first request after a start hit only 63%.
  - A 1,200-token answer took 18,941 ms with 681 of 1,073 drafts accepted. That is **519 verify windows of
    2.31 tokens each, about 36.5 ms per window**.
- **Estimated GPU floor per window.**
  - Dense weights: about 3.2 GB per window. That is the roughly 3.9 GB of non-expert, non-n-gram tensors, minus the
    token embedding.
  - Resident experts: about 1.3 GB (about 25 distinct experts per layer).
  - MTP draft steps: about 0.9 GB.
  - At 448 GB/s, these add up to roughly **13 to 16 ms**.
  - So more than half of the 36.5 ms window is something other than GPU memory bandwidth. Candidates are the per-layer
    host round trips (48 layers), waiting on CPU experts, PCIe copies, adaptive-tier waits, and compute in the trellis
    kernels, which are ALU-bound.
  - This fits the 3060 (360 GB/s) and this card decoding at the same about 62 tok/s.
  - **This is the main open question, and the profile below answers it.**
- **Already measured in hq-lab; no need to repeat** (REPORT.md):
  - `--spec` 2, 3, 5 and 6, and `--spec-min-p` 0.3 and 0.7: all below the defaults.
  - Without MTP: 37.8 tok/s.
  - `--mtp-q4 all`, `--draft-vocab en`, `--kv q4_0`, `pcie_frac` 0.3 and 0.8, `--pool-workers 6`, `--ple-io mmap`, and
    larger prompt chunks: none was faster.
  - Noise is about ±3 to 4 tok/s per run. **Every A/B below needs 5 or more interleaved pairs of whole engine starts**
    (Strata's own protocol, `docs/BENCHMARK_PROTOCOL.md`).

## Ranked ideas

The table ranks the ideas by expected gain against effort. "Env" means the change goes in the `env` block of the
`strata-gyro-s` entry in `apps/hq/local-model.json`. An env variable reaches the engine without any code change.

| # | Idea | Gain (estimate) | Effort | Risk | Needs the profile? |
| --- | --- | --- | --- | --- | --- |
| 0 | Take the profile first (see the end of this file) | none by itself | 1 hour | none | (it is the profile) |
| 1 | `STRATA_VERIFY_DEVICE_PLAN=1`: the GPU plans its own layers when every routed expert is resident | 0 to +8% | env | low (exact) | yes: GPU-reach wait and plan time |
| 2 | Hide the adaptive tier's copies: `STRATA_ADAPT_LAG=2 STRATA_ADAPT_NOWAIT=1` | 0 to +6% | env | low | yes: `adapt wait` |
| 3 | `STRATA_SPEC_COST=1`, the cost-aware MTP window | +2 to +5% | env | low (answers unchanged) | no |
| 4 | Save G.A.R.T.H.'s system prompt state to disk and restore it at start | cold first token from 4 to 15 s down to about 1 s | HQ code, medium | medium | no |
| 5 | Keep the learned expert cache across restarts (`--expert-profile-save`) | first requests after a start +10 to +30%; steady state 0 | HQ code, small | low | no |
| 6 | Free VRAM: Windows desktop on the iGPU, nothing else on the card | +1 to +4%, and steadier worst runs | operator, none | none | no |
| 7 | `--adapt-async 1` in the resident RAM mode | 0 to +8%, or a loss | arg | medium (not bit-exact run to run) | yes: `adapt wait` |
| 8 | Keep other threads off the pool's cores: `--aux-cpus auto`, `--host-core sibling`, HQ's processes on SMT siblings | 0 to +5%, mostly the worst case | arg / HQ | low | yes: `CPU` and `waitCPU` |
| 9 | `STRATA_FUSE_WAIT=2`, one launch for the plan's wait and its copy | 0 to +1.5% | env | low | no |
| 10 | `STRATA_ROUTE_PRIOR=1.5`, routing biased to resident experts | +5 to +20% | env | **high: changes answers** | no; needs a quality re-gate |
| 11 | Upstream: fused gate/up + SwiGLU + q8_1 kernel for TQK6's 160-dot rows | +0.5 to +2% | upstream PR | low | yes: `VRAM hits` |
| 12 | Upstream: faster trellis decode on the GPU | 0 to +10% | upstream, large | medium | yes: `VRAM hits` dominant |
| 13 | CPU trellis kernel (VBMI state extraction) and the pool | 0 to +3% | upstream, large | low | yes: `waitCPU` dominant |
| 14 | Cold prompt: the n-gram (PLE) table reads and WSL disks reporting "rotational" | small, cold first token only | arg / upstream | low | yes: prompt timing |

### 1. Let the GPU plan the all-resident layers (`STRATA_VERIFY_DEVICE_PLAN=1`)

- **What.** In every layer of a verify window, the host reads the routing, makes the plan (VRAM, PCIe or CPU for each
  expert) and rings a doorbell; the GPU waits for it. The "E-6" switch lets the GPU plan a layer by itself when every
  expert it routes is in the cache. The host is then out of that layer's critical path.
- **Where.** `src/core/verify.cpp`: the switch is read at about line 1291 (`device_plan_`). It is used where the
  window's experts are grouped and planned (about lines 2248 and 2386 to 2420) and in `wait_flag_ge_or` at 2404.
- **Why it should help here.** The cache hits about 96%, so a fair share of layers are fully resident in any window.
  Tail skip removes misses routed at rank 7 or lower, which raises that share. If the host round trip is a large part
  of the gap between 36.5 ms and the 13 to 16 ms floor, as estimated above, those layers lose that latency. WSL 2's GPU
  paravirtualisation probably makes each round trip dearer than on bare Linux, where upstream measured "neutral". That
  WSL cost is my guess; nobody has measured it.
- **Gain.** 0 to +8%. The upper end assumes about 30% of layer-windows are fully resident and save about 0.3 ms each.
- **Risk.** Low. Upstream calls it exact. It cannot be combined with `STRATA_FS_SLOTS` or `STRATA_ADAPT_OVERLAP`.
- **Confirm first.** Run `STRATA_DECODE_TIMING=1` and look at the `GPU-reach wait` and `per-layer host [plan ...]`
  terms of the `strata decode timing:` line. With `STRATA_VERIFY_PROFILE=1`, also look at `router+plan+bell`, `waitA`
  and `waitB`. If those add up to under about 3 ms per window, skip this idea. Otherwise A/B it with 5 pairs.

### 2. Hide the adaptive tier's copies (`STRATA_ADAPT_LAG=2`, `STRATA_ADAPT_NOWAIT=1`)

- **What.** Every 4 windows, the adaptive tier swaps up to 96 experts into VRAM (`adapt_every = 4`,
  `adapt_swaps = 96`, `generate.cpp:885,921`). By default the next window waits for those copies to land.
  - With LAG=2, a window takes swaps only once they are two windows old, by which time they have landed.
  - With NOWAIT=1, a window starts before the copies land.
- **Where.** `generate.cpp:1962-1977` (`adapt_nowait`, `adapt_lag`). `src/core/nv_defaults.cpp` turns both on by
  default **only on sm_86 and sm_60**. They were the two largest items of those tables: about -6 points on an A4000 and
  -10 on a P100 when removed. sm_120 is not in that table, so this card never gets them.
- **Why it should help here.** 96 swaps x 1.05 MB is about 100 MB, or about 3.5 ms at 28.6 GB/s, paid once every 4
  windows. That is up to about 1 ms of a 36.5 ms window, more right after a start or a change of topic. The resident
  RAM mode also exchanges the experts' RAM copies.
- **Gain.** 0 to +6%. It is bounded by the measured `adapt wait`.
- **Risk.** Low. The window that first uses a swapped-in expert depends only on the window count, so runs stay
  reproducible. These switches turn `STRATA_ADAPT_OVERLAP` off, and the startup log says so.
- **Confirm first.** Look at `adapt wait` and `swaps/window` in `strata decode timing:`. Under 0.3 ms per window means
  skip this.
- **Upstream.** If it wins, a 5-pair result for sm_120 suits a PR that adds an sm_120 row to `nv_default_env`.

### 3. The cost-aware MTP window (`STRATA_SPEC_COST=1`)

- **What.** The draft chain stops adding tokens when the expected acceptance no longer pays for the extra verify
  rows. The rule learns its costs from the measured window times.
- **Where.** `generate.cpp:13798` (`policy.set_robust`, `mtp.set_chain_rule`) and the `DraftPolicy` in
  `src/spec/draft_policy.cpp`. It is on by default only for sm_121 (`nv_defaults.cpp`, the GB10 table).
- **Why it should help here.** The windows average 2.07 drafts offered and 2.31 tokens. The hq-lab sweep found that
  fixed `--spec` values other than 4 are worse, but a per-draft cost rule is not the same thing as a fixed depth. On
  this card each extra verify row costs mostly expert work, about 1 MB more for each newly routed expert. The rule
  decides that from measured costs.
- **Gain.** +2 to +5%. GB10 measured +4.7% (1.019 to 1.079), with 24 of 24 greedy answers byte-identical.
- **Risk.** Low. Every draft is still verified, so outputs come from the same distribution. It is incompatible with
  `STRATA_SPEC_PROB=1`, which HQ does not use.
- **Confirm first.** A/B it with 5 pairs. Compare `drafts accepted N of M` and `tokens/window` in the log.
  Acceptance may fall a little while tok/s rises.

### 4. Save G.A.R.T.H.'s system prompt state to disk and restore it at start

- **What.** Strata's server supports llama-server-style `POST /slots/0?action=save|restore {"filename": ...}` when it
  is started with `--slot-save-path DIR`. After the first long prompt, HQ would save the conversation state once. At
  every later cold start, HQ would restore it before the first request.
- **Where.**
  - `serve/server.py`: `slot_action` (about line 5000), the `--slot-save-path` argument (line 9941) and
    `_session_file` (about line 2979, the engine's `SAVE` / `RESTORE` lines).
  - The engine side is in `src/core/conversation_file.cpp` and `conversation_validation_test.cpp`.
  - HQ side: `apps/hq/src/local-model.ts` (args) and `garth-local.ts` (the start sequence).
- **Why it should help here.** The cold first token is 4.1 s for a 5K prompt and 14.8 s for a 24K prompt, at about
  1,600 tok/s. Later turns reuse the cache in 0.45 to 0.5 s. G.A.R.T.H.'s system prompt is fixed, so only the first
  turn after a start is slow, and HQ restarts its local brain often (stops, research-run hand-overs).
- **Gain.** On a cold start only, about 4 to 14 s saved. The restore reads a file of the KV state plus the DeltaNet
  state, probably a few hundred MB, from ext4. Decode speed does not change.
- **Risk.** Medium.
  - The file is tied to the engine build, the pack and the model. HQ must key it by the config id and drop it on any
    change.
  - I have not confirmed from the source that a restored conversation is then matched as a prefix by the next
    `/v1/messages` request, the way the in-RAM prompt cache is.
  - `--session-min-free-mib` defaults to 4096 MB of free disk.
- **Confirm first.** By hand, once: start the server, send the system prompt, save, restart, restore, and send the same
  prompt plus one user turn. The log line `prompt N tokens = R reused + ...` must show R close to N, and the first
  token must come in under about 1.5 s.
- **Upstream.** Not needed. This is HQ code.

### 5. Keep the learned expert cache across restarts (`--expert-profile-save`)

- **What.** `--expert-cache auto` fills the VRAM slots in the order of the shipped `data/expert-profile.bin`, a
  generic ranking. The adaptive tier then learns the conversation's experts; in the base run the hit rate went from
  63% on the first request to 95% or more later. `--expert-profile-save PATH` writes what the tier learned every 10
  minutes and at QUIT, so that ranking can feed the next start.
- **Where.** `generate.cpp:3712` (option), 12649 to 12660 (needs the adaptive tier and a profile) and 13492
  (`write_expert_profile`). `tools/make_profile.py` documents the format, including `--reorder` for traces from
  `--dump-routing`. HQ passes the shipped profile from the store at `local-model.ts:337,367`.
  `--expert-profile-save` is not in `STRATA_OWN_FLAGS`, but the saved file must live outside the read-only store.
  The next start must also pass it as `--expert-profile`, and that is a small HQ change.
- **Why it should help here.** It only affects the first requests after a start. Those are exactly the voice turns
  where speed is felt. The first request in the log ran at 15.8 tok/s on 2 tokens, so it is too short to measure.
- **Gain.** Steady state 0. The first one or two requests after a start get +10 to +30%. That estimate assumes the
  63% to 95% hit-rate gap on those requests, scaled by the share of host work.
- **Risk.** Low. The profile only orders the startup fill. Answers are not bit-identical run to run, as with the
  adaptive tier already.
- **Confirm first.** Compare `expert cache X% hit` and tok/s on the first three requests after a start, with and
  without a saved profile, over 3 starts each.

### 6. Free VRAM (operator change, no code)

- **What.**
  - Plug the monitor into the motherboard so Windows draws the desktop on the 9800X3D's iGPU.
  - Keep browsers and other GPU apps off the 5060 Ti.
- **Where.** The `expert cache auto` sizing in `generate.cpp`: the log line `9.24 GiB free, 700 MiB reserved ...`.
  REPORT.md saw 1.16 GB of VRAM held by something outside hq-lab in one session.
- **Why it should help here.** Each freed GiB is about 1,000 more slots, on top of 8,281. The hit rate is already
  about 96%, so the gain is limited. The bigger win is that the cache size, and so the worst runs, stop depending on
  what Windows holds.
- **Gain.** +1 to +4% decode. A slightly faster cold prompt too, because the prefill lends slots.
- **Risk.** None.
- **Confirm first.** Compare `/usr/lib/wsl/lib/nvidia-smi` memory use with the engine stopped, before and after the
  move. Then compare the `-> N slots` line and the `hit` figures.

### 7. `--adapt-async 1` in the resident RAM mode

- **What.** The asynchronous adaptive tier advances its swaps between verify windows, so a window does not wait for a
  whole round.
- **Where.** `include/strata/core/adapt_async_default.hpp` (the self-deciding rule) and `generate.cpp:10136-10175`.
  The self-deciding default only runs on the RAM arena. HQ uses `--resident-experts` instead, so it never gets the
  automatic trial. An explicit `--adapt-async 1` is accepted in the resident mode (`generate.cpp:10160`).
- **Why it should help, and why it may hurt.** The authors measured +5 to +11% where the tier's wait was large (64
  cores). On a CPU-bound 12-thread Xeon it was 0.95 to 1.04, because the helper thread competes with the expert pool.
  This PC has 8 cores, with the pool and host on all of them.
- **Gain.** 0 to +8%, or a loss.
- **Risk.** Medium. It is not bit-exact run to run, and it may take CPU from the pool.
- **Confirm first.** Try it only if `adapt wait` is still large after idea 2. A/B with 5 pairs, and watch the `CPU`
  term.

### 8. Keep other threads off the pool's cores

- **What.** By default, the pool puts one worker on every physical core except the host's, and the host joins in:
  7 workers plus the host on 8 cores (`pool.cpp` around line 527, `generate.cpp:1249`). Everything else runs where the
  scheduler likes: the adaptive job thread, CUDA's driver threads, `server.py`, and HQ's own Node process. The
  matching options are below.
- **Where.** `--aux-cpus auto` (`generate.cpp`, help near line 1268) moves Strata's other threads to the host's SMT
  sibling. `--host-core sibling` moves the host thread there instead. HQ could start Strata and itself with affinity
  masks that keep HQ on the SMT siblings.
- **Why it should help here.** When a worker is preempted, the whole layer waits for its slowest worker. In WSL 2 the
  guest's vCPUs are also scheduled by Hyper-V, next to Windows' own work. This is the probable source of the 55 to 58
  tok/s worst runs.
- **Gain.** 0 to +5%, mostly in the worst case.
- **Risk.** Low. Only thread placement changes.
- **Confirm first.** Look at the `CPU` part of `per-layer host` and at `waitCPU` in the GPU profile. If they are under
  about 2 ms per window, the pool is not the limit; skip this. If they are larger, compare worst-case tok/s over 6
  long prompts.

### 9. `STRATA_FUSE_WAIT=2`

- **What.** The plan's wait and its copy go into one launch.
- **Where.** `verify.cpp:450` (`fuse_wait_on`). It is the default only on Turing, where it measured +0.6 to +1.4%.
- **Gain.** 0 to +1.5%. It removes one launch per layer, which may matter more under WSL's paravirtualised
  submission.
- **Risk.** Low. Do not use `=1`: it polls over PCIe and measured -1.5%.
- **Confirm first.** A/B it with 5 pairs, after ideas 1 to 3 are settled.

### 10. `STRATA_ROUTE_PRIOR=1.5` (the largest raw lever, and a quality risk)

- **What.** The router is biased toward experts that are already in VRAM.
- **Where.** `include/strata/core/sm120_series.hpp` (`kRoutePriorSmallCard`, `route_prior_resolve`) and
  `docs/DETAILS.md` (opt-in switches).
- **Gain.** On an RTX 3060 12 GB with IQ3_XXS, story +15% and code +37%. Here the hit rate is already 96%, so I
  estimate +5 to +20%.
- **Risk.** High. It changes which experts run. Upstream turned it off by default on 2026-10-29 after repetition
  loops and weaker long agent sessions: 4.5 of 10 tasks with it against 5.6 without. Gyro-S is already the low-quality
  end, with 14/20 hard tasks and 12/16 on transfer.
- **Confirm first.** Speed A/B, then hq-lab's full quality and agent screen. Adopt it only if the scores hold.

### 11. Upstream: a fused gate/up + SwiGLU + q8_1 kernel for TQK6

- **What.** sm_120's default `STRATA_GU_SWIGLU=1` fuses gate/up, SwiGLU and the q8_1 requantisation into one launch.
  It is skipped for Gyro-S: `launch_gu_swiglu` returns false when `(n_embd / qk) * ipb != 80`, and TQK6 has 160 dots a
  row (`iq_kernels.cu` around line 4281; the comment there records that forcing it gave broken rows). Gyro-S's
  gate/up therefore runs `native_gu_multi_kernel` plus separate SwiGLU and quantise launches.
- **Gain.** +0.5 to +2%. IQ formats measured +0.5 to +0.9% on an RTX PRO 5000. The gain may be larger here if launch
  cost matters more under WSL.
- **Risk.** Low, if written as a 160-dot variant with the parity test.
- **Confirm first.** In the `STRATA_VERIFY_PROFILE=1` profile, look at `VRAM hits` against `shared+quant`. Also count
  the kernel launches per layer in an nsys trace.
- **Upstream.** This suits an upstream PR.

### 12. Upstream: faster trellis decode on the GPU (conditional)

- **What.** The decode kernels read a 4 KB int8 codebook from shared memory, with 8 random lookups per 16 weights and
  four rows per warp (`iq_kernels.cu` around line 3448). They are ALU- and shared-memory-bound rather than
  bandwidth-bound. GYRO.md puts Gyro-S 7% behind Q2_0 on the same 3060.
- **Possible directions.**
  - Decode each block once for all T rows of a window, as the CPU path does. I did not confirm whether the multi-token
    kernel already does this for TQK6.
  - Tune `tq_row_chunks` (`STRATA_TQ_ROWCH`) for 36 SMs.
- **Gain.** 0 to +10%. It is bounded by the share of the window spent on `VRAM hits` and `down`.
- **Risk.** Medium (parity).
- **Confirm first.** In the profile, `VRAM hits` should be above about 30% of the window. Then run ncu on the
  gate/up kernel and check the `sm__inst_executed` against `dram__throughput` ratio. A quick, cheap check is an
  `STRATA_TQ_ROWCH` sweep, but it needs the source of `tq_row_chunks` read first.
- **Upstream.** This is upstream work.

### 13. The CPU trellis kernel and the pool (conditional, upstream)

- **What.** `tq_avx512.cpp` extracts the 32 15-bit states of a block with scalar code and loads the 8-byte table
  rows one at a time. Its own comment says decode bounds it at about 48 cycles a block on Zen 5. Faster ways to try:
  - **State extraction:** do it in parallel with AVX-512 VBMI `VPMULTISHIFTQB`, which Zen 5 runs fast.
  - **Table:** the 256 KB int16 table fits in each core's L2, so its row loads stay in cache.
  - **Thread count:** use the SMT siblings for the pool. The decode is latency-bound by its lookups, which SMT can
    hide. `--pool-workers 6` measured worse, but 12 to 16 was not tried.
- **Gain.** 0 to +3%. Only about 4% of experts reach the CPU.
- **Risk.** Low (there is a parity test, `tq_cpu_parity`).
- **Confirm first.** `waitCPU` in the profile must be large. Then a `--pool-workers 15` or `--pool-cores` run that
  includes the siblings.
- **Upstream.** The kernel change is upstream work.

### 14. Cold prompt: n-gram (PLE) reads and the "rotational" disk

- **What.** Two separate points:
  - The 28.8 GB n-gram table is read from the GGUF with direct I/O: random 90-byte rows, about 100 µs a prompt token
    by upstream's R9700 numbers. The row cache is 1M rows by default (`--ple-row-cache`, `generate.cpp:664`).
  - Every WSL virtual disk reports `queue/rotational = 1`. The engine logged "drive 0.15 GB/s (sdd is a rotational
    disk)" and plans the prompt chunks with that.
- **Where.** `generate.cpp` around 5330 to 5470 (the PLE options and probe) and the prefill host plan
  (`STRATA_SSD_GBPS` overrides the drive speed).
- **Gain.** Cold first token only, perhaps 0.5 to 2 s on a 24K prompt. The file tier is empty in resident mode, so
  decode is unaffected.
- **Risk.** Low.
- **Confirm first.**
  - Read the `PLE direct read probe: N rows/s` line from a start.
  - Read a 24K prompt with `STRATA_TRACE=1` and compare it with `STRATA_SSD_GBPS=3`.
  - Run a larger `--ple-row-cache` (RAM permitting) and compare first-token times.
- **Upstream.** WSL's false "rotational" flag is worth an upstream issue: other WSL users get the same mistake.

## Profiling plan (once the install is finished and the GPU is free)

Steps 1 to 3 are cheap. Steps 4 and 5 are only needed for ideas 11 to 13.

1. **Strata's timers (no rebuild).** Add `"STRATA_DECODE_TIMING": "1"` to the config's env. Send hq-lab's fixed six
   long prompts, or `tools/ab_engine.py`'s three short ones. After each request, the engine log has this line:
   `strata decode timing: N windows, avg T, tokens/window, ms/window = adapt wait + verify (GPU-reach wait + per-layer
   host [plan actq jobs CPU] + stage) + commit/emit + draft + adapt join + other; per layer-window: CPU experts, VRAM
   hits, PCIe; swaps/window`. It is printed in `generate.cpp` around line 19080.
   - "GPU-reach wait" is the host waiting for the GPU, which approximates GPU compute plus PCIe.
   - The `CPU` term is the CPU experts on the host.
   - `draft` is the MTP draft cost.
   - `adapt wait` is the host-to-device swap stall.
2. **The GPU side.** Run again with `STRATA_VERIFY_PROFILE=1`. The line `strata decode GPU stages (ms/window)` splits
   each layer into stages: `hc-read0`, `q8+qkv gemv`, `rec`, `attention`, `out-proj`, `router+plan+bell`, `waitA`,
   `VRAM hits`, `waitB`, `PCIe grp`, `waitCPU`, `copy+combine` and `head` (`verify.cpp` around line 2703).
   - `waitA`, `waitB` and `waitCPU` are GPU time spent waiting for the host plan and the CPU rows.
   - `VRAM hits` is the trellis expert compute.
   - `PCIe grp` is the experts read over the link.
   - The profiler itself slows decode a little, so use it for the split, not the speed.
3. **Routing and cache.** Add `STRATA_LOOKAHEAD_STATS=1` to check how well the next-layer prediction does. Run one
   request with `--dump-routing FILE`, then `tools/replay_cache_policy.py` to replay the swap policy offline on the CPU
   only. `GET /metrics` gives `hit_rate`, `pcie_share`, `drafts_offered` and `drafts_accepted` for each request.
4. **nsys (host and device timeline).** Run `nsys profile -t cuda,osrt --cuda-graph-trace=node -d 30` on the engine
   process during one long answer. It shows the gaps between graph launches, how long host-to-device copies run and
   whether they overlap compute, and how long the host's per-layer doorbell wait takes. Under WSL 2, check that nsys
   can collect at all; if it cannot, rely on steps 1 and 2.
5. **ncu (single kernels).** Only for ideas 11 and 12. Run `ncu --set full -k regex:native_gu|native_down -c 20` and
   check whether the trellis kernels are ALU-, shared-memory- or DRAM-bound.

Which ideas depend on the profile:
- Ideas 1, 2, 7, 8, 11, 12, 13 and 14 each name the term that decides them.
- Ideas 3, 5, 6 and 9 can be A/B tested directly.
- Idea 4 needs only the manual check described there.
- Idea 10 needs a quality re-gate, not a profile.

## What would go upstream

- **An sm_120 row in `nv_default_env`** (`src/core/nv_defaults.cpp`) for whichever of ideas 1, 2, 3 and 9 win their
  5-pair A/B. The PR should include the numbers and note that this is a WSL 2 system.
- **Idea 11**, the 160-dot fused gate/up kernel for TQK6. Ideas 12 and 13 are kernel work for the authors, or for a
  PR that carries the parity tests.
- **Letting `--adapt-async` decide for itself in the resident RAM mode**, if idea 7 wins. Today
  `adapt_async_self_decides` declines with "not the expert arena".
- **WSL detection.** The false "rotational" flag (idea 14) and the cgroup-root fix already in
  `apps/hq/strata-patches/cgroup-root.patch` both deserve upstream issues.
- **Ideas 4, 5, 6 and the HQ half of 8 are HQ-side** and need nothing upstream.

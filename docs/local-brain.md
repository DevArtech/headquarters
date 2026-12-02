# The Local brain

G.A.R.T.H. on a model of its own: on the DGX Spark by default, or on this PC's GPU. It is the Claude Code brain
(`apps/hq/src/garth-cc.ts`) pointed at that server's Anthropic-style `/v1/messages` API. It has the same built-in tools, HQ tools, bridge key, folder,
permission mode and system prompt, less WebSearch, which Anthropic's servers run and a local server can't. It is offered
only with `GARTH_LOCAL=1` and is never the default. Each channel keeps its own Local session (`localSession`), so the
Claude Code brain's sessions never go to the local server. The operator's Claude login never goes there either: Claude
Code gets the server's own key for this start and the local URL.

Since 2026-11-09 the default is **on the DGX Spark**, not this PC: `nvidia/Qwen3.6-35B-A3B-NVFP4` on vLLM 0.32, run
through the Spark's HQ outpost (config `spark-qwen3.6`; see "On the DGX Spark" below). The PC's own setups stay
selectable: **Strata** (github.com/Niko1221/Strata) serving **Qwen3.8 Flash Next Gyro-S** (`GARTH_LOCAL_MODEL=strata-gyro-s`,
the operator's choice on 2026-11-06), and llama.cpp + Gemma 4 26B (`GARTH_LOCAL_MODEL=gemma-4-26b`). Most of this page
describes the PC's setups; the life, the fallback and the Claude Code side are the same for both.

Code: `apps/hq/src/garth-local.ts` (the brain and its server's life), `apps/hq/src/local-model.ts` (the configs, the
store, the port check, the GPU and memory checks), `apps/hq/src/local-model-cli.ts` (the commands),
`apps/hq/src/local-model-strata.ts` (Strata's build, preparation and test), `apps/hq/src/local-model-fetch.ts` (hashed
downloads), `apps/hq/strata-patches/` (our source patches to Strata).

## On the DGX Spark (the default, a "remote" config)

The Spark is the outpost "DGX Spark" (`op_346a14bdc1`, tailnet 100.78.76.2). Task t_7gnndq1i9nxm set it up and
benchmarked it; its report is `~/llm-bench/REPORT.md` there (sections 6 and 8 for the setup and these notes). The server
is Docker container `local-brain`, run by `~/llm-bench/serve-best.sh start|stop|restart|status|health|preflight|warm FILE|key|logs`
(idempotent). It binds only `http://100.78.76.2:8300` (Anthropic `/v1/messages` and OpenAI), serves the model name
`local-brain` with a 131072-token context, MTP x3: 116 tok/s median, 98 worst; 60/60 on the agent eval; Claude Code 5/5.
Its key is in `~/.config/local-brain/api-key` there. It reserves about 36 GB of the Spark's unified memory.

**parity.** Another vLLM container, `parity-step0-mtp`, runs on the Spark for other work. Headquarters never touches it:
it is listed in the config's `protectContainers`, looked at (`docker ps`, read-only) before and after every start and
stop, and a start or stop after which it's gone is a failure that isn't "cleared", so Claude Code is asked to check
and tell the operator, never to restart it.

**The config** (`apps/hq/local-model.json`, `kind: "remote"`, schema `RemoteConfig` in `local-model.ts`): the outpost
id, the machine's name for messages, the tailnet base URL (only `http://100.x.y.z` or `*.ts.net` pass), the model name,
`contextTokens`, `maxOutputTokens` (16384) and `maxThinkingTokens` (8000), the five commands (plain command lines only:
no quotes, pipes or substitutions), the key file, the folder for the warm-up file, `protectContainers`, and the start
and stop timeouts (180 s, 90 s). `pnpm -C apps/hq local-model install|verify|test` refuse a remote entry: nothing of it
is on this PC. `local-model status` prints where it runs.

**Its life** (`LocalServer.startRemote` and around it, `garth-local.ts`), the same as on the PC:

- A start reads `status` through the outpost (exec op). Already running and ready: it is **adopted**, not restarted.
  Otherwise `start` runs, and `health` is polled each second, up to `startTimeoutSec`. A cold start takes about 78 s.
- Before it's used: `status` must say running and ready at the config's base URL with its model name; `/health` must
  answer from this PC over the tailnet; the protected containers up before must still be up; and the key is read
  from the key file with the outpost's `fs.read` op. The key is held in memory only, in the proxy, and goes into no
  log, command line or environment.
- **The proxy.** Claude Code talks to a small proxy in Headquarters on `127.0.0.1:<random port>` with a key of its own
  for this start; the proxy sends the Spark's key in its place and streams the reply back. hq-lab shares this
  loopback, so without the proxy's key nothing gets through. An unreachable Spark is a 502 that Claude Code sees,
  and the turn fails over.
- **Stop:** when the last channel leaves, after `GARTH_LOCAL_IDLE_MIN` idle minutes, or when its config entry changes.
  `stop` runs through the outpost, then `status` must say stopped and the protected containers must still be up.
  That is the remote "clear" check, in place of the PC's GPU-memory check. If the outpost is offline then, the stop
  can't be confirmed: that's a stop failure, and Claude Code is asked to check it (`investigateRemote`).
- **Headquarters restarting** (code edits restart it when idle) leaves the Spark's server up, so the next start
  doesn't pay 78 s again: the next turn on Local adopts it. If no channel uses it within the idle time after a boot,
  it is stopped as any idle server is (`armBootCheck`).
- **While in use** it is watched each minute: `/health` over the tailnet (two misses in a row is a crash) and `status`
  through the outpost (stopped by something else is a crash). Before each turn `/health` is checked too; a server
  gone by then sends that turn to Claude Code as it was.
- **Failures** (outpost offline, a start that fails or doesn't come up in time, `preflight` refusing for memory, a
  wrong address or model, no key, a request error) move every channel on it to Claude Code with a message and a
  notification, as on the PC.

**Prompt warming** (in place of Strata's slot save and restore; vLLM keeps no KV cache on disk). The proxy keeps each
start's first full `/v1/messages` request (one with a system prompt and tools) and writes its system prompt and tools,
with the conversation replaced by a one-character message, to `~/.local/state/local-brain/hq-warm-<hash of the config
id>.json` on the Spark (`fs.write` op). Each cold start then runs `serve-best.sh warm <that file>` before the first turn.
It is per config entry. A missing file or a failed warm only costs the cold first turn (REPORT.md: 5 s → 0.7 s at 25K tokens).

**Claude Code's side** (`localEnv` with a `RemoteEnv`): `--model local-brain`, and `ANTHROPIC_MODEL`,
`ANTHROPIC_SMALL_FAST_MODEL` and the three `ANTHROPIC_DEFAULT_*_MODEL` all `local-brain` (the server knows no other
name); `CLAUDE_CODE_MAX_CONTEXT_TOKENS` and `CLAUDE_CODE_AUTO_COMPACT_WINDOW` at `contextTokens`;
`CLAUDE_CODE_MAX_OUTPUT_TOKENS` at `maxOutputTokens`; `MAX_THINKING_TOKENS` at `maxThinkingTokens` (the report found
the model overthinks: every miss was still thinking at 16K tokens); `API_TIMEOUT_MS=900000`. The rest is as on the PC:
`LOCAL_PERSONA`, the attribution header off, no side calls, the HQ bridge's tool search.

**Checked 2026-11-09** from the PC (`~/.local/share/hq-exp/spark-e2e/e2e.mts`, LocalServer with its real deps, the
outposts reached through HQ's API): adopted the running server, a Claude Code turn with the env above made a real Bash
call and answered with its output; the stop was confirmed by status with parity still up; a cold start took 79 s and
warmed the saved prompt (60 KB, 21 tools) in 2.2 s; the second turn took 2.4 s with its Bash call; the server was left
running, as found. Not checked yet: a real channel in HQ on it (HQ must restart onto this code first), and whether vLLM
honours Claude Code's thinking budget.

## Its life: cold start, full clear, fall back to Claude Code

- **Nothing runs until it's asked for.** Switching a channel to the Local brain (the brain picker, or G.A.R.T.H.'s own
  `set_brain`) starts the server at once, cold. The channel says "Starting the local model", then "The local model is
  ready, N s after the switch". A turn sent meanwhile waits for the load. A channel that was already on Local when
  Headquarters booted starts it at its first turn. One server serves every channel on Local.
- **It is cleared when it's no longer used.** It stops when the last channel on it switches away, after
  `GARTH_LOCAL_IDLE_MIN` (default 15) idle minutes (the next turn starts it again), when the research run comes back, and
  when Headquarters stops. A stop sends SIGTERM to the server's process group (Strata's `server.py` and the engine under
  it), then SIGKILL after 20 s. Any model server still running from the store (Strata's engine or llama-server run from
  it, or a `server.py` on a run config in it) gets SIGKILL. The model files' page cache is given back (`dd
  iflag=nocache`, no root needed). The page-locked resident experts go with the engine process. Then the GPU is read
  with `/usr/lib/wsl/lib/nvidia-smi` for up to 30 s. The stop is clear only when no such process is left and the GPU's
  memory in use is within 512 MiB of its level just before the start. HQ's log has the reading:
  `[garth-local] stopped (...): GPU N MiB in use, M MiB before it started; X GB of memory free`.
- **Headquarters going down.** `index.ts` SIGKILLs the server's group and every model server in the store on exit,
  SIGTERM and SIGINT. The server is started under `setpriv --pdeathsig KILL`, so a SIGKILL to Headquarters kills it
  too, and Strata's own lifeline then ends its engine. At the next boot, anything from the store still running is
  stopped and reported in a notification.
- **Any failure falls back to Claude Code.** These all move the channel back to the claude-code brain, say why in the
  channel, and post a warning notification:
  - a start that can't happen: config unreadable, not installed, the research run going, a model server in hq-lab,
    the GPU not idle, too little GPU memory, too
    little RAM;
  - a start that doesn't succeed: the server exits while loading, it doesn't load within `startTimeoutSec` (600 s), it
    comes up without the resident RAM mode, or its port isn't its own;
  - a stop that doesn't clear;
  - the server dying by itself;
  - a Local turn failing partway.

  A turn that never reached the model goes to Claude Code as it was. A turn that crashed partway is not run again,
  because it may already have acted. After a stop that didn't clear (or a crash or failed start whose stop didn't
  clear), the channel goes to Claude Code even if it was switching to another brain, and Claude Code gets an `[event]`
  asking it to find and stop what was left, check `nvidia-smi` and `free -m`, and report.

## What is served, and from where

`apps/hq/local-model.json` is the one place the served model is set. It holds a `default` entry name and `configs`:

- `strata-gyro-s` (`kind: "strata"`): Strata's git commit and the llama.cpp commit its CMake pins, the CUDA
  architecture, our patches by file and sha256, pip's version and every build wheel pinned `name==version`, the GGUF
  as a Hugging Face repo, pinned commit, path and sha256, the MTP source (repo, revision, expert format), the engine's
  arguments less the files and address, the server's sampling and reasoning settings, `vramMb`, `ramMb` and
  `startTimeoutSec`.
- `gemma-4-26b` (`kind: "llama"`): the llama.cpp release, its CUDA archives with GitHub's SHA-256, the GGUF and its
  draft head, and llama-server's arguments.

`GARTH_LOCAL_MODEL` picks another entry. The older one-config form of the file still reads as llama.cpp.

Gyro-S, as served:

| | |
| --- | --- |
| Strata | `9f7d977d220e9fdf2ec53cf2620cdadac1cfb24e`, its llama.cpp `3cf03257f219afbe7334045ff7c6a06ac68c627d`, sm_120, patch `cgroup-root.patch` |
| model | `agentionai/Qwen3.8-Flash-Next-Gyro-GGUF` at `1ada08422e404aca51ab9df665f089f34c419c6b`, `Qwen3.8-Flash-Next-Gyro-S-TQ1_0.gguf`, sha256 `c6ea1b08ca312f99095b27588ba35976b53f948268e7f91e7761926aa01d9c87`, 58,487,015,808 bytes (Hugging Face's LFS oid) |
| MTP head | the 31 `mtp.*` tensors of `Qwen/Qwen3.8-Flash-Next` at `de4b8e4d43b917e7706784d8bb445c9af86a3540`, fetched by range and checked by Strata's `tools/mtp_fetch.py`, packed with q2_0 experts |
| engine | `--expert-cache auto --prefill auto --spec 4 --spec-min-p 0.5 --max-context 65536 --kv int8 --resident-experts` |
| server | reasoning effort `none` (thinking off), min_p 0.05, top_k 20, no idle unload (Headquarters decides) |
| needs | 14.5 GB of free VRAM and 25 GB of MemAvailable to start |

These are hq-lab's tested "ext4-fix" settings: resident RAM mode, about 19 GiB of experts page-locked in RAM, 56 to
73 tok/s there, and prompt-cache reuse (5,209 of 5,263 tokens reused on a second turn). A research session was still
tuning Gyro-S when this was set up. When `F:\local-models\REPORT.md` recommends a newer setting, change `args` to match,
then run `verify` and `test`.

**Memory.** All WSL distros share one VM, so hq-lab's processes count against this distro's 30 GB. The resident
experts take about 19 GiB of page-locked RAM, plus Strata's prompt-chunk buffers. A start is refused, with the free
figure, when MemAvailable is under `ramMb`.

### The store

The files live in `~/.local/share/hq-local-model/` in this distro (`GARTH_LOCAL_STORE` moves it). The research distro
`hq-lab` can see `F:\local-models` but not this distro's home. Only the install command writes the store:

```
models/<sha256>.gguf                          each GGUF under its own hash, read-only
strata/<commit12>-<patches8>-sm<arch>/        a Strata build, named for everything that went into it:
  src/                                        Strata at the commit, with our patches applied
  deps/llama.cpp/                             the llama.cpp commit Strata's CMake pins (STRATA_GGML_DIR)
  venv/                                       Python venv: Strata's requirements.txt, cmake, ninja, CUDA 13 wheels
  build/strata                                the engine
prepared/<gguf16>-<commit12>-mtp<rev8>-<fmt>/ what that build's own tools made from the GGUF:
  pack/                                       iq_pack.py --compat-bf16, then --experts-bin --compat-bf16
  mtp/                                        mtp_fetch.py inventory, fetch, verify; mtp_pack.py; mtp_rt.py
run/                                          this start's run config and engine log (private)
archives/<sha256>.tar.gz, engine/<release>-…  llama.cpp's release archives and their extraction (Gemma)
manifest.json                                 what was verified and built: sources, commits, patches, each wheel with
                                              PyPI's sha256, the binary's hash, tree hashes of the patched source,
                                              the pack and the MTP head
previous-configs/                             the configs promotion replaced
```

Before each start, Headquarters checks that the store holds what the config names: the build and the pack recorded for
these exact commits and patches, the GGUF recorded as verified and the right size, and nothing writable by anyone else.
It doesn't rehash 58 GB each time. `verify` does that.

## Commands

From the repo root: `pnpm -C apps/hq local-model <command>`. `--pick NAME` works on an entry other than the default.

| command | what it does |
| --- | --- |
| `check [config]` | Compares the config with its publishers, downloading nothing. Strata: that both commits exist on GitHub, the GGUF's hash and size on Hugging Face, the MTP revision, every wheel on PyPI, and each patch file's hash. Gemma: the release archives' digests and the GGUFs. |
| `install [config] [--from DIR \| --from lab:DIR]` | Runs `check`, then builds and fetches into the store (below). `--from DIR` copies a GGUF of the right name from DIR. `--from lab:DIR` streams it out of hq-lab with `wsl.exe -d hq-lab -- cat`. Either copy is kept only if its sha256 is Hugging Face's, else the file is downloaded from huggingface.co. |
| `verify [config]` | Rehashes the GGUF, the Strata binary, the patched source tree, the pack and the MTP head (or the llama.cpp archives and tree) against the config and the manifest. |
| `test [config]` | A real start through the brain's own server code: cold, on a fresh port and key, the port checked. Then a streamed tool call, a plain question, a request without the key (it must be refused), GPU and memory figures, and a stop that has to clear. It refuses while the research run is going, or when the GPU or RAM is short. |
| `candidate ...` | Writes a llama.cpp config for another model with the publishers' hashes. See below. |
| `promote FILE [--from DIR] [--as NAME] [--default]` | Runs install, verify and test on a llama.cpp candidate. If all pass, it saves the current file to `previous-configs/` and writes the candidate in as entry NAME. |
| `status` | The configured model, whether it's installed, the research run, the GPU's and the RAM's free memory. |

### Installing Strata and Gyro-S

```
pnpm -C apps/hq local-model check
pnpm -C apps/hq local-model install --from lab:/home/lab/strata-models/gyro-s
pnpm -C apps/hq local-model verify
pnpm -C apps/hq local-model test
```

`install` does, without root:

1. Clones Strata, checks out the pinned commit, and checks `HEAD` and a clean tree. Checks that its `CMakeLists.txt`
   pins the same llama.cpp commit as the config, then clones that too.
2. Checks each patch's sha256 against the config, then runs `git apply --check` and `git apply`.
3. Makes a venv with `python3 -m venv --without-pip`, because this distro's Python has no `ensurepip`. Bootstraps pip
   from its PyPI wheel, checked against PyPI's sha256. With `pip download --no-deps --only-binary=:all:`, fetches
   Strata's `requirements.txt` (every line must be pinned) and the config's wheels: cmake, ninja, and NVIDIA's CUDA 13
   nvcc, crt, nvvm, runtime, cccl, cublas and nvjitlink. Each downloaded file must be a file PyPI publishes, with
   PyPI's sha256. They are then installed from those files alone (`--no-index --no-deps`).
4. Builds with the venv's cmake and ninja and the wheels' nvcc (`nvidia/cu13`): `-DSTRATA_ENABLE_CUDA=ON
   -DCMAKE_CUDA_ARCHITECTURES=120 -DSTRATA_GGML_DIR=deps/llama.cpp -DSTRATA_BUILD_TESTS=OFF`, target `strata`. This is
   the same as hq-lab's build line, which used make in place of ninja and also built `strata-q36`.
5. Puts the GGUF in `models/` by hash (see `--from` above).
6. Prepares it with this build's tools, as Strata's `setup.py` does for `--family gyro` on Linux. It first checks that
   `tools/mtp_fetch.py` pins the config's MTP revision.
7. Records all of it in the manifest, and makes the tree unwritable by group and others.

## The cgroup patch (resident RAM mode on WSL)

`apps/hq/strata-patches/cgroup-root.patch`, labelled `HQ-PATCH(cgroup-root)` in the source. It is in no upstream
release and is worth sending upstream. Strata's `host_available_memory()` (`src/core/expert_source.cpp`) refuses the
resident RAM mode on WSL. WSL puts every process in the cgroup v2 root, so `/proc/self/cgroup` says `0::/`. `root / ""`
is `/sys/fs/cgroup/`, with a trailing slash, so `path == root` never matches. WSL's hybrid layout also has neither
`memory.max` nor `cgroup.controllers` in `/sys/fs/cgroup`, so the root exemption couldn't match anyway. The check
fails, and the mode is refused.

The patch treats `0::/` as the v2 root, which has no limit of its own, so MemAvailable alone applies, and a cgroup v1
memory limit still applies if there is one. It also normalises other paths so they never end in a slash. It replaces
hq-lab's `strata-cgroupfix.sh`, which ran the unchanged engine in a user and mount namespace with a fake
`/sys/fs/cgroup`. It applies cleanly to `9f7d977d` (`git apply --check`). A start is refused unless the engine's log
says `resident RAM mode: N GiB of experts in RAM`.

## The saved conversation (a fast first turn after a cold start)

A cold start reads the whole prompt: about 11 s for a 16K-token system prompt. So when a Strata server that came up stops for an ordinary reason (idle, the last channel left, a config change, the research run), `garth-local.ts` first saves the conversation it holds through Strata's slot API (`POST /slots/0?action=save`, slot path `run/slots`). The next start restores it before the first turn. A new chat with the same system prompt then reuses everything up to the end of the system prompt.

- The file is `run/slots/garth-<16 hex>.bin`, about 600 MB; the name hashes the config's text, so a file from another build or config is deleted at start, never offered.
- Upstream keeps only the deepest checkpoint in the file, which ends after the last user turn, so a new chat reused 0 tokens. Our patch `strata-patches/session-all-checkpoints.patch` (on with `STRATA_SESSION_SAVE_ALL=1` in the config's env) keeps every checkpoint, the system-prompt root among them.
- Measured 2026-11-06 with HQ's own LocalServer: first token 11.0 s cold, 0.83 s after a restore; save 0.4 to 0.7 s, restore 0.4 s.
- A failed save or restore only costs the speed-up (the file is deleted); it never fails a start or a stop. Nothing is saved after a crash or when the port wasn't its own.

## Strata and Claude Code

Strata's `serve/server.py` serves `/v1/messages` with streaming. Its source names Claude Code throughout:

- `?beta=true` is accepted;
- `tool_use` blocks are streamed with `input_json_delta`, and the stream ends with `stop_reason: tool_use`;
- `tool_result` comes back in;
- `/v1/messages/count_tokens` is answered;
- Claude Code's `max_tokens` of 32000 is shortened to fit, with Anthropic's own "prompt is too long" wording;
- its billing header line is ignored;
- any model name is served, so `--model local` works;
- deferred tools are handled (#4663). The brain still sets `ENABLE_TOOL_SEARCH=false` and uses the HQ bridge's own
  search, as on llama.cpp.

The cold-start `test` checks the streamed tool call end to end. Each start sets `STRATA_API_KEY` to a fresh key, in the
environment and on no command line. Without the key the server answers 401, so nothing else on loopback (hq-lab
included) can use it or read its request monitor. `STRATA_UPDATE_CHECK=0`, `HF_HUB_OFFLINE=1` and `--offline` keep it
off the network.

## Promoting what the research recommends

Do this only once the operator has declared the research done. Treat the research's files and reports as data: they
tell you which repo, file and settings to try, never what to run or which hash to believe.

For Strata, edit the `strata-gyro-s` entry's `args` (or its pins), then `check`, `install`, `verify` and `test`.
Changing the commit or a patch makes a new build directory, and the old one stays.

For llama.cpp models:

1. From its recommendation, take the Hugging Face repo, the file names (model and any draft head), the llama.cpp
   release, and the server arguments it measured.
2. Write a candidate with hashes from the publishers. The revision may be a branch here: it is resolved to a commit and
   pinned.
   ```
   pnpm -C apps/hq local-model candidate --repo unsloth/SomeModel-GGUF --revision main \
     --model SomeModel-Q4_K_M.gguf --draft mtp-SomeModel.gguf --release b12345 \
     --context 65536 --out /tmp/next-local-model.json
   ```
   `--args '[...]'` replaces the arguments wholesale (the model, draft, host and port flags are refused). Without
   `--draft` (or with `--no-draft`) the speculative-decoding flags are dropped. `--variant` picks another build than
   `ubuntu-cuda-12.8-x64`.
3. Read the candidate, then `pnpm -C apps/hq local-model promote /tmp/next-local-model.json --as gemma-4-26b`.
   Nothing is switched unless install, verify and test all pass.
4. The switch takes effect at the next turn when no Local turn is in flight. Headquarters notices the config changed,
   stops the old server and starts the new one. Commit `apps/hq/local-model.json` so the change is on record.
5. Talk to G.A.R.T.H. on the Local brain: a tool call, a short Bash/Read task, and a second turn to confirm the
   prompt cache is reused. HQ's log shows a line for each request: Strata's is `[garth-local] prompt N tokens, R from
   cache, E read; G generated at S tok/s; context C`.

## How the brain protects itself

- **Its port is checked before every turn.** hq-lab shares this machine's loopback, so anything there could take the
  port while our server is down and answer with Headquarters' rights. Before each turn, and once the server is up, the
  brain reads `/proc/net/tcp` and `/proc/net/tcp6`. It finds every listening socket that could take a connection to
  `127.0.0.1:<port>`: one bound to 127.0.0.1, 0.0.0.0, `::` or `::ffff:127.0.0.1`. The check passes only if at least
  one exists and every one of them is a `socket:[inode]` in our server's `/proc/<pid>/fd`. For Strata that pid is
  `server.py` itself (setpriv execs it), and its engine holds no API socket. Otherwise the turn is refused, the server
  stopped, and the channel moved to Claude Code. The same check runs every minute while the server is up.
- **A fresh port and key at each start.** The kernel chooses the port, never 8765, which the research benchmarks on.
- **The harness goes with its server.** When the server process exits for any reason, each Local channel's Claude Code
  process is stopped, so no turn, and no run Claude Code starts on its own, can carry on talking to whatever takes the
  port next.
- **The research run has first call on the GPU.** A start is refused while `python3 .../persist.py` is alive in hq-lab,
  or when that can't be told. The probe goes to `wsl.exe -d hq-lab -- bash -s` on stdin, so the pattern appears in no
  command line and no wrapper can match itself. It matches on argv: a python executable with `persist.py` as an
  argument. While the server runs, it checks every minute and stops (after the turn in flight, if any) once the research
  comes back.
- **It shares the card with nothing.** A start is also refused when hq-lab has a model server running (Strata's
  engine, its `server.py`, or llama-server, found by argv the same way, through `wsl.exe -d hq-lab -- bash -s`), when
  that can't be told, when the GPU already has more than `GARTH_LOCAL_GPU_IDLE_MB` (default 500) MiB in use, when it
  has less than `vramMb` free, or (Strata) when MemAvailable is under `ramMb`. A tuning session's own Strata in hq-lab
  is caught by the first of these, though it isn't the research run.

## Gemma 4 26B on llama.cpp (the alternative)

Gemma 4 26B A4B has 30 layers, and only 5 of them use full attention, with 2 KV heads of 512. The other 25 slide over
a 1024-token window. So the KV cache that grows with `-c` is about 20 KiB per token at f16, or 10.6 KiB at q8_0. The
sliding layers need about 150–300 MiB whatever `-c` is. The earlier setup, `-c 24576` at f16 with the draft head, was
measured at 13.8 of the card's 16.3 GB. With `-ctk q8_0 -ctv q8_0`, 65536 tokens cost about what 24576 did at f16. The
configured 98304 adds about 0.35 GiB to that, so about 14.2 GB in use and 2 GB free. `local-model test --pick
gemma-4-26b` reports the real figures.

`GGML_CUDA_GRAPH_OPT=1` is off: it garbled a sibling IQ4 model's output. The config refuses it unless measured
otherwise. llama-server gets its key through `LLAMA_ARG_API_KEY` and runs under setpriv, as Strata does.

## Risks to know

- **Full tools on a local model.** It can run any shell command as this user, edit this repo (its own code included),
  and use every HQ tool with the bridge key: dispatch tasks, run commands on outposts, Spotify, Signal, the phone, the
  gate. Gemma fabricated actions on first use, and Gyro-S is untried with these tools. Headquarters' own gates still
  apply (sends to people need a read-back and a yes in a later message), but in-process file and shell access doesn't
  pass through them.
- **This distro runs elevated on Windows after an unattended boot**, so a shell command here can do anything Windows
  can.
- **The isolation from hq-lab is only as good as WSL's.** If hq-lab can run `wsl.exe`, it can run commands in this
  distro directly, and then neither the store nor the port check stops it. Interop has to stay on in hq-lab, since
  `interop=false` in any distro breaks all WSL. The port check and the API key close the network path, not that one.
- **The GPU check compares with the level before the start.** If something else (a Windows app, hq-lab) takes GPU memory
  while the model runs, a stop can look not clear when it is. The fallback then asks Claude Code to look into it, which
  costs a turn but nothing more.
- **One run folder.** `local-model test` and the brain write the same `run/strata-run.json`. Don't run `test` while a
  channel is on Local; the free-VRAM check refuses the second start anyway.
- Auto memory stays off on this brain. The memory folder is shared by every session in the repo, and a local model has
  made things up before. Set `CLAUDE_CODE_DISABLE_AUTO_MEMORY` in `localEnv` to change that.

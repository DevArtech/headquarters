# The "harness engineering paper" and what it means for Headquarters

Research, 2026-11-19. Read-only: no code was changed. The sources were read on the web on 2026-11-19, and HQ was read from the working tree on the same day.

## 1. Where the claim comes from

The reel said: *"Anthropic's harness engineering paper shows how they finished 11 days of work in under 29 hours"*. Its setup was one lead agent handing out work, helper agents each in their own git worktree, and one file holding every task and its status.

**No Anthropic paper says this.** I read every harness and multi-agent post on Anthropic's engineering index. None of them contains "11 days" or "29 hours". No source anywhere contained "29 hours" (searched on the web and on each page below).

The reel seems to blend three real sources:

| Source | What it really says |
|---|---|
| **Jarred Sumner, "Rewriting Bun in Rust"**, bun.com, 2026-07-08 (Bun is owned by Anthropic) — https://bun.com/blog/bun-in-rust | The "11 days" is here, and it is **11 days of wall-clock time**, not 11 days of work squeezed into 29 hours: *"I rewrote Bun in Rust using about 50 dynamic workflows in Claude Code run continuously over the course of 11 days."* The worktrees are here too: *"I split it into just 4 workflow shards each with their own worktree (4 worktrees total), each running 16 claudes committing and pushing files."* It has no lead agent and no shared task file. |
| **"Building a C compiler with a team of parallel Claudes"**, Anthropic, 2026-02-05 — https://www.anthropic.com/research/building-c-compiler | The shared task file is here. Agents claim work by writing files to `current_tasks/`, and git arbitrates. It has no lead: *"I don't use an orchestration agent."* It has no worktrees: each agent runs in a Docker container and clones a shared bare repo. |
| **"Harness design for long-running application development"**, Anthropic, 2026-03-24 — https://www.anthropic.com/engineering/harness-design-long-running-apps, and **"Effective harnesses for long-running agents"**, 2025-11-26 — https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents | This is the "harness engineering" itself: planner, generator and evaluator roles, a progress file, a JSON feature list, and context resets. Work is sequential, with no parallel agents and no worktrees. |

So "lead + worktree helpers + one task file" **does shrink down to Claude Code**, but by assembling features, not by following one paper. The closest built-in form is an experimental Claude Code **agent team** (a lead plus teammates, with a shared task list locked against double-claiming), with `isolation: worktree` on each teammate.

The "29 hours" may be a garbled figure. One third-party workshop summary mentions runs of "~30 hours", and the engineering index happens to list 29 posts. Both are guesses.

## 2. What the sources actually say

### Effective harnesses for long-running agents (Anthropic, Nov 2025)

- **Roles**: an *initializer* agent sets up the environment on the first run. A *coding* agent makes "incremental progress in every session". The two differ only in their first prompt.
- **Files**: `init.sh`, `claude-progress.txt`, an initial git commit, and a JSON feature list of 200+ features. Each feature has a `passes` field. *"We prompt coding agents to edit this file only by changing the status of a passes field."* They chose JSON over Markdown because *"the model is less likely to inappropriately change or overwrite JSON files."*
- **Context**: each fresh session rebuilds its picture from git history plus the progress file. Their verdict: *"compaction isn't sufficient."*
- **Testing**: end to end through browser automation (Puppeteer MCP), not unit tests or curl.
- **Failure modes**: the agent tries to one-shot the whole app, declares the project done too early, marks features passing without testing them, and wastes time working out how to run the app.

### Harness design for long-running application development (Anthropic, Mar 2026)

- **Roles**: a planner, a generator and an evaluator, with the generator–evaluator pair modelled on a GAN. Before each sprint the generator and evaluator negotiate a "sprint contract". Later, with Opus 4.6, sprints were dropped and the planner plus a single evaluator pass were kept.
- **Handoff by files**: *"one agent would write a file, another agent would read it and respond."*
- **Resets vs compaction**: *"While compaction preserves continuity, it doesn't give the agent a clean slate."* Resets were needed against Sonnet 4.5's "context anxiety". Opus 4.5 "largely removed that behavior".
- **Grading**: the evaluator clicks through the running app with the Playwright MCP. One sprint had 27 contract criteria, each with a hard threshold: any failure failed the sprint. The evaluator was tuned with few-shot examples and by reading its logs.
- **Main failure**: lenient self-review. *"agents tend to respond by confidently praising the work."* The QA agent also "talk[ed] itself into" approving flawed work.
- **Numbers**: a retro game maker took 20 min and $9 solo, against 6 h and $200 with the full harness. A DAW took about 3 h 50 min and $124.70. Each generation ran 5 to 15 iterations.

### Building a C compiler with a team of parallel Claudes (Anthropic, Feb 2026)

- 16 agents, with no orchestrator. Roles were loose: one dedupes code, one works on performance, one is a Rust-quality critic, one writes docs.
- **Claiming**: an agent writes `current_tasks/<task>.txt` and pushes it. *"If two agents try to claim the same task, git's synchronization forces the second agent to pick a different one."* *"Merge conflicts are frequent, but Claude is smart enough to figure that out."*
- **Handoff**: every container starts a fresh session. Agents *"maintain extensive READMEs and progress files that should be updated frequently."*
- **Testing**: strong test suites, with GCC as a known-good oracle so different agents can work on different files. Test output is kept short to avoid "context window pollution".
- **Failure modes**: all agents piled onto the same bug (*"Having 16 agents running didn't help"*), and new features broke old ones.
- **Numbers**: *"Over nearly 2,000 Claude Code sessions across two weeks"*, 2 B input and 140 M output tokens, *"a total cost just under $20,000"*, and a 100,000-line compiler.

### Rewriting Bun in Rust (Bun blog, Jul 2026)

- About 50 dynamic workflows over 11 days, at peak 4 worktrees × 16 Claudes = 64 agents. The commit chart shows 6,502 commits, peaking at 695 in one hour. Preparation was "about 3 hours talking to Claude".
- **Implementer and reviewers are separate**: *"Every line of code was reviewed by two separate adversarial reviewers (also Claude)."* A reviewer's only job is to *"find bugs & reasons why the code does not work."* Implementers don't review, and reviewers don't implement.
- **Phase gates**: cargo check, then smoke tests, then the full test suite. Failing test files went "from 972 … to 23" two days after the first CI run. Commits land per crate, and a human pressed merge at the end.
- **Failure modes** (directly relevant to HQ): agents ran `git stash`, `git stash pop` and `git reset HEAD --hard` on each other's work. A slow `grep` froze disk I/O. Agents stubbed out functions to make code compile. *"The machine ran out of disk space and crashed several times anyway."*
- **Cost**: a page summary, not text I read verbatim, gives 5.9 B uncached input tokens, 690 M output tokens and about $165,000 at API prices. Treat it as unverified, but the order of magnitude matters: **this is not a one-Max-subscription workload.**

### Multi-agent research system (Anthropic, Jun 2025) and Managed Agents (Apr 2026)

- **Research system**: an orchestrator-worker setup. The lead must give each subagent an objective, an output format and boundaries, or *"agents duplicate work."* Multi-agent used about 15× the tokens of a chat. A failure mode was *"spawning 50 subagents for simple queries."*
- **Managed Agents**: infrastructure (session log, harness, sandbox, `wake(sessionId)`). It has nothing on parallel coding.

### Claude Code features

- **Worktrees** (https://code.claude.com/docs/en/worktrees): `claude --worktree <name>` / `-w` creates `.claude/worktrees/<name>/` on branch `worktree-<name>`. `.worktreeinclude` copies ignored files such as `.env`. The base is the remote default branch by default (`worktree.baseRef: "head"` uses local HEAD instead). A running agent holds a `git worktree lock`, and edits aimed at the main checkout are blocked.
- **Subagents** (https://code.claude.com/docs/en/sub-agents): `isolation: worktree` in a subagent's frontmatter gives it a temporary worktree, removed if it changed nothing.
- **Agent teams** (https://code.claude.com/docs/en/agent-teams): experimental, enabled with `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`. A shared task list (pending, in progress, completed, with dependencies) lives in `~/.claude/tasks/{team}/`. *"Task claiming uses file locking to prevent race conditions."* The docs advise 3–5 teammates, warn *"Two teammates editing the same file leads to overwrites"*, and say teams use *"significantly more tokens."*
- **Dynamic workflows** (https://code.claude.com/docs/en/workflows): a JavaScript script orchestrates subagents, *"Up to 16 concurrent agents by default"* (`CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS`, 1–256), with no mid-run user input. This is what Bun used.

## 3. What HQ already does that matches

| Technique | HQ today |
|---|---|
| A lead that hands out work | G.A.R.T.H. is the lead. `dispatch_task` (`apps/hq/src/garth-tools.ts:51`) sends self-contained instructions to an outpost's Claude Code, Codex or shell harness, and its persona tells it the harness *"has no context beyond the instruction"*. This is the research system's "objective + boundaries" rule. |
| Task records and status | Every task is in `data/hq.json` with status, result, error, `parentIds` and `topic`, and its events are in `data/tasks/<id>.jsonl`. The graph is a live view of all of it. This is richer than `current_tasks/`, but it is **HQ's** record. Agents can't read or update it, and nothing groups tasks into one job with acceptance criteria. |
| Results come back as events | `task.finished` → an `[event]` turn for G.A.R.T.H. with up to 4,000 characters of result (`apps/hq/src/garth.ts:323`). `read_tasks` reads up to 20 at once. |
| Fresh sessions and resumes | Each task is a fresh `claude -p`. `send_to_task` resumes its session, and `restart_task` starts clean. Remote tasks survive HQ restarts, and held results survive outpost loss (`apps/hq/src/tasks.ts`). |
| Not done until the work is done | The Claude adapter holds a result until the process and its background shells end (`apps/outpost/src/harness/claude.ts:122`). This is HQ's answer to "declared done too early" at the process level, though not at the level of the work's quality. |
| Agents can test their own work | `pnpm typecheck`, `pnpm test`, `tsc` and read-only git are allowed by default (`DEFAULT_ALLOWED_TOOLS`). |
| Gates before code goes live | The supervisor runs a typecheck and a boot check before HQ adopts new code, and rolls back to `refs/hq/last-good` on a crash. This is a strong, deterministic phase gate, but only for HQ's own code and only for "does it boot". |
| Verification as code | The Experts learning loop checks evidence quotes deterministically before merging (`docs/experts-plan.md`, section 6). |
| Ideas already on the wishlist | `SUGGESTIONS.md` lists **"Worktree per task"** and **"Parallel fan-out with merge"**. |

## 4. Gaps, ranked for this operator

The operator's constraints: one person, many overnight tasks, a Claude Max subscription, and no paid API spend. That rules out Bun's scale (64 agents, about $165k at API prices) and makes **reliability per task** worth more than raw parallelism. Rate-limit windows, not dollars, are the budget.

### Gap 1 — No worktree isolation (value: highest; size: S–M)

**Evidence.** Every `hq-local` task with a `cwd` in this repo edits the one working tree that HQ itself runs from. Today that tree has **255 changed or untracked paths**. Other agents' half-done work has already been swept into commits (the "stage only my files" rule exists because of it). Bun hit the same thing at scale, with agents running `git stash` and `git reset --hard` on each other. Worse, in HQ a task's edit under `apps/hq/src` **restarts HQ**, and a crash rollback reverts every watched path "whoever changed it" (README, Self-modification), which can wipe another task's in-progress edits.

**Build.**
- Add `isolate: true` to `dispatch_task`, carried through `agent.run`. When `cwd` is inside a git repo, the outpost creates `git worktree add <worktreesDir>/<taskId> -b hq/<taskId> <base>` and runs the harness there.
- The base matters. HEAD would miss the large uncommitted state, so snapshot the working tree first with the same temp-index trick the supervisor uses for `refs/hq/last-good` (`read-tree`/`add`/`write-tree`/`commit-tree`, without touching the real index) and branch from that commit.
- Copy `.env` (as `.worktreeinclude` does) and run or link `pnpm install` for `node_modules`.
- When the task ends, the outpost appends `Branch hq/<taskId>, N files changed` plus `git diff --stat` to the result and leaves the worktree in place. Nothing merges automatically.
- Add a cleanup tool or a timed sweep for worktrees of tasks ended over 7 days ago with their branch merged or abandoned.

**Simpler alternative.** Pass Claude Code's own `--worktree <taskId>` to `claude -p`. It handles the lock and blocks edits to the main checkout. But its base is the remote default branch or local HEAD, which both miss the uncommitted tree, and it only covers the Claude harness. Worth trying first as a spike.

**Risks.**
- Disk: `node_modules` per worktree, and full disks have crashed WSL before (`hq-outage-causes`). Put worktrees on the F: disk under the Debian vhdx, and refuse below a free-space floor (`local-model-fetch.ts` already has a disk guard).
- Worktree edits don't trigger the supervisor. That is the point, but someone has to merge them (Gap 5).
- A follow-up (`send_to_task`) must reuse the same worktree path.
- Codex's sandbox may refuse writes outside its workspace, so Codex needs testing separately.

**Verify.**
- A test in `apps/hq/test` with the stub `claude`: two isolated tasks write the same file. The main tree is unchanged, each branch holds its own edit, and the result names the branch.
- A real overnight task on `hq-local` edits `apps/hq/src`: HQ does not restart, and `git status` in the main tree is unchanged.

### Gap 2 — No independent verifier before "done" (value: high; size: S–M)

**Evidence.** Today a task is "done" when its own agent says so. Both Anthropic harness posts and Bun found self-review lenient: agents praise their own work, mark features passing untested, or stub functions out to get green. G.A.R.T.H. relays the result as fact.

**Build.**
- Add `verify` to `dispatch_task`: a short list of acceptance checks, such as "pnpm test passes" or "the endpoint returns X".
- When a verified task's agent finishes, HQ dispatches a **reviewer task** as a child (`parentIds`, same topic) in a fresh session. It gets the original instruction, the acceptance checks, the branch or diff and the claimed result, and is told its *only job is to find why it doesn't work* (Bun's wording). It runs with read-only tools plus test commands, and must answer in a fixed form: `VERDICT: pass|fail` plus reasons.
- The parent's `task.finished` event to G.A.R.T.H. waits for the verdict. On fail, G.A.R.T.H. gets both texts and can `send_to_task` the parent with the reviewer's findings (the generator–evaluator loop). Cap it at two rounds.
- Show the verdict on the graph node.

**Risks.**
- About double the tokens per verified task, so make it opt-in, and the default for overnight and code-changing tasks only.
- The reviewer may also be lenient. Use hard criteria and a different model where possible, for example a Codex reviewer for a Claude implementer.
- A reviewer that can edit would "fix" things, so keep it read-only.

**Verify.**
- A stub test: a reviewer that says fail sends the parent back, and one that says pass releases the event.
- A real seeded case: dispatch a task with a planted bug and a `verify` that the bug breaks, and check the reviewer catches it.

### Gap 3 — No "job": a plan file plus fan-out under one lead (value: high; size: M–L)

**Evidence.** G.A.R.T.H. can already dispatch several tasks, but nothing holds one big job's breakdown, dependencies and done-ness. The state lives in G.A.R.T.H.'s context, which compacts (`garth-compaction-freeze`) and restarts. Tasks can't see their siblings. The operator wants big things to run in parallel overnight.

**Build.**
- Add a `start_job {title, goal, tasks:[{key, title, instruction, dependsOn, verify}]}` tool.
- HQ writes `data/jobs/<jobId>.json`, Anthropic's JSON-feature-list idea, with **HQ** owning the file. Agents never edit it, which avoids the overwrite problem the "Effective harnesses" post names. HQ updates each entry's status from task events.
- HQ dispatches ready tasks itself, each isolated (Gap 1) and verified (Gap 2), all under one topic with `parentIds` following `dependsOn`, up to a concurrency cap.
- Each task's instruction gets a read-only copy of the job file's summary (goal, siblings, who owns which files), so the research system's "agents duplicate work" problem is avoided.
- G.A.R.T.H. gets one `[event]` per finished task and a final job report. The morning briefing reads the job file, not G.A.R.T.H.'s memory.

**Risks.**
- Scope: this is the biggest item, and it depends on Gaps 1, 2 and 5.
- G.A.R.T.H. tends to over-split (the "50 subagents for simple queries" failure), so cap the task count per job, with 3–6 as a default, as the agent-teams docs suggest.
- Overnight rate limits (Gap 6).

**Verify.**
- A stub-harness test with a 4-task job and one dependency: the order is right, a dependent task waits, and a failed task stops its dependents.
- A real overnight run on a non-HQ repo, judged next morning on whether the briefing matched reality.

### Gap 4 — No structured handoff when a session ends (value: medium; size: S)

**Evidence.** `restart_task` and a lost-agent retry start a fresh agent with only the instruction. Everything the first run learned is gone. A long task hit by compaction has the same problem. Both Anthropic posts and the C compiler rely on a progress file plus git history for exactly this.

**Build.**
- Add a standard footer to every instruction with `isolate` (or every Claude task): keep `HQ_PROGRESS.md` in your working directory (done, in progress, next, gotchas), update it after each step, and commit as you go when on a task branch.
- `restart_task`, a retry with `parentIds`, and any follow-up after a lost agent prepend the parent's progress file to the new instruction.
- The file lives in the worktree, so it never collides.

**Risks.** Agents may forget to update it. That is cheap to detect: warn in the result if it's missing or older than the last commit.

**Verify.** Kill a running task's agent mid-way, restart it, and check that its first events reference the progress notes and don't redo finished steps.

### Gap 5 — No merge step (value: medium, needed once Gap 1 exists; size: M)

**Build.**
- Add a `merge_task {taskId}` tool, or merge a whole job.
- It merges `hq/<taskId>` into a scratch worktree off the current tree and runs `pnpm -r typecheck` and `pnpm test` there. Only if both pass does it apply the result to the main checkout, as a patch on just that task's files, never `git add -A`.
- For HQ's own code, the existing supervisor typecheck, boot check and rollback is the final gate.
- A conflict or failure becomes a "fix the merge" child task, never a forced merge.
- Merges into the main tree run one at a time.

**Risks.**
- Applying onto a dirty tree that other agents are editing. Patch only the task's own paths, and refuse if they changed since the task's base.
- HQ restarts after each HQ-code merge, so batch merges until morning, or merge on the operator's word.

**Verify.** Two isolated tasks touch neighbouring lines. The first merges cleanly, and the second produces a fix task rather than a broken tree.

### Gap 6 — Overnight pacing against the subscription (value: medium; size: S–M; needs the operator's approval)

**Evidence.** On Max the limit is rate-limit windows, not dollars, and parallel agents drain them in proportion. HQ already measures this (`usage_status`, the orb), but the README says the usage instrument *"only reports: there are no warnings, notifications or steering of work"*. That was a deliberate choice.

**Build, if approved.**
- Add a job-level concurrency cap, default 2–3 on `hq-local`.
- Hold new dispatches from a job while the 5-hour window is above a threshold, and resume after its reset (a schedule).
- Spread work across Claude and Codex accounts where both are signed in.

**Risks.** Reverses a stated design decision, so ask first. Stale usage readings (over 30 minutes old) mean "unknown" and must not block forever.

**Verify.** A test with a fake usage reading over the threshold: dispatch waits and resumes after the reset time.

### Not recommended for now

- **Using Claude Code agent teams or dynamic workflows inside one HQ task** to get Bun-style fan-out. It works, but the inner agents are invisible in the graph and die with the outpost process. That is the same reason G.A.R.T.H. was told to dispatch only proper HQ tasks (memory `dispatch-hq-tasks-only`). Agent teams are also experimental. It is fine as a deliberate experiment, but not as HQ's design.
- **Bun-scale parallelism** (16–64 agents). It costs far beyond one Max subscription, and a single PC already crashed on disk space and I/O at that scale.
- **Agents editing a shared task file themselves** (the C compiler's `current_tasks/`). HQ is already the single writer of task state, which is strictly safer. Keep it that way, and give agents read-only copies.

## 5. Recommended first step (one overnight task)

**Opt-in worktree isolation for Claude tasks on `hq-local` (Gap 1, without merging).**

Scope for the task:

1. Add `isolate?: boolean` to `dispatch_task`, to `NewTask` and `Task` (`apps/hq/src/tasks.ts`), and to the `agent.run` and `agent.send` payloads in `packages/protocol`.
2. In `apps/outpost`, before launching:
   - If `isolate` is set and `cwd` is inside a git repo, snapshot the working tree to a commit through a temp `GIT_INDEX_FILE`, without touching the real index.
   - Run `git worktree add <dir>/<taskId> -b hq/<taskId> <snapshot>`, copy `.env`, and run `pnpm install --frozen-lockfile --offline` if there's a `pnpm-lock.yaml`. Fall back to a plain install if that fails.
   - Launch the harness with `cwd` = the worktree, and send follow-ups to the same path.
   - Choose the worktrees directory through an env var, defaulting to a folder outside the repo, and refuse with a clear error under 10 GB free.
3. When the task finishes, append the branch name and `git diff --stat` against the snapshot to the result.
4. No merge and no cleanup tool yet. List leftover worktrees in `fleet_status`.
5. Tests in `apps/hq/test` with the stub `claude`: two isolated tasks editing the same file don't touch the main tree or each other, and a non-git `cwd` still runs as before.
6. Document it in README "Harness notes".

Done means `pnpm -r typecheck` and `pnpm test` pass. Then one real isolated task on `hq-local`, editing a file under `apps/hq/src`, leaves the main tree's `git status` unchanged, does not restart HQ, and reports its branch. The verifier step (Gap 2) is the natural next night's task, since it can then review a branch rather than a shared tree.

## Sources

- Anthropic engineering index: https://www.anthropic.com/engineering
- Effective harnesses for long-running agents (2025-11-26): https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents
- Harness design for long-running application development (2026-03-24): https://www.anthropic.com/engineering/harness-design-long-running-apps
- Building a C compiler with a team of parallel Claudes (2026-02-05): https://www.anthropic.com/research/building-c-compiler
- How we built our multi-agent research system (2025-06-13): https://www.anthropic.com/research/multi-agent-research-system
- Scaling Managed Agents (2026-04-08): https://www.anthropic.com/research/managed-agents
- Rewriting Bun in Rust (2026-07-08): https://bun.com/blog/bun-in-rust
- Third-party accounts (secondary; used only to trace the claim):
  - https://www.developersdigest.tech/blog/bun-rust-rewrite-agent-fleet-case-study
  - https://towardsdatascience.com/a-harness-for-every-task-putting-a-team-of-claudes-on-one-job/ (refused fetching; only its search snippet was seen)
- Claude Code docs:
  - https://code.claude.com/docs/en/worktrees
  - https://code.claude.com/docs/en/sub-agents
  - https://code.claude.com/docs/en/agent-teams
  - https://code.claude.com/docs/en/workflows

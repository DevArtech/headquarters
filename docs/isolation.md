# Task isolation, merge-back and review

Built 2026-11-19 from the design sketch in [research/anthropic-harness-paper.md](research/anthropic-harness-paper.md) (gaps 1, 2 and 5), and approved by the operator. Code:

- `apps/outpost/src/worktree.ts`: snapshots, worktrees, status, merge and removal. It runs on the outpost, where the repo is.
- `apps/hq/src/landing.ts`: the major-change decision, the reviewer prompt, verdict parsing, and the result lines.
- `apps/hq/src/tasks.ts` (`land`, `landStep`, `landed`): the steps, run by HQ.

## The short version

- **Every claude or codex task whose cwd is inside a git repo runs in a git worktree of its own.** `dispatch_task`'s `isolate` defaults to true. `isolate: false` runs the task in the live checkout, as before. Shell tasks are never isolated, and a task with no repo at its cwd runs as it always did.
- When the task **succeeds**, HQ **merges its changes back** into the main working tree automatically, touching only the files it changed.
- A **mission-critical change** is first checked by an **independent, read-only reviewer** task: code in credentials, auth, tokens, secrets, payments, the pilot, the protocol, restart/rollback or the merge code. Size alone no longer triggers a review, and docs never do (the operator, 2026-11-21). Everything else skips review.

## Isolation

When a task starts (`agent.run` with `isolate: true`), the outpost does the following:

1. Finds the repo at the task's cwd. If the task gives no cwd, it uses the outpost's own folder. It skips isolation when there is no repo, when the repo is the home directory or `/`, when the cwd is inside another worktree, or when the cwd is inside an ignored folder such as `data/`.
2. **Snapshots the current working tree** into a commit. The commit holds tracked files with their uncommitted changes, plus untracked files that aren't ignored. It is built in a *copy* of the index (`GIT_INDEX_FILE`, then `add -A`, `write-tree` and `commit-tree` with HEAD as the parent). The main tree, its real index, HEAD, branches and the stash list are never touched. Ignored files (`node_modules`, `data/`, `.env`) are not in it.
3. `git worktree add -b hq/<taskId> ~/.local/share/hq-worktrees/<taskId> <snapshot>`. Hooks are off for every git call (`core.hooksPath=/dev/null`). The folder is `HQ_WORKTREES_DIR`, which defaults to `~/.local/share/hq-worktrees`, and is outside the repo.
4. Brings over what git doesn't carry:
   - **`.env` files** are copied.
   - **`node_modules` are linked, not installed.** For each `node_modules` in the main checkout, the worktree gets a real folder. pnpm's symlinks are copied as they are, and they are relative, so a workspace package (`@hq/protocol`) resolves to the *worktree's* copy. Everything else (the `.pnpm` store and any real package folder) is an absolute link to the main checkout's. Creating one takes about 0.3 s and 37 MB for this repo. `pnpm -r typecheck` (6.7 s) and the tests run in it unchanged.
5. Runs the harness in the worktree at the **same relative cwd**, and records `<root>/<taskId>.json`. The task gets `worktree: { branch, path, base }`, plus a status event saying `isolated: worktree … on branch …`.

### Dependencies can't change inside a worktree

Because the `.pnpm` store is the main checkout's own, a `pnpm install` in a worktree rewrites or prunes the packages the live checkout runs on (it did, on 2026-11-21). So every claude or codex process whose cwd is inside `HQ_WORKTREES_DIR` gets `<HQ_WORKTREES_DIR>/.guard/bin` first on its PATH (`apps/outpost/src/pnpm-guard.ts`). It holds `pnpm`, `npm` and `npx` wrappers, written once per outpost start and again if one goes missing.

- **Refused**, with exit 1: `install`/`i`, `add`, `remove`/`rm`/`uninstall`/`un`, `update`/`up`/`upgrade`, `prune`, `dedupe`, `link`/`ln`, `unlink`, `import`, `rebuild`/`rb`, `fetch`, `install-test`, `patch-commit` and `patch-remove`. That holds through `-r`, `-w`, `--filter`/`-F` and `-C`/`--dir`. npm's install, ci, uninstall, update, prune, dedupe, link and rebuild are refused too, as are `npx pnpm …`, `npm exec pnpm …` and `pnpm dlx pnpm …`. The message: *is refused in an HQ task worktree. Its node_modules are linked to the main checkout's, so changing dependencies here would change the live checkout too. Edit package.json (and pnpm-lock.yaml if you can) and say so in your summary: the install happens in the main checkout after the merge (HQ or G.A.R.T.H. runs it).*
- **Everything else passes through to the real binary unchanged**: `run`, `exec`, `test`, `-r typecheck`, `--version`, `list`, `why`, and so on. PATH is kept, so a script that runs `pnpm install` is refused too.
- **The cwd decides, at every launch.** That covers first runs, follow-ups, restarts and old worktrees, with no per-worktree step that could be skipped. A reviewer runs in the worktree, so it gets the guard as well. `isolate: false` tasks in the main checkout, and tasks outside git, are unchanged.
- **If the wrappers can't be written**, the task still starts, without them, and the outpost logs `WARNING: could not write the pnpm guard` on every launch.
- **It guards against accidents, not on purpose.** The real binary called by its full path, `corepack pnpm`, `npx -c '…'`, or a `cd` into the main checkout all get past it. A first word the guard doesn't know is taken as a script name, so `pnpm tsx x.ts install` is refused. Use `pnpm exec tsx x.ts install` for that.

It refuses, failing the task with a clear error, when the disk has less than `HQ_WORKTREE_MIN_FREE_GB` free (5 by default), because a full disk has crashed WSL before. `HQ_ISOLATE=0` in an outpost's environment turns isolation off on that outpost. The test sandbox does this.

**Follow-ups** (`send_to_task`) run in the same worktree. If it has been merged and removed, a new one is made at **the same path** from the tree as it is now, so `claude --resume` finds its session. That run then lands like the first one. A task that ran in place, because it had no repo or dates from before worktrees, keeps running in place. **`restart_task`** makes a fresh worktree. Whenever a new worktree replaces an old one, the old branch is renamed to `hq/<taskId>-<timestamp>`, never deleted.

## Landing: what happens when the agent finishes

The task stays `running`, with `landing.stage` set, until its work has landed. Only then does it finish (`done` or `failed`), and only then does G.A.R.T.H. get its event. Each step can be repeated safely. If HQ restarts in the middle, the task waits, and the next `hello` from its outpost carries it on. A merge asked for twice answers the same.

1. **checking** (`worktree.status`): the outpost commits the worktree's state onto `hq/<taskId>`, in the worktree's own index, never the main one. It then lists what changed since the snapshot, as files and lines.
   - The task **failed**: nothing is merged. The worktree and branch stay, and the error ends with `Changes kept on branch hq/<id> (worktree …): the task failed, so its N changed file(s) were not merged`.
   - **Nothing changed**: the worktree and branch are removed.
   - Otherwise the change is either **major** (go to reviewing) or **small** (go to merging).
2. **reviewing**: the reviewer task is described [below](#review).
3. **merging** (`worktree.merge`): the diff from snapshot to final state, `--no-renames`, is applied to the main tree **one file at a time with a 3-way merge**:
   - If the main tree still has the snapshot's version, the task's version is written.
   - If it already has the task's version, the file is left alone.
   - If someone else changed the file meanwhile, `git merge-file` merges the two. Edits to different parts of the file both survive.
   - **Any conflict, in any file, means nothing is applied.** The worktree and branch stay, and the result says `Changes kept on branch hq/<id> (worktree …): conflict in X. Nothing was applied to the main working tree.` The task still ends `done`: its work was fine, it just couldn't merge.
   - On success the result ends with `Merged back into the main working tree: N file(s) from branch hq/<id>: a, b.` The worktree is removed, and the **branch is kept** as a record. Undo it with `git diff <base> hq/<id> | git apply -R`, where `<base>` is the task's `worktree.base`.
   - Only the task's files are written: never `git add`, never a commit to the main branch, never a push. The main index is untouched. All the writes happen in one burst, so a merge into `apps/hq` restarts HQ **once**, through the supervisor's normal typecheck and boot-check gates.

## Review

A change is **major**, and reviewed before it merges, if any of these hold:

- the task was dispatched with `review: true`;
- it changed **8 or more files**, or **400 or more lines** (added plus removed);
- it touched a **sensitive area**. Paths are matched in `landing.ts` `SENSITIVE`, and the list leans wide, because a false match costs one review: credentials, auth, tokens, secrets and `.env`, payments, the pilot, `packages/protocol`, the restart and rollback machinery (`scripts/supervise*`, `deploy.ts`, `apps/outpost/src/code.ts`, anything named restart or rollback), and the merge code itself (`worktree.ts`, `landing.ts`, `tasks.ts`).

`review: false` opts out, even for a mission-critical change.

The reviewer is a **fresh Claude task**:

- **Title and placement:** it is titled `Review: <title>`, has `parentIds: [task]` so it hangs under the task in the graph, uses the same topic and outpost, and has `reviewOf` set.
- **Where it runs:** in the task's worktree, with `isolate: false`.
- **Read-only:** it runs with `readOnly`, which means the `default` permission mode (nothing can approve a prompt under `-p`). Only these are allowed: Read, Grep and Glob; pnpm typecheck and test; `node --import tsx --test`; tsc; git status, diff, log and show. Edit, Write, MultiEdit and NotebookEdit are named as disallowed. This holds whatever `CLAUDE_ARGS` or the task's own `allowedTools` say.
- **Prompt:** kept short to keep its cost down. It holds the instruction (up to 6,000 characters), the agent's summary marked as a claim (up to 1,500), the base and final commits, and the changed-file list. The reviewer reads the diff itself with `git diff`. Its one job is to find why the work is wrong or incomplete: read the diff, check it against the instruction, and run the typecheck and tests.
- **Verdict:** a last line of JSON, `{"verdict":"pass"|"fail","findings":[…]}`.
- **What happens next:**
  - **Pass**: merge, and the result says `after review (passed by <reviewerId>)`.
  - **Fail**: no merge. The task **fails**. Its error is `Review failed (reviewer task …):` followed by the findings, then the kept-on-branch line. Its result keeps the agent's own summary. G.A.R.T.H. gets the findings in its event, and can `send_to_task` the task to fix them. The follow-up runs in the same worktree and lands again.
  - **No verdict, a failed reviewer, or a cancelled review**: treated as not passed. Nothing is merged.
- **No double events:** the reviewer's own finish sends no event to G.A.R.T.H. and no phone push. The reviewed task's event carries the verdict.

## Remote outposts

The same code runs on every outpost once it has been updated (`update_outpost`):

- An outpost **with git** isolates and merges in its own checkouts.
- A cwd **without a repo** runs in place.
- **Older outposts** ignore `isolate`. They never answer with a worktree, so HQ treats their tasks as not isolated and runs no merge step. Nothing breaks, but nothing is isolated either.
- An outpost **without git at all** finds no repo, and runs in place.

## Not done yet

- **Sweeping old kept worktrees and branches.** Failed, conflicted or rejected work stays until someone merges or removes it. `git worktree list` and `git branch --list 'hq/*'` show it, and so does `ls ~/.local/share/hq-worktrees`. Merged branches are kept too, as a record.
- **Merge of a kept branch on request.** For now: fix it with a follow-up (`send_to_task`), which re-lands it, or resolve by hand.
- **Agents still run as the same user.** A worktree is a convention the agent follows, not a sandbox: an agent that `cd`s into the main checkout can still edit it.
- **A merge's typecheck.** The merge runs no typecheck or tests of its own. The reviewer (mission-critical changes) and the supervisor's gates (HQ's own code) are the checks.

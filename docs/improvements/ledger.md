# Headquarters improvement ledger

Rounds of improvements to Headquarters: proposed, approved by the operator, implemented, then on to the next round.

This file replaces the old ledger in `~/Documents/research/hq-improvements`, which macOS now blocks. It was written from `git log` and a summary from the operator, without reading the old folder. **Older detail lives in that unreachable old ledger**: proposals in full, reasoning and per-item notes aren't here.

Much of rounds 1 to 4 reached git only on 2026-11-01, in commits by feature (`69e8b0f` to `0db30e1`), so `git log` doesn't date those rounds or separate them by round.

## Rounds 1-2

Done:

- Token auth
- Slim snapshots
- Remote tasks survive restarts
- Schedules
- `update_outpost`
- Restart-safe supervisor
- Agents can typecheck and test
- Token-mismatch alerts

## Round 3

- Laya evaluation: **shelved**. The scripts and report are in `scripts/laya-eval/`.
- Outposts remembered across restarts: done.

## Round 4

Done:

- Message outbox
- `pnpm test` suite
- Stalled-turn watchdog. The operator finished this by hand. **Do not re-dispatch it.**
- Login service with hang detection and safe mode
- Task events in jsonl with retention and backups
- Boot check before restarts

## Rejected

- Built-in HTTPS
- Twilio SMS

## Round 5

Proposed 2026-11-01.

| # | Item | Status |
|---|---|---|
| 1 | Every turn answers | Done in code; a real call and a real phone are still to verify it |
| 2 | Tasks not done until the work finishes | Done in code; a real task with a background `sleep 120` and `update_outpost` for the Spark are still to verify it |
| 3 | Commit the working tree, checkpoint-based rollback, and move this ledger into the repo | Approved; this work |
| 4 | Warm the brain on calls, with a first-reply timeline | Not approved so far |
| 5 | Spark alert when HQ goes dark | Not approved so far |

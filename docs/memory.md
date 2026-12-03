# Headquarters' memory

`apps/hq/src/memory.ts` keeps a leak from ending in an abort. An abort skips the final save and cuts off whatever is running.

## Where things are

| What | Where | Notes |
|---|---|---|
| Memory log | `data/memory.jsonl`, then `data/memory.jsonl.1` | About every 5 minutes. Rotates at 1 MB, so at most 2 MB, roughly six weeks. Figures and counts only. |
| What it has done | `data/memory-guard.json` | Restart times, warnings, and the last snapshot's result. It survives restarts, which is what stops a loop. |
| Heap snapshot | `~/.hq-secrets/heap-snapshots/latest.heapsnapshot` (or under `HQ_SECRETS_DIR`) | Directory mode 700, file mode 600. Latest only. |

**A heap snapshot holds every secret HQ has in memory.** Don't copy it into the repo, `data/` or a chat. Open it in Chrome DevTools (Memory tab) on this machine, and delete it when you're done.

## Reading the log

Each line has `heapUsed`, `heapTotal`, `external`, `arrayBuffers`, `rss` and `limit`, plus:

- `afterGc`: the heap as the last full collection left it. **This is the figure to watch.** `heapUsed` is mostly garbage between collections.
- `ui`: pages connected, bytes queued for them (`queuedBytes`, `maxQueuedBytes`), pages `behind`, messages `skipped`, pages `cutOff`.
- `tasks`, `agents`, `notifications`, `channels`, `transcript`, `queuedTurns`, `calls`, `handles`.

Lines with an `event` field record what the watch did, such as `snapshot_ok`, `restart_requested`, `restart_blocked` or `warned`.

`afterGc` climbing while `ui.queuedBytes` stays small means a leak this fix doesn't cover. The snapshot is the place to look.

## What happens at each level

Levels are fractions of V8's reported heap limit, and use the heap as the last full collection left it.

| Level | Action |
|---|---|
| 60% | One snapshot, if nothing is running. At most one every 6 hours. Skipped, with the reason recorded, above 85%, without twice the heap free in memory and on disk, or if the supervisor can't hold its watchdog. |
| 75% | A drained restart. It never interrupts a live call or a running turn. New turns are held and saved while a running turn ends, and a call starting lets them go at once. |
| 90% | One warning per incident, on the phone too, saying plainly what is in the way. From here an agent working in this repo no longer holds the restart, as it survives one. |

**Back-off:** no restart in the first 10 minutes after a boot, 30 minutes after a memory restart, then doubling for each one in the last 24 hours. If the heap is back at 75% within 2 hours of a memory restart, the operator is told, at most once every 6 hours.

**A blocked restart:** if a typecheck or trial boot refuses the restart, HQ stays on its current code, releases its turns and tries again after the back-off.

## The snapshot and the watchdog

`v8.writeHeapSnapshot` blocks the event loop for longer than the 90 s hang watchdog in `scripts/supervise.mjs` allows. HQ sends `{type:"blocking", ms}` and only starts once the supervisor answers `{type:"blocking_ok"}`. The watchdog then waits out that time, at most 20 minutes. While it writes, HQ answers nothing, including Twilio's webhooks.

## After updating

**The supervisor doesn't reload itself.** `supervise.mjs` is not in its own watch list, so a running one stays on its old code until the service restarts. Until then:

- no snapshots: the supervisor can't hold its watchdog, and the log records that
- restarts still work: HQ drains itself and exits 75, without the typecheck or trial boot

## The leak this was built for

`ws` keeps what a socket hasn't taken as strings on the JavaScript heap, and every state change sent each page a full snapshot of about 2 MB. A page that stopped reading therefore held every snapshot since, without limit. `apps/hq/src/api.ts` now stops sending to a page with more than 16 MB queued. It sends the latest state once the page drains, and cuts the page off if it takes nothing for 60 s. The page reconnects by itself.

Tests: `apps/hq/test/memory.test.ts`.

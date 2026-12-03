#!/usr/bin/env bash
# The one way a pilot starts, for pilot_start (pilot.ts) and the order-lunch skill (lunch.sh) alike. See docs/pilot-human-check.md.
#   bash pilot-launch.sh <session> <goal-file> <pid-file> <out-file>
# It records the run in <log dir>/<session>.launches.jsonl (its id, start, PID and the channel that asked for it), puts the human-check
# rules at the top of the goal and the gate's claude first on PATH (pilot-gate.ts prepare), writes its own PID, then becomes the runner.
# If the gate can't be set up, no pilot starts, and the record says so. HQ announces every recorded run once it has ended.
#   HQ_PILOT_SCRIPT   the runner (default ~/cua-win/pilot.mjs)
#   HQ_PILOT_LOG_DIR  where the pilot's log and gate file live (default $HQ_DATA_DIR/pilot-logs, or the repo's data/pilot-logs)
#   HQ_PILOT_CHANNEL  the channel the run's end is told in (pilot_start sets it); else HQ_CHANNEL, which G.A.R.T.H.'s shell has, so a
#                     skill it runs (lunch.sh) passes it on without knowing; else none, and HQ tells "general"
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SESSION=${1:?session} GOAL=${2:?goal file} PIDFILE=${3:?pid file} OUT=${4:?out file}
[[ "$SESSION" =~ ^[A-Za-z0-9][A-Za-z0-9-]{0,31}$ ]] || { echo "not a session name: $SESSION" >&2; exit 2; }
RUNNER=${HQ_PILOT_SCRIPT:-$HOME/cua-win/pilot.mjs}
NODE=${HQ_PILOT_NODE:-$(command -v node)}
LOGDIR=${HQ_PILOT_LOG_DIR:-${HQ_DATA_DIR:-$(cd "$HERE/../../.." && pwd)/data}/pilot-logs}
RUNDIR=$(cd "$(dirname "$GOAL")" && pwd)
CHANNEL=${HQ_PILOT_CHANNEL:-${HQ_CHANNEL:-}}
[[ "$CHANNEL" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || CHANNEL=
NAME=${SESSION,,}
AT=$(date +%s%3N)
ID="$AT-$$"
mkdir -p "$LOGDIR"
LAUNCHES="$LOGDIR/$NAME.launches.jsonl"
# before anything can fail, so even a pilot that never starts is told
printf '{"id":"%s","at":%s,"pid":%s%s}\n' "$ID" "$AT" "$$" "${CHANNEL:+,\"channel\":\"$CHANNEL\"}" >> "$LAUNCHES"
chmod 600 "$LAUNCHES" 2> /dev/null || true
# pilot_start's wait for the browser gave up: recorded, so it's told, and nothing starts
if [ "${HQ_PILOT_NOT_STARTED:-}" = browser ]; then
  printf '{"id":"%s","failed":"browser"}\n' "$ID" >> "$LAUNCHES"
  exit 1
fi
if ! BIN=$("$NODE" --no-warnings "$HERE/pilot-gate.ts" prepare --session "$SESSION" --goal "$GOAL" --log-dir "$LOGDIR" --run-dir "$RUNDIR" 2> "$OUT.err"); then
  echo "the pilot's human-check gate couldn't be set up, so no pilot was started" >> "$OUT.err"
  printf '{"id":"%s","failed":"gate"}\n' "$ID" >> "$LAUNCHES"
  exit 1
fi
# The runner is this process after exec, so it keeps $$ and its start time. While it lives, <log dir>/_handoff-control/<session>.alive
# names it: "<pid> <start time>", the start time in clock ticks since boot as /proc/<pid>/stat has it (field 22). The operator's input
# worker (handoff-input.ps1) reads it before every step it puts into the VM and then looks at the process itself, through /proc: no
# such process, a zombie, or another start time (a reused PID) is a dead runner, whether or not the file has gone yet.
RUNNER_PID=$$
STAT=$(< "/proc/$RUNNER_PID/stat")
read -r -a STAT_F <<< "${STAT##*) }"
RUNNER_START=${STAT_F[19]:-}
if ! [[ "$RUNNER_START" =~ ^[0-9]+$ ]]; then
  echo "the runner's start time couldn't be read, so no pilot was started" >> "$OUT.err"
  printf '{"id":"%s","failed":"gate"}\n' "$ID" >> "$LAUNCHES"
  exit 1
fi
echo $$ > "$PIDFILE"
ALIVE="$LOGDIR/_handoff-control/$NAME.alive"
mkdir -p "$LOGDIR/_handoff-control"
chmod 700 "$LOGDIR/_handoff-control" 2> /dev/null || true
( umask 077; printf '%s %s\n' "$RUNNER_PID" "$RUNNER_START" > "$ALIVE.$RUNNER_PID.tmp" ) && mv -f "$ALIVE.$RUNNER_PID.tmp" "$ALIVE"
# The runner's end: first the alive file goes, with a plain rm and nothing started before it, so the worker stops at its next step;
# then its human check ends and the operator's control token is revoked (pilot-gate.ts ended), not at HQ's next look. Woken by the
# kernel through a pidfd where python3 has one, else a 100 ms look. A newer run's file (another PID in it) is left alone. The file is
# tidying: the worker's own look at the process is what stops input the moment the runner exits, before this has run.
(
  exec < /dev/null > /dev/null 2>&1
  python3 -c 'import os, select, sys; fd = os.pidfd_open(int(sys.argv[1])); select.select([fd], [], [])' "$RUNNER_PID" ||
    while kill -0 "$RUNNER_PID"; do sleep 0.1; done
  was=
  { read -r was _ < "$ALIVE"; } 2> /dev/null || true
  [ "$was" != "$RUNNER_PID" ] || rm -f "$ALIVE"
  "$NODE" --no-warnings "$HERE/pilot-gate.ts" ended --dir "$LOGDIR" --session "$SESSION"
) &
disown 2> /dev/null || true
cd /tmp
PATH="$BIN:$PATH" exec "$NODE" "$RUNNER" "$SESSION" "$GOAL" > "$OUT" 2>> "$OUT.err" < /dev/null

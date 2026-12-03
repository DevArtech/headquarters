#!/usr/bin/env bash
# Runs one Nth Cafe order: a fresh Windows session, its censor, and one pilot. See SKILL.md.
#   lunch.sh start "11:40 AM" [items-file] | start --resume correction-file | wait | status | stop | close
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
SESSION=${LUNCH_SESSION:-lunch}
URL='https://delivery.zipthruordering.com/cmp/?storeid=nvdnthcf#'
RUN=$HOME/cua-win/run
PILOT=${LUNCH_PILOT:-$HOME/cua-win/pilot.mjs} # the override is for testing this script without a real pilot
GOAL=$RUN/$SESSION-goal.txt
OUT=$RUN/$SESSION.out
PILOT_PID=$RUN/$SESSION.pilot.pid
DAEMON_LOG=$RUN/daemon-$SESSION.log
PS=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
MAIN_LUNCH='   a. A half deli sandwich, made to order, with: sliced sourdough bread, mayo, cheddar, pepperoncini, ham, salami, toasted. Nothing else on it, and no pistou.
   b. A side of curly fries.'
mkdir -p "$RUN"

ps1() { timeout 90 "$PS" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "& D:\\HQ-VMs\\scripts\\$1 -Name $SESSION" 2>&1 | tr -d '\r' | tail -1; }
alive() { [ -s "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }
pilot_alive() { alive "$PILOT_PID"; }
censor() { (cd "$REPO" && pnpm -C apps/hq exec tsx src/censor-daemon.ts --session "$SESSION" "$@"); }

# The pilot's start is detached and records its own PID, so a Headquarters restart can't kill it or lose track of it. It goes through
# pilot-launch.sh, as pilot_start's does: the human-check rules and gate (docs/pilot-human-check.md) are set up there for every pilot.
launch() {
  : > "$OUT"
  HQ_PILOT_SCRIPT="$PILOT" HQ_PILOT_LOG_DIR="${HQ_DATA_DIR:-$REPO/data}/pilot-logs" \
    setsid nohup bash -c 'until grep -q "sampling (browser up)" "$1"; do sleep 3; done; sleep 6; exec bash "$2" "$3" "$4" "$5" "$6"' _ \
    "$DAEMON_LOG" "$REPO/apps/hq/src/pilot-launch.sh" "$SESSION" "$GOAL" "$PILOT_PID" "$OUT" > /dev/null 2>&1 < /dev/null &
  disown
}

stop_pilot() {
  if pilot_alive; then kill "$(cat "$PILOT_PID")" || true; fi
  rm -f "$PILOT_PID"
}

close_session() {
  stop_pilot
  # by its exact arguments, read with awk: the pattern is in this file, not on this script's command line, so nothing here matches itself
  ps -eo pid,args | awk -v want="censor-daemon.ts --session $SESSION --url" 'index($0, want) && $2 !~ /awk/ { print $1 }' | xargs -r kill || true
  ps1 Remove-Session.ps1 || true
  censor --forget 2>&1 | tail -1 || true
}

case "${1:-}" in
  start)
    pilot_alive && { echo "a pilot is already running: stop it first" >&2; exit 1; }
    if [ "${2:-}" = "--resume" ]; then
      [ -s "${3:-}" ] || { echo "start --resume needs a file with the correction" >&2; exit 1; }
      { echo "An earlier pilot was stopped partway through this same order, so look at the screen first and carry on from where it is; the page is as it left it. The operator's correction:"; cat "$3"; echo; cat "$GOAL"; } > "$GOAL.next"
      mv "$GOAL.next" "$GOAL"
      echo "sampling (browser up)" >> "$DAEMON_LOG"
      launch
      echo "pilot resuming on the same session"
      exit 0
    fi
    TIME=${2:?give the pickup time, such as "11:40 AM"}
    [[ "$TIME" =~ ^[0-9]{1,2}:[0-9]{2}\ (AM|PM)$ ]] || { echo "the time should look like 11:40 AM" >&2; exit 1; }
    ITEMS=$MAIN_LUNCH
    if [ -n "${3:-}" ]; then ITEMS=$(sed 's/^/   - /' "$3"); fi
    TIME="$TIME" ITEMS="$ITEMS" python3 - "$HERE/goal.md" "$GOAL" <<'PY'
import os, sys
goal = open(sys.argv[1]).read().replace("{{TIME}}", os.environ["TIME"]).replace("{{ITEMS}}", os.environ["ITEMS"])
open(sys.argv[2], "w").write(goal)
PY
    close_session > /dev/null 2>&1 || true
    ps1 New-Session.ps1
    : > "$DAEMON_LOG"
    (cd "$REPO" && setsid nohup pnpm -C apps/hq exec tsx src/censor-daemon.ts --session "$SESSION" --url "$URL" >> "$DAEMON_LOG" 2>&1 < /dev/null & disown)
    launch
    echo "session up; the pilot starts when its browser is ready"
    ;;
  wait)
    # until a pilot has started and ended, or nothing has appeared within 10 minutes
    for _ in $(seq 1 120); do [ -s "$PILOT_PID" ] && break; sleep 5; done
    while pilot_alive; do sleep 5; done
    tail -n 45 "$OUT" | cut -c1-600
    ;;
  status)
    if pilot_alive; then echo "pilot running"; else echo "no pilot running"; fi
    tail -n 4 "$REPO/data/pilot-logs/$SESSION.jsonl" 2>/dev/null | cut -c1-240
    ;;
  stop)
    stop_pilot
    echo "pilot stopped; the session is still up"
    ;;
  close)
    close_session
    ;;
  *)
    sed -n 2,3p "$0" >&2
    exit 2
    ;;
esac

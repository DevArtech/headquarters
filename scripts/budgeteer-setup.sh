#!/usr/bin/env bash
# Saves the operator's Budgeteer API tokens for G.A.R.T.H.'s budgeteer tool (docs/budgeteer.md). Safe to run again.
#   scripts/budgeteer-setup.sh          asks for the Read token, then the Read-and-write token
#   scripts/budgeteer-setup.sh read     only the Read token
#   scripts/budgeteer-setup.sh write    only the Read-and-write token
# Make each token first in Budgeteer: Settings → API tokens (it is shown once). Paste it at the prompt: nothing is shown as you type, and
# Enter alone keeps the token HQ holds. Each one is checked against Budgeteer on the tailnet (http://budgeteer, or HQ_BUDGETEER_URL) with
# the right scope before it is sealed in HQ's credential store. Run it on the Headquarters machine as HQ's user, without tracing (no
# `bash -x`, no `set -x`). apps/hq/src/budgeteer-save-token.ts does the work; the token is never in a shell variable, argv or the
# environment.
set -euo pipefail
case "$-" in *x*) echo "refusing to run with tracing on (set -x / bash -x); run it plainly" >&2; exit 1 ;; esac
here="$(cd "$(dirname "$0")" && pwd)"
args=()
slot=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    read|write|both) slot="$1"; shift ;;
    --env-root) [ "$#" -ge 2 ] && [ -d "$2" ] || { echo "--env-root needs a checkout directory" >&2; exit 2; }; args+=(--env-root "$(cd "$2" && pwd)"); shift 2 ;;
    *) echo "usage: $0 [read|write|both] [--env-root <checkout whose .env HQ runs with>]" >&2; exit 2 ;;
  esac
done
# Without --env-root, this checkout's own .env must exist: a task worktree has none, and its store settings may differ from HQ's
if [ "${#args[@]}" -eq 0 ] && [ ! -f "$here/../.env" ]; then
  echo "refusing: no .env next to this checkout ($here/..). Run it from the main Headquarters checkout, or pass --env-root <that checkout>" >&2; exit 2
fi
if [ ! -t 0 ]; then echo "refusing: run it in a terminal, so the tokens can be typed hidden" >&2; exit 2; fi

cd "$here/../apps/hq"
exec node --import tsx src/budgeteer-save-token.ts ${slot:+"$slot"} "${args[@]}"

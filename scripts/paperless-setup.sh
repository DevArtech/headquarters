#!/usr/bin/env bash
# G.A.R.T.H.'s Paperless account, permissions and token (docs/credentials.md, "Paperless"). Safe to run again. Every run makes or keeps
# the garth user, its group garth-api with every permission the tools need ("view user" included) and its workflow, in the Paperless pod
# as Paperless's admin (manage.py shell). Then:
#   scripts/paperless-setup.sh   HQ's saved token works: keeps it, checks garth's access through HQ's client, says "ok"
#                                HQ has none: makes a token, saves it in HQ and checks it
#                                HQ's token doesn't work: says so and exits non-zero, changing nothing (fix it by hand, docs/credentials.md)
# There's no automatic rotation. Run it on the Headquarters machine as HQ's user, without tracing (no `bash -x`, no `set -x`): it writes
# HQ's sealed credential store. apps/hq/src/paperless-save-token.ts does the work; it runs scripts/paperless-setup.py in the Paperless pod
# and talks to it over the pod's stdin and stdout, so the token is never printed, and never in a shell variable, argv or the environment.
set -euo pipefail
case "$-" in *x*) echo "refusing to run with tracing on (set -x / bash -x); run it plainly" >&2; exit 1 ;; esac
here="$(cd "$(dirname "$0")" && pwd)"
export KUBECONFIG="${KUBECONFIG:-$HOME/artzima-iac/.private/runtime/tofu/out/kubeconfig}"
export KUBECTL="${KUBECTL:-$HOME/.local/share/artzima-tools/bin/kubectl}"
# --env-root <checkout>: read that checkout's .env files (from a task worktree, which has none, pass the main checkout's, or HQ's token
# may not be found and a new one would be made in place of the one HQ runs with)
args=()
if [ "$#" -eq 2 ] && [ "$1" = "--env-root" ] && [ -d "$2" ]; then args=(--env-root "$(cd "$2" && pwd)")
elif [ "$#" -ne 0 ]; then echo "usage: $0 [--env-root <checkout whose .env HQ runs with>]   (there's no automatic rotation, see docs/credentials.md)" >&2; exit 2; fi
# Without --env-root, this checkout's own .env must exist: a task worktree has none, and running there would make a new token in place
# of the one HQ runs with, breaking the running HQ.
if [ "${#args[@]}" -eq 0 ] && [ ! -f "$here/../.env" ]; then
  echo "refusing: no .env next to this checkout ($here/..). Run it from the main Headquarters checkout, or pass --env-root <that checkout>" >&2; exit 2
fi

cd "$here/../apps/hq"
exec node --import tsx src/paperless-save-token.ts "${args[@]}"

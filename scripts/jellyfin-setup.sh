#!/usr/bin/env bash
# One Jellyfin API key for Headquarters (docs/jellyfin.md). Safe to run again: if HQ already holds a key it only checks it.
#   scripts/jellyfin-setup.sh <operator's Jellyfin user id> [--env-root <checkout whose .env HQ runs with>]
# Otherwise it makes (or finds) an API key named "Headquarters" in Jellyfin, through the lab's pod, and saves it in HQ's sealed
# credential store (a login with use jellyfin). Run it on the Headquarters machine as HQ's user, without tracing (no `bash -x`): the
# key travels only over the pod's stdout pipe into HQ's process and the sealed store, never printed, in argv, the environment or a file.
set -euo pipefail
case "$-" in *x*) echo "refusing to run with tracing on (set -x / bash -x); run it plainly" >&2; exit 1 ;; esac
here="$(cd "$(dirname "$0")" && pwd)"
export KUBECONFIG="${KUBECONFIG:-$HOME/artzima-iac/.private/runtime/tofu/out/kubeconfig}"
export KUBECTL="${KUBECTL:-$HOME/.local/share/artzima-tools/bin/kubectl}"
if [ "$#" -lt 1 ]; then echo "usage: $0 <Jellyfin user id> [--env-root <checkout>]" >&2; exit 2; fi
if [[ " $* " != *" --env-root "* ]] && [ ! -f "$here/../.env" ]; then
  echo "refusing: no .env next to this checkout ($here/..). Run it from the main Headquarters checkout, or pass --env-root <that checkout>" >&2; exit 2
fi
cd "$here/../apps/hq"
exec node --import tsx src/jellyfin-setup.ts "$@"

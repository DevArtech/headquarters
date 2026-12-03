#!/bin/bash
# Runs a Python script inside the lab's recs pod, where JELLYFIN_URL and the lab's JELLYFIN_API_KEY are in the environment.
# usage: scripts/jellyfin-pod.sh script.py
export KUBECONFIG="${KUBECONFIG:-/home/devartech/artzima-iac/.private/runtime/tofu/out/kubeconfig}"
export PATH="$HOME/.local/share/artzima-tools/bin:$PATH"
exec kubectl -n media exec -i deploy/recs -- python3 -I - < "$1"

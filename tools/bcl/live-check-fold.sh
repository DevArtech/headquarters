#!/usr/bin/env bash
# Phase 3 live check (uses a few small haiku requests on the Claude Code login): a throwaway release bcl on 8796 with
# folding on and tight limits; Claude Code reads six logs one by one, then is asked for a fact from an early one, which
# by then is folded away. Nothing secret is printed: the secret and the key stay in the environment.
# Folds are made only from a model's summaries, so it needs one: BCL_LIVE_SUMMARISER, a JSON object
# {"url": "http://127.0.0.1:<port>/v1/chat/completions", "model": "...", "key": "..."} (loopback only: HQ's proxy to the
# local model while the Spark is up). It is handed to bcl over /__bcl/control and never printed.
#   cargo build --release --locked && BCL_LIVE_SUMMARISER='{...}' bash live-check-fold.sh
# Then read target/live/requests.jsonl: "fold" (new, folds, merged, held, error, images_*), "fold_rejected", status
# and usage.
set -euo pipefail
if [ -z "${BCL_LIVE_SUMMARISER:-}" ]; then
  echo "BCL_LIVE_SUMMARISER is needed (folds are made only from a model's summaries)" >&2
  exit 2
fi
here="$(cd "$(dirname "$0")" && pwd)"
dir="$here/target/live"
rm -rf "$dir"
mkdir -p "$dir/work"
BCL_SECRET="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
export BCL_SECRET
key="$(printf 'bcl-session:live-check' | openssl dgst -sha256 -hmac "$BCL_SECRET" -hex | sed 's/^.*= //')"
"$here/target/release/bcl" --listen 127.0.0.1:8796 --log "$dir/requests.jsonl" --elide --fold --fold-db "$dir/folds.db" \
  --keep-turns 1 --soft-limit-tokens 100000000 --fold-soft-limit-tokens 10000 --fold-chunk-tokens 2000 2> "$dir/stderr.txt" &
pid=$!
trap 'kill $pid 2>/dev/null || true' EXIT
sleep 0.5
# the secret goes in a header file (mode 0600), not an argument
(umask 077; printf 'x-bcl-secret: %s\n' "$BCL_SECRET" > "$dir/ctl-headers")
printf '{"summariser": %s}' "$BCL_LIVE_SUMMARISER" | curl -sf -o /dev/null -X POST -H @"$dir/ctl-headers" \
  -H 'content-type: application/json' --data-binary @- http://127.0.0.1:8796/__bcl/control \
  || { rm -f "$dir/ctl-headers"; echo "bcl refused the summariser (it must be http:// on loopback)" >&2; exit 2; }
rm -f "$dir/ctl-headers"
unset BCL_SECRET BCL_LIVE_SUMMARISER
cd "$dir/work"
for i in 1 2 3 4 5 6; do
  seq 1 400 | sed "s/^/log$i line /" > "log$i.txt"
done
sed -i '234s/.*/log2 line 234: the courier tracking number is ZQ-55817-K/' log2.txt
cat > "$dir/mcp.json" <<'JSON'
{"mcpServers":{"bcl":{"type":"http","url":"http://127.0.0.1:8796/__bcl/mcp","headers":{"x-bcl-session":"live-check","Authorization":"Bearer ${BCL_RECALL_TOKEN}"}}}}
JSON
export BCL_RECALL_TOKEN="$key"
export ANTHROPIC_BASE_URL="http://127.0.0.1:8796/anthropic"
export ANTHROPIC_CUSTOM_HEADERS="x-bcl-session: live-check
x-bcl-key: $key"
claude -p --model haiku --mcp-config "$dir/mcp.json" --allowedTools "Bash(cat:*)" "mcp__bcl" -- \
  "Run cat log1.txt, then cat log2.txt, then cat log3.txt, log4.txt, log5.txt and log6.txt: six separate Bash calls, one at a time, waiting for each. Then, without running cat again, tell me the courier tracking number that was in one of the logs, and the line it was on. If you can no longer see it, a note from bcl names a fold id: use the bcl_recall tool with that id and a query." \
  > "$dir/answer.txt" 2> "$dir/claude-stderr.txt" || echo "claude exited $?"
echo "--- answer (expected: ZQ-55817-K, line 234 of log2.txt)"
cat "$dir/answer.txt"

#!/usr/bin/env bash
# Ask another model one read-only question through HQ's consult door (docs/consult.md).
#
#   consult.sh <antigravity|codex|cursor> "<question>" [model]
#
# model is optional: a friendly alias (gemini-neon, gpt-sol, grok) or a real model id. Examples:
#   consult.sh cursor "Is X a good idea?" gemini-neon       (Gemini 4 Neon through Cursor)
#   consult.sh codex  "Review this plan: ..." gpt-sol        (gpt-6.1-sol)
#   consult.sh cursor "Second opinion on ..." grok           (grok-4.6)
#   consult.sh antigravity "..." gemini-neon                 (only where Antigravity is installed on the HQ machine)
#
# Reads CONSULT_URL (HQ's base address, e.g. http://100.110.121.54:4800) and CONSULT_TOKEN from ~/.config/hq-consult.env.
# Prints the answer to stdout; errors go to stderr with exit status 1. Waits up to 15 minutes. Plain bash and curl.
# Install: copy to ~/qwen-engine/consult.sh and chmod +x. The question may be piped in with "-" as the question.
set -u
conf="${CONSULT_ENV:-$HOME/.config/hq-consult.env}"
[ -r "$conf" ] || { echo "consult: no $conf (it needs CONSULT_URL and CONSULT_TOKEN)" >&2; exit 1; }
# shellcheck disable=SC1090
. "$conf"
: "${CONSULT_URL:?consult: CONSULT_URL is not set in $conf}"
: "${CONSULT_TOKEN:?consult: CONSULT_TOKEN is not set in $conf}"
harness="${1:-}"; question="${2:-}"; model="${3:-}"
case "$harness" in antigravity|codex|cursor) ;; *) echo 'usage: consult.sh <antigravity|codex|cursor> "<question>" [model]' >&2; exit 2;; esac
[ "$question" = "-" ] && question="$(cat)"
[ -n "$question" ] || { echo "consult: the question is empty" >&2; exit 2; }

# JSON string escaping in plain bash: backslash, quote, the common whitespace; other control characters dropped
esc() {
  local s; s="$(printf '%s' "$1" | tr -d '\000-\010\013\014\016-\037')"
  s="${s//\\/\\\\}"; s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"; s="${s//$'\r'/\\r}"; s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}
body="{\"harness\":\"$harness\",\"question\":\"$(esc "$question")\",\"from\":\"qwen-research\""
[ -n "$model" ] && body="$body,\"model\":\"$(esc "$model")\""
body="$body}"

base="${CONSULT_URL%/}/api/consult"
resp="$(curl -sS --max-time 60 -w '\n%{http_code}' -X POST "$base" -H "Authorization: Bearer $CONSULT_TOKEN" -H 'Content-Type: application/json' --data-binary "$body")" || { echo "consult: could not reach $base" >&2; exit 1; }
code="${resp##*$'\n'}"; json="${resp%$'\n'*}"
if [ "$code" != "202" ]; then echo "consult: HQ answered $code: $json" >&2; exit 1; fi
id="$(printf '%s' "$json" | sed -n 's/.*"id":"\(c_[A-Za-z0-9_-]*\)".*/\1/p')"
[ -n "$id" ] || { echo "consult: no id in HQ's reply: $json" >&2; exit 1; }

deadline=$(( $(date +%s) + 900 ))
while :; do
  sleep 5
  resp="$(curl -sS --max-time 30 -w '\n%{http_code}' "$base/$id?format=text" -H "Authorization: Bearer $CONSULT_TOKEN")" || resp=$'\n000'
  code="${resp##*$'\n'}"; text="${resp%$'\n'*}"
  case "$code" in
    200) printf '%s\n' "$text"; exit 0 ;;
    502) echo "consult: failed: $text" >&2; exit 1 ;;
    202|000) ;;                                  # still running, or a blip: keep polling
    *) echo "consult: HQ answered $code: $text" >&2; exit 1 ;;
  esac
  [ "$(date +%s)" -lt "$deadline" ] || { echo "consult: no answer after 15 minutes (consultation $id)" >&2; exit 1; }
done

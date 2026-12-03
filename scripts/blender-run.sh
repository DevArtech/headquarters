#!/usr/bin/env bash
# Runs a Python script in Windows Blender without its window, from WSL.
#   scripts/blender-run.sh <job-name> <script.py> [args for the script...]
# Each run gets its own new folder, with a copy of the script beside its log. The script finds that
# folder with os.path.dirname(os.path.abspath(__file__)) and saves its output there.
# The script's own arguments are in sys.argv after "--".
# BLENDER_EXE, BLENDER_JOBS_DIR and BLENDER_TIMEOUT (seconds, default 600) override the defaults.
# Exit code: 0 ok, 1 the script failed, 2 bad usage or setup, 124 timed out.
set -uo pipefail

EXE="${BLENDER_EXE:-/mnt/f/SteamLibrary/steamapps/common/Blender/blender.exe}"
WINUSER="${WINDOWS_USER:-$(/mnt/c/Windows/System32/cmd.exe /c "echo %USERNAME%" 2>/dev/null | tr -d '\r\n')}"
JOBS="${BLENDER_JOBS_DIR:-/mnt/c/Users/$WINUSER/Documents/HQ-Blender}"
LIMIT="${BLENDER_TIMEOUT:-600}"
MIN_MAJOR=5

die() { echo "blender-run: $*" >&2; exit 2; }

[ $# -ge 2 ] || die "usage: blender-run.sh <job-name> <script.py> [args...]"
NAME="$1"; SCRIPT="$2"; shift 2
[[ "$NAME" =~ ^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$ ]] || die "job name must be letters, digits, - or _ (60 at most)"
[ -f "$SCRIPT" ] || die "no such script: $SCRIPT"
[ -x "$EXE" ] || die "Blender not found at $EXE (set BLENDER_EXE)"

VERSION="$("$EXE" --background --version </dev/null 2>/dev/null | tr -d '\r' | sed -n 's/^Blender \([0-9][0-9.]*\).*/\1/p' | head -1)"
[ -n "$VERSION" ] || die "could not read Blender's version; Windows interop may be off"
[ "${VERSION%%.*}" -ge "$MIN_MAJOR" ] || die "Blender $VERSION is older than $MIN_MAJOR; check the install"

DIR="$JOBS/$NAME-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$JOBS" && mkdir "$DIR" || die "could not make $DIR"
cp "$SCRIPT" "$DIR/job.py" || die "could not copy the script"
WIN_SCRIPT="$(wslpath -w "$DIR/job.py")" || die "wslpath failed"

echo "Blender $VERSION, job folder: $DIR"
timeout "$LIMIT" "$EXE" --background --factory-startup --python-exit-code 1 --python "$WIN_SCRIPT" -- "$@" </dev/null 2>&1 \
  | tr -d '\r' | tee "$DIR/job.log"
CODE=${PIPESTATUS[0]}

echo "--- files"
ls -1 "$DIR"
case "$CODE" in
  0) echo "OK: $DIR" ;;
  124) echo "TIMED OUT after ${LIMIT}s: $DIR" >&2 ;;
  *) echo "FAILED (exit $CODE): $DIR/job.log" >&2 ;;
esac
exit "$CODE"

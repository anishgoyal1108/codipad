#!/usr/bin/env bash
# Usage: annotate-run.sh TITLE COMMAND [ARGS...]
#
# Runs COMMAND with its output mirrored to the job log. If it fails, the last lines of output are
# also emitted as error annotations, which can be read through the Checks API
# (GET /repos/{owner}/{repo}/check-runs/{id}/annotations) without access to the Actions log API.
set -uo pipefail

title="$1"
shift
log="${RUNNER_TEMP:-/tmp}/annotate-$(printf '%s' "$title" | tr -c 'A-Za-z0-9' '_').log"

"$@" 2>&1 | tee "$log"
status=${PIPESTATUS[0]}

if [ "$status" -ne 0 ]; then
  python3 - "$log" "$title" "$status" <<'PYTHON'
import sys

path, title, status = sys.argv[1], sys.argv[2], sys.argv[3]
lines = open(path, errors="replace").read().splitlines()[-120:]


def escape_data(text: str) -> str:
    return text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def escape_property(text: str) -> str:
    return escape_data(text).replace(":", "%3A").replace(",", "%2C")


# Keep annotations small and ordered: up to 8 chunks of 15 lines from the end of the log.
chunks = [lines[i:i + 15] for i in range(0, len(lines), 15)][-8:]
for index, chunk in enumerate(chunks, 1):
    body = "\n".join(line[:400] for line in chunk)
    label = escape_property(f"{title} (exit {status}) [{index}/{len(chunks)}]")
    print(f"::error title={label}::{escape_data(body)}")
PYTHON
fi
exit "$status"

#!/usr/bin/env bash
# Usage: annotate-log.sh TITLE LOGFILE
# Emits a failing build log as error annotations readable through the Checks API: first the lines
# that look like errors (with line numbers), then the end of the log.
set -uo pipefail
title="$1"; log="$2"
[ -f "$log" ] || { echo "no log at $log"; exit 0; }
here="$(cd "$(dirname "$0")" && pwd)"
"$here/annotate-run.sh" "$title: errors" sh -c "grep -nE '(error|Error|ERROR|FAILED|fatal):?' '$log' | grep -v 'Wno-error\|-Werror=' | head -60; exit 1" || true
"$here/annotate-run.sh" "$title: tail" sh -c "tail -n 60 '$log'; exit 1" || true

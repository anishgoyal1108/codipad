#!/usr/bin/env bash
# Run the WebKit end-to-end test against a codipad-remote server, from any machine on your tailnet.
#
#   CODIPAD_REMOTE_URL       URL from `codipad-remote url --e2e` on the host (or saved in
#                            ~/.config/codipad-remote/e2e-url, mode 0600)
#   CODIPAD_REMOTE_MANIFEST  the host's manifest (the vault copy syncs to every machine)
#
# Playwright's WebKit build supports Ubuntu/Debian. On other distros (Arch) this runs the tests in
# Microsoft's Playwright container with host networking, so Tailscale names still resolve.
# E2E_NATIVE=1 forces a local run; E2E_BROWSER=chromium compares against Chromium.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
url_file="${XDG_CONFIG_HOME:-$HOME/.config}/codipad-remote/e2e-url"
export CODIPAD_REMOTE_URL="${CODIPAD_REMOTE_URL:-$(cat "$url_file" 2>/dev/null || true)}"
: "${CODIPAD_REMOTE_URL:?set CODIPAD_REMOTE_URL or save it in $url_file}"
: "${CODIPAD_REMOTE_MANIFEST:?set CODIPAD_REMOTE_MANIFEST to the manifest JSON}"
manifest="$(realpath "$CODIPAD_REMOTE_MANIFEST")"
version="$(node -p "require('$here/package.json').devDependencies['@playwright/test']" 2>/dev/null || echo 1.65.2)"

runtime=""
if [ "${E2E_NATIVE:-0}" != "1" ] && ! grep -qiE '^(ID|ID_LIKE)=.*(ubuntu|debian)' /etc/os-release 2>/dev/null; then
  runtime="$(command -v podman || command -v docker || true)"
fi

if [ -n "$runtime" ]; then
  echo "running in $(basename "$runtime") with mcr.microsoft.com/playwright:v$version-noble"
  user_args=()
  # Rootless podman maps root in the container to you; Docker needs an explicit user.
  [ "$(basename "$runtime")" = docker ] && user_args=(--user "$(id -u):$(id -g)")
  exec "$runtime" run --rm --network host --ipc host "${user_args[@]}" \
    -e HOME=/tmp -e CI="${CI:-}" -e E2E_BROWSER="${E2E_BROWSER:-webkit}" \
    -e CODIPAD_REMOTE_URL -e CODIPAD_REMOTE_MANIFEST=/manifest.json \
    -v "$manifest:/manifest.json:ro" -v "$here:/e2e" -w /e2e \
    "mcr.microsoft.com/playwright:v$version-noble" \
    bash -lc 'npm ci --no-audit --no-fund && npx playwright test "$@"' bash "$@"
fi

cd "$here"
npm ci --no-audit --no-fund
browsers=("${E2E_BROWSER:-webkit}")
# Checks the manifest marks "browser": "chromium" run in Chromium.
grep -q '"browser": *"chromium"' "$manifest" && browsers+=(chromium)
npx playwright install "${browsers[@]}"
CODIPAD_REMOTE_URL="$CODIPAD_REMOTE_URL" CODIPAD_REMOTE_MANIFEST="$manifest" npx playwright test "$@"

# CodiPad remote host

Run the VS Code Server that the iPad connects to over Tailscale. Extensions, terminals, language servers and CLIs run on the host; the iPad (CodiPad or Safari) is the UI. The server is Microsoft's VS Code Server (web) for exactly the commit CodiPad pins in `build/source-manifest.json`, so client and server always match.

```
iPad (CodiPad / Safari) ──HTTPS on your tailnet──▶ tailscale serve :443/:8443 ──▶ 127.0.0.1:8000 VS Code Server (systemd user service)
                                                                             └─ extensions, terminals, CLIs, dig hooks
```

## Host setup (once)

Requirements: Linux x64 or arm64, Python 3.10+, Tailscale with MagicDNS and HTTPS certificates enabled for the tailnet.

```sh
git clone https://github.com/anishgoyal1108/codipad ~/github.com/anishgoyal1108/codipad
export CODIPAD_REMOTE_MANIFEST=/path/to/manifest.json      # see remote/ci/manifest.json for the format
alias codipad-remote="python3 ~/github.com/anishgoyal1108/codipad/remote/codipad-remote.py"

codipad-remote install                        # pinned server, access token (0600), systemd user service
loginctl enable-linger "$USER"                # keep it running while logged out
tailscale serve --bg --https=443 http://127.0.0.1:8000   # or --https=8443 if 443 serves something else
codipad-remote sync                           # install the manifest's extensions on the server
codipad-remote check                          # server, Tailscale, extensions, commands, dig hooks
codipad-remote url                            # paste into CodiPad (see below); --qr for Safari
```

The token is the only credential. The server listens on 127.0.0.1, and `tailscale serve` exposes it to your tailnet only (never `tailscale funnel`; `check` fails if Funnel exposes it). Tailscale serves HTTPS on 443, 8443 or 10000; `url` and `check` find whichever port proxies `/` to the server.

## Connect from the CodiPad app

1. On the host, run `codipad-remote url` and copy the URL (`https://<host>.<tailnet>.ts.net/?tkn=…&folder=…`).
2. In CodiPad, open the Command Palette and run **Remote: Connect to Remote Server...**, then paste the URL.
3. Confirm. CodiPad saves the token in the iPad Keychain and reopens the window on the host.

The window then works like VS Code Remote on a desktop. Workspace extensions, terminals, tasks, and files run on the host. UI extensions (themes, keymaps, sign-in providers) run on the iPad. An extension installed in both places with kind `["ui", "workspace"]` runs on the iPad; to run it on the host, add it to `remote.extensionKind` (for example `"publisher.name": ["workspace"]`). **Remote: Close Remote Connection** returns to local mode. Reconnecting later doesn't ask for the URL again; run the command again to replace a token.

iPadOS only allows encrypted connections to other machines, so CodiPad uses `wss://` and `https://` for any server that isn't on the iPad itself. Use the `tailscale serve` HTTPS address, not the host's plain port. Safari at the same URL still works as a fallback.

## Verify end to end before using the iPad

From another machine on the tailnet (for example the laptop), run the WebKit test against the same URL the iPad opens:

```sh
# on the host: print the URL of the scratch workspace the test uses
codipad-remote url --e2e
# on the laptop: save it once (0600), then run
install -m 600 /dev/null ~/.config/codipad-remote/e2e-url && echo 'https://…' > ~/.config/codipad-remote/e2e-url
CODIPAD_REMOTE_MANIFEST=/path/to/manifest.json remote/e2e/run.sh
```

The test connects, accepts workspace trust, runs `codipad-remote check` in the remote terminal, opens each webview in the manifest (for example the Claude Code panel), runs a notebook cell on the host kernel, runs the manifest's check for each extension, and checks that the manifest's `activation_required` extensions activated without errors. A failed check does not stop the ones after it. The HTML report is in `remote/e2e/report`. On Arch and other non-Debian systems it runs in Microsoft's Playwright container with host networking.

The test only opens the scratch workspace (`~/.local/state/codipad-remote/e2e` on the host). `codipad-remote check` writes its fixtures there when the test runs it: the built-in ones, the manifest's `ui.files`, and a clean start for the files the extension checks expect to be produced.

## Manifest

| Key | Meaning |
| --- | --- |
| `server.port` | Local port (default 8000). `server.commit`/`server.version` override the CodiPad pin. |
| `folder` | Folder the server opens by default. |
| `extensions` | Extension IDs, or `{ "id", "version", "pre_release" }`. `sync` installs or upgrades them. |
| `activation_required` | Extensions that must activate without errors once used. |
| `commands` | `{ "name", "run", "expect", "timeout", "required", "cwd" }`, run in a login shell on the host. |
| `dig` | `{ "cli", "repo" }`: checks the Claude Code SessionStart and PreToolUse hooks on a registered repo. |
| `claude_hooks` | `{ "event", "command", "tool", "required" }`: Claude Code's `~/.claude/settings.json` must run a hook whose command contains `command` for that event (for `tool`, when the event has matchers), and its program must exist. |
| `ui.webviews` | `{ "name", "command", "open", "text", "browser" }`: Command Palette titles the test runs, and text expected inside the webview. `"browser": "chromium"` runs that check in Chromium (see below). |
| `ui.notebook` | `{ "enabled", "kernel" }`: run `parity.ipynb` with a kernel whose picker label matches `kernel`. |
| `ui.files` | `{ "name": content }`: fixtures for the checks below, written into the scratch workspace. Content is a string, a list of lines, or an object written as JSON. |
| `ui.extensions` | `{ "id", "name", "open", "steps", "expect", "timeout", "browser" }`: one check per extension, see below. |
| `require_tailscale`, `check_service` | Set to `false` only for CI. |

### Extension checks

Each `ui.extensions` entry opens a file (`open`), runs its `steps`, then waits up to `timeout` seconds (default 90) for what `expect` describes: something only a working extension shows.

| Step | What it does |
| --- | --- |
| `{ "command": title }` | Runs a command from the Command Palette. |
| `{ "pick": regex, "optional": true }` | Chooses a row of the quick pick the command opened. An optional row is skipped when it does not appear. |
| `{ "keys": [..] }`, `{ "type": text }`, `{ "click": selector }` | Keys, text and a click, as a user would give them. |

| Expectation | Passes when |
| --- | --- |
| `{ "webview": regex }` | a webview the steps opened shows that text |
| `{ "frame": regex }` | a frame inside the workbench shows that text (a notebook output, a page inside a webview) |
| `{ "status": regex }` | a status-bar entry matches |
| `{ "problem": regex }` | the Problems view lists a matching diagnostic (the source is part of the text) |
| `{ "editor": regex }` | the text of the active editor matches (after a formatter ran) |
| `{ "pick": regex }` | a row of the open quick pick matches |
| `{ "file": name, "text": regex }` | the extension wrote that file in the scratch workspace |
| `{ "selector": css, "text": regex }` | an element of the workbench matches |

Playwright's WebKit build on Linux does not pass the static imports of a webview's modules to the webview's service worker, so a webview built that way (Codex) stays empty there, although it renders in CodiPad on the iPad and in Chromium. Give such a check `"browser": "chromium"`: it then runs in Chromium against the same server, and everything else stays in WebKit.

## Upgrades

- **Extensions:** `codipad-remote sync` upgrades everything in the manifest. Add an extension to the manifest, then sync.
- **VS Code:** when this fork moves to a new VS Code pin, rebuild the IPA, then on the host: `git pull && codipad-remote upgrade` installs the server for the new commit next to the old one, re-syncs extensions and restarts. `--prune` removes servers for other commits. The server refuses a client from a different commit ("version mismatch" in CodiPad), so update both sides together.
- **Check after every upgrade:** `codipad-remote check`, then the laptop end-to-end test.

`.github/workflows/remote-harness.yml` runs this same code against a throwaway server in CI on every change to `remote/`.

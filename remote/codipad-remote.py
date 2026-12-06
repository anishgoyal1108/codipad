#!/usr/bin/env python3
"""codipad-remote: run the VS Code Server that CodiPad (and Safari) connect to over Tailscale.

The server is Microsoft's VS Code Server (web) for exactly the commit CodiPad pins in
build/source-manifest.json, so the iPad client and the server always speak the same protocol.
Extensions and CLIs run on this machine; the iPad is only the UI.

  codipad-remote install [--no-systemd]   download the pinned server, create the token, install the user service
  codipad-remote serve                    run the server (the systemd unit calls this)
  codipad-remote sync                     install/upgrade the manifest's extensions on the server
  codipad-remote check [--out-dir DIR]    verify server, extensions, CLIs and dig hooks; write a report
  codipad-remote url [--qr]               print the URL to open on the iPad (contains the access token)
  codipad-remote status                   versions, service state, Tailscale serve state
  codipad-remote upgrade                  after `git pull`: install the newly pinned server, sync, restart

The manifest (JSON) lists extensions, commands that must work, the dig repo to probe, and UI checks
for the end-to-end test. Pass it with --manifest or CODIPAD_REMOTE_MANIFEST.
"""
from __future__ import annotations

import argparse
import datetime as dt
import glob
import hashlib
import http.cookiejar
import json
import os
import platform
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
HOME = Path.home()
CONFIG = Path(os.environ.get("XDG_CONFIG_HOME", HOME / ".config")) / "codipad-remote"
DATA = Path(os.environ.get("XDG_DATA_HOME", HOME / ".local/share")) / "codipad-remote"
STATE = Path(os.environ.get("XDG_STATE_HOME", HOME / ".local/state")) / "codipad-remote"
TOKEN_FILE = CONFIG / "token"
SERVERS = DATA / "servers"
EXTENSIONS = DATA / "extensions"
SERVER_DATA = DATA / "server-data"
E2E_WORKSPACE = STATE / "e2e"
UNIT_NAME = "codipad-remote.service"
DEFAULT_PORT = 8000


# ------------------------------------------------------------------ manifest and pin
def expand(value: str) -> str:
    return os.path.expandvars(os.path.expanduser(value))


def load_manifest(path: str | None) -> dict:
    path = path or os.environ.get("CODIPAD_REMOTE_MANIFEST")
    if not path:
        sys.exit("codipad-remote: pass --manifest FILE or set CODIPAD_REMOTE_MANIFEST")
    manifest = json.loads(Path(expand(path)).read_text())
    manifest["_path"] = str(Path(expand(path)).resolve())
    return manifest


def pinned_commit(manifest: dict) -> tuple[str, str]:
    """(version, commit) from the manifest override, else from CodiPad's source manifest."""
    server = manifest.get("server", {})
    if server.get("commit"):
        return server.get("version") or "custom", server["commit"]
    upstream = json.loads((REPO / "build/source-manifest.json").read_text())["upstream"]
    return upstream["tag"], upstream["revision"]


def port_of(manifest: dict) -> int:
    return int(manifest.get("server", {}).get("port", DEFAULT_PORT))


def server_arch() -> str:
    machine = platform.machine().lower()
    if machine in ("x86_64", "amd64"):
        return "x64"
    if machine in ("aarch64", "arm64"):
        return "arm64"
    sys.exit(f"codipad-remote: unsupported architecture {machine}")


def server_dir(commit: str) -> Path:
    return SERVERS / commit / "vscode-server-web"


def server_bin(commit: str) -> Path:
    return server_dir(commit) / "bin/code-server"


def server_cli(commit: str, *args: str) -> list[str]:
    return [str(server_bin(commit)), "--server-data-dir", str(SERVER_DATA), "--extensions-dir", str(EXTENSIONS),
            "--accept-server-license-terms", *args]


# ------------------------------------------------------------------ install
def download_server(version: str, commit: str, quality: str = "stable") -> Path:
    target = server_dir(commit)
    if (target / "product.json").is_file():
        product = json.loads((target / "product.json").read_text())
        if product.get("commit") == commit:
            print(f"server {version} ({commit[:10]}) already installed")
            return target
    url = f"https://update.code.visualstudio.com/commit:{commit}/server-linux-{server_arch()}-web/{quality}"
    print(f"downloading VS Code Server {version} ({commit[:10]}) ...", flush=True)
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        archive = Path(tmp) / "server.tar.gz"
        with urllib.request.urlopen(url, timeout=120) as response, archive.open("wb") as out:
            shutil.copyfileobj(response, out)
        with tarfile.open(archive) as tar:
            tar.extractall(tmp, filter="data")
        roots = [p for p in Path(tmp).iterdir() if p.is_dir()]
        if len(roots) != 1 or not (roots[0] / "product.json").is_file():
            sys.exit("codipad-remote: unexpected server archive layout")
        product = json.loads((roots[0] / "product.json").read_text())
        if product.get("commit") != commit:
            sys.exit(f"codipad-remote: downloaded server commit {product.get('commit')} != pinned {commit}")
        if target.exists():
            shutil.rmtree(target)
        roots[0].rename(target)
    print(f"installed {target}")
    return target


def ensure_token() -> str:
    CONFIG.mkdir(parents=True, exist_ok=True)
    os.chmod(CONFIG, 0o700)
    if not TOKEN_FILE.is_file() or len(TOKEN_FILE.read_text().strip()) < 32:
        TOKEN_FILE.write_text(secrets.token_urlsafe(32) + "\n")
        print(f"created access token {TOKEN_FILE}")
    os.chmod(TOKEN_FILE, 0o600)
    return TOKEN_FILE.read_text().strip()


def unit_text(manifest: dict) -> str:
    exe = shlex.quote(str(Path(__file__).resolve()))
    mf = shlex.quote(manifest["_path"])
    return f"""[Unit]
Description=VS Code Server for CodiPad over Tailscale
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/env python3 {exe} --manifest {mf} serve
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
"""


def prepare_e2e_workspace(manifest: dict) -> Path:
    """A scratch folder the end-to-end test opens. Nothing is ever written into real repos."""
    ws = E2E_WORKSPACE
    ws.mkdir(parents=True, exist_ok=True)
    exe = shlex.quote(str(Path(__file__).resolve()))
    mf = shlex.quote(manifest["_path"])
    (ws / "run-check.sh").write_text(
        "#!/usr/bin/env bash\n# Written by codipad-remote; the end-to-end test runs this in the remote terminal.\n"
        f"exec python3 {exe} --manifest {mf} check --out-dir \"$(dirname \"$0\")\" \"$@\"\n")
    os.chmod(ws / "run-check.sh", 0o755)
    (ws / "README.md").write_text("# CodiPad remote end-to-end workspace\n\nScratch folder for `codipad-remote` checks.\n")
    notebook = {
        "cells": [{"cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [],
                   "source": ["import sys\n", "print('PARITY_NOTEBOOK_OK', sys.version_info[:2])"]}],
        "metadata": {"kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
                     "language_info": {"name": "python"}},
        "nbformat": 4, "nbformat_minor": 5,
    }
    (ws / "parity.ipynb").write_text(json.dumps(notebook, indent=1) + "\n")
    (ws / "parity.py").write_text("def add(a: int, b: int) -> int:\n    return a + b\n\n\nprint(add(2, 3))\n")
    # Write the manifest's fixtures (ui.files) and remove the files its checks expect to be produced.
    ui = manifest.get("ui", {})
    for name, content in (ui.get("files") or {}).items():
        target = e2e_path(ws, name)
        target.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(content, list):
            content = "\n".join(content) + "\n"
        elif not isinstance(content, str):
            content = json.dumps(content, indent=1) + "\n"
        target.write_text(content)
    for check in ui.get("extensions") or []:
        produced = (check.get("expect") or {}).get("file")
        if produced:
            e2e_path(ws, produced).unlink(missing_ok=True)
    return ws


def e2e_path(ws: Path, name: str) -> Path:
    """A manifest file name inside the scratch workspace; anything that would leave it is refused."""
    target = (ws / name).resolve()
    if not target.is_relative_to(ws.resolve()) or target == ws.resolve():
        sys.exit(f"codipad-remote: {name!r} is not a file inside the end-to-end workspace")
    return target


def cmd_install(a, manifest):
    version, commit = pinned_commit(manifest)
    download_server(version, commit)
    ensure_token()
    for d in (EXTENSIONS, SERVER_DATA, STATE):
        d.mkdir(parents=True, exist_ok=True)
    prepare_e2e_workspace(manifest)
    if a.no_systemd:
        print("skipped systemd (--no-systemd); run `codipad-remote serve` yourself")
    else:
        units = Path(os.environ.get("XDG_CONFIG_HOME", HOME / ".config")) / "systemd/user"
        units.mkdir(parents=True, exist_ok=True)
        (units / UNIT_NAME).write_text(unit_text(manifest))
        run(["systemctl", "--user", "daemon-reload"])
        run(["systemctl", "--user", "enable", "--now", UNIT_NAME])
        run(["systemctl", "--user", "restart", UNIT_NAME])
        print(f"service {UNIT_NAME} enabled. Keep it running while logged out: loginctl enable-linger {os.environ.get('USER', '')}")
    port = port_of(manifest)
    print("\nNext:")
    print(f"  tailscale serve --bg --https=443 http://127.0.0.1:{port}   # HTTPS on your tailnet only")
    print("  codipad-remote sync && codipad-remote check && codipad-remote url --qr")


# ------------------------------------------------------------------ serve
def login_shell() -> str:
    shell = os.environ.get("SHELL") or "/bin/bash"
    return shell if Path(shell).exists() else "/bin/bash"


def cmd_serve(a, manifest):
    version, commit = pinned_commit(manifest)
    if not server_bin(commit).exists():
        sys.exit(f"codipad-remote: server {version} not installed; run `codipad-remote install`")
    ensure_token()
    args = server_cli(commit, "--host", "127.0.0.1", "--port", str(port_of(manifest)),
                      "--connection-token-file", str(TOKEN_FILE))
    folder = manifest.get("folder")
    if folder:
        args += ["--default-folder", expand(folder)]
    # Run through a login shell so extensions and terminals get the same PATH and environment as an
    # interactive login (as Remote-SSH does); systemd's environment is minimal.
    command = " ".join(shlex.quote(x) for x in args)
    os.execvp(login_shell(), [login_shell(), "-lc", f"exec {command}"])


# ------------------------------------------------------------------ sync
def run(argv, timeout=600, check=False, env=None, cwd=None, input=None) -> subprocess.CompletedProcess:
    return subprocess.run(argv, capture_output=True, text=True, timeout=timeout, check=check, env=env, cwd=cwd,
                          input=input)


def installed_extensions(commit: str) -> dict[str, str]:
    r = run(server_cli(commit, "--list-extensions", "--show-versions"), timeout=180)
    out = {}
    for line in r.stdout.splitlines():
        ident, _, version = line.strip().partition("@")
        if ident and "." in ident:
            out[ident.lower()] = version
    return out


def manifest_extensions(manifest: dict) -> list[str]:
    return [e if isinstance(e, str) else e["id"] for e in manifest.get("extensions", [])]


def cmd_sync(a, manifest):
    version, commit = pinned_commit(manifest)
    if not server_bin(commit).exists():
        sys.exit("codipad-remote: run `codipad-remote install` first")
    failures = []
    for ext in manifest.get("extensions", []):
        ident = ext if isinstance(ext, str) else ext["id"]
        spec = ident if isinstance(ext, str) or not ext.get("version") else f"{ident}@{ext['version']}"
        argv = server_cli(commit, "--install-extension", spec, "--force")
        if not isinstance(ext, str) and ext.get("pre_release"):
            argv.append("--pre-release")
        r = run(argv, timeout=900)
        ok = r.returncode == 0 and "Failed" not in r.stdout + r.stderr
        print(("ok    " if ok else "FAIL  ") + spec + ("" if ok else f"\n      {(r.stderr or r.stdout).strip()[-400:]}"))
        if not ok:
            failures.append(spec)
    have = installed_extensions(commit)
    print(f"\n{len(have)} extensions installed on server {version}")
    if failures:
        sys.exit(f"codipad-remote: {len(failures)} extension(s) failed: {', '.join(failures)}")


# ------------------------------------------------------------------ check
class Report:
    def __init__(self):
        self.results: list[dict] = []

    def add(self, group: str, name: str, ok: bool | None, detail: str = "", required: bool = True):
        status = "skip" if ok is None else ("pass" if ok else ("fail" if required else "warn"))
        self.results.append({"group": group, "name": name, "status": status, "required": required,
                             "detail": detail.strip()[:2000]})
        mark = {"pass": "PASS", "fail": "FAIL", "warn": "WARN", "skip": "SKIP"}[status]
        print(f"{mark}  {group:<11} {name}" + (f"  — {detail.strip().splitlines()[0][:160]}" if detail.strip() and status != "pass" else ""))

    @property
    def ok(self) -> bool:
        return all(r["status"] != "fail" for r in self.results)


def http_probe(port: int, token: str) -> tuple[bool, str]:
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    try:
        with opener.open(f"http://127.0.0.1:{port}/?tkn={urllib.parse.quote(token)}", timeout=20) as r:
            body = r.read(200_000).decode(errors="replace")
        ok = "workbench" in body.lower() or "vscode" in body.lower()
        return ok, f"HTTP {r.status}, {len(body)} bytes"
    except (urllib.error.URLError, OSError) as e:
        return False, str(e)


def serve_https_ports(serve_status: dict, port: int) -> tuple[list[int], list[int]]:
    """(HTTPS ports whose root handler proxies to the server, those also open to Funnel)."""
    targets = {f"{scheme}{host}:{port}" for scheme in ("http://", "") for host in ("127.0.0.1", "localhost")}
    ports, funneled = set(), set()

    def walk(node):
        if not isinstance(node, dict):
            return
        web, tcp, funnel = node.get("Web"), node.get("TCP") or {}, node.get("AllowFunnel") or {}
        if isinstance(web, dict):
            for host_port, conf in web.items():
                handler = ((conf or {}).get("Handlers") or {}).get("/") or {}
                served = host_port.rpartition(":")[2]
                if (str(handler.get("Proxy", "")).rstrip("/") in targets and served.isdigit()
                        and (tcp.get(served) or {}).get("HTTPS") is True):
                    ports.add(int(served))
                    if funnel.get(host_port):
                        funneled.add(int(served))
        for value in node.values():
            walk(value)

    walk(serve_status)
    return sorted(ports, key=lambda p: (p != 443, p)), sorted(funneled)


def tailscale_state(port: int) -> tuple[bool | None, str, str]:
    """(ok, detail, https base URL of the server on the tailnet or "")."""
    if not shutil.which("tailscale"):
        return None, "tailscale CLI not found", ""
    st = run(["tailscale", "status", "--json"], timeout=20)
    if st.returncode != 0:
        return False, (st.stderr or st.stdout).strip(), ""
    dns = json.loads(st.stdout).get("Self", {}).get("DNSName", "").rstrip(".")
    sv = run(["tailscale", "serve", "status", "--json"], timeout=20)
    try:
        status = json.loads(sv.stdout or "{}")
    except json.JSONDecodeError:
        return False, f"cannot read `tailscale serve status --json`: {(sv.stderr or sv.stdout).strip()[:200]}", ""
    ports, funneled = serve_https_ports(status, port)
    if not ports:
        return False, f"no tailscale serve HTTPS port proxies / to 127.0.0.1:{port}", ""
    base = f"https://{dns}" if ports[0] == 443 else f"https://{dns}:{ports[0]}"
    if funneled:
        return False, f"Funnel exposes the server publicly on :{', :'.join(map(str, funneled))}; run `tailscale funnel reset`", base
    return True, f"serving {base}", base


def run_in_shell(command: str, cwd: str | None, timeout: int) -> subprocess.CompletedProcess:
    return run([login_shell(), "-lc", command], timeout=timeout, cwd=cwd)


def names_folder(log_dir: Path, folder: str) -> bool:
    """Whether a log in an extension host's log folder names this workspace folder."""
    needle = folder.encode()
    for path in log_dir.rglob("*"):
        try:
            if path.is_file() and path.stat().st_size < 16 * 1024 * 1024 and needle in path.read_bytes():
                return True
        except OSError:
            pass
    return False


def activation_from_logs(folder: str | None = None, since: float = 0.0) -> tuple[set[str], dict[str, str], str]:
    """Extensions activated / failed in the newest remote extension-host log, or in each one naming `folder` since `since`."""
    logs = sorted(glob.glob(str(SERVER_DATA / "data/logs/*/**/remoteexthost.log"), recursive=True),
                  key=os.path.getmtime)
    if not logs:
        return set(), {}, ""
    mine = [log for log in logs if os.path.getmtime(log) >= since and names_folder(Path(log).parent, folder)] if folder else []
    logs = mine or logs[-1:]
    activated, failed = set(), {}
    for log in logs:
        text = Path(log).read_text(errors="replace")
        activated |= {m.lower() for m in re.findall(r"ExtensionService#_doActivateExtension ([\w.-]+)", text)}
        for m in re.finditer(r"Activating extension '?([\w.-]+)'? failed[^\n]*", text):
            failed[m.group(1).lower()] = m.group(0)[:300]
    return activated, failed, logs[-1] if len(logs) == 1 else f"{len(logs)} logs, the newest {logs[-1]}"


def claude_hook_commands(settings: dict, event: str, tool: str | None = None) -> list[str]:
    """The commands Claude Code's settings run for a hook event (for `tool`, when the event has matchers)."""
    commands = []
    for group in (settings.get("hooks") or {}).get(event) or []:
        matcher = group.get("matcher") or ""
        if tool and matcher not in ("", "*") and not re.fullmatch(matcher, tool):
            continue
        commands += [h.get("command", "") for h in group.get("hooks") or [] if h.get("type", "command") == "command"]
    return commands


def cmd_check(a, manifest):
    report = Report()
    version, commit = pinned_commit(manifest)
    port = port_of(manifest)
    in_e2e = bool(a.out_dir) and Path(a.out_dir).resolve() == E2E_WORKSPACE.resolve()
    if in_e2e and not a.activation:
        # The end-to-end test runs this check first: give its later checks fresh fixtures.
        prepare_e2e_workspace(manifest)

    # server
    product = server_dir(commit) / "product.json"
    report.add("server", f"VS Code Server {version} installed",
               product.is_file() and json.loads(product.read_text()).get("commit") == commit,
               f"expected {server_bin(commit)}")
    if shutil.which("systemctl") and not a.no_service and manifest.get("check_service", True):
        svc = run(["systemctl", "--user", "is-active", UNIT_NAME], timeout=20)
        report.add("server", f"{UNIT_NAME} active", svc.stdout.strip() == "active", svc.stdout + svc.stderr)
    token = TOKEN_FILE.read_text().strip() if TOKEN_FILE.is_file() else ""
    report.add("server", "access token present (0600)",
               bool(token) and (TOKEN_FILE.stat().st_mode & 0o077) == 0, str(TOKEN_FILE))
    ok, detail = http_probe(port, token) if token else (False, "no token")
    report.add("server", f"workbench served on 127.0.0.1:{port}", ok, detail)

    # tailscale
    ts_ok, ts_detail, _ = tailscale_state(port)
    report.add("tailscale", "HTTPS proxy to the server", ts_ok, ts_detail, required=manifest.get("require_tailscale", True))

    # extensions
    if product.is_file():
        have = installed_extensions(commit)
        for ident in manifest_extensions(manifest):
            report.add("extension", ident, ident.lower() in have, "not installed: run `codipad-remote sync`")
    else:
        have = {}

    # activation (populated after a client has connected and used the extensions)
    if a.activation:
        # The windows of this run: those written to since its fixtures were prepared (a little before, too).
        prepared = (E2E_WORKSPACE / "run-check.sh").stat().st_mtime - 300 if in_e2e else 0.0
        activated, failed, log = activation_from_logs(str(E2E_WORKSPACE) if in_e2e else None, prepared)
        for ident in manifest.get("activation_required", []):
            i = ident.lower()
            if i in failed:
                report.add("activation", ident, False, failed[i])
            else:
                report.add("activation", ident, i in activated, f"not activated in {log or 'no exthost log yet'}")

    # commands
    cwd = expand(manifest["folder"]) if manifest.get("folder") else None
    for c in manifest.get("commands", []):
        name, command = c["name"], c["run"]
        try:
            r = run_in_shell(command, c.get("cwd") and expand(c["cwd"]) or cwd, int(c.get("timeout", 60)))
            out = (r.stdout + r.stderr).strip()
            ok = r.returncode == 0 and (not c.get("expect") or re.search(c["expect"], out) is not None)
            report.add("command", name, ok, out if not ok else out.splitlines()[0] if out else "",
                       required=c.get("required", True))
        except subprocess.TimeoutExpired:
            report.add("command", name, False, f"timed out after {c.get('timeout', 60)}s", required=c.get("required", True))

    # dig hooks (Claude Code SessionStart / PreToolUse)
    dig = manifest.get("dig")
    if dig:
        cli, repo = expand(dig.get("cli", "~/.local/bin/dig")), expand(dig["repo"])
        if not Path(cli).exists() or not Path(repo).is_dir():
            report.add("dig", "dig CLI and repo present", False, f"{cli} / {repo}")
        else:
            start = run([cli, "hook"], input=json.dumps({"hook_event_name": "SessionStart", "cwd": repo}), timeout=20)
            ctx = ""
            try:
                ctx = json.loads(start.stdout)["hookSpecificOutput"]["additionalContext"]
            except (ValueError, KeyError, TypeError):
                pass
            report.add("dig", "SessionStart injects the repo context", "[dig] Registered learning repo" in ctx,
                       start.stdout or start.stderr or "no output")
            probe = os.path.join(repo, "_codipad_remote_probe.py")
            pre = run([cli, "hook"], timeout=20, input=json.dumps(
                {"hook_event_name": "PreToolUse", "cwd": repo, "tool_name": "Write", "tool_input": {"file_path": probe}}))
            denied = '"permissionDecision": "deny"' in pre.stdout
            report.add("dig", "PreToolUse blocks edits in the repo", denied,
                       "no deny: an allow window may be open (dig allow 0)" if not denied else "")
            st = run([cli, "status", repo], timeout=20)
            report.add("dig", "dig status", st.returncode == 0 and "not registered" not in st.stdout, st.stdout + st.stderr)

    # Claude Code hooks (the entries in its settings that run dig, a sync, ...)
    hooks = manifest.get("claude_hooks") or []
    if hooks:
        settings_file = Path(os.environ.get("CLAUDE_CONFIG_DIR", HOME / ".claude")) / "settings.json"
        try:
            settings = json.loads(settings_file.read_text())
        except (OSError, ValueError) as e:
            settings = None
            report.add("hooks", f"{settings_file} readable", False, str(e))
        for hook in hooks if settings is not None else []:
            event, wanted, tool = hook["event"], hook["command"], hook.get("tool")
            name = f"{event} runs {wanted}" + (f" for {tool}" if tool else "")
            found = [c for c in claude_hook_commands(settings, event, tool) if wanted in c]
            if not found:
                report.add("hooks", name, False, f"no such hook in {settings_file}", required=hook.get("required", True))
                continue
            program = shlex.split(expand(found[0]))[0]
            runnable = os.access(program, os.X_OK) if os.sep in program else shutil.which(program) is not None
            report.add("hooks", name, runnable, f"{program} is not an executable", required=hook.get("required", True))

    # report
    summary = {"time": dt.datetime.now().astimezone().isoformat(timespec="seconds"), "host": platform.node(), "version": version,
               "commit": commit, "ok": report.ok, "results": report.results}
    out_dir = Path(a.out_dir) if a.out_dir else STATE
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "parity-report.json").write_text(json.dumps(summary, indent=1) + "\n")
    lines = [f"OVERALL {'PASS' if report.ok else 'FAIL'}  {summary['time']}  {version}"] + [
        f"{r['status'].upper():<5} {r['group']:<11} {r['name']}" for r in report.results]
    (out_dir / "parity-report.txt").write_text("\n".join(lines) + "\n")
    print(f"\n{'PASS' if report.ok else 'FAIL'}: report in {out_dir / 'parity-report.json'}")
    sys.exit(0 if report.ok else 1)


# ------------------------------------------------------------------ url, status, upgrade
def cmd_url(a, manifest):
    token = ensure_token()
    ok, detail, tailnet = tailscale_state(port_of(manifest))
    if a.local:
        base = f"http://127.0.0.1:{port_of(manifest)}"
    elif tailnet:
        base = tailnet
        if not ok:
            print(f"warning: {detail}", file=sys.stderr)
    else:
        sys.exit(f"error: {detail}. Expose the server with `tailscale serve --bg --https=<443|8443|10000> "
                 f"http://127.0.0.1:{port_of(manifest)}`, or use --local on this machine.")
    folder = (a.folder or str(E2E_WORKSPACE)) if a.e2e else (a.folder or manifest.get("folder"))
    query = {"tkn": token}
    if folder:
        query["folder"] = expand(folder)
    url = f"{base}/?{urllib.parse.urlencode(query)}"
    print(url)
    if a.qr:
        if shutil.which("qrencode"):
            subprocess.run(["qrencode", "-t", "ansiutf8", url])
        else:
            print("(install qrencode for a QR code)")


def cmd_status(a, manifest):
    version, commit = pinned_commit(manifest)
    print(f"pinned server  {version} ({commit})")
    print(f"installed      {', '.join(sorted(p.name[:10] for p in SERVERS.glob('*'))) or 'none'}")
    if shutil.which("systemctl"):
        print(f"service        {run(['systemctl', '--user', 'is-active', UNIT_NAME]).stdout.strip()}")
    ok, detail, _ = tailscale_state(port_of(manifest))
    print(f"tailscale      {detail}")


def cmd_upgrade(a, manifest):
    version, commit = pinned_commit(manifest)
    print(f"upgrading to the server pinned by this checkout: {version} ({commit[:10]})")
    download_server(version, commit)
    unit = Path(os.environ.get("XDG_CONFIG_HOME", HOME / ".config")) / "systemd/user" / UNIT_NAME
    if unit.exists():
        unit.write_text(unit_text(manifest))
        run(["systemctl", "--user", "daemon-reload"])
        run(["systemctl", "--user", "restart", UNIT_NAME])
    cmd_sync(a, manifest)
    keep = {commit}
    for old in SERVERS.glob("*"):
        if old.name not in keep and a.prune:
            shutil.rmtree(old)
            print(f"removed old server {old.name[:10]}")


# ------------------------------------------------------------------ cli
def main():
    p = argparse.ArgumentParser(prog="codipad-remote", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--manifest", help="manifest JSON (default: $CODIPAD_REMOTE_MANIFEST)")
    s = p.add_subparsers(dest="cmd", required=True)
    s.add_parser("install").add_argument("--no-systemd", action="store_true")
    s.add_parser("serve")
    s.add_parser("sync")
    c = s.add_parser("check")
    c.add_argument("--out-dir")
    c.add_argument("--activation", action="store_true", help="also verify extension activation from the exthost log")
    c.add_argument("--no-service", action="store_true", help="skip the systemd check (CI)")
    u = s.add_parser("url")
    u.add_argument("--qr", action="store_true")
    u.add_argument("--local", action="store_true", help="http://127.0.0.1 instead of the Tailscale name")
    u.add_argument("--e2e", action="store_true", help="open the end-to-end scratch workspace")
    u.add_argument("--folder")
    s.add_parser("status")
    s.add_parser("upgrade").add_argument("--prune", action="store_true", help="delete servers for other commits")
    a = p.parse_args()
    manifest = load_manifest(a.manifest)
    {"install": cmd_install, "serve": cmd_serve, "sync": cmd_sync, "check": cmd_check, "url": cmd_url,
     "status": cmd_status, "upgrade": cmd_upgrade}[a.cmd](a, manifest)


if __name__ == "__main__":
    main()

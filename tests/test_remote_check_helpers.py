import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "remote/codipad-remote.py"
spec = importlib.util.spec_from_file_location("codipad_remote", SCRIPT)
codipad_remote = importlib.util.module_from_spec(spec)
spec.loader.exec_module(codipad_remote)

SETTINGS = {"hooks": {
    "SessionStart": [{"matcher": "", "hooks": [{"type": "command", "command": "/opt/tools/dig hook"}]},
                     {"hooks": [{"type": "command", "command": "/opt/tools/sync-kick"}]}],
    "PreToolUse": [{"matcher": "Write|Edit|Bash", "hooks": [{"type": "command", "command": "/opt/tools/dig hook"}]},
                   {"matcher": "WebFetch", "hooks": [{"type": "command", "command": "/opt/tools/audit"}]}],
}}


class ClaudeHookTests(unittest.TestCase):
    def test_lists_every_command_of_an_event(self):
        self.assertEqual(codipad_remote.claude_hook_commands(SETTINGS, "SessionStart"),
                         ["/opt/tools/dig hook", "/opt/tools/sync-kick"])

    def test_a_matcher_must_cover_the_whole_tool_name(self):
        self.assertEqual(codipad_remote.claude_hook_commands(SETTINGS, "PreToolUse", "Edit"), ["/opt/tools/dig hook"])
        self.assertEqual(codipad_remote.claude_hook_commands(SETTINGS, "PreToolUse", "MultiEdit"), [])
        self.assertEqual(codipad_remote.claude_hook_commands(SETTINGS, "PreToolUse", "WebFetch"), ["/opt/tools/audit"])

    def test_an_event_without_hooks_has_no_commands(self):
        self.assertEqual(codipad_remote.claude_hook_commands(SETTINGS, "Stop"), [])
        self.assertEqual(codipad_remote.claude_hook_commands({}, "SessionStart"), [])


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(setattr, codipad_remote, "E2E_WORKSPACE", codipad_remote.E2E_WORKSPACE)
        codipad_remote.E2E_WORKSPACE = Path(self.tmp.name) / "e2e"

    def prepare(self, ui):
        return codipad_remote.prepare_e2e_workspace({"_path": "/tmp/manifest.json", "ui": ui})

    def test_writes_the_manifest_fixtures(self):
        ws = self.prepare({"files": {"a.yaml": ["k: 1", "k: 2"], "sub/b.txt": "text", "c.json": {"n": 1}}})
        self.assertEqual((ws / "a.yaml").read_text(), "k: 1\nk: 2\n")
        self.assertEqual((ws / "sub/b.txt").read_text(), "text")
        self.assertEqual(json.loads((ws / "c.json").read_text()), {"n": 1})
        self.assertTrue(os.access(ws / "run-check.sh", os.X_OK))

    def test_removes_what_a_check_expects_to_be_produced(self):
        ws = self.prepare({})
        (ws / "out.pdf").write_text("stale")
        (ws / "kept.txt").write_text("kept")
        self.prepare({"extensions": [{"id": "x.y", "expect": {"file": "out.pdf", "text": "%PDF"}},
                                     {"id": "x.z", "expect": {"status": "Ready"}}]})
        self.assertFalse((ws / "out.pdf").exists())
        self.assertTrue((ws / "kept.txt").exists())

    def test_refuses_names_outside_the_workspace(self):
        for name in ("../escape.txt", "/etc/passwd", "."):
            with self.assertRaises(SystemExit):
                self.prepare({"files": {name: "x"}})


class ActivationLogTests(unittest.TestCase):
    def test_reads_the_hosts_that_have_the_folder_open(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.addCleanup(setattr, codipad_remote, "SERVER_DATA", codipad_remote.SERVER_DATA)
            codipad_remote.SERVER_DATA = Path(tmp)
            logs = Path(tmp) / "data/logs/20260101T000000"
            hosts = (("exthost1", "a.one", "opened /work/e2e/x.py", 180), ("exthost2", "b.two", "opened /work/e2e/y.py", 120),
                     ("exthost3", "c.three", "opened /home/notes", 0))
            for host, extension, note, age in hosts:
                (logs / host / "some.extension").mkdir(parents=True)
                (logs / host / "remoteexthost.log").write_text(f"ExtensionService#_doActivateExtension {extension}, startup: false\n")
                (logs / host / "some.extension/Extension.log").write_text(note + "\n")
                at = os.path.getmtime(logs / host / "remoteexthost.log") - age
                os.utime(logs / host / "remoteexthost.log", (at, at))
            now = os.path.getmtime(logs / "exthost3/remoteexthost.log")
            # Without a folder: the newest log, whoever wrote it.
            self.assertEqual(codipad_remote.activation_from_logs()[0], {"c.three"})
            # With one: every window of the run that has it open, and not the other client.
            self.assertEqual(codipad_remote.activation_from_logs("/work/e2e")[0], {"a.one", "b.two"})
            self.assertEqual(codipad_remote.activation_from_logs("/work/e2e", now - 150)[0], {"b.two"})
            self.assertEqual(codipad_remote.activation_from_logs("/nowhere")[0], {"c.three"})


if __name__ == "__main__":
    unittest.main()

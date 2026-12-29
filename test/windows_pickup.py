"""Run with Python 3.12+ on Windows. No live inbox, server or Codex required."""
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import time
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("broker", Path(__file__).resolve().parents[1] / "scripts/windows-pickup.py")
broker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(broker)


@unittest.skipUnless(os.name == "nt", "requires Windows")
class Reminder(unittest.TestCase):
    def setUp(self):
        import msvcrt
        self.file = open(__file__, "rb")
        self.addCleanup(self.file.close)
        self.lock = msvcrt.get_osfhandle(self.file.fileno())
        os.set_handle_inheritable(self.lock, True)

    def run_worker(self, text, timeout=8):
        return broker.worker(self.lock, [sys.executable, "-I", "-S", "-B", "-c", text], timeout)

    def test_hidden_child_holds_lock_and_cannot_start_daemon(self):
        worker = f"""
import ctypes, os, sys, subprocess
assert not ctypes.windll.kernel32.GetConsoleWindow()
assert ctypes.windll.kernel32.GetFileType(ctypes.c_void_p({self.lock})) == 1
try:
    subprocess.run([sys.executable, "-I", "-S", "-c", "pass"])
except OSError as exc:
    print(exc.winerror)
else:
    raise AssertionError("worker started a child")
"""
        code, output, error = self.run_worker(worker)
        self.assertEqual(code, 0, error)
        self.assertTrue(output.strip().isdigit())

    def test_timeout_does_not_wait_for_child_or_replay(self):
        before = time.monotonic()
        with self.assertRaises(TimeoutError):
            self.run_worker("import time; time.sleep(3)", 0.12)
        self.assertLess(time.monotonic() - before, 2)

    def test_outcomes(self):
        session = "12345678-1234-1234-1234-123456789abc"
        frame = broker.json.dumps([session, "UTP saved a response for fixture"])
        ok = f"Queued message one for thread {session}.".encode()
        for value, expected in [((0, ok, b""), "queued"), ((0, ok, b"warning"), "queued-with-warning"),
                                ((1, ok, b""), "uncertain"), ((0, b"bad", b""), "uncertain")]:
            with patch.object(broker, "worker", return_value=value):
                self.assertEqual(broker.queue(self.lock, frame), expected)
        for error, expected in [(OSError(), "not-started"), (TimeoutError(), "uncertain")]:
            with patch.object(broker, "worker", side_effect=error):
                self.assertEqual(broker.queue(self.lock, frame), expected)
        self.assertEqual(broker.queue(self.lock, "[]"), "not-started")

    def test_private_client_pipe_and_lost_reply(self):
        import shutil
        import tempfile

        build = Path(os.environ.get("UTP_BUILD_DIR", "dist")).resolve()
        module = (build / "src/cli/poll-admission.js").as_uri()
        with tempfile.TemporaryDirectory() as home:
            Path(home, "nectan-mode").write_text("enforce")
            env = dict(os.environ, UTP_NECTAN_PIPE="1")
            js = """
                import {admitPoll, queueThroughParent as send} from '%s';
                if (admitPoll(process.cwd()) !== 'granted') process.exit(2);
                const results = [];
                for (let i = 0; i < 4; i++) results.push(send('id', 'test'));
                if (admitPoll(process.cwd()) !== 'refused') process.exit(3);
                console.log(JSON.stringify(results));
            """ % module
            with subprocess.Popen([shutil.which("node.exe"), "--input-type=module", "-e", js],
                                  cwd=home, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  creationflags=subprocess.CREATE_NO_WINDOW) as client:
                out, _ = client.communicate(
                    f"utp-pickup {os.getpid()} {client.pid}\nqueued\nnot-started\n".encode(), timeout=8)
            self.assertEqual(client.returncode, 0)
            *requests, outcomes = out.splitlines()
            self.assertEqual(requests, [b'queue ["id","test"]'] * 3)
            self.assertEqual(broker.json.loads(outcomes), ["queued", "not-started", "uncertain", "not-started"])

    def test_real_disabled_cli(self):
        import shutil
        import tempfile

        build = Path(os.environ.get("UTP_BUILD_DIR", "dist")).resolve()
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, UTP_HOME=home):
            root = Path(home) / "pickup"
            root.mkdir()
            (root / "nectan-mode").write_text("enforce")
            self.assertEqual(broker.poll(self.lock, Path(shutil.which("node.exe")),
                                         build / "src/cli/main.js"), 0)

    def test_no_proof_no_client(self):
        with patch.dict(os.environ, {}, clear=True), self.assertRaises(KeyError):
            broker.receive()

    def test_success_requires_verified_result_even_when_disabled(self):
        self.assertEqual(broker.result_code(0, {"admission": "granted", "code": 0, "enabled": False}), 0)
        self.assertNotEqual(broker.result_code(0, {"admission": "refused", "code": 0}), 0)
        self.assertNotEqual(broker.result_code(0, {"code": 0, "enabled": True}), 0)
        self.assertEqual(broker.result_code(32, {}), 32)


if __name__ == "__main__":
    unittest.main()

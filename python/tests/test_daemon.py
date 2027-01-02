"""Bundled-daemon unit tests (no daemon binary needed)."""
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from cteno_sdk import daemon  # noqa: E402


class DaemonTests(unittest.TestCase):
    @unittest.skipIf(sys.platform == "win32", "Windows endpoints are fixed-length pipe names")
    def test_over_long_home_fails_fast_with_config(self):
        import asyncio
        import time
        start = time.monotonic()
        with self.assertRaises(daemon.DaemonError) as ctx:
            asyncio.run(daemon.ensure_daemon("/tmp/" + "x" * 130, start_timeout=20))
        self.assertLess(time.monotonic() - start, 1.0)
        self.assertEqual(ctx.exception.code, "CONFIG")
        self.assertRegex(str(ctx.exception), r"socket path .*host\.host\.sock is \d+ bytes, max 10[37]")
        self.assertEqual(daemon.socket_path_limit("darwin"), 103)
        self.assertEqual(daemon.socket_path_limit("linux"), 107)
        self.assertIsNone(daemon.socket_path_limit("win32"))

    @unittest.skipIf(sys.platform == "win32", "shell fake daemon")
    def test_fatal_line_fails_fast_with_original_error(self):
        import asyncio
        import shutil
        import tempfile
        import time
        d = tempfile.mkdtemp(prefix="sdkf-")
        fake = os.path.join(d, "cteno-host-cli")
        with open(fake, "w") as f:
            f.write("\n".join([
                "#!/bin/sh",
                'i=0; while [ $i -lt 90 ]; do echo "[inbox] chatter $i"; i=$((i+1)); done',
                'echo "CTENO_DAEMON_FATAL bind_failed: Failed to bind /x/run/host.host.sock: Address already in use" >&2',
                'i=0; while [ $i -lt 110 ]; do echo "[scheduler] chatter $i"; i=$((i+1)); done',
                "exit 78", ""]))
        os.chmod(fake, 0o755)
        saved = os.environ.get("CTENO_SDK_DAEMON_PATH")
        os.environ["CTENO_SDK_DAEMON_PATH"] = fake
        start = time.monotonic()
        try:
            with self.assertRaises(daemon.DaemonError) as ctx:
                asyncio.run(daemon.ensure_daemon(os.path.join(d, "h"), start_timeout=20))
            self.assertLess(time.monotonic() - start, 3.0)
            self.assertIn("CTENO_DAEMON_FATAL bind_failed: Failed to bind /x/run/host.host.sock: Address already in use",
                          str(ctx.exception))
        finally:
            if saved is None:
                os.environ.pop("CTENO_SDK_DAEMON_PATH", None)
            else:
                os.environ["CTENO_SDK_DAEMON_PATH"] = saved
            shutil.rmtree(d, ignore_errors=True)

    def test_layout_under_one_root(self):
        layout = daemon.instance_layout("/tmp/sdk-root")
        self.assertEqual(layout.data_dir, Path("/tmp/sdk-root/data"))
        self.assertEqual(layout.host_root, Path("/tmp/sdk-root/run"))
        self.assertEqual(layout.log_file, Path("/tmp/sdk-root/logs/daemon.log"))
        if sys.platform != "win32":
            self.assertEqual(layout.endpoint, "/tmp/sdk-root/run/host.host.sock")
        self.assertNotIn("com.cteno-host", str(daemon.default_instance_root()))

    def test_env_strips_app_leaks(self):
        layout = daemon.instance_layout("/tmp/r")
        binary = daemon.DaemonBinary(Path("/x/bin/cteno-host-cli"), Path("/x/bin"), Path("/x"), "1", "wheel")
        env = daemon.daemon_environment(layout, binary, base={
            "PATH": "/usr/bin", "HOME": "/h", "CTENO_APP_DATA_DIR": "/gui", "cteno_env": "dev",
            "CTENO_HAPPY_SERVER_URL": "https://cloud", "EXPO_PUBLIC_CTENO_X": "1",
            "SECRET_VAULT_DIR": "/v", "FNOX_AGE_KEY": "k"})
        self.assertEqual(env["HOME"], "/h")
        self.assertTrue(env["PATH"].startswith(str(Path("/x/bin"))))
        self.assertEqual(env["CTENO_ISOLATED_ROOT"], str(Path("/tmp/r")))
        self.assertEqual(env["CTENO_APP_DATA_DIR"], str(layout.data_dir))
        self.assertEqual(env["CTENO_ENV"], "host")
        for k in ("CTENO_HAPPY_SERVER_URL", "cteno_env", "EXPO_PUBLIC_CTENO_X", "SECRET_VAULT_DIR", "FNOX_AGE_KEY"):
            self.assertNotIn(k, env)

    def test_pipe_name_matches_rust_vectors(self):
        self.assertEqual(daemon.isolated_pipe_name(""), r"\\.\pipe\cteno-sdk-cbf29ce484222325")
        self.assertEqual(daemon.isolated_pipe_name("a"), r"\\.\pipe\cteno-sdk-af63dc4c8601ec8c")
        self.assertEqual(daemon.isolated_pipe_name(r"C:\Users\x\AppData\Local\cteno-sdk", "host"),
                         r"\\.\pipe\cteno-sdk-91d1e156813077ec-host")

    def test_upgrade_policy(self):
        self.assertEqual(daemon.compare_versions("2.10.10", "2.9.28"), 1)
        self.assertEqual(daemon.compare_versions("2.12.0", "2.12.1-rc.1"), -1)
        self.assertEqual(daemon.compare_versions("2.12.1-rc.1", "2.12.1-rc.4"), -1)
        self.assertEqual(daemon.compare_versions("2.12.1-rc.4", "2.12.1-rc.10"), -1)
        self.assertEqual(daemon.compare_versions("2.12.1-rc.10", "2.12.1"), -1)
        self.assertEqual(daemon.compare_versions("2.12.1-alpha.1", "2.12.1-beta.1"), -1)
        self.assertEqual(daemon.compare_versions("2.12.1+build.1", "2.12.1+build.2"), 0)
        self.assertEqual(daemon.compare_versions("2.12.1-rc.1+sha.1", "2.12.1"), -1)
        self.assertTrue(daemon.needs_upgrade("2.10.9", "2.10.10"))
        self.assertTrue(daemon.needs_upgrade("2.12.1-rc.4", "2.12.1-rc.10"))
        self.assertTrue(daemon.needs_upgrade("2.12.1-rc.10", "2.12.1"))
        self.assertFalse(daemon.needs_upgrade("2.12.1", "2.12.1-rc.10"))
        self.assertFalse(daemon.needs_upgrade("2.10.10", "2.10.10"))
        self.assertFalse(daemon.needs_upgrade("2.11.0", "2.10.10"))
        self.assertTrue(daemon.needs_upgrade(None, "2.10.10"))
        self.assertFalse(daemon.needs_upgrade("2.10.9", None))

    def test_lock_held(self):
        import tempfile
        lock = Path(tempfile.mkdtemp()) / "host.lock"
        self.assertFalse(daemon.lock_held(lock))
        lock.write_text("%d\n" % os.getpid())
        self.assertTrue(daemon.lock_held(lock))
        lock.write_text("2147483646\n")
        self.assertFalse(daemon.lock_held(lock))
        lock.write_text("junk")
        self.assertFalse(daemon.lock_held(lock))

    def test_stop_does_not_miss_a_daemon_that_hands_over(self):
        import asyncio
        import tempfile
        home = tempfile.mkdtemp()
        layout = daemon.instance_layout(home)
        self.assertFalse(asyncio.run(daemon.stop_daemon(home, timeout=0.3)))
        layout.data_dir.mkdir(parents=True, exist_ok=True)
        (layout.data_dir / "host.owner.lock.next").write_text("%d 1\n" % os.getpid())
        with self.assertRaises(daemon.DaemonError):
            asyncio.run(daemon.stop_daemon(home, timeout=0.3))


class _ControlledFakeDaemon:
    """In-process Unix-socket fake daemon with threading.Event readiness gates."""

    def __init__(
        self,
        endpoint: str,
        *,
        machine_id: str = "m-test",
        version: str = "2.15.1",
        methods=None,
        boot_complete: bool = False,
        startup_succeeded: bool = True,
        startup_error=None,
        ending: bool = False,
        vendors_ready: bool = False,
        legacy_ping: bool = False,
    ):
        import threading
        self.endpoint = endpoint
        self.machine_id = machine_id
        self.version = version
        if methods is None:
            self.methods = [
                "ping",
                f"{machine_id}:ping",
                f"{machine_id}:list_available_vendors",
                f"{machine_id}:create-thread",
            ]
        else:
            self.methods = methods
        self.boot_gate = threading.Event()
        if boot_complete:
            self.boot_gate.set()
        self.vendors_gate = threading.Event()
        if vendors_ready:
            self.vendors_gate.set()
        self.startup_succeeded = startup_succeeded
        self.startup_error = startup_error
        self.ending = ending
        self.legacy_ping = legacy_ping

        self.ping_seen = threading.Event()
        self.vendors_error_seen = threading.Event()
        self.methods_seen = threading.Event()
        self.calls = []
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._sock = None
        self._thread = None
        self._conns = []

    def start(self):
        import socket
        import threading
        Path(self.endpoint).parent.mkdir(parents=True, exist_ok=True)
        try:
            os.unlink(self.endpoint)
        except OSError:
            pass
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.bind(self.endpoint)
        sock.listen(16)
        sock.settimeout(0.05)
        self._sock = sock
        self._thread = threading.Thread(target=self._accept_loop, daemon=True)
        self._thread.start()
        return self

    def _accept_loop(self):
        import socket
        import threading
        while not self._stop.is_set():
            try:
                conn, _ = self._sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with self._lock:
                self._conns.append(conn)
            threading.Thread(target=self._handle_conn, args=(conn,), daemon=True).start()

    def _handle_conn(self, conn):
        import json
        try:
            with conn.makefile("rwb", buffering=0) as f:
                while not self._stop.is_set():
                    line = f.readline()
                    if not line:
                        break
                    if not line.strip():
                        continue
                    req = json.loads(line.decode("utf-8"))
                    req_id = req.get("requestId")
                    method = req.get("method", "")
                    with self._lock:
                        self.calls.append(method)
                    resp = self._dispatch(method)
                    frame = {"requestId": req_id}
                    frame.update(resp)
                    conn.sendall((json.dumps(frame) + "\n").encode("utf-8"))
        except OSError:
            pass
        finally:
            try:
                conn.close()
            except OSError:
                pass

    def _dispatch(self, method: str):
        unscoped = method[len(self.machine_id) + 1:] if method.startswith(self.machine_id + ":") else method
        if unscoped == "list-local-rpc-methods":
            self.methods_seen.set()
            result = {"machineId": self.machine_id}
            if self.methods is not False:
                result["methods"] = list(self.methods)
            return {"result": result}
        if unscoped == "__rpc.hello":
            return {"result": {"daemon_version": self.version, "capabilities": ["sdk-session-spec-v1"]}}
        if unscoped == "ping":
            self.ping_seen.set()
            if self.legacy_ping:
                return {"result": {"ok": True}}
            boot = self.boot_gate.is_set()
            pong = {
                "ok": True,
                "pid": os.getpid(),
                "version": self.version,
                "bootComplete": boot,
                "ending": self.ending,
                "startupSucceeded": bool(boot and self.startup_succeeded),
            }
            if boot and not self.startup_succeeded and self.startup_error:
                pong["startupError"] = self.startup_error
            return {"result": pong}
        if unscoped == "list_available_vendors":
            if not self.vendors_gate.is_set():
                self.vendors_error_seen.set()
                return {"error": "ExecutorRegistry not installed"}
            return {"result": {"vendors": [{"name": "cteno", "available": True, "installed": True}]}}
        if unscoped == "__rpc.shutdown":
            return {"result": {"ok": True}}
        return {"error": "Unknown method: " + method}

    def stop(self):
        self._stop.set()
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass
        with self._lock:
            conns = list(self._conns)
            self._conns.clear()
        for conn in conns:
            try:
                conn.close()
            except OSError:
                pass
        if self._thread is not None:
            self._thread.join(timeout=1.0)
        try:
            os.unlink(self.endpoint)
        except OSError:
            pass


class _FakeProc:
    def __init__(self, pid=424242):
        self.pid = pid
        self.returncode = None

    def poll(self):
        return self.returncode

    def finish(self, code=0):
        self.returncode = code


@unittest.skipIf(sys.platform == "win32", "Unix socket fake daemon")
class DaemonReadinessTests(unittest.TestCase):
    def setUp(self):
        import tempfile
        self._tmp = tempfile.mkdtemp(prefix="sdkr-")
        self._saved_env = {
            k: os.environ.get(k)
            for k in ("CTENO_SDK_DAEMON_PATH", "CTENO_SDK_KEEP_DAEMON")
        }
        os.environ.pop("CTENO_SDK_DAEMON_PATH", None)
        os.environ.pop("CTENO_SDK_KEEP_DAEMON", None)
        self._servers = []
        self._procs = []

    def tearDown(self):
        import shutil
        for proc in self._procs:
            proc.finish(0)
        daemon._reap_spawned()
        for srv in self._servers:
            srv.stop()
        for k, v in self._saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self._tmp, ignore_errors=True)

    def _make_fake_binary(self):
        fake = Path(self._tmp) / "cteno-host-cli"
        fake.write_text("#!/bin/sh\nexit 0\n")
        os.chmod(fake, 0o755)
        os.environ["CTENO_SDK_DAEMON_PATH"] = str(fake)
        return fake

    def test_spawn_waits_for_boot_complete_and_vendors(self):
        import asyncio
        from unittest import mock

        home = Path(self._tmp) / "h"
        layout = daemon.instance_layout(home)
        self._make_fake_binary()
        srv = _ControlledFakeDaemon(layout.endpoint, boot_complete=False, vendors_ready=False)
        self._servers.append(srv)
        proc = _FakeProc()
        self._procs.append(proc)

        def fake_popen(*args, **kwargs):
            srv.start()
            return proc

        async def scenario():
            with mock.patch.object(daemon.subprocess, "Popen", side_effect=fake_popen):
                task = asyncio.create_task(daemon.ensure_daemon(home, start_timeout=5.0))
                self.assertTrue(await asyncio.to_thread(srv.ping_seen.wait, 2.0),
                                "ensure_daemon did not probe ping while booting")
                await asyncio.sleep(0)
                self.assertFalse(task.done(), "ensure_daemon returned before ping.bootComplete=True")

                srv.boot_gate.set()
                self.assertTrue(await asyncio.to_thread(srv.vendors_error_seen.wait, 2.0),
                                "ensure_daemon did not probe list_available_vendors after bootComplete")
                await asyncio.sleep(0)
                self.assertFalse(task.done(), "ensure_daemon returned before list_available_vendors succeeded")

                srv.vendors_gate.set()
                handle = await asyncio.wait_for(task, timeout=2.0)
                self.assertTrue(handle.started)
                self.assertEqual(handle.pid, proc.pid)
                self.assertEqual(handle.version, "2.15.1")

        asyncio.run(scenario())

    def test_attach_to_already_running_booting_daemon_waits_until_ready(self):
        import asyncio

        home = Path(self._tmp) / "h"
        layout = daemon.instance_layout(home)
        srv = _ControlledFakeDaemon(layout.endpoint, boot_complete=False, vendors_ready=False).start()
        self._servers.append(srv)

        async def scenario():
            task = asyncio.create_task(daemon.ensure_daemon(home, start_timeout=5.0))
            self.assertTrue(await asyncio.to_thread(srv.ping_seen.wait, 2.0),
                            "attach path did not probe ping")
            await asyncio.sleep(0)
            self.assertFalse(task.done(), "attach returned before ping.bootComplete=True")

            srv.boot_gate.set()
            self.assertTrue(await asyncio.to_thread(srv.vendors_error_seen.wait, 2.0),
                            "attach path did not probe list_available_vendors")
            await asyncio.sleep(0)
            self.assertFalse(task.done(), "attach returned before list_available_vendors succeeded")

            srv.vendors_gate.set()
            handle = await asyncio.wait_for(task, timeout=2.0)
            self.assertFalse(handle.started)
            self.assertIsNone(handle.pid)
            self.assertEqual(handle.version, "2.15.1")

        asyncio.run(scenario())

    def test_startup_failed_fails_fast_with_startup_error(self):
        import asyncio
        import time

        home = Path(self._tmp) / "h"
        layout = daemon.instance_layout(home)
        srv = _ControlledFakeDaemon(
            layout.endpoint,
            boot_complete=True,
            startup_succeeded=False,
            startup_error="vault unlock failed: bad key",
            vendors_ready=False,
        ).start()
        self._servers.append(srv)

        start = time.monotonic()
        with self.assertRaises(daemon.DaemonError) as ctx:
            asyncio.run(daemon.ensure_daemon(home, start_timeout=20.0))
        self.assertLess(time.monotonic() - start, 2.0)
        self.assertNotEqual(ctx.exception.code, "TIMEOUT")
        self.assertIn("vault unlock failed: bad key", str(ctx.exception))

    def test_ending_true_not_treated_as_ready_and_spawns_after_exit(self):
        import asyncio
        from unittest import mock

        home = Path(self._tmp) / "h"
        layout = daemon.instance_layout(home)
        self._make_fake_binary()
        dying = _ControlledFakeDaemon(
            layout.endpoint,
            boot_complete=True,
            startup_succeeded=True,
            ending=True,
            vendors_ready=True,
        ).start()
        self._servers.append(dying)

        replacement = _ControlledFakeDaemon(
            layout.endpoint,
            boot_complete=True,
            startup_succeeded=True,
            ending=False,
            vendors_ready=True,
        )
        self._servers.append(replacement)
        proc = _FakeProc(pid=515151)
        self._procs.append(proc)

        def fake_popen(*args, **kwargs):
            replacement.start()
            return proc

        async def scenario():
            with mock.patch.object(daemon.subprocess, "Popen", side_effect=fake_popen):
                task = asyncio.create_task(daemon.ensure_daemon(home, start_timeout=5.0))
                self.assertTrue(await asyncio.to_thread(dying.ping_seen.wait, 2.0),
                                "ensure_daemon did not probe ping on ending daemon")
                await asyncio.sleep(0)
                self.assertFalse(task.done(), "ensure_daemon attached to a daemon with ending=True")

                dying.stop()
                handle = await asyncio.wait_for(task, timeout=2.0)
                self.assertTrue(handle.started)
                self.assertEqual(handle.pid, proc.pid)

        asyncio.run(scenario())

    def test_timeout_reports_exact_pending_condition(self):
        import asyncio

        cases = [
            ("b", dict(boot_complete=False, vendors_ready=False), "ping.bootComplete=False"),
            ("e", dict(boot_complete=True, startup_succeeded=True, ending=True, vendors_ready=True),
             "ping.ending=True"),
            ("v", dict(boot_complete=True, startup_succeeded=True, ending=False, vendors_ready=False),
             "ExecutorRegistry not installed"),
        ]
        for idx, (tag, kwargs, expected) in enumerate(cases):
            with self.subTest(case=tag):
                home = Path(self._tmp) / ("t%d" % idx)
                layout = daemon.instance_layout(home)
                srv = _ControlledFakeDaemon(layout.endpoint, **kwargs).start()
                self._servers.append(srv)
                with self.assertRaises(daemon.DaemonError) as ctx:
                    asyncio.run(daemon.ensure_daemon(home, start_timeout=0.15))
                self.assertEqual(ctx.exception.code, "TIMEOUT")
                self.assertIn(expected, str(ctx.exception))
                srv.stop()

        # Spawned daemon that never binds a socket reports socket unreachable
        with self.subTest(case="socket_unreachable"):
            from unittest import mock
            home = Path(self._tmp) / "h-unreach"
            self._make_fake_binary()
            proc = _FakeProc(pid=616161)
            self._procs.append(proc)
            with mock.patch.object(daemon.subprocess, "Popen", return_value=proc):
                with self.assertRaises(daemon.DaemonError) as ctx:
                    asyncio.run(daemon.ensure_daemon(home, start_timeout=0.15))
            self.assertEqual(ctx.exception.code, "TIMEOUT")
            self.assertIn("socket unreachable", str(ctx.exception))

    def test_needs_upgrade_stops_and_replaces_booting_old_daemon_immediately(self):
        import asyncio
        from unittest import mock

        home = Path(self._tmp) / "h-upg"
        layout = daemon.instance_layout(home)
        old_srv = _ControlledFakeDaemon(
            layout.endpoint, version="2.10.0", boot_complete=False, vendors_ready=False,
        ).start()
        self._servers.append(old_srv)

        new_srv = _ControlledFakeDaemon(
            layout.endpoint, version="2.15.1", boot_complete=True, vendors_ready=True,
        )
        self._servers.append(new_srv)
        proc = _FakeProc(pid=717171)
        self._procs.append(proc)

        fake_bin = daemon.DaemonBinary(
            Path(self._tmp) / "cteno-host-cli", Path(self._tmp), Path(self._tmp), "2.15.1", "wheel"
        )
        stopped = []

        async def fake_stop(h=None, timeout=30.0):
            stopped.append(h)
            old_srv.stop()
            return True

        def fake_popen(*args, **kwargs):
            new_srv.start()
            return proc

        with mock.patch.object(daemon, "resolve_daemon_binary", return_value=fake_bin), \
             mock.patch.object(daemon, "stop_daemon", side_effect=fake_stop), \
             mock.patch.object(daemon.subprocess, "Popen", side_effect=fake_popen):
            handle = asyncio.run(daemon.ensure_daemon(home, start_timeout=5.0))
        self.assertEqual(len(stopped), 1)
        self.assertTrue(handle.started)
        self.assertEqual(handle.version, "2.15.1")

    def test_lock_race_live_booting_winner_promotes_to_full_start_timeout(self):
        import asyncio
        from unittest import mock

        home = Path(self._tmp) / "h-race"
        layout = daemon.instance_layout(home)
        self._make_fake_binary()
        winner_srv = _ControlledFakeDaemon(layout.endpoint, boot_complete=False, vendors_ready=False)
        self._servers.append(winner_srv)

        proc = _FakeProc(pid=818181)
        proc.finish(1)  # Loser exits immediately after losing host lock
        self._procs.append(proc)

        def fake_popen(*args, **kwargs):
            winner_srv.start()
            return proc

        async def scenario():
            # Keep crash grace tiny (0.05s) so only promoting to full deadline (5.0s) lets this pass.
            with mock.patch.object(daemon, "_WINNER_CRASH_GRACE", 0.05), \
                 mock.patch.object(daemon.subprocess, "Popen", side_effect=fake_popen):
                task = asyncio.create_task(daemon.ensure_daemon(home, start_timeout=5.0))
                self.assertTrue(await asyncio.to_thread(winner_srv.ping_seen.wait, 2.0))
                # Wait past the 0.05s crash grace window by letting a couple polls pass, then release gates.
                await asyncio.sleep(0.08)
                self.assertFalse(task.done(), "lock-race loser cut off live booting winner at crash grace")
                winner_srv.boot_gate.set()
                self.assertTrue(await asyncio.to_thread(winner_srv.vendors_error_seen.wait, 2.0))
                winner_srv.vendors_gate.set()
                handle = await asyncio.wait_for(task, timeout=2.0)
                self.assertFalse(handle.started)
                self.assertIsNone(handle.pid)
                self.assertEqual(handle.version, "2.15.1")

        asyncio.run(scenario())

        # If a live booting winner never finishes within start_timeout, raise TIMEOUT with pending reason.
        home2 = Path(self._tmp) / "h-r2"
        layout2 = daemon.instance_layout(home2)
        slow_winner = _ControlledFakeDaemon(layout2.endpoint, boot_complete=False, vendors_ready=False)
        self._servers.append(slow_winner)
        proc2 = _FakeProc(pid=828282)
        proc2.finish(1)
        self._procs.append(proc2)

        def fake_popen2(*args, **kwargs):
            slow_winner.start()
            return proc2

        with mock.patch.object(daemon, "_WINNER_CRASH_GRACE", 0.05), \
             mock.patch.object(daemon.subprocess, "Popen", side_effect=fake_popen2):
            with self.assertRaises(daemon.DaemonError) as ctx:
                asyncio.run(daemon.ensure_daemon(home2, start_timeout=0.15))
        self.assertEqual(ctx.exception.code, "TIMEOUT")
        self.assertIn("ping.bootComplete=False", str(ctx.exception))

    def test_legacy_daemon_without_ping_or_vendors_is_backwards_compatible(self):
        import asyncio

        for idx, (name, kwargs) in enumerate((
            ("no_methods_field", dict(methods=False)),
            ("no_ping_or_vendors", dict(methods=["m-test:create-thread"])),
            ("legacy_ping_without_boot_complete", dict(methods=["ping"], legacy_ping=True)),
        )):
            with self.subTest(case=name):
                home = Path(self._tmp) / ("l%d" % idx)
                layout = daemon.instance_layout(home)
                srv = _ControlledFakeDaemon(layout.endpoint, **kwargs).start()
                self._servers.append(srv)
                handle = asyncio.run(daemon.ensure_daemon(home, start_timeout=2.0))
                self.assertFalse(handle.started)
                self.assertEqual(handle.version, "2.15.1")
                if name != "legacy_ping_without_boot_complete":
                    self.assertFalse(srv.ping_seen.is_set())
                srv.stop()


if __name__ == "__main__":
    unittest.main()

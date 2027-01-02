"""Unit tests against an in-process fake owner socket (wire-level, no model)."""
import asyncio
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from cteno_sdk import AgentSpec, ClientTool, CtenoSession, SdkError, TenantRef, spec_to_wire  # noqa: E402

MACHINE = "cteno-test-machine"


class FakeHost:
    def __init__(self, handlers):
        self.handlers = handlers
        self.dir = tempfile.mkdtemp(prefix="cteno-py-sdk-")
        self.path = ("\\\\.\\pipe\\" + os.path.basename(self.dir) if sys.platform == "win32"
                     else os.path.join(self.dir, "host.dev.sock"))
        self.writers = []

    async def start(self):
        if sys.platform == "win32":
            loop = asyncio.get_running_loop()

            def protocol():
                reader = asyncio.StreamReader()
                return asyncio.StreamReaderProtocol(reader, self._serve)
            [self.server] = await loop.start_serving_pipe(protocol, self.path)
        else:
            self.server = await asyncio.start_unix_server(self._serve, path=self.path)
        return self

    async def _serve(self, reader, writer):
        self.writers.append(writer)

        def send(frame):
            writer.write((json.dumps(frame) + "\n").encode())

        while True:
            line = await reader.readline()
            if not line:
                break
            request = json.loads(line)
            method = request["method"]
            unscoped = method[len(MACHINE) + 1:] if method.startswith(MACHINE + ":") else method
            if unscoped == "list-local-rpc-methods":
                send({"requestId": request["requestId"], "result": {"machineId": MACHINE}})
                continue
            if unscoped == "__rpc.subscribe":
                send({"requestId": request["requestId"], "result": {"subscribed": True}})
                continue
            handler = self.handlers.get(unscoped)
            if handler is None:
                send({"requestId": request["requestId"], "error": "Unknown method: " + method})
                continue
            result = handler(request.get("params") or {}, send)
            if asyncio.iscoroutine(result):
                result = await result
            send({"requestId": request["requestId"], "result": result})

    async def close(self):
        for writer in self.writers:
            writer.close()
        self.server.close()


def run(coro):
    return asyncio.get_event_loop().run_until_complete(coro) if sys.version_info < (3, 10) else asyncio.run(coro)


class SpecWireTest(unittest.TestCase):
    def test_string_prompt_is_replace_and_handlers_stay_local(self):
        wire = spec_to_wire(AgentSpec(
            system_prompt="You are X.",
            client_tools=[ClientTool("t1", "d", {"type": "object"}, handler=lambda a, c: 1, timeout_ms=5000)],
            terminal_tools=["t1"], require_terminal_tool=True,
            limits={"maxToolCalls": 3}, tenant=TenantRef("acme", "u1"),
            history=[{"role": "user", "text": "hi"}]))
        self.assertEqual(wire["systemPrompt"], {"mode": "replace", "text": "You are X."})
        self.assertEqual(wire["clientTools"], [{"name": "t1", "inputSchema": {"type": "object"},
                                                "description": "d", "timeoutMs": 5000}])
        self.assertEqual(wire["tenant"], {"tenantId": "acme", "userId": "u1"})
        self.assertTrue(wire["requireTerminalTool"])
        self.assertNotIn("handler", json.dumps(wire))

    def test_empty_spec_is_empty(self):
        self.assertEqual(spec_to_wire(AgentSpec()), {})


class SessionTest(unittest.TestCase):
    def test_create_serves_client_tools_and_run_parses_output(self):
        async def scenario():
            state = {"replies": [], "created": None}

            def create(params, send):
                state["created"] = params
                return {"success": True, "sessionId": "s1"}

            def subscribe(params, send):
                state["subscribe"] = params

                async def fire():
                    await asyncio.sleep(0.05)
                    for call_id, q in (("c1", "noodles"), ("c2", "boom")):
                        send({"method": "__hooks.call", "params": {
                            "callId": call_id, "subscriptionId": "hs-1", "hook_event_name": "ClientTool",
                            "session_id": "s1", "matcher": "search",
                            "payload": {"tool_name": "search", "tool_input": {"q": q},
                                        "tenant": {"tenantId": "acme", "userId": "u1"}}}})
                asyncio.ensure_future(fire())
                return {"subscriptionId": "hs-1"}

            def reply(params, send):
                state["replies"].append(params)
                return {"ok": True}

            def send_message(params, send):
                send({"method": "local-session-event", "params": {
                    "channel": "local-session:message-appended",
                    "payload": {"sessionId": "s1", "message": {"id": "m1", "role": "assistant", "text": json.dumps(
                        {"content": {"type": "acp", "data": {"type": "message", "message": "{\"answer\": 42}"}}})}}}})
                return {"success": True}

            host = await FakeHost({
                "__rpc.hello": lambda p, s: {"capabilities": ["hooks-subscribe-v1", "sdk-session-spec-v1"]},
                "create-thread": create, "__hooks.subscribe": subscribe, "__hooks.reply": reply,
                "send-thread-message": send_message,
                "s1:abort": lambda p, s: {"status": "ok"},
            }).start()
            try:
                client = await CtenoSession.open(host.path)

                async def search(args, ctx):
                    if args["q"] == "boom":
                        raise RuntimeError("upstream down")
                    return {"hits": [args["q"], ctx.tenant.user_id]}

                sid = await client.create(permission_mode="plan", model="m", reasoning_effort="high", spec=AgentSpec(
                    system_prompt="guide", client_tools=[ClientTool("search", handler=search)],
                    tenant=TenantRef("acme", "u1")))
                self.assertEqual(sid, "s1")
                self.assertEqual(state["created"]["modelId"], "m")
                self.assertEqual(state["created"]["reasoningEffort"], "high")
                self.assertEqual(state["subscribe"]["events"], [{"event": "ClientTool", "matcher": "search"}])
                self.assertEqual(state["subscribe"]["sessions"], ["s1"])
                for _ in range(50):
                    if len(state["replies"]) >= 2:
                        break
                    await asyncio.sleep(0.02)
                by_id = {r["callId"]: r["outcome"] for r in state["replies"]}
                self.assertEqual(by_id["c1"], {"updatedOutput": {"hits": ["noodles", "u1"]}})
                self.assertEqual(by_id["c2"], {"continue": False, "reason": "upstream down"})
                result = await client.run("s1", "q")
                self.assertTrue(result.ok)
                self.assertEqual(result.output, {"answer": 42})
                await client.abort("s1")
                client.close()
            finally:
                await host.close()
        run(scenario())

    def test_invalid_spec_surfaces_remote_error(self):
        async def scenario():
            host = await FakeHost({
                "__rpc.hello": lambda p, s: {"capabilities": ["hooks-subscribe-v1", "sdk-session-spec-v1"]},
                "create-thread": lambda p, s: {
                    "success": False, "errorKind": "invalid_sdk_spec", "error": "unknown sdk spec field 'x'"}}).start()
            try:
                client = await CtenoSession.open(host.path)
                with self.assertRaises(SdkError) as raised:
                    await client.create(permission_mode="plan", spec=AgentSpec(system_prompt="x"))
                self.assertEqual(raised.exception.code, "REMOTE")
                self.assertIn("unknown sdk spec field", str(raised.exception))
                client.close()
            finally:
                await host.close()
        run(scenario())

    def test_spec_on_old_daemon_fails_before_creating(self):
        async def scenario():
            created = []
            host = await FakeHost({
                "__rpc.hello": lambda p, s: {"capabilities": ["hooks-subscribe-v1"]},
                "create-thread": lambda p, s: created.append(p) or {"success": True, "sessionId": "s1"},
            }).start()
            try:
                client = await CtenoSession.open(host.path)
                with self.assertRaises(SdkError) as raised:
                    await client.create(permission_mode="plan", spec=AgentSpec(system_prompt="x"))
                self.assertEqual(raised.exception.code, "PROTOCOL")
                self.assertIn("sdk-session-spec-v1", str(raised.exception))
                self.assertIn("2.10.10", str(raised.exception))
                self.assertEqual(created, [])
                client.close()
            finally:
                await host.close()
        run(scenario())

    def test_removed_can_use_tool_is_refused(self):
        async def scenario():
            seen = []
            host = await FakeHost({"send-thread-message": lambda p, s: seen.append(p) or {"success": True}}).start()
            try:
                client = await CtenoSession.open(host.path)
                for callback in (lambda request: False, None):
                    with self.assertRaisesRegex(TypeError, "can_use_tool was removed.*Migration.*CHANGELOG"):
                        await client.run("s1", "x", can_use_tool=callback)
                    with self.assertRaisesRegex(TypeError, "can_use_tool was removed"):
                        await client.run("s1", "x", 600.0, callback)
                self.assertEqual(seen, [])
                client.close()
            finally:
                await host.close()
        run(scenario())

    def test_session_is_continued_as_it_is_or_under_the_mode_that_is_passed(self):
        async def scenario():
            calls = []
            state = {"connected": {"status": "reconnected"}}
            host = await FakeHost({
                "reconnect-session": lambda p, s: calls.append("reconnect") or state["connected"],
                "s1:set-permission-mode": lambda p, s: calls.append("set:" + p["mode"]) or {"status": "ok"},
                "send-thread-message": lambda p, s: calls.append("send") or {"success": True},
                "get-session-messages": lambda p, s: {"messages": []},
            }).start()
            try:
                client = await CtenoSession.open(host.path)
                # Nothing is asked of the host first.
                await client.run("s1", "x")
                await client.run("s1", "x", permission_mode="plan")
                self.assertEqual(calls, ["send", "reconnect", "set:plan", "send"])
                del calls[:]
                for removed in ("default", "acceptEdits"):
                    with self.assertRaisesRegex(ValueError, "use one of: bypassPermissions, plan"):
                        await client.run("s1", "x", permission_mode=removed)
                self.assertEqual(calls, [])
                state["connected"] = {"status": "error", "message": "cannot resume"}
                with self.assertRaisesRegex(SdkError, "cannot resume"):
                    await client.run("s1", "x", permission_mode="plan")
                self.assertEqual(calls, ["reconnect"])
                client.close()
            finally:
                await host.close()
        run(scenario())

    def test_relative_cwd_is_sent_absolute(self):
        async def scenario():
            seen = []
            host = await FakeHost({"create-thread": lambda p, s: seen.append(p) or {"success": True, "sessionId": "s1"}}).start()
            try:
                client = await CtenoSession.open(host.path)
                for mode in (None, "default", "acceptEdits"):
                    with self.assertRaisesRegex(ValueError, "use one of: bypassPermissions, plan"):
                        await client.create(cwd=".", permission_mode=mode)
                self.assertEqual(seen, [])
                await client.create(cwd=".", permission_mode="plan")
                self.assertEqual(seen[-1]["workdir"], os.getcwd())
                self.assertEqual(seen[-1]["permissionMode"], "plan")
                await client.create(cwd=".", permission_mode="bypassPermissions")
                self.assertEqual(seen[-1]["permissionMode"], "bypassPermissions")
                client.close()
            finally:
                await host.close()
        run(scenario())


def _acp_error(message, code):
    return json.dumps({"role": "agent", "content": {"type": "acp", "provider": "cteno", "data": {
        "type": "error", "message": message, "recoverable": True, "errorCode": code}}})


class TurnFailureTest(unittest.TestCase):
    def test_waited_failure_reply_is_not_ok(self):
        async def scenario():
            host = await FakeHost({"send-thread-message": lambda p, s: {
                "success": False, "waited": True, "errorKind": "E_AUTH",
                "error": "OpenAI API error (401 Unauthorized): bad key"}}).start()
            try:
                client = await CtenoSession.open(host.path)
                result = await client.run("s1", "q")
                self.assertFalse(result.ok)
                self.assertEqual(result.error, "OpenAI API error (401 Unauthorized): bad key")
                self.assertEqual(result.error_kind, "E_AUTH")
                client.close()
            finally:
                await host.close()
        run(scenario())

    def test_error_frame_without_answer_is_not_ok_on_old_daemon(self):
        async def scenario():
            def send_message(params, send):
                send({"method": "local-session-event", "params": {
                    "channel": "local-session:message-appended",
                    "payload": {"sessionId": "s1", "message": {"id": "e1", "role": "assistant",
                                "text": _acp_error("OpenAI API error (404 Not Found): ", "E_EXECUTOR")}}}})
                return {"success": True, "waited": True}
            host = await FakeHost({"send-thread-message": send_message,
                                   "get-session-messages": lambda p, s: {"success": True, "messages": []}}).start()
            try:
                client = await CtenoSession.open(host.path)
                result = await client.run("s1", "q")
                self.assertFalse(result.ok)
                self.assertEqual(result.error, "OpenAI API error (404 Not Found): ")
                self.assertEqual(result.error_kind, "E_EXECUTOR")
                client.close()
            finally:
                await host.close()
        run(scenario())

    def test_error_then_answer_is_ok(self):
        async def scenario():
            def send_message(params, send):
                for mid, text in (("e1", _acp_error("503 retrying", "E_PROVIDER")), ("m1", "PONG")):
                    send({"method": "local-session-event", "params": {
                        "channel": "local-session:message-appended",
                        "payload": {"sessionId": "s1", "message": {"id": mid, "role": "assistant", "text": text}}}})
                return {"success": True, "waited": True}
            host = await FakeHost({"send-thread-message": send_message}).start()
            try:
                client = await CtenoSession.open(host.path)
                result = await client.run("s1", "q")
                self.assertTrue(result.ok)
                self.assertEqual(result.text, "PONG")
                client.close()
            finally:
                await host.close()
        run(scenario())


@unittest.skipIf(sys.platform == "win32", "discovery looks for Unix sockets")
class DiscoveryTest(unittest.TestCase):
    """The daemon publishes host[.<tag>].sock; headless serve uses host.host.sock."""

    def test_finds_desktop_dev_and_headless_sockets_only(self):
        import socket
        from cteno_sdk.client import discover_owner_sockets
        root = tempfile.mkdtemp(prefix="cteno-py-discover-")
        socks = []
        try:
            for name in ("host.sock", "host.dev.sock", "host.host.sock", "host.sock.public"):
                s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                s.bind(os.path.join(root, name))
                socks.append(s)
            with open(os.path.join(root, "host.stale.sock"), "w") as f:
                f.write("not a socket")
            os.environ["CTENO_HOST_ROOT"] = root
            names = [p.name for p in discover_owner_sockets()]
            self.assertEqual(names, ["host.dev.sock", "host.host.sock", "host.sock"])
        finally:
            os.environ.pop("CTENO_HOST_ROOT", None)
            for s in socks:
                s.close()
            import shutil
            shutil.rmtree(root, ignore_errors=True)


@unittest.skipIf(sys.platform == "win32", "Unix socket fake daemon")
class OpenReadinessTest(unittest.TestCase):
    """CtenoSession.open() waits for ping + list_available_vendors readiness and preserves errors."""

    def setUp(self):
        import shutil
        self._tmp = tempfile.mkdtemp(prefix="cteno-py-rdy-")
        self._cleanup = lambda: shutil.rmtree(self._tmp, ignore_errors=True)

    def tearDown(self):
        self._cleanup()

    @staticmethod
    def _fake_daemon_cls():
        tests_dir = os.path.dirname(os.path.abspath(__file__))
        if tests_dir not in sys.path:
            sys.path.insert(0, tests_dir)
        from test_daemon import _ControlledFakeDaemon
        return _ControlledFakeDaemon

    def test_open_socket_path_waits_for_boot_complete_and_vendors(self):
        FakeDaemon = self._fake_daemon_cls()
        sock_path = os.path.join(self._tmp, "host.host.sock")
        srv = FakeDaemon(sock_path, machine_id=MACHINE, boot_complete=False, vendors_ready=False).start()

        async def scenario():
            try:
                task = asyncio.create_task(CtenoSession.open(socket_path=sock_path, start_timeout=5.0))
                self.assertTrue(await asyncio.to_thread(srv.ping_seen.wait, 2.0),
                                "open(socket_path=...) did not probe ping")
                await asyncio.sleep(0)
                self.assertFalse(task.done(), "open(socket_path=...) returned before bootComplete=True")

                srv.boot_gate.set()
                self.assertTrue(await asyncio.to_thread(srv.vendors_error_seen.wait, 2.0),
                                "open(socket_path=...) did not probe list_available_vendors")
                await asyncio.sleep(0)
                self.assertFalse(task.done(), "open(socket_path=...) returned before list_available_vendors succeeded")

                srv.vendors_gate.set()
                session = await asyncio.wait_for(task, timeout=2.0)
                try:
                    self.assertEqual(session.machine_id, MACHINE)
                finally:
                    session.close()
            finally:
                srv.stop()

        run(scenario())

    def test_open_socket_path_preserves_startup_failure_and_timeout_reason(self):
        FakeDaemon = self._fake_daemon_cls()

        # Fail-fast on startupSucceeded=False
        fail_sock = os.path.join(self._tmp, "fail.sock")
        fail_srv = FakeDaemon(
            fail_sock, machine_id=MACHINE, boot_complete=True,
            startup_succeeded=False, startup_error="machine auth db corrupt",
        ).start()
        try:
            with self.assertRaises(SdkError) as ctx:
                run(CtenoSession.open(socket_path=fail_sock, start_timeout=10.0))
            self.assertNotEqual(ctx.exception.code, "TIMEOUT")
            self.assertIn("machine auth db corrupt", str(ctx.exception))
        finally:
            fail_srv.stop()

        # Timeout preserves exact pending reason
        slow_sock = os.path.join(self._tmp, "slow.sock")
        slow_srv = FakeDaemon(
            slow_sock, machine_id=MACHINE, boot_complete=False, vendors_ready=False,
        ).start()
        try:
            with self.assertRaises(SdkError) as ctx:
                run(CtenoSession.open(socket_path=slow_sock, start_timeout=0.15))
            self.assertEqual(ctx.exception.code, "TIMEOUT")
            self.assertIn("ping.bootComplete=False", str(ctx.exception))
        finally:
            slow_srv.stop()

        # Unreachable socket_path fails fast with TRANSPORT (does not hang for start_timeout)
        import time
        missing_sock = os.path.join(self._tmp, "nonexistent.sock")
        t0 = time.monotonic()
        with self.assertRaises(SdkError) as ctx:
            run(CtenoSession.open(socket_path=missing_sock, start_timeout=10.0))
        self.assertLess(time.monotonic() - t0, 1.5)
        self.assertEqual(ctx.exception.code, "TRANSPORT")
        self.assertIn(missing_sock, str(ctx.exception))

    def test_open_home_forwards_start_timeout_and_preserves_timeout_reason(self):
        from cteno_sdk import daemon

        FakeDaemon = self._fake_daemon_cls()
        home = os.path.join(self._tmp, "mh")
        layout = daemon.instance_layout(home)
        srv = FakeDaemon(
            layout.endpoint, machine_id=MACHINE, boot_complete=True,
            startup_succeeded=True, ending=False, vendors_ready=False,
        ).start()
        saved = os.environ.get("CTENO_SDK_DAEMON_PATH")
        os.environ.pop("CTENO_SDK_DAEMON_PATH", None)
        try:
            with self.assertRaises(SdkError) as ctx:
                run(CtenoSession.open(home=home, start_timeout=0.15))
            self.assertEqual(ctx.exception.code, "TIMEOUT")
            self.assertIn("ExecutorRegistry not installed", str(ctx.exception))
        finally:
            if saved is not None:
                os.environ["CTENO_SDK_DAEMON_PATH"] = saved
            srv.stop()


if __name__ == "__main__":
    unittest.main()

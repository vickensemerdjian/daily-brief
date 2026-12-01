"""Self-contained smoke test suite for the Windows Python desktop runtime."""

from __future__ import annotations

import base64
import http.client
import json
import shutil
import socketserver
import struct
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from mb.sound import AmbientSound
from morning_brief import MorningBriefApp


def _rpc(origin: str, token: str, cmd: str, **payload) -> dict:
    body = json.dumps({"cmd": cmd, **payload}).encode("utf-8")
    req = urllib.request.Request(
        f"{origin}/__mb/rpc",
        data=body,
        headers={
            "Content-Type": "application/json",
            "X-MB-Token": token,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))


def run_smoke_tests(web_root: Path) -> int:
    passed = 0
    failed = 0
    tmp_dir = Path(tempfile.mkdtemp(prefix="morning-brief-win-smoke-"))
    app = MorningBriefApp(data_dir=tmp_dir, preferred_port=0)

    def check(name: str, fn) -> None:
        nonlocal passed, failed
        try:
            fn()
            passed += 1
            print(f"PASS [{passed}]: {name}")
        except Exception as exc:
            failed += 1
            print(f"FAIL: {name} -> {exc}")

    try:
        app.start_services()
        origin = app.server.origin
        token = app.server.rpc_token

        # 1. Static HTTP server serves HTML, JS MIME, JPG + ETag/304, blocks traversal, returns 404 on manifest.json
        def check_static() -> None:
            with urllib.request.urlopen(f"{origin}/src/background.js", timeout=5) as r:
                assert r.status == 200
                ct = (r.headers.get("Content-Type") or "").lower()
                assert "javascript" in ct, f"Expected javascript Content-Type, got {ct!r}"
                assert len(r.read()) > 100

            with urllib.request.urlopen(f"{origin}/src/newtab/art/chase-autumn.jpg", timeout=5) as r:
                assert r.status == 200
                etag = r.headers.get("ETag")
                assert etag
                assert len(r.read()) > 1000

            req304 = urllib.request.Request(
                f"{origin}/src/newtab/art/chase-autumn.jpg",
                headers={"If-None-Match": etag},
            )
            try:
                urllib.request.urlopen(req304, timeout=5)
                raise AssertionError("Expected 304 Not Modified")
            except urllib.error.HTTPError as err:
                assert err.code == 304

            host, port_str = origin.replace("http://", "").split(":")
            conn = http.client.HTTPConnection(host, int(port_str), timeout=5)
            conn.request("GET", "/../etc/passwd")
            trav_resp = conn.getresponse()
            trav_resp.read()
            assert trav_resp.status in (403, 404), f"Expected 403/404 on traversal, got {trav_resp.status}"

            conn.request("GET", "/manifest.json")
            man_resp = conn.getresponse()
            man_resp.read()
            assert man_resp.status == 404, f"Expected 404 on manifest.json, got {man_resp.status}"
            conn.close()

        check("Static HTTP server serves JS/JPG, ETag/304, blocks traversal & omits manifest.json", check_static)

        # 2. HTML shim injection & role configs
        def check_shim_injection() -> None:
            for role, path, expect_host in [
                ("brief", "/src/newtab/newtab.html", True),
                ("settings", "/src/options/options.html", False),
                ("inspector", "/src/debug/debug.html", False),
            ]:
                with urllib.request.urlopen(f"{origin}{path}", timeout=5) as r:
                    html = r.read().decode("utf-8")
                marker = f'src="/__mb/shim.js?role={role}"'
                assert marker in html, f"Missing {marker} in {path}"

                with urllib.request.urlopen(f"{origin}/__mb/shim.js?role={role}", timeout=5) as r:
                    assert "javascript" in (r.headers.get("Content-Type") or "").lower()
                    shim = r.read().decode("utf-8")
                assert f'"isHostEngine": {str(expect_host).lower()}' in shim
                assert f'"windowRole": "{role}"' in shim

        check("HTML pages inject role-specific shim and valid __MB_CONFIG__", check_shim_injection)

        # 3. RPC security enforces X-MB-Token and rejects cross-origin requests
        def check_rpc_security() -> None:
            req_no_tok = urllib.request.Request(
                f"{origin}/__mb/rpc",
                data=b'{"cmd":"storage:get","keysJson":"null"}',
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            try:
                urllib.request.urlopen(req_no_tok, timeout=5)
                raise AssertionError("Expected 403 without token")
            except urllib.error.HTTPError as err:
                assert err.code == 403

            req_bad_origin = urllib.request.Request(
                f"{origin}/__mb/rpc",
                data=b'{"cmd":"storage:get","keysJson":"null"}',
                headers={
                    "Content-Type": "application/json",
                    "X-MB-Token": token,
                    "Origin": "https://evil.example",
                },
                method="POST",
            )
            try:
                urllib.request.urlopen(req_bad_origin, timeout=5)
                raise AssertionError("Expected 403 for cross-origin RPC")
            except urllib.error.HTTPError as err:
                assert err.code == 403

        check("RPC endpoints enforce X-MB-Token and reject cross-origin requests", check_rpc_security)

        # 4. StorageManager RPC get/set/remove persists atomically to storage.json
        def check_storage() -> None:
            res_set = _rpc(
                origin,
                token,
                "storage:set",
                itemsJson=json.dumps({"smokeKey": "hello-win", "smokeNum": 42}),
            )
            assert res_set["ok"] is True

            res_get = _rpc(
                origin,
                token,
                "storage:get",
                keysJson=json.dumps({"smokeKey": "", "missing": "fallback"}),
            )
            assert res_get["ok"] is True
            parsed = json.loads(res_get["data"])
            assert parsed == {"smokeKey": "hello-win", "missing": "fallback"}

            disk = json.loads(app.storage.storage_file.read_text(encoding="utf-8"))
            assert disk["smokeKey"] == "hello-win"
            assert disk["smokeNum"] == 42

            _rpc(origin, token, "storage:remove", keysJson=json.dumps(["smokeNum"]))
            after = json.loads(_rpc(origin, token, "storage:get", keysJson=json.dumps("smokeNum"))["data"])
            assert after == {}

        check("StorageManager RPC persists get/set/remove atomically to storage.json", check_storage)

        # 5. AlarmManager create/get/clear and due-alarm firing
        def check_alarms() -> None:
            future_ms = time.time() * 1000.0 + 300_000.0
            _rpc(origin, token, "alarms:create", name="winTest", infoJson=json.dumps({"when": future_ms}))
            got = json.loads(_rpc(origin, token, "alarms:get", name="winTest")["data"])
            assert got and got["name"] == "winTest"
            cleared = _rpc(origin, token, "alarms:clear", name="winTest")["data"]
            assert cleared is True

            fired: list[str] = []
            prev_cb = app.alarms.on_fire
            app.alarms.on_fire = lambda e: fired.append(e.name)
            try:
                app.alarms.create("dueNow", json.dumps({"when": time.time() * 1000.0 - 100.0}))
                due = app.alarms.check_due_alarms()
                assert [d.name for d in due] == ["dueNow"]
                assert fired == ["dueNow"]
            finally:
                app.alarms.on_fire = prev_cb

        check("AlarmManager create/get/clear and due-alarm firing work", check_alarms)

        # 6. OAuthLoopbackServer accepts localhost & 127.0.0.1 callbacks end-to-end
        def check_oauth_loopback() -> None:
            assert app.oauth.loopback_callback_url.startswith("http://127.0.0.1:")
            assert app.oauth.localhost_callback_url.startswith("http://localhost:")
            result_box: dict[str, str] = {}

            def runner() -> None:
                result_box["url"] = app.oauth.start_auth_flow("https://accounts.google.com", open_browser=False)

            t = threading.Thread(target=runner, daemon=True)
            t.start()
            time.sleep(0.08)

            callback = f"{app.oauth.localhost_callback_url}?code=test-auth-code&state=xyz"
            with urllib.request.urlopen(callback, timeout=5) as r:
                assert r.status == 200
                body = r.read().decode("utf-8")
                assert "Signed in to Morning Brief" in body

            t.join(timeout=5)
            assert result_box.get("url", "").endswith("/oauth/callback?code=test-auth-code&state=xyz")

        check("OAuthLoopbackServer returns dual URLs and completes callback flow", check_oauth_loopback)

        # 7. NativeFetch + CookieStore handles GET/POST, cookies, and non-2xx statuses
        def check_native_fetch() -> None:
            class _EchoHandler(BaseHTTPRequestHandler):
                def log_message(self, format: str, *args) -> None:  # noqa: A002
                    return

                def do_POST(self) -> None:
                    length = int(self.headers.get("Content-Length") or "0")
                    body = self.rfile.read(length).decode("utf-8")
                    out = json.dumps({"echo": body, "cookie": self.headers.get("Cookie", "")}).encode("utf-8")
                    self.send_response(201)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Set-Cookie", "mb_sess=win_ok; Path=/; HttpOnly")
                    self.send_header("Content-Length", str(len(out)))
                    self.end_headers()
                    self.wfile.write(out)

                def do_GET(self) -> None:
                    if self.path == "/teapot":
                        msg = b'{"error":"bad_req"}'
                        self.send_response(400)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(msg)))
                        self.end_headers()
                        self.wfile.write(msg)
                        return
                    out = json.dumps({"cookie": self.headers.get("Cookie", "")}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(out)))
                    self.end_headers()
                    self.wfile.write(out)

            class _EchoServer(ThreadingHTTPServer):
                def server_bind(self) -> None:
                    socketserver.TCPServer.server_bind(self)
                    host, port = self.server_address[:2]
                    self.server_name = host
                    self.server_port = port

            echo_srv = _EchoServer(("127.0.0.1", 0), _EchoHandler)
            echo_port = echo_srv.server_address[1]
            echo_thread = threading.Thread(target=echo_srv.serve_forever, daemon=True)
            echo_thread.start()
            try:
                post_res = json.loads(
                    _rpc(
                        origin,
                        token,
                        "net:fetch",
                        reqJson=json.dumps({
                            "url": f"http://127.0.0.1:{echo_port}/echo",
                            "method": "POST",
                            "headers": {"Content-Type": "text/plain"},
                            "bodyText": "hello-canvas",
                            "credentials": "include",
                        }),
                    )["data"]
                )
                assert post_res["status"] == 201
                decoded_post = json.loads(base64.b64decode(post_res["bodyBase64"]).decode("utf-8"))
                assert decoded_post["echo"] == "hello-canvas"

                get_res = json.loads(
                    _rpc(
                        origin,
                        token,
                        "net:fetch",
                        reqJson=json.dumps({
                            "url": f"http://127.0.0.1:{echo_port}/check",
                            "method": "GET",
                            "credentials": "include",
                        }),
                    )["data"]
                )
                assert get_res["status"] == 200
                decoded_get = json.loads(base64.b64decode(get_res["bodyBase64"]).decode("utf-8"))
                assert "mb_sess=win_ok" in decoded_get["cookie"]

                err_res = json.loads(
                    _rpc(
                        origin,
                        token,
                        "net:fetch",
                        reqJson=json.dumps({
                            "url": f"http://127.0.0.1:{echo_port}/teapot",
                            "method": "GET",
                        }),
                    )["data"]
                )
                assert err_res["status"] == 400
            finally:
                echo_srv.shutdown()
                echo_srv.server_close()

        check("NativeFetch + CookieStore preserves POST bodies, cookies, and non-2xx responses", check_native_fetch)

        # 8. SSE event stream + runtime:sendMessage -> rpc-reply round-trip
        def _read_sse_event(fp) -> tuple[str, str]:
            ev_name = ""
            data_lines: list[str] = []
            while True:
                raw = fp.readline()
                if not raw:
                    raise EOFError("SSE stream closed cleanly before event")
                line = raw.decode("utf-8").rstrip("\r\n")
                if line == "":
                    if data_lines:
                        return ev_name, "\n".join(data_lines)
                    continue
                if line.startswith(":"):
                    continue
                if line.startswith("event:"):
                    ev_name = line.split(":", 1)[1].strip()
                elif line.startswith("data:"):
                    data_lines.append(line.split(":", 1)[1].lstrip())

        def check_sse_rpc_roundtrip() -> None:
            host, port_str = origin.replace("http://", "").split(":")
            sse_conn = http.client.HTTPConnection(host, int(port_str), timeout=5)
            sse_conn.request("GET", f"/__mb/events?token={token}")
            sse_resp = sse_conn.getresponse()
            assert sse_resp.status == 200

            # Read initial ": connected\n\n" comment + blank line before marking bg:ready
            first = sse_resp.fp.readline().decode("utf-8")
            assert first.startswith(":"), f"Expected SSE comment, got {first!r}"
            blank = sse_resp.fp.readline().decode("utf-8")
            assert blank.strip() == "", f"Expected SSE blank separator, got {blank!r}"

            # Mark bg ready as host engine does and read lifecycle event
            assert _rpc(origin, token, "bg:ready")["ok"] is True
            lc_name, lc_data = _read_sse_event(sse_resp.fp)
            assert lc_name == "lifecycle", f"Expected lifecycle event, got {lc_name!r} ({lc_data!r})"

            rpc_box: dict = {}

            def send_from_secondary() -> None:
                rpc_box["resp"] = _rpc(
                    origin,
                    token,
                    "runtime:sendMessage",
                    msgJson=json.dumps({"type": "settings:get"}),
                )

            t = threading.Thread(target=send_from_secondary, daemon=True)
            t.start()

            ev_name, ev_data = _read_sse_event(sse_resp.fp)
            assert ev_name == "dispatchMessage", f"Expected dispatchMessage, got {ev_name!r} ({ev_data!r})"
            req_payload = json.loads(ev_data)
            assert json.loads(req_payload["msgJson"]) == {"type": "settings:get"}

            reply_req = urllib.request.Request(
                f"{origin}/__mb/rpc-reply",
                data=json.dumps({
                    "id": req_payload["id"],
                    "ok": True,
                    "resultJson": json.dumps({"ok": True, "data": {"briefTime": "06:00"}}),
                }).encode("utf-8"),
                headers={"Content-Type": "application/json", "X-MB-Token": token},
                method="POST",
            )
            with urllib.request.urlopen(reply_req, timeout=5) as r:
                assert r.status == 200

            t.join(timeout=5)
            out = json.loads(rpc_box["resp"]["data"])
            assert out["ok"] is True and out["data"]["briefTime"] == "06:00"
            sse_conn.close()

        check("SSE host event stream and runtime:sendMessage round-trip succeed", check_sse_rpc_roundtrip)

        # 9. AmbientSound synthesizes valid RIFF/WAVE PCM buffer
        def check_sound() -> None:
            wav = AmbientSound().wav_data("open")
            assert len(wav) > 44
            assert wav[:4] == b"RIFF"
            assert wav[8:12] == b"WAVE"
            samples = wav[44:244]
            assert any(b != 0 for b in samples)

        check("AmbientSound synthesizes valid non-silent RIFF/WAVE chime", check_sound)

        # 10. Standalone Settings UI contains expected controls and omits legacy extension panels
        def check_settings_html() -> None:
            with urllib.request.urlopen(f"{origin}/src/options/options.html", timeout=5) as r:
                html = r.read().decode("utf-8")
            for required in (
                'id="accounts"',
                'id="signin-canvas"',
                'id="oauth-clients-wrap"',
                'id="aiProvider"',
                'id="calendars-card"',
            ):
                assert required in html, f"Missing {required} in options.html"
            assert 'id="sync-card"' not in html
            assert 'id="perm-card"' not in html

        check("Standalone options.html includes core UI IDs and omits legacy extension panels", check_settings_html)

    finally:
        app.stop_services()
        shutil.rmtree(tmp_dir, ignore_errors=True)

    total = passed + failed
    print(f"Windows smoke test summary: {passed}/{total} checks passed.")
    return 0 if failed == 0 else 1

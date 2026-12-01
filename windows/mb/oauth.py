"""Dual-stack loopback HTTP server for Google & Microsoft OAuth PKCE redirects."""

from __future__ import annotations

import socket
import socketserver
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit


SUCCESS_HTML = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Morning Brief — Signed in</title>
  <style>
    body {
      margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #f9f8f6; color: #1f1d2b;
      display: grid; place-items: center; min-height: 100vh;
    }
    @media (prefers-color-scheme: dark) {
      body { background: #131315; color: #f0eee9; }
      .box { background: #1c1c20; border-color: rgba(255,255,255,0.08); }
    }
    .box {
      background: #fff; border: 1px solid #e6e3da; border-radius: 14px;
      padding: 28px 34px; text-align: center; max-width: 420px;
      box-shadow: 0 10px 30px rgba(0,0,0,0.08);
    }
    h1 { margin: 0 0 8px; font-family: Georgia, serif; font-style: italic; font-size: 22px; font-weight: 500; }
    p { margin: 0; opacity: 0.78; font-size: 14px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="box">
    <h1>Signed in to Morning Brief</h1>
    <p>You can close this tab and return to Morning Brief.</p>
  </div>
  <script>setTimeout(() => { try { window.close(); } catch {} }, 400);</script>
</body>
</html>
""".encode("utf-8")


class _IPv6ThreadingHTTPServer(ThreadingHTTPServer):
    address_family = socket.AF_INET6
    allow_reuse_address = True
    daemon_threads = True

    def server_bind(self) -> None:
        try:
            self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
        except OSError:
            pass
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host
        self.server_port = port


class _IPv4ThreadingHTTPServer(ThreadingHTTPServer):
    address_family = socket.AF_INET
    allow_reuse_address = True
    daemon_threads = True

    def server_bind(self) -> None:
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host
        self.server_port = port


class OAuthLoopbackServer:
    def __init__(self) -> None:
        self.port: int = 0
        self._servers: list[ThreadingHTTPServer] = []
        self._threads: list[threading.Thread] = []
        self._lock = threading.Lock()
        self._pending_event: threading.Event | None = None
        self._pending_result: str | None = None
        self._pending_error: Exception | None = None
        self.on_focus_request = None

    @property
    def loopback_callback_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/oauth/callback"

    @property
    def localhost_callback_url(self) -> str:
        return f"http://localhost:{self.port}/oauth/callback"

    def start(self, preferred_port: int = 48124) -> None:
        if self._servers:
            return

        owner = self

        class CallbackHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

            def do_GET(self) -> None:
                parsed = urlsplit(self.path)
                if parsed.path != "/oauth/callback":
                    body = b"Not Found"
                    self.send_response(404)
                    self.send_header("Content-Type", "text/plain; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(body)
                    return

                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(SUCCESS_HTML)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(SUCCESS_HTML)

                host_header = (self.headers.get("Host") or "").lower()
                origin = (
                    f"http://localhost:{owner.port}"
                    if host_header.startswith("localhost")
                    else f"http://127.0.0.1:{owner.port}"
                )
                owner._complete_pending(f"{origin}{self.path}")

        v4, v6, bound_port = self._bind_dual_stack(CallbackHandler, preferred_port)
        self.port = bound_port
        self._servers = [s for s in (v4, v6) if s is not None]

        for idx, srv in enumerate(self._servers):
            t = threading.Thread(target=srv.serve_forever, name=f"OAuthLoopback.{idx}", daemon=True)
            t.start()
            self._threads.append(t)

    def stop(self) -> None:
        self._fail_pending(RuntimeError("OAuth server stopped."))
        for srv in self._servers:
            try:
                srv.shutdown()
                srv.server_close()
            except Exception:
                pass
        self._servers.clear()
        self._threads.clear()

    def start_auth_flow(self, url: str, open_browser: bool = True, timeout: float = 300.0) -> str:
        parsed = urlsplit(url)
        if parsed.scheme not in ("http", "https"):
            raise ValueError("Invalid OAuth authorization URL.")

        event = threading.Event()
        with self._lock:
            if self._pending_event is not None:
                self._pending_error = RuntimeError("Sign-in cancelled because a new sign-in started.")
                self._pending_event.set()
            self._pending_event = event
            self._pending_result = None
            self._pending_error = None

        if open_browser:
            opened = webbrowser.open(url)
            if not opened:
                self._fail_pending(RuntimeError("Unable to open the default browser for sign-in."))
                raise RuntimeError("Unable to open the default browser for sign-in.")

        if not event.wait(timeout):
            self._fail_pending(TimeoutError("Sign-in timed out after 5 minutes."))
            raise TimeoutError("Sign-in timed out after 5 minutes.")

        with self._lock:
            if self._pending_error is not None:
                err = self._pending_error
                self._pending_error = None
                raise err
            if self._pending_result is None:
                raise RuntimeError("OAuth sign-in did not return a callback URL.")
            return self._pending_result

    def _complete_pending(self, callback_url: str) -> None:
        with self._lock:
            ev = self._pending_event
            if ev is None:
                return
            self._pending_result = callback_url
            self._pending_error = None
            self._pending_event = None
            ev.set()
        if callable(self.on_focus_request):
            try:
                self.on_focus_request()
            except Exception:
                pass

    def _fail_pending(self, error: Exception) -> None:
        with self._lock:
            ev = self._pending_event
            if ev is None:
                return
            self._pending_result = None
            self._pending_error = error
            self._pending_event = None
            ev.set()

    def _bind_dual_stack(
        self, handler_cls: type[BaseHTTPRequestHandler], preferred_port: int
    ) -> tuple[ThreadingHTTPServer, ThreadingHTTPServer | None, int]:
        try:
            v4 = _IPv4ThreadingHTTPServer(("127.0.0.1", preferred_port), handler_cls)
            port = v4.server_address[1]
            v6 = None
            try:
                v6 = _IPv6ThreadingHTTPServer(("::1", port), handler_cls)
            except OSError:
                v6 = None
            return v4, v6, port
        except OSError:
            pass

        v4 = _IPv4ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        port = v4.server_address[1]
        v6 = None
        try:
            v6 = _IPv6ThreadingHTTPServer(("::1", port), handler_cls)
        except OSError:
            v6 = None
        return v4, v6, port

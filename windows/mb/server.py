"""Local static asset server + token-protected RPC & SSE bridge."""

from __future__ import annotations

import hmac
import json
import queue
import re
import secrets
import socketserver
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qs, unquote, urlsplit


MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".wav": "audio/wav",
}

IMMUTABLE_EXTS = {".jpg", ".jpeg", ".png", ".svg", ".webp", ".gif", ".ico", ".woff2"}

HTML_ROLE_MAP = {
    "src/newtab/newtab.html": "brief",
    "src/options/options.html": "settings",
    "src/debug/debug.html": "inspector",
}

HEAD_OPEN_RE = re.compile(r"<head\b[^>]*>", re.IGNORECASE)


class StaticBridgeServer:
    def __init__(
        self,
        web_root: Path,
        shim_source: str,
        initial_theme_fn: Callable[[], str],
        oauth_loopback_fn: Callable[[], str],
        oauth_localhost_fn: Callable[[], str],
        rpc_handler: Callable[[str, dict[str, Any]], Any],
        platform_os: str = "win",
        platform_arch: str = "x86-64",
    ) -> None:
        self.web_root = web_root.resolve()
        self.shim_source = shim_source
        self.initial_theme_fn = initial_theme_fn
        self.oauth_loopback_fn = oauth_loopback_fn
        self.oauth_localhost_fn = oauth_localhost_fn
        self.rpc_handler = rpc_handler
        self.platform_os = platform_os
        self.platform_arch = platform_arch

        self.rpc_token = secrets.token_urlsafe(32)
        self.port: int = 0
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

        self._sse_lock = threading.Lock()
        self._sse_clients: list[queue.Queue[str | None]] = []

        self._pending_lock = threading.Lock()
        self._pending_replies: dict[str, tuple[threading.Event, dict[str, Any]]] = {}

    @property
    def origin(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def role_url(self, role: str) -> str:
        for rel, r in HTML_ROLE_MAP.items():
            if r == role:
                return f"{self.origin}/{rel}"
        return f"{self.origin}/src/newtab/newtab.html"

    def start(self, preferred_port: int = 48123) -> None:
        if self._httpd is not None:
            return
        owner = self

        class _Server(ThreadingHTTPServer):
            allow_reuse_address = True
            daemon_threads = True

            def server_bind(self) -> None:
                socketserver.TCPServer.server_bind(self)
                host, port = self.server_address[:2]
                self.server_name = host
                self.server_port = port

            def handle_error(self, request, client_address) -> None:
                return

        class _Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

            def _check_auth(self, query_token: str | None = None) -> bool:
                origin_hdr = (self.headers.get("Origin") or "").strip()
                if origin_hdr and origin_hdr != owner.origin:
                    self._send_json(403, {"ok": False, "error": "Forbidden origin"})
                    return False
                token = self.headers.get("X-MB-Token") or query_token or ""
                if not hmac.compare_digest(token, owner.rpc_token):
                    self._send_json(403, {"ok": False, "error": "Invalid token"})
                    return False
                return True

            def _send_bytes(
                self,
                status: int,
                body: bytes,
                content_type: str,
                extra_headers: dict[str, str] | None = None,
                head_only: bool = False,
            ) -> None:
                self.close_connection = True
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Connection", "close")
                if extra_headers:
                    for k, v in extra_headers.items():
                        self.send_header(k, v)
                self.end_headers()
                if not head_only and body:
                    self.wfile.write(body)

            def _send_json(self, status: int, obj: Any) -> None:
                body = json.dumps(obj, separators=(",", ":")).encode("utf-8")
                self._send_bytes(
                    status,
                    body,
                    "application/json; charset=utf-8",
                    {"Cache-Control": "no-store"},
                )

            def _serve_shim(self, query_str: str) -> None:
                qs = parse_qs(query_str)
                role = (qs.get("role") or ["brief"])[0]
                if role not in ("brief", "settings", "inspector"):
                    role = "brief"
                cfg = {
                    "appOrigin": owner.origin,
                    "oauthLoopbackUrl": owner.oauth_loopback_fn(),
                    "oauthLocalhostUrl": owner.oauth_localhost_fn(),
                    "isHostEngine": role == "brief",
                    "windowRole": role,
                    "initialTheme": owner.initial_theme_fn(),
                    "rpcToken": owner.rpc_token,
                    "platformOs": owner.platform_os,
                    "platformArch": owner.platform_arch,
                }
                js = f"window.__MB_CONFIG__ = {json.dumps(cfg)};\n{owner.shim_source}\n"
                self._send_bytes(
                    200,
                    js.encode("utf-8"),
                    "application/javascript; charset=utf-8",
                    {"Cache-Control": "no-store"},
                )

            def _serve_sse(self, query_str: str) -> None:
                qs = parse_qs(query_str)
                q_token = (qs.get("token") or [""])[0]
                if not self._check_auth(query_token=q_token):
                    return

                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "keep-alive")
                self.end_headers()

                client_q: queue.Queue[str | None] = queue.Queue()
                with owner._sse_lock:
                    owner._sse_clients.append(client_q)
                try:
                    self.wfile.write(b": connected\n\n")
                    self.wfile.flush()
                    while True:
                        try:
                            frame = client_q.get(timeout=15.0)
                        except queue.Empty:
                            self.wfile.write(b": keepalive\n\n")
                            self.wfile.flush()
                            continue
                        if frame is None:
                            break
                        self.wfile.write(frame.encode("utf-8"))
                        self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass
                finally:
                    with owner._sse_lock:
                        if client_q in owner._sse_clients:
                            owner._sse_clients.remove(client_q)

            def _serve_static(self, raw_path: str, head_only: bool = False) -> None:
                decoded = unquote(raw_path)
                if "\0" in decoded:
                    self._send_bytes(400, b"400 Bad Request\n", "text/plain; charset=utf-8")
                    return

                rel = decoded.lstrip("/") or "src/newtab/newtab.html"
                if ".." in rel.split("/"):
                    self._send_bytes(403, b"403 Forbidden\n", "text/plain; charset=utf-8")
                    return

                candidate = (owner.web_root / rel).resolve()
                try:
                    candidate.relative_to(owner.web_root)
                except ValueError:
                    self._send_bytes(403, b"403 Forbidden\n", "text/plain; charset=utf-8")
                    return

                if not candidate.exists() or candidate.is_dir():
                    self._send_bytes(404, b"404 Not Found\n", "text/plain; charset=utf-8")
                    return

                ext = candidate.suffix.lower()
                mime = MIME_TYPES.get(ext, "application/octet-stream")

                role = HTML_ROLE_MAP.get(rel)
                if role:
                    html = candidate.read_text(encoding="utf-8")
                    tag = f'<script src="/__mb/shim.js?role={role}"></script>'
                    match = HEAD_OPEN_RE.search(html)
                    if match:
                        idx = match.end()
                        html = f"{html[:idx]}\n  {tag}{html[idx:]}"
                    else:
                        html = f"{tag}\n{html}"
                    body = html.encode("utf-8")
                    self._send_bytes(
                        200,
                        body,
                        mime,
                        {"Cache-Control": "no-store"},
                        head_only=head_only,
                    )
                    return

                stat = candidate.stat()
                etag = f'W/"{stat.st_size}-{int(stat.st_mtime * 1000)}"'
                cache_control = "public, max-age=86400" if ext in IMMUTABLE_EXTS else "no-cache"
                if_none_match = self.headers.get("If-None-Match") or ""
                if if_none_match and (if_none_match == "*" or etag in if_none_match):
                    self.close_connection = True
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.send_header("Cache-Control", cache_control)
                    self.send_header("Connection", "close")
                    self.end_headers()
                    return

                data = candidate.read_bytes()
                self._send_bytes(
                    200,
                    data,
                    mime,
                    {"ETag": etag, "Cache-Control": cache_control},
                    head_only=head_only,
                )

            def do_HEAD(self) -> None:
                parsed = urlsplit(self.path)
                self._serve_static(parsed.path, head_only=True)

            def do_GET(self) -> None:
                parsed = urlsplit(self.path)
                if parsed.path == "/__mb/shim.js":
                    self._serve_shim(parsed.query)
                elif parsed.path == "/__mb/events":
                    self._serve_sse(parsed.query)
                else:
                    self._serve_static(parsed.path, head_only=False)

            def do_POST(self) -> None:
                parsed = urlsplit(self.path)
                if not self._check_auth():
                    return

                length = int(self.headers.get("Content-Length") or "0")
                if length < 0 or length > 32 * 1024 * 1024:
                    self._send_json(413, {"ok": False, "error": "Payload too large"})
                    return
                raw = self.rfile.read(length) if length > 0 else b"{}"
                try:
                    body = json.loads(raw.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    self._send_json(400, {"ok": False, "error": "Malformed JSON"})
                    return

                if parsed.path == "/__mb/rpc":
                    cmd = str(body.get("cmd") or "")
                    try:
                        data = owner.rpc_handler(cmd, body)
                        self._send_json(200, {"ok": True, "data": data})
                    except Exception as exc:
                        self._send_json(200, {"ok": False, "error": str(exc)})
                elif parsed.path == "/__mb/rpc-reply":
                    req_id = str(body.get("id") or "")
                    owner._resolve_reply(req_id, body)
                    self._send_json(200, {"ok": True})
                else:
                    self._send_json(404, {"ok": False, "error": "Not found"})

        try:
            srv = _Server(("127.0.0.1", preferred_port), _Handler)
        except OSError:
            srv = _Server(("127.0.0.1", 0), _Handler)

        self._httpd = srv
        self.port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, name="StaticBridgeServer", daemon=True)
        t.start()
        self._thread = t

    def stop(self) -> None:
        with self._sse_lock:
            for q in self._sse_clients:
                q.put(None)
            self._sse_clients.clear()

        with self._pending_lock:
            for req_id, (ev, box) in list(self._pending_replies.items()):
                box["ok"] = False
                box["error"] = "Server stopped."
                ev.set()
            self._pending_replies.clear()

        if self._httpd is not None:
            try:
                self._httpd.shutdown()
                self._httpd.server_close()
            except Exception:
                pass
            self._httpd = None

    def push_event(self, event_name: str, data: Any) -> int:
        payload = data if isinstance(data, str) else json.dumps(data, separators=(",", ":"))
        frame = f"event: {event_name}\ndata: {payload}\n\n"
        with self._sse_lock:
            clients = list(self._sse_clients)
            for q in clients:
                q.put(frame)
        return len(clients)

    def dispatch_background_message(self, msg_json: str, timeout: float = 45.0) -> str:
        req_id = uuid.uuid4().hex
        ev = threading.Event()
        box: dict[str, Any] = {}
        with self._pending_lock:
            self._pending_replies[req_id] = (ev, box)

        try:
            count = self.push_event("dispatchMessage", {"id": req_id, "msgJson": msg_json})
            if count == 0:
                raise RuntimeError("Background host engine is not connected.")
            if not ev.wait(timeout):
                raise TimeoutError("Timed out waiting for background handler reply.")
            if not box.get("ok"):
                raise RuntimeError(str(box.get("error") or "Background handler failed."))
            return str(box.get("resultJson") or "null")
        finally:
            with self._pending_lock:
                self._pending_replies.pop(req_id, None)

    def _resolve_reply(self, req_id: str, body: dict[str, Any]) -> None:
        with self._pending_lock:
            entry = self._pending_replies.get(req_id)
            if entry is None:
                return
            ev, box = entry
            box.update(body)
            ev.set()

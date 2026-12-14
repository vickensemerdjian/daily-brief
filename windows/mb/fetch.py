"""CORS-free native HTTP fetch + Canvas cookie jar bridge."""

from __future__ import annotations

import base64
import email.utils
import http.cookies
import json
import os
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit


class CookieStore:
    """Thread-safe persistent cookie jar for Canvas LMS session requests."""

    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self.file_path = directory / "cookies.json"
        self._lock = threading.RLock()
        self._cookies: dict[tuple[str, str, str], dict[str, Any]] = {}
        self._load()

    def _load(self) -> None:
        if not self.file_path.exists():
            return
        try:
            raw = json.loads(self.file_path.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                for item in raw:
                    if isinstance(item, dict) and item.get("name") and item.get("domain"):
                        key = (
                            str(item["domain"]).lower(),
                            str(item.get("path") or "/"),
                            str(item["name"]),
                        )
                        self._cookies[key] = item
        except (OSError, json.JSONDecodeError):
            pass

    def _persist_locked(self) -> None:
        now = time.time()
        items = [
            c
            for c in self._cookies.values()
            if c.get("expires") is None or float(c["expires"]) > now
        ]
        payload = json.dumps(items, separators=(",", ":")).encode("utf-8")
        fd, tmp_name = tempfile.mkstemp(prefix=".cookies.", suffix=".tmp", dir=str(self.directory))
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(payload)
            if os.name != "nt":
                try:
                    os.chmod(tmp_name, 0o600)
                except OSError:
                    pass
            os.replace(tmp_name, self.file_path)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass

    def absorb_set_cookie_headers(self, headers: list[str], url: str) -> None:
        if not headers:
            return
        parsed = urlsplit(url)
        default_domain = (parsed.hostname or "").lower()
        if not default_domain:
            return

        changed = False
        with self._lock:
            for raw in headers:
                jar = http.cookies.SimpleCookie()
                try:
                    jar.load(raw)
                except http.cookies.CookieError:
                    continue
                for name, morsel in jar.items():
                    changed |= self._store_morsel_locked(name, morsel, default_domain)
            if changed:
                self._persist_locked()

    def absorb_pywebview_cookies(self, raw_cookies: Any, fallback_origin: str) -> int:
        if not raw_cookies:
            return 0
        default_domain = (urlsplit(fallback_origin).hostname or "").lower()
        count = 0
        with self._lock:
            for item in raw_cookies:
                if isinstance(item, http.cookies.SimpleCookie):
                    for name, morsel in item.items():
                        if self._store_morsel_locked(name, morsel, default_domain):
                            count += 1
                elif isinstance(item, dict) and item.get("name"):
                    domain = str(item.get("domain") or default_domain).lower()
                    path = str(item.get("path") or "/")
                    name = str(item["name"])
                    self._cookies[(domain, path, name)] = {
                        "name": name,
                        "value": str(item.get("value") or ""),
                        "domain": domain,
                        "path": path,
                        "secure": bool(item.get("secure", False)),
                        "expires": item.get("expires"),
                    }
                    count += 1
            if count:
                self._persist_locked()
        return count

    def _store_morsel_locked(
        self, name: str, morsel: http.cookies.Morsel, default_domain: str
    ) -> bool:
        domain = (morsel["domain"] or default_domain).strip().lower()
        if not domain:
            return False
        path = (morsel["path"] or "/").strip() or "/"
        expires: float | None = None
        if morsel["max-age"]:
            try:
                expires = time.time() + float(morsel["max-age"])
            except ValueError:
                expires = None
        elif morsel["expires"]:
            try:
                dt = email.utils.parsedate_to_datetime(morsel["expires"])
                if dt is not None:
                    expires = dt.timestamp()
            except (TypeError, ValueError):
                expires = None

        key = (domain, path, name)
        if expires is not None and expires <= time.time():
            self._cookies.pop(key, None)
            return True

        self._cookies[key] = {
            "name": name,
            "value": morsel.value,
            "domain": domain,
            "path": path,
            "secure": bool(morsel["secure"]),
            "expires": expires,
        }
        return True

    def cookie_header_for(self, url: str) -> str:
        parsed = urlsplit(url)
        host = (parsed.hostname or "").lower()
        if not host:
            return ""
        req_path = parsed.path or "/"
        is_https = parsed.scheme.lower() == "https"
        now = time.time()

        pairs: list[str] = []
        with self._lock:
            for c in self._cookies.values():
                exp = c.get("expires")
                if exp is not None and float(exp) <= now:
                    continue
                if c.get("secure") and not is_https:
                    continue
                domain = str(c.get("domain") or "").lower()
                if domain.startswith("."):
                    bare = domain[1:]
                    if host != bare and not host.endswith(domain):
                        continue
                elif host != domain:
                    continue
                cpath = str(c.get("path") or "/")
                if not req_path.startswith(cpath):
                    continue
                pairs.append(f"{c['name']}={c['value']}")
        return "; ".join(pairs)


def perform_fetch(req_json: str, cookie_store: CookieStore) -> str:
    payload = json.loads(req_json) if req_json else {}
    url = str(payload.get("url") or "")
    parsed = urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("Invalid URL passed to native fetch.")

    method = str(payload.get("method") or "GET").upper()
    raw_headers = payload.get("headers") or {}
    headers: dict[str, str] = {
        str(k): str(v) for k, v in raw_headers.items() if v is not None
    }
    credentials = str(payload.get("credentials") or "same-origin")

    body: bytes | None = None
    if payload.get("bodyBase64") is not None:
        body = base64.b64decode(str(payload["bodyBase64"]))
    elif payload.get("bodyText") is not None:
        body = str(payload["bodyText"]).encode("utf-8")
    elif method in ("POST", "PUT", "PATCH"):
        body = b""

    if credentials == "include" and not any(k.lower() == "cookie" for k in headers):
        cookie_hdr = cookie_store.cookie_header_for(url)
        if cookie_hdr:
            headers["Cookie"] = cookie_hdr

    if not any(k.lower() == "user-agent" for k in headers):
        headers["User-Agent"] = "MorningBrief/0.1"

    timeout_s = 90.0
    raw_timeout_ms = payload.get("timeoutMs")
    if isinstance(raw_timeout_ms, (int, float)) and raw_timeout_ms > 0:
        timeout_s = max(5.0, min(180.0, float(raw_timeout_ms) / 1000.0))

    req = urllib.request.Request(url=url, data=body, headers=headers, method=method)

    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            status = int(resp.status)
            reason = str(resp.reason or "")
            final_url = str(resp.geturl() or url)
            resp_headers_obj = resp.headers
            data = resp.read()
    except urllib.error.HTTPError as err:
        status = int(err.code)
        reason = str(err.reason or "")
        final_url = str(err.geturl() or url)
        resp_headers_obj = err.headers
        data = err.read() if err.fp else b""

    resp_headers: dict[str, str] = {}
    set_cookies: list[str] = []
    if resp_headers_obj is not None:
        if hasattr(resp_headers_obj, "get_all"):
            set_cookies = resp_headers_obj.get_all("Set-Cookie") or []
        for k, v in resp_headers_obj.items():
            if k.lower() == "set-cookie":
                continue
            if k in resp_headers:
                resp_headers[k] = f"{resp_headers[k]}, {v}"
            else:
                resp_headers[k] = v

    if credentials == "include" and set_cookies:
        cookie_store.absorb_set_cookie_headers(set_cookies, final_url)

    out = {
        "status": status,
        "statusText": reason,
        "url": final_url,
        "headers": resp_headers,
        "bodyBase64": base64.b64encode(data).decode("ascii"),
    }
    return json.dumps(out, separators=(",", ":"))

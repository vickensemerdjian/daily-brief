"""Morning Brief standalone Windows desktop app (Python + pywebview / Edge WebView2)."""

from __future__ import annotations

import argparse
import json
import platform
import sys
import threading
import webbrowser
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

WINDOWS_DIR = Path(__file__).resolve().parent
if str(WINDOWS_DIR) not in sys.path:
    sys.path.insert(0, str(WINDOWS_DIR))

from mb.alarms import AlarmEntry, AlarmManager  # noqa: E402
from mb.fetch import CookieStore, perform_fetch  # noqa: E402
from mb.oauth import OAuthLoopbackServer  # noqa: E402
from mb.server import HTML_ROLE_MAP, StaticBridgeServer  # noqa: E402
from mb.sound import AmbientSound  # noqa: E402
from mb.storage import StorageManager  # noqa: E402
from mb.win_chrome import (  # noqa: E402
    apply_windows_theme,
    focus_windows_hwnd,
    get_pywebview_hwnd,
    is_windows_dark_mode,
)


def resolve_web_root() -> Path:
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidate = Path(meipass).resolve()
        if (candidate / "src/newtab/newtab.html").exists():
            return candidate
    return WINDOWS_DIR.parent.resolve()


def resolve_shim_source() -> str:
    shim_path = WINDOWS_DIR / "mb" / "shim.js"
    return shim_path.read_text(encoding="utf-8")


def detect_platform() -> tuple[str, str]:
    os_name = "win" if sys.platform == "win32" else ("mac" if sys.platform == "darwin" else "linux")
    machine = platform.machine().lower()
    arch = "arm64" if "arm" in machine or "aarch64" in machine else "x86-64"
    return os_name, arch


class MorningBriefApp:
    def __init__(self, data_dir: Path | None = None, preferred_port: int = 48123) -> None:
        self.web_root = resolve_web_root()
        self.storage = StorageManager(data_dir)
        self.alarms = AlarmManager(self.storage.directory)
        self.cookies = CookieStore(self.storage.directory)
        self.oauth = OAuthLoopbackServer()
        self.sound = AmbientSound()

        platform_os, platform_arch = detect_platform()
        self.last_known_theme = self._resolve_initial_theme()

        self.server = StaticBridgeServer(
            web_root=self.web_root,
            shim_source=resolve_shim_source(),
            initial_theme_fn=lambda: self.last_known_theme,
            oauth_loopback_fn=lambda: self.oauth.loopback_callback_url,
            oauth_localhost_fn=lambda: self.oauth.localhost_callback_url,
            rpc_handler=self.handle_rpc,
            platform_os=platform_os,
            platform_arch=platform_arch,
        )
        self.preferred_port = preferred_port

        self._bg_ready_event = threading.Event()
        self._bg_error: str | None = None
        self._bg_fatal = False
        self._lifecycle_sent = False
        self._ui_errors: list[str] = []

        self._windows_lock = threading.Lock()
        self._windows: dict[str, Any] = {}
        self._window_hwnds: dict[str, int | None] = {}
        self._webview = None
        self._icon_path: str | None = None
        ico = self.web_root / "icons/icon.ico"
        svg = self.web_root / "icons/icon.svg"
        if ico.exists():
            self._icon_path = str(ico)
        elif svg.exists():
            self._icon_path = str(svg)

        self.alarms.on_fire = self._on_alarm_fired
        self.oauth.on_focus_request = lambda: self.focus_window("settings")

    def start_services(self) -> None:
        oauth_port = self.preferred_port + 1 if self.preferred_port else 0
        self.oauth.start(preferred_port=oauth_port)
        self.server.start(preferred_port=self.preferred_port)
        self.alarms.start()
        self.sound.prewarm()

    def stop_services(self) -> None:
        self.alarms.stop()
        self.oauth.stop()
        self.server.stop()

    def _resolve_initial_theme(self) -> str:
        last = self.storage.get_value("lastResolvedTheme")
        if last in ("light", "dark"):
            return last
        settings = self.storage.get_value("settings")
        if isinstance(settings, dict) and settings.get("themeMode") in ("light", "dark"):
            return str(settings["themeMode"])
        return "dark" if is_windows_dark_mode() else "light"

    def _is_sound_enabled(self) -> bool:
        settings = self.storage.get_value("settings")
        if isinstance(settings, dict) and isinstance(settings.get("soundEnabled"), bool):
            return bool(settings["soundEnabled"])
        return True

    def _on_alarm_fired(self, entry: AlarmEntry) -> None:
        self.server.push_event("alarm", entry.to_dict())

    def handle_rpc(self, cmd: str, body: dict[str, Any]) -> Any:
        if cmd == "storage:get":
            return self.storage.get(str(body.get("keysJson") or "null"))
        if cmd == "storage:set":
            self.storage.set(str(body.get("itemsJson") or "{}"))
            return True
        if cmd == "storage:remove":
            self.storage.remove(str(body.get("keysJson") or "[]"))
            return True

        if cmd == "alarms:create":
            self.alarms.create(str(body.get("name") or ""), str(body.get("infoJson") or "{}"))
            return True
        if cmd == "alarms:get":
            return self.alarms.get(str(body.get("name") or ""))
        if cmd == "alarms:clear":
            return self.alarms.clear(str(body.get("name") or ""))

        if cmd == "identity:launchWebAuthFlow":
            url = str(body.get("url") or "")
            return self.oauth.start_auth_flow(url)

        if cmd == "identity:openCanvasLogin":
            origin = str(body.get("origin") or "")
            self.open_canvas_login(origin)
            return True

        if cmd == "action:setBadgeText":
            return True
        if cmd == "action:setTitle":
            return True

        if cmd == "tabs:create":
            url_str = str(body.get("url") or "")
            self.open_external_or_internal(url_str)
            return True

        if cmd == "ui:openOptions":
            self.open_window("settings")
            return True
        if cmd == "ui:openWindow":
            role = str(body.get("role") or "brief")
            self.open_window(role)
            return True
        if cmd == "ui:themeChanged":
            theme = str(body.get("theme") or "")
            if theme in ("light", "dark"):
                self.update_theme(theme)
            return True
        if cmd == "sound:play":
            name = str(body.get("name") or "")
            force = bool(body.get("force", False))
            if force or self._is_sound_enabled():
                self.sound.play(name)
            return True
        if cmd == "ui:error":
            msg = str(body.get("message") or "Unknown UI error")
            self._ui_errors.append(msg)
            print(f"[MorningBrief UI Error] {msg}", file=sys.stderr)
            return True

        if cmd == "runtime:sendMessage":
            msg_json = str(body.get("msgJson") or "{}")
            self._bg_ready_event.wait(timeout=15.0)
            return self.server.dispatch_background_message(msg_json)

        if cmd == "net:fetch":
            req_json = str(body.get("reqJson") or "{}")
            return perform_fetch(req_json, self.cookies)

        if cmd == "bg:ready":
            self._mark_background_ready()
            return True
        if cmd == "bg:error":
            msg = str(body.get("message") or "Unknown background error")
            fatal = bool(body.get("fatal", False))
            self._bg_error = msg
            self._bg_fatal = self._bg_fatal or fatal
            self._bg_ready_event.set()
            print(f"[MorningBrief Background Error] {msg}", file=sys.stderr)
            return True

        raise ValueError(f"Unknown bridge command: {cmd}")

    def _mark_background_ready(self) -> None:
        self._bg_ready_event.set()
        if self._lifecycle_sent:
            return
        self._lifecycle_sent = True
        if self.storage.is_first_run:
            self.server.push_event(
                "lifecycle",
                {"kind": "installed", "payloadJson": json.dumps({"reason": "install"})},
            )
        else:
            self.server.push_event("lifecycle", {"kind": "startup", "payloadJson": None})
        self.alarms.check_due_alarms()

    def update_theme(self, theme: str) -> None:
        if self.last_known_theme != theme:
            self.last_known_theme = theme
            self.storage.set_value("lastResolvedTheme", theme)
        with self._windows_lock:
            items = list(self._window_hwnds.items())
        for role, hwnd in items:
            apply_windows_theme(hwnd, theme, role=role)

    def open_external_or_internal(self, url_str: str) -> None:
        parsed = urlsplit(url_str)
        app_parsed = urlsplit(self.server.origin)
        if parsed.scheme == app_parsed.scheme and parsed.netloc == app_parsed.netloc:
            rel = parsed.path.lstrip("/")
            role = HTML_ROLE_MAP.get(rel)
            if role:
                self.open_window(role)
                return
        if parsed.scheme in ("http", "https"):
            webbrowser.open(url_str)

    def focus_window(self, role: str) -> None:
        with self._windows_lock:
            win = self._windows.get(role)
            hwnd = self._window_hwnds.get(role)
        if win is not None:
            try:
                win.restore()
            except Exception:
                pass
            try:
                win.show()
            except Exception:
                pass
        focus_windows_hwnd(hwnd)

    def open_window(self, role: str) -> None:
        webview = self._webview
        if webview is None:
            return
        if role not in ("brief", "settings", "inspector"):
            role = "brief"

        with self._windows_lock:
            existing = self._windows.get(role)
        if existing is not None:
            self.focus_window(role)
            return

        specs = {
            "brief": ("Morning Brief", 1160, 840, 760, 560),
            "settings": ("Morning Brief — Settings", 760, 780, 580, 520),
            "inspector": ("Morning Brief — Data Inspector", 960, 740, 680, 480),
        }
        title, width, height, min_w, min_h = specs[role]
        bg = "#141312" if self.last_known_theme == "dark" and role == "brief" else (
            "#131315" if self.last_known_theme == "dark" else "#f9f8f6"
        )
        win = webview.create_window(
            title=title,
            url=self.server.role_url(role),
            width=width,
            height=height,
            min_size=(min_w, min_h),
            background_color=bg,
        )
        self._register_window(role, win)

    def _register_window(self, role: str, win: Any) -> None:
        with self._windows_lock:
            self._windows[role] = win

        def on_shown() -> None:
            hwnd = get_pywebview_hwnd(win)
            with self._windows_lock:
                self._window_hwnds[role] = hwnd
            apply_windows_theme(hwnd, self.last_known_theme, role=role)
            if role == "brief" and self._is_sound_enabled():
                self.sound.play("open")

        def on_closed() -> None:
            with self._windows_lock:
                self._windows.pop(role, None)
                self._window_hwnds.pop(role, None)

        win.events.shown += on_shown
        win.events.closed += on_closed

    def open_canvas_login(self, origin: str) -> None:
        webview = self._webview
        if webview is None:
            raise RuntimeError("Canvas sign-in window requires GUI runtime.")
        parsed = urlsplit(origin)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ValueError("Enter a valid Canvas URL first.")

        done = threading.Event()
        win = webview.create_window(
            title="Sign in to Canvas",
            url=origin,
            width=980,
            height=740,
            min_size=(640, 500),
            background_color="#f9f8f6",
        )

        def on_shown() -> None:
            apply_windows_theme(get_pywebview_hwnd(win), self.last_known_theme, role="settings")

        def capture_cookies() -> None:
            try:
                raw_cookies = win.get_cookies()
                self.cookies.absorb_pywebview_cookies(raw_cookies, origin)
            except Exception:
                pass

        def on_closing() -> None:
            capture_cookies()

        def on_closed() -> None:
            done.set()

        win.events.shown += on_shown
        win.events.closing += on_closing
        win.events.closed += on_closed
        done.wait()

    def run_gui(self, debug: bool = False) -> None:
        import webview  # Imported lazily so --smoke-test works headless
        from webview.menu import Menu, MenuAction

        self._webview = webview
        self.start_services()

        bg = "#141312" if self.last_known_theme == "dark" else "#f9f8f6"
        brief_win = webview.create_window(
            title="Morning Brief",
            url=self.server.role_url("brief"),
            width=1160,
            height=840,
            min_size=(760, 560),
            background_color=bg,
        )
        self._register_window("brief", brief_win)

        def trigger_rebuild() -> None:
            self.server.push_event("refresh", {})
            self.open_window("brief")

        menu_items = [
            Menu(
                "Morning Brief",
                [
                    MenuAction("Daily Brief", lambda: self.open_window("brief")),
                    MenuAction("Rebuild Brief", trigger_rebuild),
                    MenuAction("Settings…", lambda: self.open_window("settings")),
                    MenuAction("Data Inspector", lambda: self.open_window("inspector")),
                ],
            ),
        ]

        start_kwargs: dict[str, Any] = {
            "debug": debug,
            "menu": menu_items,
            "private_mode": False,
            "storage_path": str(self.storage.directory / "webview"),
        }
        if self._icon_path and not self._icon_path.endswith(".svg"):
            start_kwargs["icon"] = self._icon_path
        if sys.platform == "win32":
            start_kwargs["gui"] = "edgechromium"

        try:
            webview.start(**start_kwargs)
        finally:
            self.stop_services()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Morning Brief desktop runtime")
    parser.add_argument("--smoke-test", action="store_true", help="Run automated smoke checks and exit")
    parser.add_argument("--data-dir", type=Path, default=None, help="Override data storage directory")
    parser.add_argument("--port", type=int, default=48123, help="Preferred HTTP bridge port")
    parser.add_argument("--debug", action="store_true", help="Enable WebView DevTools")
    args = parser.parse_args(argv)

    if args.smoke_test:
        from mb.smoke_test import run_smoke_tests

        return run_smoke_tests(resolve_web_root())

    app = MorningBriefApp(data_dir=args.data_dir, preferred_port=args.port)
    app.run_gui(debug=args.debug)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

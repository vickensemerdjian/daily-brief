"""Windows 10/11 DWM titlebar theming and window focus helpers."""

from __future__ import annotations

import sys


def _hex_to_colorref(rgb_hex: str) -> int:
    clean = rgb_hex.lstrip("#")
    r = int(clean[0:2], 16)
    g = int(clean[2:4], 16)
    b = int(clean[4:6], 16)
    return (b << 16) | (g << 8) | r


def apply_windows_theme(hwnd: int | None, theme: str, role: str = "brief") -> None:
    if sys.platform != "win32" or not hwnd:
        return
    try:
        import ctypes

        dwmapi = ctypes.windll.dwmapi
        is_dark = 1 if theme == "dark" else 0
        dark_val = ctypes.c_int(is_dark)

        for attr in (20, 19):
            res = dwmapi.DwmSetWindowAttribute(
                ctypes.c_void_p(hwnd),
                ctypes.c_uint(attr),
                ctypes.byref(dark_val),
                ctypes.sizeof(dark_val),
            )
            if res == 0:
                break

        if theme == "dark":
            bg_hex = "#141312" if role == "brief" else "#131315"
            text_hex = "#f0eee9"
        else:
            bg_hex = "#f9f8f6"
            text_hex = "#1f1d2b"

        caption_color = ctypes.c_int(_hex_to_colorref(bg_hex))
        text_color = ctypes.c_int(_hex_to_colorref(text_hex))
        dwmapi.DwmSetWindowAttribute(
            ctypes.c_void_p(hwnd), 35, ctypes.byref(caption_color), ctypes.sizeof(caption_color)
        )
        dwmapi.DwmSetWindowAttribute(
            ctypes.c_void_p(hwnd), 36, ctypes.byref(text_color), ctypes.sizeof(text_color)
        )
    except Exception:
        pass


def get_pywebview_hwnd(window) -> int | None:
    if sys.platform != "win32" or window is None:
        return None
    try:
        native = getattr(window, "native", None)
        if native is not None and hasattr(native, "Handle"):
            return int(native.Handle.ToInt64())
    except Exception:
        pass
    return None


def focus_windows_hwnd(hwnd: int | None) -> None:
    if sys.platform != "win32" or not hwnd:
        return
    try:
        import ctypes

        user32 = ctypes.windll.user32
        SW_RESTORE = 9
        if user32.IsIconic(ctypes.c_void_p(hwnd)):
            user32.ShowWindow(ctypes.c_void_p(hwnd), SW_RESTORE)
        user32.SetForegroundWindow(ctypes.c_void_p(hwnd))
    except Exception:
        pass


def is_windows_dark_mode() -> bool:
    if sys.platform != "win32":
        return False
    try:
        import winreg

        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
        ) as key:
            value, _ = winreg.QueryValueEx(key, "AppsUseLightTheme")
            return int(value) == 0
    except Exception:
        return False

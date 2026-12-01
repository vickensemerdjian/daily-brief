"""Daily alarm persistence, 30s polling, and sleep/wake catch-up."""

from __future__ import annotations

import json
import os
import tempfile
import threading
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Callable


@dataclass
class AlarmEntry:
    name: str
    scheduledTime: float
    periodInMinutes: float | None = None

    def to_dict(self) -> dict:
        out = {"name": self.name, "scheduledTime": self.scheduledTime}
        if self.periodInMinutes is not None:
            out["periodInMinutes"] = self.periodInMinutes
        return out


class AlarmManager:
    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self.file_path = directory / "alarms.json"
        self._lock = threading.RLock()
        self._alarms: dict[str, AlarmEntry] = {}
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self.on_fire: Callable[[AlarmEntry], None] | None = None

        if self.file_path.exists():
            try:
                raw = json.loads(self.file_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    for k, v in raw.items():
                        if isinstance(v, dict) and "name" in v and "scheduledTime" in v:
                            self._alarms[k] = AlarmEntry(
                                name=str(v["name"]),
                                scheduledTime=float(v["scheduledTime"]),
                                periodInMinutes=(
                                    float(v["periodInMinutes"])
                                    if v.get("periodInMinutes") is not None
                                    else None
                                ),
                            )
            except (OSError, ValueError, TypeError):
                self._alarms = {}

    def start(self) -> None:
        with self._lock:
            if self._thread and self._thread.is_alive():
                return
            self._stop_event.clear()
            self._thread = threading.Thread(target=self._loop, name="AlarmManager", daemon=True)
            self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        t = self._thread
        if t and t.is_alive():
            t.join(timeout=2.0)

    def create(self, name: str, info_json: str) -> None:
        try:
            info = json.loads(info_json) if info_json else {}
        except json.JSONDecodeError:
            info = {}
        if not isinstance(info, dict):
            info = {}

        now_ms = time.time() * 1000.0
        period = float(info["periodInMinutes"]) if info.get("periodInMinutes") is not None else None
        delay = float(info["delayInMinutes"]) if info.get("delayInMinutes") is not None else None
        when = float(info["when"]) if info.get("when") is not None else None

        if when is not None:
            scheduled = when
        elif delay is not None:
            scheduled = now_ms + delay * 60_000.0
        elif period is not None:
            scheduled = now_ms + period * 60_000.0
        else:
            scheduled = now_ms

        with self._lock:
            self._alarms[name] = AlarmEntry(
                name=name,
                scheduledTime=scheduled,
                periodInMinutes=period,
            )
            self._persist_locked()

    def get(self, name: str) -> str:
        with self._lock:
            entry = self._alarms.get(name)
            return json.dumps(entry.to_dict()) if entry else "null"

    def clear(self, name: str) -> bool:
        with self._lock:
            existed = self._alarms.pop(name, None) is not None
            if existed:
                self._persist_locked()
            return existed

    def check_due_alarms(self) -> list[AlarmEntry]:
        now_ms = time.time() * 1000.0
        due: list[AlarmEntry] = []
        changed = False

        with self._lock:
            for name in list(self._alarms.keys()):
                entry = self._alarms[name]
                if now_ms >= entry.scheduledTime:
                    due.append(entry)
                    if entry.periodInMinutes and entry.periodInMinutes > 0:
                        self._alarms[name] = AlarmEntry(
                            name=entry.name,
                            scheduledTime=now_ms + entry.periodInMinutes * 60_000.0,
                            periodInMinutes=entry.periodInMinutes,
                        )
                    else:
                        self._alarms.pop(name, None)
                    changed = True
            if changed:
                self._persist_locked()

        cb = self.on_fire
        if cb:
            for entry in due:
                try:
                    cb(entry)
                except Exception:
                    pass
        return due

    def _loop(self) -> None:
        last_wall = time.time()
        last_mono = time.monotonic()

        while not self._stop_event.wait(30.0):
            now_wall = time.time()
            now_mono = time.monotonic()
            wall_delta = now_wall - last_wall
            mono_delta = now_mono - last_mono
            last_wall = now_wall
            last_mono = now_mono

            if wall_delta - mono_delta > 45.0:
                if self._stop_event.wait(4.0):
                    break

            self.check_due_alarms()

    def _persist_locked(self) -> None:
        data = {k: asdict(v) for k, v in self._alarms.items()}
        payload = json.dumps(data, sort_keys=True, separators=(",", ":")).encode("utf-8")
        fd, tmp_name = tempfile.mkstemp(prefix=".alarms.", suffix=".tmp", dir=str(self.directory))
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(payload)
            os.replace(tmp_name, self.file_path)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass

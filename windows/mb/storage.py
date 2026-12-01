"""Local JSON key-value store matching browser.storage.local semantics."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any


def default_data_dir() -> Path:
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA")
        if base:
            return Path(base) / "Morning Brief"
        return Path.home() / "AppData" / "Local" / "Morning Brief"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "Morning Brief"
    xdg = os.environ.get("XDG_DATA_HOME")
    if xdg:
        return Path(xdg) / "morning-brief"
    return Path.home() / ".local" / "share" / "morning-brief"


class StorageManager:
    def __init__(self, directory: Path | None = None) -> None:
        self.directory = (directory or default_data_dir()).expanduser().resolve()
        self.directory.mkdir(parents=True, exist_ok=True)
        if os.name != "nt":
            try:
                os.chmod(self.directory, 0o700)
            except OSError:
                pass

        self.storage_file = self.directory / "storage.json"
        self.is_first_run = not self.storage_file.exists()
        self._lock = threading.RLock()
        self._store: dict[str, Any] = {}

        if self.storage_file.exists():
            try:
                raw = json.loads(self.storage_file.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    self._store = raw
            except (OSError, json.JSONDecodeError):
                self._store = {}

    def get(self, keys_json: str) -> str:
        with self._lock:
            decoded = json.loads(keys_json) if keys_json else None
            if decoded is None:
                result: dict[str, Any] = dict(self._store)
            elif isinstance(decoded, str):
                result = {decoded: self._store[decoded]} if decoded in self._store else {}
            elif isinstance(decoded, list):
                result = {k: self._store[k] for k in decoded if isinstance(k, str) and k in self._store}
            elif isinstance(decoded, dict):
                result = {k: self._store.get(k, default_val) for k, default_val in decoded.items()}
            else:
                result = {}
            return json.dumps(result, separators=(",", ":"))

    def get_value(self, key: str, default: Any = None) -> Any:
        with self._lock:
            return self._store.get(key, default)

    def set(self, items_json: str) -> None:
        with self._lock:
            items = json.loads(items_json) if items_json else {}
            if not isinstance(items, dict):
                return
            for k, v in items.items():
                self._store[str(k)] = v
            self._persist_locked()

    def set_value(self, key: str, value: Any) -> None:
        with self._lock:
            self._store[key] = value
            self._persist_locked()

    def remove(self, keys_json: str) -> None:
        with self._lock:
            decoded = json.loads(keys_json) if keys_json else []
            if isinstance(decoded, str):
                self._store.pop(decoded, None)
            elif isinstance(decoded, list):
                for k in decoded:
                    if isinstance(k, str):
                        self._store.pop(k, None)
            self._persist_locked()

    def _persist_locked(self) -> None:
        payload = json.dumps(self._store, sort_keys=True, separators=(",", ":")).encode("utf-8")
        fd, tmp_name = tempfile.mkstemp(prefix=".storage.", suffix=".tmp", dir=str(self.directory))
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(payload)
                f.flush()
                os.fsync(f.fileno())
            if os.name != "nt":
                try:
                    os.chmod(tmp_name, 0o600)
                except OSError:
                    pass
            os.replace(tmp_name, self.storage_file)
            if os.name != "nt":
                try:
                    os.chmod(self.storage_file, 0o600)
                except OSError:
                    pass
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

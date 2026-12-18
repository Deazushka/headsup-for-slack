#!/usr/bin/env python3
"""HeadsUp relay — forwards macOS notifications to MemoMind glasses.

Reads Slack Desktop notifications from the macOS Notification Center database
and serves them on the local network to the HeadsUp for Slack phone plugin.

Requires Full Disk Access for the process that runs it (Terminal, iTerm, or
the python binary when started from launchd). Standard library only; works
with the system /usr/bin/python3 (3.9+).

Usage:
    python3 relay.py               # run the relay
    python3 relay.py --port 8787   # custom port
    python3 relay.py --check       # check database access and exit
"""

import argparse
import json
import os
import hashlib
import plistlib
import secrets
import socket
import sqlite3
import subprocess
import sys
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

__version__ = "1.1.1"

DB_PATH = Path.home() / "Library/Group Containers/group.com.apple.usernoted/db2/db"
CONFIG_PATH = Path.home() / ".config/headsup-relay/config.json"
LEGACY_CONFIG_PATH = Path.home() / ".config/slack-glasses-relay/config.json"  # pre-1.0 location
SLACK_BUNDLE_IDS = ("com.tinyspeck.slackmacgap",)
# Clients that do not ask for specific apps (HeadsUp for Slack 1.0) get Slack only.
DEFAULT_APPS = frozenset(SLACK_BUNDLE_IDS)
TEST_APP = "app.headsup.relay"
APP_DIRS = (
    Path("/Applications"), Path("/Applications/Utilities"), Path("/System/Applications"),
    Path("/System/Applications/Utilities"), Path("/System/Library/CoreServices"),
    Path.home() / "Applications",
)
RUSSIAN = os.environ.get("LANG", "").lower().startswith("ru")
MESSAGES = {
    "new": ("[{time}] #{id} new notification from {app} (delay {lag:.1f} s)",
            "[{time}] #{id} новое уведомление от {app} (задержка {lag:.1f} с)"),
    "no_access": ("No access to the notification database: grant Full Disk Access and restart the relay.",
                  "Нет доступа к базе уведомлений: выдайте Full Disk Access и перезапустите relay."),
    "test_title": ("Test from Mac", "Тест с Mac"),
    "test_body": ("Mac → phone → glasses connection works.", "Связь Mac → телефон → очки работает."),
    "db_ok": ("Notification database is accessible. Records: {n}.", "База уведомлений доступна. Записей всего: {n}."),
    "apps": ("Apps with notifications: {names}", "Приложения с уведомлениями: {names}"),
    "db_denied": ("No access to {path}: {error}", "Нет доступа к {path}: {error}"),
    "grant_fda": ("Grant Full Disk Access to your terminal: System Settings → Privacy & Security → Full Disk Access.",
                  "Выдайте Full Disk Access терминалу: Системные настройки → Конфиденциальность и безопасность → Полный доступ к диску."),
    "started": ("HeadsUp relay is running.", "HeadsUp relay запущен."),
    "address": ("  Address for the plugin: {address}", "  Адрес для плагина: {address}"),
    "key": ("  Key:                    {key}", "  Ключ:              {key}"),
    "stop": ("  Stop: Ctrl+C", "  Остановить: Ctrl+C"),
    "warning": ("  WARNING: {error}", "  ВНИМАНИЕ: {error}"),
}


def msg(name, **values):
    return MESSAGES[name][1 if RUSSIAN else 0].format(**values)


MAC_EPOCH = 978307200  # 2001-01-01 in Unix seconds
BUFFER_SIZE = 50
POLL_SECONDS = 0.5
MAX_WAIT_SECONDS = 25
# A record counts as new only if macOS delivered it within this window.
RECENT_SECONDS = 120


def load_key() -> str:
    """Returns the pairing key, creating it on first run (or migrating the
    pre-1.0 config so existing phones keep working)."""
    for path in (CONFIG_PATH, LEGACY_CONFIG_PATH):
        try:
            data = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        if isinstance(data.get("key"), str) and data["key"]:
            if path == CONFIG_PATH:
                return data["key"]
            key = data["key"]
            break
    else:
        key = secrets.token_hex(4)  # 8 hex chars: easy to type on a phone
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CONFIG_PATH.write_text(json.dumps({"key": key}))
    os.chmod(CONFIG_PATH, 0o600)
    return key


def lan_ips():
    """Wi-Fi/Ethernet addresses first. VPN tunnels (utun) are skipped: the phone
    usually is not on the VPN and cannot reach those addresses."""
    found = []
    for iface in ("en0", "en1", "en2", "en3", "en4", "en5"):
        try:
            out = subprocess.run(["ipconfig", "getifaddr", iface], capture_output=True, text=True, timeout=2)
        except (OSError, subprocess.SubprocessError):
            break
        address = out.stdout.strip()
        if out.returncode == 0 and address and address not in found:
            found.append(address)
    if found:
        return found
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("10.255.255.255", 1))  # UDP connect sends no packets
        return [sock.getsockname()[0]]
    except OSError:
        return ["127.0.0.1"]
    finally:
        sock.close()


# --- Notification Center database ----------------------------------------------

def connect_db() -> sqlite3.Connection:
    # Read-only; WAL readers still see new writes from usernoted.
    return sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=2)


class AppNames:
    """Maps bundle identifiers (stored lowercased by usernoted) to display names."""

    def __init__(self, dirs=APP_DIRS):
        self.dirs = dirs
        self.names = {}
        self.scanned_at = None  # never scanned yet
        self.lock = threading.Lock()

    def _scan(self):
        names = {}
        for base in self.dirs:
            for bundle in list(base.glob("*.app")) + list(base.glob("*/*.app")):
                try:
                    with open(bundle / "Contents/Info.plist", "rb") as handle:
                        info = plistlib.load(handle)
                except Exception:  # unreadable or malformed Info.plist
                    continue
                ident = info.get("CFBundleIdentifier")
                if isinstance(ident, str):
                    name = info.get("CFBundleDisplayName") or info.get("CFBundleName") or bundle.stem
                    names.setdefault(ident.lower(), str(name))
        self.names = names
        self.scanned_at = time.monotonic()

    def name(self, identifier: str) -> str:
        ident = (identifier or "").lower()
        bare = ident.split(":", 1)[1] if ident.startswith("_system_center_:") else ident
        with self.lock:
            # Rescan at most every 5 minutes, e.g. after a new app was installed.
            if bare not in self.names and (self.scanned_at is None or time.monotonic() - self.scanned_at > 300):
                self._scan()
            if bare in self.names:
                return self.names[bare]
        tail = bare.rsplit(".", 1)[-1] if bare else "app"
        return tail[:1].upper() + tail[1:]


APP_NAMES = AppNames()


def max_rec_id(conn) -> int:
    row = conn.execute("SELECT COALESCE(MAX(rec_id), 0) FROM record").fetchone()
    return int(row[0])


def parse_record(blob):
    """Extracts title/subtitle/body/date from a record's binary plist."""
    try:
        data = plistlib.loads(blob)
    except Exception:
        return None
    req = data.get("req") if isinstance(data, dict) else None
    if not isinstance(req, dict):
        return None

    def text(key):
        value = req.get(key)
        return value.strip() if isinstance(value, str) else ""

    date = data.get("date")
    timestamp = (float(date) + MAC_EPOCH) if isinstance(date, (int, float)) else time.time()
    return {
        "title": text("titl"),
        "subtitle": text("subt"),
        "body": text("body"),
        "time": int(timestamp * 1000),
    }


class RecordTracker:
    """Finds newly delivered notification records.

    usernoted's `rec_id` is a plain INTEGER PRIMARY KEY, so SQLite hands the id
    of a deleted newest record to the next one. Apps such as Telegram and Slack
    delete notifications once you read them, so "rec_id > last seen" silently
    skips their next notification. Records are therefore identified by their
    unique `uuid`, and only those delivered within RECENT_SECONDS count as new
    (older records never resurface, whatever is deleted around them).
    """

    def __init__(self, names=None, recent=RECENT_SECONDS, clock=time.time):
        self.names = names or APP_NAMES
        self.recent = recent
        self.clock = clock
        self.seen = {}  # record key -> delivery time (unix seconds)
        self.primed = False

    def poll(self, conn):
        now = self.clock()
        since_mac = now - MAC_EPOCH - self.recent
        rows = conn.execute(
            "SELECT r.uuid, r.data, a.identifier, r.delivered_date FROM record r "
            "JOIN app a ON a.app_id = r.app_id "
            "WHERE r.delivered_date IS NULL OR r.delivered_date >= ? "
            "ORDER BY r.delivered_date, r.rec_id",
            (since_mac,),
        ).fetchall()
        new = []
        for uuid, blob, identifier, delivered in rows:
            key = bytes(uuid) if uuid is not None else hashlib.sha256(bytes(blob or b"")).digest()
            if key in self.seen:
                continue
            parsed = parse_record(blob)
            if isinstance(delivered, (int, float)):
                when = float(delivered) + MAC_EPOCH
            else:
                when = parsed["time"] / 1000 if parsed else now
            self.seen[key] = when
            # Records present when the relay starts are history, not news.
            if not self.primed or when < now - self.recent:
                continue
            if parsed and (parsed["title"] or parsed["body"]):
                app = (identifier or "").lower()
                new.append({**parsed, "app": app, "appName": self.names.name(app)})
        self.primed = True
        horizon = now - 2 * self.recent
        self.seen = {key: when for key, when in self.seen.items() if when >= horizon}
        return new


def list_apps(conn, names=None):
    """Apps that currently have notifications in the database, busiest first."""
    names = names or APP_NAMES
    rows = conn.execute(
        "SELECT a.identifier, COUNT(r.rec_id) FROM app a JOIN record r ON r.app_id = a.app_id "
        "GROUP BY a.app_id ORDER BY COUNT(r.rec_id) DESC"
    ).fetchall()
    return [{"id": (ident or "").lower(), "name": names.name(ident), "count": int(count)} for ident, count in rows]


# --- Shared state ---------------------------------------------------------------

class Feed:
    """Ring buffer with relay-assigned monotonic ids."""

    def __init__(self):
        self.lock = threading.Condition()
        self.items = deque(maxlen=BUFFER_SIZE)
        self.next_id = 1
        self.instance = secrets.token_hex(4)
        self.source_status = "starting"
        self.source_error = ""

    def add(self, item):
        with self.lock:
            entry = {"id": self.next_id, **item}
            self.next_id += 1
            self.items.append(entry)
            self.lock.notify_all()  # wake long-polling requests
            return entry

    def since(self, after: int, wait: float = 0.0, apps=DEFAULT_APPS):
        """Items newer than `after` from `apps` (None = all apps; test items
        always pass); blocks up to `wait` seconds until one arrives."""
        deadline = time.monotonic() + wait

        def wanted(item):
            return apps is None or item.get("app") == TEST_APP or item.get("app") in apps

        with self.lock:
            while True:
                items = [item for item in self.items if item["id"] > after and wanted(item)]
                remaining = deadline - time.monotonic()
                if items or remaining <= 0:
                    return items, self.next_id - 1
                self.lock.wait(remaining)

    def set_status(self, status: str, error: str = ""):
        with self.lock:
            self.source_status, self.source_error = status, error


def watch_database(feed: Feed, verbose: bool, tracker=None, stop=None):
    tracker = tracker or RecordTracker()
    conn = None
    while stop is None or not stop.is_set():
        try:
            if conn is None:
                conn = connect_db()
                feed.set_status("ok")
            for item in tracker.poll(conn):
                entry = feed.add(item)
                if verbose:
                    lag = time.time() - entry["time"] / 1000
                    print(msg("new", time=time.strftime("%H:%M:%S"), id=entry["id"], app=entry["appName"], lag=lag), flush=True)
        except sqlite3.Error as error:
            conn = None
            message = str(error)
            if "authorization denied" in message or "unable to open" in message:
                message = msg("no_access")
            feed.set_status("error", message)
        except Exception as error:  # never let the watcher thread die silently
            conn = None
            feed.set_status("error", f"{type(error).__name__}: {error}")
        if stop is not None:
            stop.wait(POLL_SECONDS)
        else:
            time.sleep(POLL_SECONDS)


# --- HTTP API --------------------------------------------------------------------

def make_handler(feed: Feed, key: str):
    class Handler(BaseHTTPRequestHandler):
        server_version = "HeadsUpRelay/1.1"

        def log_message(self, fmt, *args):  # keep the console quiet
            pass

        def send_json(self, status: int, payload):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            url = urlparse(self.path)
            query = parse_qs(url.query)
            if not secrets.compare_digest(query.get("key", [""])[0], key):
                self.send_json(403, {"ok": False, "error": "bad_key"})
                return
            if url.path == "/api/notifications":
                # Parse independently: a bad `wait` must not reset the cursor
                # (that would replay the whole buffer to the client).
                try:
                    after = max(int(query.get("after", ["0"])[0]), 0)
                except ValueError:
                    after = 0
                try:
                    wait = float(query.get("wait", ["0"])[0])
                except ValueError:
                    wait = 0.0
                wait = min(max(wait, 0.0), MAX_WAIT_SECONDS) if wait == wait else 0.0  # NaN -> 0
                # A client holding a cursor from a previous relay run must
                # resync now instead of waiting on ids that may never come.
                client_instance = query.get("instance", [""])[0]
                if client_instance and client_instance != feed.instance:
                    wait = 0.0
                requested = query.get("apps", [""])[0].strip().lower()
                if requested == "all":
                    apps = None
                elif requested:
                    apps = frozenset(part for part in requested.split(",") if part)
                else:
                    apps = DEFAULT_APPS
                items, latest = feed.since(after, wait, apps)
                self.send_json(200, {
                    "ok": True,
                    "longPoll": True,
                    "instance": feed.instance,
                    "latest": latest,
                    "source": {"status": feed.source_status, "error": feed.source_error},
                    "notifications": items,
                })
            elif url.path == "/api/apps":
                try:
                    apps = list_apps(connect_db())
                except sqlite3.Error:
                    apps = []
                # Include apps that are only in the in-memory buffer.
                known = {app["id"] for app in apps}
                with feed.lock:
                    extra = {item["app"]: item.get("appName", "") for item in feed.items
                             if item.get("app") and item["app"] != TEST_APP and item["app"] not in known}
                apps += [{"id": ident, "name": name, "count": 0} for ident, name in extra.items()]
                self.send_json(200, {"ok": True, "apps": apps})
            elif url.path == "/api/test":
                entry = feed.add({
                    "app": TEST_APP,
                    "appName": "HeadsUp",
                    "title": msg("test_title"),
                    "subtitle": "HeadsUp relay",
                    "body": msg("test_body"),
                    "time": int(time.time() * 1000),
                })
                self.send_json(200, {"ok": True, "id": entry["id"]})
            else:
                self.send_json(404, {"ok": False, "error": "not_found"})

    return Handler


def check() -> int:
    try:
        conn = connect_db()
        print(msg("db_ok", n=max_rec_id(conn)))
        apps = list_apps(conn)
        print(msg("apps", names=", ".join(app["name"] for app in apps[:8]) or "—"))
        return 0
    except sqlite3.Error as error:
        print(msg("db_denied", path=DB_PATH, error=error))
        print(msg("grant_fda"))
        return 1


def main() -> int:
    parser = argparse.ArgumentParser(description="HeadsUp relay: Mac notifications → MemoMind glasses")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--check", action="store_true", help="check database access and exit")
    parser.add_argument("--quiet", action="store_true")
    parser.add_argument("--version", action="version", version=f"HeadsUp relay {__version__}")
    # For tests and diagnostics: read another database / keep the key elsewhere.
    parser.add_argument("--db", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--config", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    global DB_PATH, CONFIG_PATH, LEGACY_CONFIG_PATH
    if args.db:
        DB_PATH = args.db
    if args.config:
        CONFIG_PATH = LEGACY_CONFIG_PATH = args.config
    if args.check:
        return check()

    key = load_key()
    feed = Feed()
    threading.Thread(target=watch_database, args=(feed, not args.quiet), daemon=True).start()
    server = ThreadingHTTPServer(("0.0.0.0", args.port), make_handler(feed, key))
    print(msg("started"))
    for address in lan_ips():
        print(msg("address", address=f"{address}:{args.port}"))
    print(msg("key", key=key))
    print(msg("stop"), flush=True)
    time.sleep(POLL_SECONDS + 0.5)
    if feed.source_status == "error":
        print(msg("warning", error=feed.source_error), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""HeadsUp relay — forwards Slack notifications from macOS to MemoMind glasses.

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

__version__ = "1.0.0"

DB_PATH = Path.home() / "Library/Group Containers/group.com.apple.usernoted/db2/db"
CONFIG_PATH = Path.home() / ".config/headsup-relay/config.json"
LEGACY_CONFIG_PATH = Path.home() / ".config/slack-glasses-relay/config.json"  # pre-1.0 location
SLACK_BUNDLE_IDS = ("com.tinyspeck.slackmacgap",)
RUSSIAN = os.environ.get("LANG", "").lower().startswith("ru")
MESSAGES = {
    "new": ("[{time}] #{id} new Slack notification (delay {lag:.1f} s)",
            "[{time}] #{id} новое уведомление Slack (задержка {lag:.1f} с)"),
    "no_access": ("No access to the notification database: grant Full Disk Access and restart the relay.",
                  "Нет доступа к базе уведомлений: выдайте Full Disk Access и перезапустите relay."),
    "test_title": ("Test from Mac", "Тест с Mac"),
    "test_body": ("Mac → phone → glasses connection works.", "Связь Mac → телефон → очки работает."),
    "db_ok": ("Notification database is accessible. Records: {n}.", "База уведомлений доступна. Записей всего: {n}."),
    "slack_found": ("Slack found in the database.", "Slack найден в базе."),
    "slack_missing": ("Slack not found in the database yet (no notifications so far?).",
                      "Slack в базе пока не найден (не было уведомлений?)."),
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


def slack_app_ids(conn):
    marks = ",".join("?" * len(SLACK_BUNDLE_IDS))
    rows = conn.execute(f"SELECT app_id FROM app WHERE identifier IN ({marks})", SLACK_BUNDLE_IDS)
    return [row[0] for row in rows]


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


def fetch_new(conn, after_rec_id: int):
    app_ids = slack_app_ids(conn)
    if not app_ids:
        return [], after_rec_id
    marks = ",".join("?" * len(app_ids))
    rows = conn.execute(
        f"SELECT rec_id, data FROM record WHERE app_id IN ({marks}) AND rec_id > ? ORDER BY rec_id",
        (*app_ids, after_rec_id),
    ).fetchall()
    items = []
    last = after_rec_id
    for rec_id, blob in rows:
        last = max(last, int(rec_id))
        parsed = parse_record(blob)
        if parsed and (parsed["title"] or parsed["body"]):
            items.append(parsed)
    return items, last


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

    def since(self, after: int, wait: float = 0.0):
        """Items newer than `after`; blocks up to `wait` seconds until one arrives."""
        deadline = time.monotonic() + wait
        with self.lock:
            while True:
                items = [item for item in self.items if item["id"] > after]
                remaining = deadline - time.monotonic()
                if items or remaining <= 0:
                    return items, self.next_id - 1
                self.lock.wait(remaining)

    def set_status(self, status: str, error: str = ""):
        with self.lock:
            self.source_status, self.source_error = status, error


def watch_database(feed: Feed, verbose: bool):
    conn = None
    cursor = None
    while True:
        try:
            if conn is None:
                conn = connect_db()
                if cursor is None:
                    cursor = max_rec_id(conn)  # only notifications from now on
                feed.set_status("ok")
            items, cursor = fetch_new(conn, cursor)
            for item in items:
                entry = feed.add(item)
                if verbose:
                    lag = time.time() - entry["time"] / 1000
                    print(msg("new", time=time.strftime("%H:%M:%S"), id=entry["id"], lag=lag), flush=True)
        except sqlite3.Error as error:
            conn = None
            message = str(error)
            if "authorization denied" in message or "unable to open" in message:
                message = msg("no_access")
            feed.set_status("error", message)
        time.sleep(POLL_SECONDS)


# --- HTTP API --------------------------------------------------------------------

def make_handler(feed: Feed, key: str):
    class Handler(BaseHTTPRequestHandler):
        server_version = "HeadsUpRelay/1.0"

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
                try:
                    after = int(query.get("after", ["0"])[0])
                    wait = min(max(float(query.get("wait", ["0"])[0]), 0.0), MAX_WAIT_SECONDS)
                except ValueError:
                    after, wait = 0, 0.0
                # A client holding a cursor from a previous relay run must
                # resync now instead of waiting on ids that may never come.
                client_instance = query.get("instance", [""])[0]
                if client_instance and client_instance != feed.instance:
                    wait = 0.0
                items, latest = feed.since(after, wait)
                self.send_json(200, {
                    "ok": True,
                    "longPoll": True,
                    "instance": feed.instance,
                    "latest": latest,
                    "source": {"status": feed.source_status, "error": feed.source_error},
                    "notifications": items,
                })
            elif url.path == "/api/test":
                entry = feed.add({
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
        ids = slack_app_ids(conn)
        print(msg("db_ok", n=max_rec_id(conn)))
        print(msg("slack_found") if ids else msg("slack_missing"))
        return 0
    except sqlite3.Error as error:
        print(msg("db_denied", path=DB_PATH, error=error))
        print(msg("grant_fda"))
        return 1


def main() -> int:
    parser = argparse.ArgumentParser(description="HeadsUp relay: Slack notifications → MemoMind glasses")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--check", action="store_true", help="check database access and exit")
    parser.add_argument("--quiet", action="store_true")
    parser.add_argument("--version", action="version", version=f"HeadsUp relay {__version__}")
    args = parser.parse_args()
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

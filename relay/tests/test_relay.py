"""Tests for relay.py against a synthetic Notification Center database.

Run: python3 -m unittest discover -s tests   (from slack-mac-relay/)
"""
import json
import plistlib
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import relay  # noqa: E402


def record_blob(title, body, date=800000000.0):
    return plistlib.dumps({"app": "com.tinyspeck.slackmacgap", "date": date,
                           "req": {"titl": title, "body": body, "iden": "x"}}, fmt=plistlib.FMT_BINARY)


class RelayTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "db"
        conn = sqlite3.connect(self.db)
        conn.execute("CREATE TABLE app (app_id INTEGER PRIMARY KEY, identifier TEXT, badge INTEGER)")
        conn.execute("CREATE TABLE record (rec_id INTEGER PRIMARY KEY, app_id INTEGER, uuid BLOB, data BLOB)")
        conn.execute("INSERT INTO app VALUES (1, 'com.tinyspeck.slackmacgap', 0), (2, 'com.apple.mail', 0)")
        conn.execute("INSERT INTO record (rec_id, app_id, data) VALUES (1, 1, ?)", (record_blob("Old", "old"),))
        conn.execute("INSERT INTO record (rec_id, app_id, data) VALUES (2, 2, ?)", (record_blob("Mail", "x"),))
        conn.execute("INSERT INTO record (rec_id, app_id, data) VALUES (3, 1, ?)", (record_blob("Аня", "привет"),))
        conn.execute("INSERT INTO record (rec_id, app_id, data) VALUES (4, 1, ?)", (b"not a plist",))
        conn.commit()
        conn.close()
        relay.DB_PATH = self.db

    def tearDown(self):
        self.tmp.cleanup()

    def test_fetch_new_reads_all_apps_and_skips_bad_records(self):
        conn = relay.connect_db()
        self.assertEqual(relay.max_rec_id(conn), 4)
        names = relay.AppNames(dirs=())
        items, last = relay.fetch_new(conn, 1, names)
        self.assertEqual(last, 4)
        self.assertEqual([(i["app"], i["title"], i["body"]) for i in items],
                         [("com.apple.mail", "Mail", "x"), ("com.tinyspeck.slackmacgap", "Аня", "привет")])
        self.assertEqual(items[0]["appName"], "Mail")
        self.assertEqual(items[1]["time"], int((800000000.0 + relay.MAC_EPOCH) * 1000))

    def test_list_apps_counts_records(self):
        apps = relay.list_apps(relay.connect_db(), relay.AppNames(dirs=()))
        self.assertEqual([(a["id"], a["count"]) for a in apps],
                         [("com.tinyspeck.slackmacgap", 3), ("com.apple.mail", 1)])

    def test_feed_filters_by_app_and_defaults_to_slack(self):
        feed = relay.Feed()
        feed.add({"app": "com.tinyspeck.slackmacgap", "title": "s"})
        feed.add({"app": "com.apple.mail", "title": "m"})
        feed.add({"app": relay.TEST_APP, "title": "t"})
        titles = lambda apps: [i["title"] for i in feed.since(0, 0, apps)[0]]
        self.assertEqual(titles(relay.DEFAULT_APPS), ["s", "t"])
        self.assertEqual(titles(None), ["s", "m", "t"])
        self.assertEqual(titles(frozenset({"com.apple.mail"})), ["m", "t"])
        self.assertEqual(feed.since(0, 0, frozenset())[1], 3)  # latest is global

    def test_app_names_reads_bundles_and_falls_back(self):
        apps = Path(self.tmp.name) / "Apps"
        contents = apps / "Telegram.app/Contents"
        contents.mkdir(parents=True)
        (contents / "Info.plist").write_bytes(plistlib.dumps({"CFBundleIdentifier": "ru.keepcoder.Telegram", "CFBundleName": "Telegram Desktop"}))
        names = relay.AppNames(dirs=(apps,))
        self.assertEqual(names.name("ru.keepcoder.telegram"), "Telegram Desktop")
        self.assertEqual(names.name("_system_center_:com.apple.wifip2pd"), "Wifip2pd")

    def test_http_api_requires_key_and_returns_feed(self):
        feed = relay.Feed()
        feed.set_status("ok")
        feed.add({"app": "com.tinyspeck.slackmacgap", "title": "T", "subtitle": "", "body": "B", "time": 1})
        feed.add({"app": "com.apple.mail", "title": "M", "subtitle": "", "body": "Mail body", "time": 2})
        server = ThreadingHTTPServer(("127.0.0.1", 0), relay.make_handler(feed, "secret"))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{server.server_address[1]}"
        try:
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(f"{base}/api/notifications?key=wrong")
            self.assertEqual(ctx.exception.code, 403)
            with urllib.request.urlopen(f"{base}/api/notifications?key=secret&after=0") as resp:
                self.assertEqual(resp.headers["Access-Control-Allow-Origin"], "*")
                data = json.loads(resp.read())
            self.assertEqual(data["latest"], 2)
            self.assertEqual([n["body"] for n in data["notifications"]], ["B"])  # Slack-only default
            with urllib.request.urlopen(f"{base}/api/notifications?key=secret&after=0&apps=all") as resp:
                self.assertEqual([n["body"] for n in json.loads(resp.read())["notifications"]], ["B", "Mail body"])
            with urllib.request.urlopen(f"{base}/api/notifications?key=secret&after=0&apps=com.apple.mail") as resp:
                self.assertEqual([n["body"] for n in json.loads(resp.read())["notifications"]], ["Mail body"])
            urllib.request.urlopen(f"{base}/api/test?key=secret").read()
            with urllib.request.urlopen(f"{base}/api/notifications?key=secret&after=2") as resp:
                self.assertEqual(len(json.loads(resp.read())["notifications"]), 1)
            with urllib.request.urlopen(f"{base}/api/apps?key=secret") as resp:
                self.assertIn("com.tinyspeck.slackmacgap", [a["id"] for a in json.loads(resp.read())["apps"]])
        finally:
            server.shutdown()

    def test_long_poll_returns_as_soon_as_an_item_arrives(self):
        feed = relay.Feed()
        threading.Timer(0.3, lambda: feed.add({"app": "com.tinyspeck.slackmacgap", "title": "T", "body": "B", "time": 1})).start()
        started = time.monotonic()
        items, latest = feed.since(0, wait=5)
        elapsed = time.monotonic() - started
        self.assertEqual(latest, 1)
        self.assertEqual(len(items), 1)
        self.assertLess(elapsed, 2)

    def test_long_poll_times_out_empty(self):
        started = time.monotonic()
        items, latest = relay.Feed().since(0, wait=0.3)
        self.assertEqual((items, latest), ([], 0))
        self.assertGreaterEqual(time.monotonic() - started, 0.25)

    def test_load_key_migrates_legacy_config_and_keeps_it(self):
        relay.CONFIG_PATH = Path(self.tmp.name) / "new/config.json"
        relay.LEGACY_CONFIG_PATH = Path(self.tmp.name) / "old/config.json"
        relay.LEGACY_CONFIG_PATH.parent.mkdir()
        relay.LEGACY_CONFIG_PATH.write_text(json.dumps({"key": "legacy12"}))
        self.assertEqual(relay.load_key(), "legacy12")
        self.assertEqual(json.loads(relay.CONFIG_PATH.read_text())["key"], "legacy12")
        relay.CONFIG_PATH.write_text("corrupt")
        relay.LEGACY_CONFIG_PATH.unlink()
        fresh = relay.load_key()
        self.assertEqual(relay.load_key(), fresh)  # regenerated once, then stable


if __name__ == "__main__":
    unittest.main()

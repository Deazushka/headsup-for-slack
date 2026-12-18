"""Tests for relay.py. Run: python3 -m unittest discover -s tests (from the relay folder).

Positive and negative paths: rec_id reuse after deletions, replay protection,
corrupt records, database access loss and recovery, watcher crashes, HTTP
authentication, parameter validation, app filtering and long polling.
"""
import json
import os
import plistlib
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import relay  # noqa: E402

SLACK = "com.tinyspeck.slackmacgap"
TELEGRAM = "ru.keepcoder.telegram"
MAIL = "com.apple.mail"
NOW = 1_800_000_000.0  # fixed "current" unix time for the tracker clock


def mac(unix_seconds):
    return unix_seconds - relay.MAC_EPOCH


def blob(title, body="", when=NOW):
    return plistlib.dumps({"date": mac(when), "req": {"titl": title, "body": body}}, fmt=plistlib.FMT_BINARY)


class FakeNotificationDb:
    """A database with the same schema as usernoted's db2/db."""

    def __init__(self, path):
        self.path = path
        self.conn = sqlite3.connect(path)
        self.conn.execute("CREATE TABLE app (app_id INTEGER PRIMARY KEY, identifier TEXT, badge INTEGER)")
        self.conn.execute(
            "CREATE TABLE record (rec_id INTEGER PRIMARY KEY, app_id INTEGER, uuid BLOB, data BLOB, "
            "request_date REAL, request_last_date REAL, delivered_date REAL, presented Bool, style INTEGER, "
            "snooze_fire_date REAL)")
        self.apps = {}
        self.conn.commit()

    def app_id(self, identifier):
        if identifier not in self.apps:
            cur = self.conn.execute("INSERT INTO app (identifier, badge) VALUES (?, 0)", (identifier,))
            self.apps[identifier] = cur.lastrowid
        return self.apps[identifier]

    def post(self, identifier, title, body="", when=NOW, delivered=True, data=None):
        cur = self.conn.execute(
            "INSERT INTO record (app_id, uuid, data, delivered_date) VALUES (?, ?, ?, ?)",
            (self.app_id(identifier), os.urandom(16), data if data is not None else blob(title, body, when),
             mac(when) if delivered else None))
        self.conn.commit()
        return cur.lastrowid

    def remove(self, rec_id):
        self.conn.execute("DELETE FROM record WHERE rec_id = ?", (rec_id,))
        self.conn.commit()


class Clock:
    def __init__(self, now=NOW):
        self.now = now

    def __call__(self):
        return self.now


class TrackerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = FakeNotificationDb(Path(self.tmp.name) / "db")
        relay.DB_PATH = self.db.path
        self.clock = Clock()
        self.tracker = relay.RecordTracker(names=relay.AppNames(dirs=()), clock=self.clock)
        self.conn = relay.connect_db()

    def tearDown(self):
        self.conn.close()
        self.db.conn.close()
        self.tmp.cleanup()

    def titles(self):
        return [item["title"] for item in self.tracker.poll(self.conn)]

    def test_existing_records_are_not_replayed_on_start(self):
        self.db.post(SLACK, "old", when=NOW - 10)
        self.assertEqual(self.titles(), [])
        self.assertEqual(self.titles(), [])

    def test_new_record_is_delivered_once(self):
        self.titles()
        self.db.post(TELEGRAM, "hi", "there")
        items = self.tracker.poll(self.conn)
        self.assertEqual([(i["app"], i["title"], i["body"]) for i in items], [(TELEGRAM, "hi", "there")])
        self.assertEqual(self.titles(), [])  # not twice

    def test_reused_rec_id_after_deletion_is_still_delivered(self):
        # Regression: Telegram deletes a read notification; SQLite then gives
        # the same rec_id to the next one. The old relay skipped it.
        self.titles()
        first = self.db.post(TELEGRAM, "first")
        self.assertEqual(self.titles(), ["first"])
        self.db.remove(first)
        second = self.db.post(TELEGRAM, "second")
        self.assertEqual(second, first, "precondition: SQLite reused the rec_id")
        self.assertEqual(self.titles(), ["second"])

    def test_read_and_delete_cycle_repeated_many_times(self):
        self.titles()
        for n in range(5):
            rec = self.db.post(TELEGRAM, f"msg{n}")
            self.assertEqual(self.titles(), [f"msg{n}"])
            self.db.remove(rec)
            self.assertEqual(self.titles(), [])

    def test_old_record_is_not_treated_as_new(self):
        self.titles()
        self.db.post(MAIL, "stale", when=NOW - relay.RECENT_SECONDS - 5)
        self.assertEqual(self.titles(), [])

    def test_seen_pruning_does_not_cause_redelivery(self):
        self.titles()
        self.db.post(SLACK, "once")
        self.assertEqual(self.titles(), ["once"])
        self.clock.now += 3 * relay.RECENT_SECONDS  # record ages out and is pruned from `seen`
        self.assertEqual(self.titles(), [])
        self.assertEqual(len(self.tracker.seen), 0)  # bounded: aged-out keys are pruned

    def test_record_without_delivered_date_uses_plist_date(self):
        self.titles()
        self.db.post(MAIL, "pending", delivered=False)
        self.assertEqual(self.titles(), ["pending"])
        self.db.post(MAIL, "pending-old", when=NOW - 1000, delivered=False)
        self.assertEqual(self.titles(), [])

    def test_corrupt_and_empty_records_are_skipped_without_blocking_others(self):
        self.titles()
        self.db.post(SLACK, "", data=b"not a plist")
        self.db.post(SLACK, "", "")  # no title and no body
        self.db.post(SLACK, "ok")
        self.assertEqual(self.titles(), ["ok"])

    def test_several_apps_in_delivery_order(self):
        self.titles()
        self.db.post(MAIL, "second", when=NOW - 1)
        self.db.post(SLACK, "first", when=NOW - 2)
        self.db.post(TELEGRAM, "third", when=NOW)
        self.assertEqual(self.titles(), ["first", "second", "third"])


class WatcherTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "db"
        relay.DB_PATH = self.path
        self.feed = relay.Feed()
        self.stop = threading.Event()
        self.old_poll = relay.POLL_SECONDS
        relay.POLL_SECONDS = 0.05

    def tearDown(self):
        self.stop.set()
        relay.POLL_SECONDS = self.old_poll
        self.tmp.cleanup()

    def start(self, tracker=None):
        thread = threading.Thread(target=relay.watch_database,
                                  args=(self.feed, False, tracker, self.stop), daemon=True)
        thread.start()
        return thread

    def wait_for(self, predicate, timeout=3.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return True
            time.sleep(0.02)
        return False

    def test_missing_database_reports_error_then_recovers(self):
        self.start(relay.RecordTracker(names=relay.AppNames(dirs=())))
        self.assertTrue(self.wait_for(lambda: self.feed.source_status == "error"))
        db = FakeNotificationDb(self.path)
        self.assertTrue(self.wait_for(lambda: self.feed.source_status == "ok"))
        time.sleep(0.2)  # let the tracker prime on the (empty) database
        db.post(TELEGRAM, "after recovery", when=time.time())
        self.assertTrue(self.wait_for(lambda: any(i["title"] == "after recovery" for i in self.feed.items)))

    def test_unexpected_error_does_not_kill_the_watcher(self):
        FakeNotificationDb(self.path)
        calls = {"n": 0}

        class Flaky(relay.RecordTracker):
            def poll(self, conn):
                calls["n"] += 1
                if calls["n"] == 2:
                    raise RuntimeError("boom")
                return super().poll(conn)

        thread = self.start(Flaky(names=relay.AppNames(dirs=())))
        self.assertTrue(self.wait_for(lambda: calls["n"] >= 2 and self.feed.source_status == "error"))
        self.assertTrue(self.wait_for(lambda: calls["n"] >= 4 and self.feed.source_status == "ok"))
        self.assertTrue(thread.is_alive())


class FeedTests(unittest.TestCase):
    def test_filter_defaults_to_slack_and_supports_all_and_lists(self):
        feed = relay.Feed()
        feed.add({"app": SLACK, "title": "s"})
        feed.add({"app": MAIL, "title": "m"})
        feed.add({"app": relay.TEST_APP, "title": "t"})
        titles = lambda apps: [i["title"] for i in feed.since(0, 0, apps)[0]]
        self.assertEqual(titles(relay.DEFAULT_APPS), ["s", "t"])
        self.assertEqual(titles(None), ["s", "m", "t"])
        self.assertEqual(titles(frozenset({MAIL})), ["m", "t"])
        self.assertEqual(titles(frozenset()), ["t"])
        self.assertEqual(feed.since(0, 0, frozenset())[1], 3)  # latest is global

    def test_ring_buffer_keeps_the_newest(self):
        feed = relay.Feed()
        for n in range(relay.BUFFER_SIZE + 10):
            feed.add({"app": SLACK, "title": str(n)})
        items, latest = feed.since(0, 0, None)
        self.assertEqual(len(items), relay.BUFFER_SIZE)
        self.assertEqual(items[-1]["title"], str(relay.BUFFER_SIZE + 9))
        self.assertEqual(latest, relay.BUFFER_SIZE + 10)

    def test_long_poll_wakes_on_new_item(self):
        feed = relay.Feed()
        threading.Timer(0.3, lambda: feed.add({"app": SLACK, "title": "T"})).start()
        started = time.monotonic()
        items, latest = feed.since(0, wait=5)
        self.assertEqual((len(items), latest), (1, 1))
        self.assertLess(time.monotonic() - started, 2)

    def test_long_poll_ignores_items_of_other_apps_until_timeout(self):
        feed = relay.Feed()
        threading.Timer(0.1, lambda: feed.add({"app": MAIL, "title": "m"})).start()
        started = time.monotonic()
        items, _ = feed.since(0, wait=0.5, apps=frozenset({SLACK}))
        self.assertEqual(items, [])
        self.assertGreaterEqual(time.monotonic() - started, 0.45)


class HttpTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = FakeNotificationDb(Path(self.tmp.name) / "db")
        self.db.post(SLACK, "in db", when=NOW)
        relay.DB_PATH = self.db.path
        relay.APP_NAMES = relay.AppNames(dirs=())
        self.feed = relay.Feed()
        self.feed.set_status("ok")
        self.feed.add({"app": SLACK, "appName": "Slack", "title": "T", "subtitle": "", "body": "B", "time": 1})
        self.feed.add({"app": MAIL, "appName": "Mail", "title": "M", "subtitle": "", "body": "Mail body", "time": 2})
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), relay.make_handler(self.feed, "secret"))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.db.conn.close()
        self.tmp.cleanup()

    def get(self, path):
        with urllib.request.urlopen(self.base + path, timeout=10) as resp:
            self.assertEqual(resp.headers["Access-Control-Allow-Origin"], "*")
            return json.loads(resp.read())

    def status(self, path):
        try:
            urllib.request.urlopen(self.base + path, timeout=10).read()
            return 200
        except urllib.error.HTTPError as error:
            return error.code

    def bodies(self, query):
        return [n["body"] for n in self.get(f"/api/notifications?key=secret&{query}")["notifications"]]

    def test_authentication_is_required_everywhere(self):
        for path in ("/api/notifications", "/api/apps", "/api/test", "/nope"):
            self.assertEqual(self.status(f"{path}?key=wrong"), 403, path)
            self.assertEqual(self.status(path), 403, path)
        self.assertEqual(self.status("/nope?key=secret"), 404)

    def test_app_filtering(self):
        self.assertEqual(self.bodies("after=0"), ["B"])  # Slack-only default for HeadsUp for Slack
        self.assertEqual(self.bodies("after=0&apps=all"), ["B", "Mail body"])
        self.assertEqual(self.bodies("after=0&apps=ALL"), ["B", "Mail body"])
        self.assertEqual(self.bodies(f"after=0&apps={MAIL}"), ["Mail body"])
        self.assertEqual(self.bodies(f"after=0&apps={MAIL},{SLACK}"), ["B", "Mail body"])
        self.assertEqual(self.bodies("after=0&apps=unknown.app"), [])

    def test_cursor_and_invalid_parameters(self):
        self.assertEqual(self.bodies("after=1&apps=all"), ["Mail body"])
        self.assertEqual(self.bodies("after=99&apps=all"), [])
        self.assertEqual(self.bodies("after=abc&apps=all"), ["B", "Mail body"])  # invalid -> 0
        started = time.monotonic()
        self.assertEqual(self.bodies("after=2&wait=abc&apps=all"), [])  # invalid wait -> no wait
        self.assertLess(time.monotonic() - started, 2)
        data = self.get("/api/notifications?key=secret&after=0")
        self.assertEqual((data["latest"], data["longPoll"], data["source"]["status"]), (2, True, "ok"))

    def test_wait_and_after_edge_values(self):
        self.assertEqual(self.bodies("after=-3&apps=all"), ["B", "Mail body"])
        for bad in ("nan", "-5"):
            started = time.monotonic()
            self.assertEqual(self.bodies(f"after=2&wait={bad}&apps=all"), [], bad)
            self.assertLess(time.monotonic() - started, 2, bad)
        old_max = relay.MAX_WAIT_SECONDS
        relay.MAX_WAIT_SECONDS = 0.3
        try:
            for huge in ("1000", "inf"):
                started = time.monotonic()
                self.assertEqual(self.bodies(f"after=2&wait={huge}&apps=all&instance={self.feed.instance}"), [])
                self.assertLess(time.monotonic() - started, 2, huge)  # clamped to the maximum
        finally:
            relay.MAX_WAIT_SECONDS = old_max

    def test_stale_instance_does_not_wait(self):
        started = time.monotonic()
        self.get("/api/notifications?key=secret&after=99&wait=20&instance=old-run")
        self.assertLess(time.monotonic() - started, 2)

    def test_long_poll_returns_when_test_item_arrives(self):
        threading.Timer(0.3, lambda: self.get("/api/test?key=secret")).start()
        started = time.monotonic()
        data = self.get(f"/api/notifications?key=secret&after=2&wait=10&instance={self.feed.instance}")
        self.assertLess(time.monotonic() - started, 3)
        self.assertEqual([n["app"] for n in data["notifications"]], [relay.TEST_APP])

    def test_apps_endpoint_merges_database_and_buffer(self):
        apps = self.get("/api/apps?key=secret")["apps"]
        self.assertEqual([(a["id"], a["count"]) for a in apps], [(SLACK, 1), (MAIL, 0)])

    def test_apps_endpoint_survives_unreadable_database(self):
        relay.DB_PATH = Path(self.tmp.name) / "missing" / "db"
        apps = self.get("/api/apps?key=secret")["apps"]
        self.assertEqual(sorted(a["id"] for a in apps), sorted([SLACK, MAIL]))


class AppNamesTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.apps = Path(self.tmp.name) / "Apps"

    def tearDown(self):
        self.tmp.cleanup()

    def bundle(self, name, info):
        contents = self.apps / f"{name}.app/Contents"
        contents.mkdir(parents=True)
        (contents / "Info.plist").write_bytes(info if isinstance(info, bytes) else plistlib.dumps(info))

    def test_reads_bundles_case_insensitively(self):
        self.bundle("Telegram", {"CFBundleIdentifier": "ru.keepcoder.Telegram", "CFBundleName": "Telegram Desktop"})
        names = relay.AppNames(dirs=(self.apps,))
        self.assertEqual(names.name("ru.keepcoder.telegram"), "Telegram Desktop")

    def test_malformed_plists_do_not_break_the_scan(self):
        self.bundle("Broken", b"<plist><dict><key>oops")
        self.bundle("Mail", {"CFBundleIdentifier": "com.apple.mail", "CFBundleDisplayName": "Mail"})
        self.assertEqual(relay.AppNames(dirs=(self.apps,)).name("com.apple.mail"), "Mail")

    def test_fallbacks_for_unknown_and_system_ids(self):
        names = relay.AppNames(dirs=())
        self.assertEqual(names.name("_system_center_:com.apple.wifip2pd"), "Wifip2pd")
        self.assertEqual(names.name(""), "App")


class KeyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        relay.CONFIG_PATH = Path(self.tmp.name) / "new/config.json"
        relay.LEGACY_CONFIG_PATH = Path(self.tmp.name) / "old/config.json"

    def tearDown(self):
        self.tmp.cleanup()

    def test_migrates_legacy_key(self):
        relay.LEGACY_CONFIG_PATH.parent.mkdir()
        relay.LEGACY_CONFIG_PATH.write_text(json.dumps({"key": "legacy12"}))
        self.assertEqual(relay.load_key(), "legacy12")
        self.assertEqual(json.loads(relay.CONFIG_PATH.read_text())["key"], "legacy12")
        self.assertEqual(oct(relay.CONFIG_PATH.stat().st_mode & 0o777), "0o600")

    def test_corrupt_config_regenerates_once_then_stays_stable(self):
        relay.CONFIG_PATH.parent.mkdir(parents=True)
        relay.CONFIG_PATH.write_text("corrupt")
        fresh = relay.load_key()
        self.assertRegex(fresh, r"^[0-9a-f]{8}$")
        self.assertEqual(relay.load_key(), fresh)


if __name__ == "__main__":
    unittest.main()

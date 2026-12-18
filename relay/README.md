# HeadsUp relay

Companion for the MemoMind glasses plugins **HeadsUp for Mac** (notifications
from every app) and **HeadsUp for Slack** (Slack only). The relay runs on your
Mac, picks up the notifications macOS shows you, and forwards them over your
local Wi‑Fi to the plugin on your phone, which displays them on your glasses.

No accounts, tokens, or cloud services are involved. One relay serves both plugins.

```
Any Mac app → macOS Notification Center → HeadsUp relay (Mac, LAN) → MemoMind app (iPhone) → glasses
```

## Requirements

- macOS (tested on macOS 26); for HeadsUp for Slack, **Slack Desktop** signed in
- Python 3.9+ — the one bundled with macOS (`/usr/bin/python3`) is enough; no packages to install
- MemoMind glasses and the **HeadsUp for Mac** or **HeadsUp for Slack** plugin
- Your Mac and phone on the same Wi‑Fi network

## Setup

1. **Download** this folder (or the release ZIP) and open Terminal in it.
2. **Grant Full Disk Access** to Terminal: *System Settings → Privacy &
   Security → Full Disk Access* → enable Terminal (or your terminal app), then
   restart it. The relay needs this to read the notification database.
3. **Check access:**
   ```sh
   python3 relay.py --check
   ```
4. **Start the relay:**
   ```sh
   python3 relay.py
   ```
   It prints the **address** (e.g. `192.168.1.10:8787`) and a **key**.
   If macOS asks whether Python may accept incoming connections, click *Allow*.
5. In the plugin on your phone, open **Via Mac**, enter the address and key,
   and tap **Connect to Mac**. Tap **Test Mac → glasses** to check the whole chain.

## Start automatically at login

```sh
./autostart.sh install     # install and start
./autostart.sh status      # state and recent log lines
./autostart.sh uninstall   # remove
```

A background process does not inherit Terminal's Full Disk Access. `install`
prints the Python path to add under *Full Disk Access*; then run
`./autostart.sh restart`.

## Good to know

- You receive exactly what macOS shows as notifications. Choose apps in the
  HeadsUp for Mac plugin, or turn them off in *System Settings → Notifications*.
  Slack does not notify while you are active in its window.
- macOS sometimes writes notifications to its database a few seconds late, so
  some cards may arrive with a short delay.
- The Mac must be awake. The plugin must stay open on the
  phone (iOS pauses plugins when the screen is off; see the plugin's
  experimental "screen off" options).
- **VPN:** if a VPN is active, connect the plugin to the Wi‑Fi address the relay
  prints, not the VPN address.
- Your address changes when you switch networks — the relay prints the current
  one on every start.

## Privacy and security

- Notifications never leave your local network. The relay has no cloud
  component and sends nothing to the internet.
- The database is opened **read-only**; only the 50 most recent notifications
  are kept, in memory. Notifications can contain sensitive data (codes, private
  messages) — keep your pairing key private.
- Every request must carry the pairing key, stored in
  `~/.config/headsup-relay/config.json` (mode 600). Delete that file to
  generate a new key.
- Traffic is plain HTTP — use the relay only on networks you trust.

## Command reference

```text
python3 relay.py [--port 8787] [--quiet]   run the relay
python3 relay.py --check                   check notification database access
```

HTTP API (all requests require `key=<pairing key>`):

| Endpoint | Description |
| --- | --- |
| `GET /api/notifications?after=<id>&wait=<0-25>&instance=<id>&apps=<all\|ids>` | Notifications newer than `after`; long-polls up to `wait` seconds. `apps=all` for every app, a comma-separated list of bundle ids, or omitted for Slack only (HeadsUp for Slack 1.0) |
| `GET /api/apps` | Apps that currently have notifications: `[{id, name, count}]` |
| `GET /api/test` | Queue a test notification (delivered to every client) |

## Development

```sh
python3 -m unittest discover -s tests
```

---

### Кратко по-русски

1. Выдайте терминалу «Полный доступ к диску» (Системные настройки →
   Конфиденциальность и безопасность) и перезапустите его.
2. `python3 relay.py --check`, затем `python3 relay.py`: он напечатает адрес и ключ.
3. В плагине HeadsUp for Mac или HeadsUp for Slack: введите адрес и ключ → «Подключить к Mac».
4. Автозапуск: `./autostart.sh install`.

# HeadsUp for Slack

Read your Slack messages on your **MemoMind glasses**, hands-free.

HeadsUp for Slack shows Slack direct messages and mentions on MemoMind glasses
within about a second — no Slack app, admin approval, or API token needed.

<p>
  <img src="docs/screenshots/glasses-card.png" alt="A Slack notification on the glasses display" width="420">
</p>

## How it works

```
Slack Desktop ──► macOS Notification Center ──► HeadsUp relay (Mac) ──Wi‑Fi──► MemoMind app (iPhone) ──► glasses
```

The project has two parts:

| Part | Folder | What it does |
| --- | --- | --- |
| **Phone plugin** | [`plugin/`](plugin/) | MemoMind Web plugin. Receives notifications and draws them on the glasses through the standard GM Web Bridge. |
| **Mac relay** | [`relay/`](relay/) | Small Python script. Reads the notifications Slack Desktop shows on your Mac and serves them on your local network. |

Want notifications from every Mac app, not just Slack? See
[HeadsUp for Mac](https://github.com/Deazushka/headsup-for-mac) — it uses the same relay.

If your workspace allows custom Slack apps, the plugin can also connect directly
to the Slack API with a user token (no Mac needed).

## Quick start

1. **Install the plugin** in the MemoMind app (from the MemoMind store, or
   `headsup-slack-<version>.mmpkg` from [Releases](../../releases) via MemoMind
   Plugin Studio for development).
2. **Run the relay on your Mac** — download `headsup-relay-<version>.zip` from
   [Releases](../../releases) and follow [relay/README.md](relay/README.md):
   ```sh
   python3 relay.py        # prints the address and key
   ```
3. In the plugin, open **Via Mac**, enter the address and key, tap
   **Connect to Mac**, then **Test Mac → glasses**.

## Glasses controls

| Input | Action |
| --- | --- |
| Press | Previous (older) notification |
| Double-press | Next (newer) notification |
| Long-press | Hide / show |
| Raise / lower head | Show newest / hide (can be turned off) |

## Features

- Direct messages, group messages and mentions in real time (long polling)
- Any language and emoji — cards are rendered on the phone and sent as images
- History of the last 30 notifications
- English and Russian interface
- Private by design: messages stay on your local network; the relay requires a pairing key

## Limitations

- iOS pauses plugins when the phone screen is off. The plugin offers two
  experimental options (keep the screen on, or silent background audio).
- The Mac must be awake with Slack Desktop running, on the same Wi‑Fi as the phone.
- You receive what Slack Desktop notifies you about; Slack does not notify while
  you are active in its window.

## Development

Requirements: Node.js 18+, Python 3.9+, and the
[MemoMind Plugin Open Platform](https://open-platform.memo-mind.com) (PhoneSDK) for packaging and Studio.

```sh
node --test tests/plugin/                              # plugin tests
(cd relay && python3 -m unittest discover -s tests)    # relay tests
PHONE_SDK=/path/to/plugin-open-platform/PhoneSDK scripts/build.sh   # build dist/
```

End-to-end tests (fake notification database → real relay → plugin in
Browser Studio, driven by headless Google Chrome). They cover muting and
re-enabling apps, reused database ids, stale records, plugin reloads, relay
restarts and outages, and wrong keys:

```sh
node tests/e2e/e2e.mjs --relay relay/relay.py --phone-sdk /path/to/plugin-open-platform/PhoneSDK --plugin plugin --mode slack
```

Preview the plugin in Browser Studio:

```sh
node /path/to/plugin-open-platform/PhoneSDK/tools/run-browser-studio.mjs --plugin plugin
```

## License

[MIT](LICENSE). `plugin/vendor/gm-plugin-web-sdk.esm.js` is the MemoMind
Web Plugin SDK and is distributed under the
[MemoMind Open Platform Terms](https://open-platform.memo-mind.com/terms).

HeadsUp for Slack is an independent project and is not affiliated with or
endorsed by Slack Technologies, LLC or MemoMind.

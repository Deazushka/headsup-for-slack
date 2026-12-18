# HeadsUp for Slack

MemoMind Web plugin that shows Slack direct messages and mentions on the
glasses. It uses the standard `com.gm.example.web-bridge` glasses plugin.

## Sources

- **Via Mac (recommended):** the HeadsUp relay on a Mac reads Slack Desktop
  notifications and serves them on the local network. The plugin long-polls it,
  so messages arrive within about a second. No Slack token needed.
- **Slack API:** polls `search.messages` with a user token (`search:read`,
  optionally `users:read`).

## Glasses controls

| Input | Action |
| --- | --- |
| Press | Previous (older) notification |
| Double-press | Next (newer) notification |
| Long-press | Hide / show |
| Raise / lower head | Show newest / hide (can be turned off) |

Cards are drawn on a Canvas and sent as GRAY_4 + LZ4 images, so any script and
emoji render regardless of firmware fonts. The UI follows the phone language
(Russian or English).

## Files

`plugin.js` UI, polling, history browsing and lifecycle · `slack.js` Slack API
client and formatting · `mac.js` relay client · `glasses.js` card renderer ·
`awake.js` experimental keep-awake options · `i18n.js` strings.

## Commands (from the repository root)

```sh
node --test tests/plugin/
PHONE_SDK=/path/to/plugin-open-platform/PhoneSDK scripts/build.sh
```

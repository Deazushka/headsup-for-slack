#!/bin/sh
# Builds release artifacts into dist/:
#   headsup-slack-<version>.mmpkg   phone plugin (packaged with the MemoMind PhoneSDK packager)
#   headsup-relay-<version>.zip     Mac relay
#
# Usage: PHONE_SDK=/path/to/plugin-open-platform/PhoneSDK scripts/build.sh
# PHONE_SDK defaults to ../plugin-open-platform/PhoneSDK next to this repository.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PHONE_SDK="${PHONE_SDK:-$ROOT/../plugin-open-platform/PhoneSDK}"
PACKER="$PHONE_SDK/tools/build-mmpkg.mjs"
[ -f "$PACKER" ] || { echo "PhoneSDK packager not found at $PACKER — set PHONE_SDK." >&2; exit 1; }

PLUGIN_VERSION="$(node -p "require('$ROOT/plugin/manifest.json').version")"
RELAY_VERSION="$(/usr/bin/env python3 "$ROOT/relay/relay.py" --version | awk '{print $NF}')"

echo "Running tests…"
node --test "$ROOT/tests/plugin/" >/dev/null
(cd "$ROOT/relay" && python3 -m unittest discover -s tests >/dev/null 2>&1)

mkdir -p "$ROOT/dist"
node "$PACKER" "$ROOT/plugin" "$ROOT/dist/headsup-slack-$PLUGIN_VERSION.mmpkg"

STAGE="$(mktemp -d)"
mkdir "$STAGE/headsup-relay"
cp "$ROOT/relay/relay.py" "$ROOT/relay/autostart.sh" "$ROOT/relay/README.md" "$STAGE/headsup-relay/"
[ -f "$ROOT/LICENSE" ] && cp "$ROOT/LICENSE" "$STAGE/headsup-relay/"
rm -f "$ROOT/dist/headsup-relay-$RELAY_VERSION.zip"
(cd "$STAGE" && zip -q -r "$ROOT/dist/headsup-relay-$RELAY_VERSION.zip" headsup-relay)
rm -rf "$STAGE"

(cd "$ROOT/dist" && shasum -a 256 ./*.mmpkg ./*.zip > SHA256SUMS.txt)
echo "Done:"
ls -1 "$ROOT/dist"

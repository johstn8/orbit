#!/bin/zsh
# Publishes the built version as a GitHub release, which Orbit offers as an update.
# Usage: scripts/release.sh [--dry-run]   (after scripts/build.sh; the version must be pushed)
#
# The download carries no personal data: the developer certificate (it contains the Apple
# ID's email address) and the build paths are removed. Orbit signs the update again with
# the user's own certificate when it installs it. What proves that a download is genuine
# is its Ed25519 signature (Orbit.zip.sig); the key is in the login keychain.
set -euo pipefail
ROOT=${0:A:h:h}
REPO=johstn8/orbit
DRY=0; [ "${1:-}" = "--dry-run" ] && DRY=1
SRC="$ROOT/build/Orbit.app"
[ -d "$SRC" ] || { echo "Build first: scripts/build.sh" >&2; exit 1; }
VERSION=$(defaults read "$SRC/Contents/Info" CFBundleShortVersionString)
WANT=$(sed -n 's/.*"version": "\(.*\)".*/\1/p' "$ROOT/extension/package.json" | head -1)
[ "$VERSION" = "$WANT" ] || { echo "build/ holds $VERSION, the project is at $WANT. Build again." >&2; exit 1; }
cd "$ROOT"
if [ $DRY = 0 ]; then
  [ -z "$(git status --porcelain)" ] || { echo "Commit your changes first." >&2; exit 1; }
  git fetch -q origin
  [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "Push main first." >&2; exit 1; }
fi
KEY=$(security find-generic-password -s "Orbit update signing key" -w 2>/dev/null) || { echo "The update signing key is missing from the keychain." >&2; exit 1; }
WORK=$(mktemp -d); trap 'rm -rf "$WORK"' EXIT
APP="$WORK/Orbit.app"; EXT="$APP/Contents/PlugIns/SafariAgentExtension.appex"
ditto --norsrc --noextattr --noacl "$SRC" "$APP"
for bin in "$APP/Contents/MacOS/Orbit" "$EXT/Contents/MacOS/SafariAgentExtension"; do
  codesign --remove-signature "$bin"
  strip -S -x "$bin"
done
codesign --force --sign - --timestamp=none --entitlements native/SafariAgentExtension/SafariAgentExtension.entitlements "$EXT" 2>/dev/null
codesign --force --sign - --timestamp=none --entitlements native/SafariAgent/SafariAgent.entitlements "$APP" 2>/dev/null
codesign --verify --deep --strict "$APP"
TEAM=$(codesign -dv "$SRC" 2>&1 | sed -n 's/^TeamIdentifier=\([A-Z0-9]\{10\}\)$/\1/p')
MAIL=$(codesign -dvv "$SRC" 2>&1 | sed -n 's/^Authority=Apple Development: \([^ ]*@[^ ]*\).*/\1/p')
for secret in "/Users/" "$(id -un)" "$TEAM" "$MAIL"; do
  [ -n "$secret" ] || continue
  if grep -rqaF -- "$secret" "$APP"; then echo "Stopped: the app still contains personal data." >&2; exit 1; fi
done
OUT="$ROOT/build/release"; mkdir -p "$OUT"; rm -f "$OUT/Orbit.zip" "$OUT/Orbit.zip.sig"
ditto -c -k --norsrc --noextattr --noacl --keepParent "$APP" "$OUT/Orbit.zip"
print -r -- "$KEY" | xcrun swift "$ROOT/scripts/update-key.swift" sign "$OUT/Orbit.zip" > "$OUT/Orbit.zip.sig"
[ -s "$OUT/Orbit.zip.sig" ] || { echo "Signing failed." >&2; exit 1; }
echo "Ready: $OUT/Orbit.zip ($VERSION)"
[ $DRY = 1 ] && exit 0
gh release create "v$VERSION" "$OUT/Orbit.zip" "$OUT/Orbit.zip.sig" -R "$REPO" --target "$(git rev-parse HEAD)" --title "Orbit $VERSION" --latest \
  --notes "What changed: [docs/REPORT.md](https://github.com/$REPO/blob/main/docs/REPORT.md). How to install: [README](https://github.com/$REPO#install)."

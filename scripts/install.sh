#!/bin/zsh
# Installs the built app into /Applications (or ~/Applications with --user),
# makes it the only registered copy (a copy in the other folder is removed, so Safari
# never sees two Orbit extensions), and starts it in the background (not with --no-start).
# Orbit was called "Safari Agent" before 1.0 (and briefly "Bearing"); an old copy is replaced (same
# bundle identifier, so Safari keeps the extension, its settings and history).
set -euo pipefail
ROOT=${0:A:h:h}
DEST="/Applications"
OTHER="$HOME/Applications"
START=1
for arg in "$@"; do
  case "$arg" in
    --user) DEST="$HOME/Applications"; OTHER="/Applications" ;;
    --no-start) START=0 ;;  # install only; Orbit stays quit if it was
  esac
done
if [ ! -w "$DEST" ] && [ "$DEST" = "/Applications" ]; then
  echo "/Applications isn't writable for this account (not an administrator). Use: scripts/install.sh --user" >&2; exit 1
fi
SRC="$ROOT/build/Orbit.app"
[ -d "$SRC" ] || { echo "Build first: scripts/build.sh" >&2; exit 1; }
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
# Quit the running app and wait until it is really gone; otherwise `open` below
# would just re-activate the old process and keep running the old code.
PATTERN='(Orbit|Bearing|Safari Agent)\.app/Contents/MacOS/'
pkill -f "$PATTERN" 2>/dev/null || true
for _ in {1..50}; do pgrep -f "$PATTERN" >/dev/null || break; sleep 0.1; done
pkill -9 -f "$PATTERN" 2>/dev/null || true
mkdir -p "$DEST"
for old in "$DEST/Safari Agent.app" "$DEST/Bearing.app" "$OTHER/Orbit.app" "$OTHER/Safari Agent.app" "$OTHER/Bearing.app" "$ROOT/build/Safari Agent.app" "$ROOT/build/Bearing.app"; do
  if [ -d "$old" ]; then "$LSREGISTER" -u "$old" >/dev/null 2>&1 || true; rm -rf "$old"; fi
done
rm -rf "$DEST/Orbit.app"
ditto --norsrc --noextattr --noacl "$SRC" "$DEST/Orbit.app"
"$LSREGISTER" -u "$SRC" >/dev/null 2>&1 || true
for c in Debug Release; do
  "$LSREGISTER" -u "$ROOT/build/DerivedData/Build/Products/$c/Orbit.app" >/dev/null 2>&1 || true
  "$LSREGISTER" -u "$ROOT/build/DerivedData/Build/Products/$c/Safari Agent.app" >/dev/null 2>&1 || true
done
# iCloud Drive can leave old duplicates of the build ("Orbit 2.app"). macOS registers their
# extension too, and Safari then fails to reach Orbit ("Other version in use").
for dup in "$ROOT/build/"Orbit\ *.app(N/); do
  pluginkit -r "$dup/Contents/PlugIns/SafariAgentExtension.appex" >/dev/null 2>&1 || true
  "$LSREGISTER" -u "$dup" >/dev/null 2>&1 || true
done
"$LSREGISTER" -f "$DEST/Orbit.app"
if [ "$START" = 1 ]; then open "$DEST/Orbit.app" --args --background; fi
echo "Installed: $DEST/Orbit.app"
if pgrep -xq Safari; then
  echo "Safari is open, so it reloads Orbit's extension now: open pages need a reload to use Orbit again."
  echo "If a window loses its address field (a Safari glitch), use View › Customize Toolbar… to drag it back."
fi
echo "Next: in Safari › Settings › Extensions, turn on Orbit (and in each profile's Extensions tab)."

#!/bin/bash
# Assemble only the two application binaries and license, never a developer workspace.
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(awk -F'"' '/^version = "/ { print $2; exit }' Cargo.toml)
test -n "$version"
stage=$(mktemp -d)
app="$stage/OpenCowork.app"
bin="$app/Contents/MacOS"
mkdir -p "$bin" "$app/Contents/Resources"
cp third-party/portable-pty-LICENSE.txt "$app/Contents/Resources/"
for exe in opencowork-shell opencowork-desktop; do
  lipo -create "dist/binaries-aarch64/$exe" "dist/binaries-x86_64/$exe" -output "$bin/$exe"
  lipo "$bin/$exe" -verify_arch arm64 x86_64
  chmod 755 "$bin/$exe"
done
cat > "$app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>OpenCowork</string>
  <key>CFBundleIdentifier</key><string>com.mypengpengli.opencowork</string>
  <key>CFBundleExecutable</key><string>opencowork-desktop</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>LSMinimumSystemVersion</key><string>$MACOSX_DEPLOYMENT_TARGET</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
EOF
plutil -lint "$app/Contents/Info.plist"
xcrun clang -fobjc-arc -fblocks -framework AppKit -framework ApplicationServices -framework Vision -framework ScreenCaptureKit -framework QuartzCore scripts/check-macos.m -o "$stage/vision-test"
"$stage/vision-test"
rm "$stage/vision-test"
codesign --force --sign - "$bin/opencowork-shell"
codesign --force --sign - "$app"
codesign --verify --deep --strict --verbose=2 "$app"
export OPENCOWORK_CONFIG_HOME="$(mktemp -d)"
export OPENCOWORK_SHELL_PORT=18741
"$bin/opencowork-shell" &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
curl -fsS --retry 12 --retry-connrefused --retry-delay 1 http://127.0.0.1:18741/api/health
curl -fsS http://127.0.0.1:18741/ > "$OPENCOWORK_CONFIG_HOME/page.html"
grep -q 'id="nav-assistant-button"' "$OPENCOWORK_CONFIG_HOME/page.html"
kill "$pid"
wait "$pid" || true
trap - EXIT
# Exercise the actual desktop and its own child process from a Finder-like cwd.
cd /
"$bin/opencowork-desktop" &
desktop=$!
trap 'kill "$desktop" 2>/dev/null || true' EXIT
for attempt in {1..30}; do
  kill -0 "$desktop"
  child=$(pgrep -P "$desktop" -f '/opencowork-shell' | head -1 || true)
  if [[ -n "$child" ]]; then
    address=$(lsof -nP -a -p "$child" -iTCP -sTCP:LISTEN -Fn | sed -n 's/^n127\.0\.0\.1:/127.0.0.1:/p' | head -1 || true)
    if [[ -n "$address" ]] && curl -fsS "http://$address/api/health"; then break; fi
  fi
  sleep 1
done
sleep 4
kill -0 "$desktop"
curl -fsS "http://${address:?No desktop listener}/api/health"
kill "$desktop" "$child"
wait "$desktop" || true
trap - EXIT
cd - >/dev/null
ln -s /Applications "$stage/Applications"
out="dist/OpenCowork-AS-$version-$(git rev-parse --short HEAD)-Universal.dmg"
hdiutil create -volname OpenCowork -srcfolder "$stage" -format UDZO "$out"
hdiutil verify "$out"
shasum -a 256 "$out"

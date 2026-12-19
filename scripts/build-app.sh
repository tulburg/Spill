#!/bin/sh
# S-72: build the installable Spill app: dist/Spill.app (the app, with the spill binary in
# Contents/Resources/bin, since Contents/MacOS/spill and Spill are one file on most Mac disks)
# and dist/Spill.zip. Needs bun and cargo on the build machine only.
set -eu
cd "$(dirname "$0")/.."
VERSION=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' package.json | head -1)

echo "Building the board page"
bun build ui/main.ts --target browser --minify --outfile dist/app.js

echo "Building the spill binary"
bun build --compile --minify src/compiled.ts --outfile dist/spill

echo "Building the app"
cargo build --release --manifest-path src-tauri/Cargo.toml

APP=dist/Spill.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/bin"
cp src-tauri/target/release/Spill "$APP/Contents/MacOS/Spill"
cp dist/spill "$APP/Contents/Resources/bin/spill"
cp src-tauri/icons/icon.icns "$APP/Contents/Resources/icon.icns"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>Spill</string>
  <key>CFBundleIdentifier</key><string>co.rhjacobs.spill</string>
  <key>CFBundleName</key><string>Spill</string>
  <key>CFBundleDisplayName</key><string>Spill</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST
# S-69: signed with a Developer ID when SPILL_SIGN_ID names one in the keychain (and notarized when
# SPILL_NOTARY_PROFILE names a notarytool keychain profile); otherwise an ad hoc signature, which
# Apple silicon needs to run it and which macOS asks about once (right-click, Open).
rm -f dist/Spill.zip
if [ -n "${SPILL_SIGN_ID:-}" ]; then
  codesign --force --options runtime --timestamp --sign "$SPILL_SIGN_ID" "$APP/Contents/Resources/bin/spill"
  codesign --force --options runtime --timestamp --sign "$SPILL_SIGN_ID" "$APP"
  if [ -n "${SPILL_NOTARY_PROFILE:-}" ]; then
    ditto -c -k --keepParent "$APP" dist/notarize.zip
    xcrun notarytool submit dist/notarize.zip --keychain-profile "$SPILL_NOTARY_PROFILE" --wait
    xcrun stapler staple "$APP"
    rm -f dist/notarize.zip
  fi
else
  codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true
fi

ditto -c -k --keepParent "$APP" dist/Spill.zip
echo "Built $APP and dist/Spill.zip ($VERSION)"

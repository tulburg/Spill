#!/bin/sh
# S-69: release a version: stamp it, build the app, commit and tag it, and publish it as a GitHub
# Release with the zip attached (D-71). Usage: scripts/release.sh 0.0.2
# The notes come from docs/releases/<version>.md. Signing: see scripts/build-app.sh.
set -eu
cd "$(dirname "$0")/.."
V="${1:?usage: scripts/release.sh VERSION}"
NOTES="docs/releases/$V.md"
[ -f "$NOTES" ] || { echo "Write $NOTES first"; exit 1; }
git rev-parse "v$V" >/dev/null 2>&1 && { echo "v$V is already tagged"; exit 1; }

# One version everywhere: the CLI and Settings read package.json; the app's Info.plist is stamped from it.
sed -i '' "s/\"version\": *\"[^\"]*\"/\"version\": \"$V\"/" package.json src-tauri/tauri.conf.json
sed -i '' "1,5s/^version = \"[^\"]*\"/version = \"$V\"/" src-tauri/Cargo.toml

scripts/build-app.sh
cp dist/Spill.zip "dist/Spill-$V.zip"

git add package.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock "$NOTES"
git commit -m "Release v$V" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
git tag "v$V"
git push origin HEAD "v$V"
gh release create "v$V" "dist/Spill-$V.zip" --title "Spill $V" --notes-file "$NOTES"
echo "Released v$V"

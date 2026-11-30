#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
MACOS_DIR="$ROOT_DIR/macos"
BUILD_DIR="$MACOS_DIR/build"
APP_NAME="Morning Brief.app"
APP_BUNDLE="$BUILD_DIR/$APP_NAME"
CONTENTS_DIR="$APP_BUNDLE/Contents"
MACOS_BIN_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"
WEB_RES_DIR="$RESOURCES_DIR/web"

RUN_TEST=false
RUN_INSTALL=false

for arg in "$@"; do
  case "$arg" in
    --test) RUN_TEST=true ;;
    --install) RUN_INSTALL=true ;;
    *)
      echo "Unknown option: $arg" >&2
      echo "Usage: $0 [--test] [--install]" >&2
      exit 1
      ;;
  esac
done

echo "==> Preparing bundle layout in $APP_BUNDLE"
rm -rf "$APP_BUNDLE"
mkdir -p "$MACOS_BIN_DIR" "$RESOURCES_DIR" "$WEB_RES_DIR/macos"

MODULE_CACHE="/tmp/mb-swift-module-cache"
mkdir -p "$MODULE_CACHE"
export CLANG_MODULE_CACHE_PATH="$MODULE_CACHE"

echo "==> Generating AppIcon.icns"
swift -module-cache-path "$MODULE_CACHE" "$MACOS_DIR/tools/generate-icon.swift" "$RESOURCES_DIR/AppIcon.icns"

ARCH="$(uname -m)"
TARGET="${ARCH}-apple-macos13.0"
echo "==> Compiling Swift sources ($TARGET)"
swiftc -O \
  -module-cache-path "$MODULE_CACHE" \
  -target "$TARGET" \
  -framework AppKit \
  -framework WebKit \
  -framework ServiceManagement \
  -framework Security \
  -o "$MACOS_BIN_DIR/MorningBrief" \
  "$MACOS_DIR/Sources/"*.swift

echo "==> Copying Info.plist, native messaging wrapper, and web assets"
cp "$MACOS_DIR/Info.plist" "$CONTENTS_DIR/Info.plist"
cp "$MACOS_DIR/Resources/morning-brief-native-host" "$RESOURCES_DIR/morning-brief-native-host"
chmod +x "$RESOURCES_DIR/morning-brief-native-host"
cp "$ROOT_DIR/manifest.json" "$WEB_RES_DIR/manifest.json"
cp -R "$ROOT_DIR/icons" "$WEB_RES_DIR/icons"
cp -R "$ROOT_DIR/src" "$WEB_RES_DIR/src"
rm -rf "$WEB_RES_DIR/src/ext-background.js" "$WEB_RES_DIR/src/ext-popup"
cp -R "$MACOS_DIR/web" "$WEB_RES_DIR/macos/web"

echo "==> Optimizing bundled artwork"
swift -module-cache-path "$MODULE_CACHE" "$MACOS_DIR/tools/optimize-art.swift" "$WEB_RES_DIR/src/newtab/art"

echo "==> Signing app bundle (ad-hoc)"
codesign --force --deep --sign - "$APP_BUNDLE"

echo "==> Built: $APP_BUNDLE"

if $RUN_TEST; then
  echo "==> Running end-to-end smoke test"
  "$MACOS_BIN_DIR/MorningBrief" --smoke-test
fi

if $RUN_INSTALL; then
  DEST="/Applications/$APP_NAME"
  echo "==> Installing to $DEST"
  rm -rf "$DEST"
  ditto "$APP_BUNDLE" "$DEST"
  HOST_LAUNCHER="$DEST/Contents/Resources/morning-brief-native-host"
  for host_dir in \
    "$HOME/Library/Application Support/Mozilla/NativeMessagingHosts" \
    "$HOME/Library/Application Support/zen/NativeMessagingHosts"
  do
    mkdir -p "$host_dir"
    cat > "$host_dir/com.morningbrief.sync.json" <<EOF
{
  "name": "com.morningbrief.sync",
  "description": "Morning Brief desktop login and settings sync host",
  "path": "$HOST_LAUNCHER",
  "type": "stdio",
  "allowed_extensions": ["morning-brief@zen.local"]
}
EOF
  done
  echo "==> Installed: $DEST"
fi

#!/bin/bash
set -euo pipefail

if [[ $# -ne 2 ]]; then
  printf '用法：%s Electron-arm64.zip 尚不存在的输出.app\n' "$0" >&2
  exit 2
fi
zip="$1"
output="$2"
if [[ "$(uname -s)/$(uname -m)" != Darwin/arm64 || ! -f "$zip" || "$output" != *.app || -e "$output" || -L "$output" ]]; then
  printf '%s\n' '需要 Apple Silicon Mac、Electron macOS arm64 ZIP 和一个尚不存在的 .app 路径。' >&2
  exit 2
fi
root="$(cd "$(dirname "$0")/.." && pwd)"
src="$root/assets/recorder-source"
stage="$(mktemp -d "$(dirname "$output")/.live-recorder-build.XXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
/usr/bin/ditto -x -k "$zip" "$stage"
bundle="$stage/Electron.app"
frame_plist="$bundle/Contents/Frameworks/Electron Framework.framework/Resources/Info.plist"
version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$frame_plist")"
if [[ "$version" != 45.6.1 ]] || ! /usr/bin/file "$bundle/Contents/MacOS/Electron" | /usr/bin/grep -q arm64; then
  printf '%s\n' '需要本包验证过的 Electron 45.6.1 arm64 运行时。' >&2
  exit 2
fi
/usr/bin/ditto "$src/app" "$bundle/Contents/Resources/app"
/bin/cp "$src/Info.plist" "$bundle/Contents/Info.plist"
/bin/cp "$src/Recorder.icns" "$bundle/Contents/Resources/Recorder.icns"
/usr/bin/plutil -lint "$bundle/Contents/Info.plist"
/usr/bin/codesign --force --deep --sign - "$bundle"
/usr/bin/codesign --verify --deep --strict "$bundle"
mv "$bundle" "$output"
printf '已复建 %s\n' "$output"

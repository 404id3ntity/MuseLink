#!/bin/bash
# Verify macOS Universal app compatibility with macOS 10.13 (x86_64) and 11.0 (arm64).
# Deployment targets alone do not catch newer framework symbols linked directly.
set -euo pipefail

script_dir="$(cd "$(dirname "$0")" && pwd)"
app="${1:-$script_dir/../src-tauri/target/universal-apple-darwin/release/bundle/macos/MuseLink.app}"
bin="$app/Contents/MacOS/muse-connector"
plist="$app/Contents/Info.plist"

if [[ ! -f "$bin" ]]; then
  echo "Missing binary: $bin" >&2
  exit 1
fi

archs=" $(lipo -archs "$bin") "
if [[ "$archs" != *" x86_64 "* || "$archs" != *" arm64 "* ]]; then
  echo "Expected Universal binary (x86_64 + arm64), got:$archs" >&2
  exit 1
fi

check_minimum() {
  local arch="$1" expected="$2" version
  version=$(otool -arch "$arch" -l "$bin" | awk '
    $1 == "cmd" { mac = ($2 == "LC_VERSION_MIN_MACOSX" || $2 == "LC_BUILD_VERSION") }
    mac && ($1 == "version" || $1 == "minos") { print $2; mac = 0; exit }
  ')
  echo "$arch minimum $version"
  if [[ "$version" != "$expected" && "$version" != "${expected}.0" ]]; then
    echo "Unexpected $arch minimum version: got '$version', expected '$expected' (or '${expected}.0')" >&2
    exit 1
  fi
}

check_minimum x86_64 10.13
check_minimum arm64 11.0

plist_min=$(plutil -extract LSMinimumSystemVersion raw "$plist")
echo "Info.plist LSMinimumSystemVersion=$plist_min"
if [[ "$plist_min" != "10.13" && "$plist_min" != "10.13.0" ]]; then
  echo "Unexpected Info.plist LSMinimumSystemVersion: '$plist_min'" >&2
  exit 1
fi

# security-framework 3.7+ directly imports this macOS 10.14 symbol, crashing Intel 10.13 at launch.
# security-framework 3.6 dynamically resolves it and falls back to SecTrustEvaluate on 10.13.
imports=$(nm -arch x86_64 -um "$bin")
if grep -E 'external _SecTrustEvaluateWithError([[:space:]]|$)' <<< "$imports" | grep -vq 'weak'; then
  echo "Unexpected non-weak direct import of _SecTrustEvaluateWithError on Intel x86_64" >&2
  exit 1
fi

echo "macOS Universal compatibility check passed (x86_64 >= 10.13, arm64 >= 11.0)"

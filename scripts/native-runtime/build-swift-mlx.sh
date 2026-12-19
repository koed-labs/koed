#!/bin/bash
set -euo pipefail

work="${1:?Supply an absolute build directory}"
package="$(cd "$(dirname "$0")/../../apps/embedding-service/native/mlx" && pwd -P)"
if [[ "$work" != /* ]]; then
  echo 'Build directory must be absolute' >&2
  exit 1
fi

swift --version | grep -F 'Apple Swift version 6.4 (swiftlang-6.4.0.34.1 clang-2100.3.34.1)' >/dev/null
test "$(xcrun --sdk macosx --show-sdk-version)" = 27.0

# The native SwiftPM builder skips Metal compilation. Use precompiled MLX
# 0.33.0 kernels, including on Macs with only the Command Line Tools.
mkdir -p "$work"
work="$(cd "$work" && pwd -P)"
kernels="${MLX_METALLIB:-$work/mlx.metallib}"
if [[ ! -f "$kernels" && -z "${MLX_METALLIB:-}" ]]; then
  # Read the precompiled shader library from the MLX distribution as a ZIP.
  archive="$work/mlx-metal-0.33.0.whl"
  url=https://files.pythonhosted.org/packages/ca/61/cf1053951a27d0026b634f4ad46b860ff082404c44836e24a6af7ea80d0e/mlx_metal-0.33.0-py3-none-macosx_26_0_arm64.whl
  curl -fsSL --retry 3 "$url" -o "$archive"
  echo "a9d7fdb8586e99280ab25e3d9b978a00951f8147e8f23e2cec54c85bbd299fb7  $archive" | shasum -a 256 -c -
  unzip -p "$archive" mlx/lib/mlx.metallib > "$kernels.tmp"
  mv "$kernels.tmp" "$kernels"
fi
expected=da8b40573bcb7d8520861208958edce7d5a7b69cbcb10691c5ceaaa5d7d43e2c
if [[ "$(shasum -a 256 "$kernels" | cut -d ' ' -f1)" != "$expected" ]]; then
  echo 'Expected the pinned mlx-metal 0.33.0 mlx.metallib' >&2
  exit 1
fi

options=(--build-system native --disable-automatic-resolution
  --package-path "$package" --scratch-path "$work/build" -c release -j 4)
# MLX includes __FILE__ in native diagnostics. Keep those diagnostics useful
# without exposing the builder's home directory or changing each archive pin.
for mapping in "$work/build=/koed/build" "$package=/koed/swift-mlx"; do
  options+=(-Xcc "-ffile-prefix-map=$mapping" -Xcxx "-ffile-prefix-map=$mapping"
    -Xswiftc -file-prefix-map -Xswiftc "$mapping")
done
provenance="$(dirname "$0")/swift-mlx-provenance.mjs"
inputs="$(node "$provenance")"
swift build "${options[@]}"
bin="$(swift build "${options[@]}" --show-bin-path)"
mkdir -p "$work/swift"
install -m 755 "$bin/koed-mlx-server" "$work/swift/"
install -m 644 "$kernels" "$work/swift/mlx.metallib"

# Keep the deployed executable independent of the build host. The signed
# release stage replaces the local ad-hoc identity before inventory freeze.
binary="$work/swift/koed-mlx-server"
# SwiftPM retains linker debug maps to local object files even in release
# builds. Keep debug data in the build tree, outside the runtime inventory.
xcrun strip -S "$binary"
if LC_ALL=C grep -aFq -e "$work/" -e "$package/" "$binary"; then
  echo 'Swift MLX executable contains a private build path' >&2
  exit 1
fi
while IFS= read -r path; do
  case "$path" in
    /usr/lib/swift|@loader_path) ;;
    */Developer/*|*/Toolchains/*) install_name_tool -delete_rpath "$path" "$binary" ;;
    *) echo "Unexpected runtime search path: $path" >&2; exit 1 ;;
  esac
done < <(otool -l "$binary" | awk '/cmd LC_RPATH/{getline;getline;sub(/^ *path /,"");sub(/ \(offset .*$/,"");print}')
if otool -L "$binary" | tail -n +2 | awk '{print $1}' | grep -Ev '^(/usr/lib/|/System/Library/|@rpath/libswiftCompatibilitySpan.dylib$)'; then
  echo "Unapproved Swift MLX loader dependency" >&2
  exit 1
fi
test "$(otool -l "$binary" | awk '/minos/{print $2}')" = 26.0
test "$(lipo -archs "$binary")" = arm64
codesign --force --sign - "$binary"
codesign --verify --strict "$binary"
"$binary" --version
node "$provenance" "$inputs" "$binary" > "$work/swift-build.json.tmp"
mv "$work/swift-build.json.tmp" "$work/swift-build.json"

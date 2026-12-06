#!/bin/sh
# 把 Swift 源码编译成原生 App，输出到 build/bin/。
#
#   script/build-app.sh                      只生成，只含本机架构
#   script/build-app.sh --universal          生成同时支持 Apple 芯片和 Intel 的版本（发布用）
#   script/build-app.sh --zip                再打一个发布用的 zip 包（可与上面叠加）
#   script/build-app.sh --install            生成后再复制一份到 /Applications（可与上面叠加）
set -eu

root="$(cd "$(dirname "$0")/.." && pwd)"
name="ZCode 轨迹查看器"
bin="$root/build/bin"
app="$bin/$name.app"
universal=0
make_zip=0
install=0
for arg in "$@"; do
  case "$arg" in
    --universal) universal=1 ;;
    --zip) make_zip=1 ;;
    --install) install=1 ;;
    *) echo "错误：不认识的参数：${arg}（可用 --universal、--zip、--install）" >&2; exit 1 ;;
  esac
done

mkdir -p "$bin"
rm -rf "$app" "$bin/AppIcon.iconset" "$bin/AppIcon.icns"

if ! command -v swiftc >/dev/null 2>&1; then
  echo "错误：没有找到 swiftc，无法编译。请先运行 xcode-select --install 安装命令行工具。" >&2
  exit 1
fi
# 与 Info.plist 的 LSMinimumSystemVersion 一致
min_macos="13.0"

# 编译一个源文件。--universal 时 Apple 芯片和 Intel 各编一份，再用 lipo 合并成一个通用二进制
compile_swift() {
  if [ "$universal" -eq 1 ]; then
    for arch in arm64 x86_64; do
      echo "  ${arch}…"
      swiftc -O -swift-version 5 -target "$arch-apple-macos$min_macos" "$1" -o "$2.$arch"
    done
    lipo -create -output "$2" "$2.arm64" "$2.x86_64"
    rm -f "$2.arm64" "$2.x86_64"
  else
    swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos$min_macos" "$1" -o "$2"
  fi
}

echo "编译主程序…"
compile_swift "$root/script/app/main.swift" "$bin/ztrace-viewer"
echo "编译图标生成器…"
# 图标只在构建时生成一次，这个工具只需要在本机能跑
swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos$min_macos" "$root/script/make-icon.swift" -o "$bin/make-icon"

echo "生成图标…"
"$bin/make-icon" "$bin"
iconutil -c icns "$bin/AppIcon.iconset" -o "$bin/AppIcon.icns"

mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/script"
cp "$root/script/app/Info.plist" "$app/Contents/Info.plist"
cp "$bin/ztrace-viewer" "$app/Contents/MacOS/ztrace-viewer"
chmod +x "$app/Contents/MacOS/ztrace-viewer"
cp "$bin/AppIcon.icns" "$app/Contents/Resources/AppIcon.icns"
# 目录布局与项目一致（index.html 在上、script/serve.py 在下）：serve.py 按自己所在位置找页面
cp "$root/index.html" "$app/Contents/Resources/index.html"
cp "$root/script/serve.py" "$app/Contents/Resources/script/serve.py"

if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$app"
else
  echo "（没有 codesign，跳过签名）"
fi

echo "已生成：$app"

if [ "$make_zip" -eq 1 ]; then
  version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")"
  if [ "$universal" -eq 1 ]; then arch_tag=universal; else arch_tag="$(uname -m)"; fi
  zip="$bin/ZCodeTraceViewer-macOS-$version-$arch_tag.zip"
  rm -f "$zip"
  # 用 ditto 而不是 zip：保留 App 的目录结构和扩展属性
  ditto -c -k --sequesterRsrc --keepParent "$app" "$zip"
  echo "已打包：$zip"
fi

if [ "$install" -eq 1 ]; then
  if pgrep -x ztrace-viewer >/dev/null 2>&1; then
    echo "错误：ztrace-viewer 正在运行，请先退出再安装。" >&2
    exit 1
  fi
  destination="/Applications/$name.app"
  rm -rf "$destination"
  ditto "$app" "$destination"
  echo "已安装：$destination"
fi

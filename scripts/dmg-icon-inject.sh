#!/usr/bin/env bash
# scripts/dmg-icon-inject.sh
# 把自定义 Finder 图标注入到 macOS dmg 文件里，并排好窗口图标位置：
# SnapGit.app 在左、Applications 在右、安装说明.txt 在下方。
#
# 工作原理（macOS 上的官方 SetFile + Rez + Finder 套路）：
#   1. dmg 转 UDRW（read-write） → hdiutil convert
#   2. 挂载 → hdiutil attach -readwrite
#   3. 在挂载点根目录创建 Icon\r 文件（HFS+ resource fork 标记），
#      并用 Rez 把 icon.icns 作为 icns 资源注入到 Icon\r
#   4. SetFile -a C 挂载点（告诉 Finder/dmg："这个卷有自定义图标"）
#   5. Finder 打开挂载卷，设为图标视图并摆好三个图标的位置，
#      位置由 Finder 写进卷根的 .DS_Store
#   6. SetFile -a V 隐藏 Icon\r（用户不应在 Finder 里看到这个文件）
#   7. 卸载 → hdiutil detach
#   8. dmg 转回 UDZO（read-only compressed） → hdiutil convert
#      卸载 dmg 时 macOS 会自动把挂载点的 custom icon 同步到
#      dmg 文件本身的 Finder metadata，所以最终 dmg 在 Finder 里
#      （不挂载）会显示 SnapGit 图标，而不是默认的黄色卷宗图标。
#
# 注意：dmg 文件名（SnapGit_<ver>_<arch>.dmg）会被原位替换，
#       体积几乎不变（UDZO 压缩后）。
#
# 依赖：macOS + Xcode Command Line Tools
#       - hdiutil （系统自带）
#       - Rez      （xcrun --find Rez）
#       - SetFile  （xcrun --find SetFile）
#       - osascript（系统自带，用 Finder 写 .DS_Store 图标坐标）
#
# 用法：
#   ./scripts/dmg-icon-inject.sh <icon.icns> <dmg> [<dmg>...]
#
# 退出码：
#   0  成功
#   64 用法错误（参数缺失）
#   66 图标文件不存在
#   69 缺少 Xcode CLT
#   70 挂载失败
#   71 注入失败
#   72 转回 UDZO 失败
#   73 Finder 图标排列失败
set -euo pipefail

# 卸载所有挂载了指定 dmg 的设备，避免 convert 时源文件被锁 →
# "Resource temporarily unavailable" (EAGAIN)。上一轮失败/被杀会留下残留挂载。
detach_if_mounted() {
  local dmg="$1"
  [[ -z "$dmg" ]] && return 0
  hdiutil info 2>/dev/null | awk -v img="$dmg" '
    $0 == img          { cur = $0; next }      # 记录当前镜像路径
    /^\/dev\// && cur == img { print $1 }       # 该镜像下的设备节点
  ' | while read -r dev; do
    echo "    [cleanup] 卸载残留挂载: $dev" >&2
    hdiutil detach "$dev" >/dev/null 2>&1 || true
  done
}

# hdiutil convert 偶发 "Resource temporarily unavailable"，重试可解。
retry() {
  local n=1 max=3 delay=2 rc
  until "$@"; do
    rc=$?
    if (( n >= max )); then
      return "$rc"
    fi
    echo "    (第 ${n} 次失败，重试...)" >&2
    sleep "$delay"
    n=$((n + 1))
  done
  return 0
}

if [[ $# -lt 2 ]]; then
  echo "用法: $0 <icon.icns> <dmg> [<dmg>...]" >&2
  exit 64
fi

ICON_SRC="$1"; shift

if [[ ! -f "$ICON_SRC" ]]; then
  echo "图标文件不存在: $ICON_SRC" >&2
  exit 66
fi

# 找 Xcode CLT 工具
REZ=$(xcrun --find Rez 2>/dev/null || command -v Rez || true)
SETFILE=$(xcrun --find SetFile 2>/dev/null || command -v SetFile || true)

if [[ -z "$REZ" || -z "$SETFILE" ]]; then
  echo "需要 Xcode Command Line Tools (Rez + SetFile)" >&2
  echo "安装: xcode-select --install" >&2
  exit 69
fi

echo "[dmg-icon] Rez    = $REZ"
echo "[dmg-icon] SetFile= $SETFILE"
echo "[dmg-icon] icon   = $ICON_SRC"

# Icon\r 文件名（\r 是 CR=0x0d，HFS+ resource fork 标记）
# 写入到这个特殊文件名的 resource fork 数据，会被 macOS 当成卷宗/dmg 的图标资源
ICON_NAME="Icon$(printf '\r')"

cleanup() {
  if [[ -n "${MOUNT_DIR:-}" && -d "$MOUNT_DIR" ]]; then
    hdiutil detach "$MOUNT_DIR" >/dev/null 2>&1 || true
  fi
  if [[ -n "${TMPDIR_ICON:-}" && -d "${TMPDIR_ICON}" ]]; then
    rm -rf "${TMPDIR_ICON}"
  fi
}
trap cleanup EXIT

for DMG in "$@"; do
  echo
  echo "[dmg-icon] 处理: $DMG"

  if [[ ! -f "$DMG" ]]; then
    echo "  ! 文件不存在，跳过" >&2
    continue
  fi

  TMPDIR_ICON=$(mktemp -d -t dmgicon.XXXXXX)
  RW_DMG="$TMPDIR_ICON/rw.dmg"
  FINAL_DMG="$TMPDIR_ICON/final.dmg"
  MOUNT_DIR=""

  # 1. 转 UDRW
  echo "  [1/8] dmg → UDRW ..."
  detach_if_mounted "$DMG"            # 先清残留挂载，规避 EAGAIN
  if ! retry bash -c 'rm -f "$0"; hdiutil convert "$1" -format UDRW -o "$0" >/dev/null' "$RW_DMG" "$DMG"; then
    echo "  ! UDRW 转换失败" >&2
    exit 71
  fi

  # 2. 挂载（显式指定挂载点，兼容 HFS+ 与 APFS，避免解析 hdiutil attach 输出）
  echo "  [2/8] 挂载 read-write ..."
  # 注意：较新 macOS 上 hdiutil create 默认产出 APFS dmg，attach 后挂载点那行
  # 第二列是 UUID（形如 41504653-...）而非 "Apple_APFS"，原解析逻辑会漏配。
  # 用 -mountpoint 固定挂载目录，彻底绕开格式相关的输出解析。
  # 不用 -nobrowse：Finder 需要识别这个卷才能写入 .DS_Store 图标坐标。
  MOUNT_DIR="$TMPDIR_ICON/mount"
  mkdir -p "$MOUNT_DIR"
  hdiutil detach "$MOUNT_DIR" >/dev/null 2>&1 || true   # 卸掉上轮残留
  ATTACH_OUT=$(hdiutil attach -readwrite -noverify -noautoopen \
                -mountpoint "$MOUNT_DIR" "$RW_DMG" 2>&1) || {
    echo "  ! 挂载失败：$ATTACH_OUT" >&2
    exit 70
  }

  if [[ ! -d "$MOUNT_DIR" ]]; then
    echo "  ! 挂载点未就绪: $MOUNT_DIR" >&2
    echo "$ATTACH_OUT" >&2
    exit 70
  fi
  echo "         挂载点: $MOUNT_DIR"

  # 3. 写入 Icon\r（注入 icns resource fork 数据）
  echo "  [3/8] 写入 Icon\r ..."
  ICON_DEST="$MOUNT_DIR/$ICON_NAME"
  REZ_SRC="$TMPDIR_ICON/icon.r"

  # Rez 是资源编译器，只吃 .r 源文件（文本），不能直接吃 .icns 二进制。
  # 这里先把 .icns 二进制 hex 化成一份 .r 源，再编译进 Icon\r 的 resource fork。
  # 优先用 python3（macos runner 预装），否则用 BSD od 兜底。
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$ICON_SRC" "$REZ_SRC" <<'PY'
import sys
src, out = sys.argv[1], sys.argv[2]
data = open(src, 'rb').read()
hexstr = data.hex()  # 连续 hex 字符串
with open(out, 'w') as f:
    f.write("data 'icns' (128) {\n")
    # 每 16 字节（32 个 hex 字符）一行，行内每字节空一格，便于 Rez 解析
    for i in range(0, len(hexstr), 32):
        chunk = hexstr[i:i + 32]
        spaced = ' '.join(chunk[j:j + 2] for j in range(0, len(chunk), 2))
        f.write('  $"' + spaced + '"\n')
    f.write("};\n")
PY
  else
    {
      echo "data 'icns' (128) {"
      od -An -v -tx1 "$ICON_SRC" | tr -s ' ' | sed 's/^ //' | awk '{ printf "  $\"%s\"\n", $0 }'
      echo "};"
    } > "$REZ_SRC"
  fi

  # 确保 Icon\r 文件存在（Rez -o 会写它的 resource fork）
  : > "$ICON_DEST"
  if ! "$REZ" "$REZ_SRC" -o "$ICON_DEST"; then
    echo "  ! Rez 注入失败" >&2
    exit 71
  fi

  # 4. SetFile -a C 挂载点（标记卷宗/dmg 拥有 custom icon）
  echo "  [4/8] SetFile -a C ..."
  "$SETFILE" -a C "$MOUNT_DIR"

  # 5. Finder 摆图标：SnapGit.app 左、Applications 右、安装说明下方。
  #    Finder 会把坐标写进卷根的 .DS_Store，detach 后随 dmg 一起保存。
  echo "  [5/8] Finder 排列图标 ..."
  if ! osascript <<APPLESCRIPT
tell application "Finder"
  activate
  tell folder (POSIX file "$MOUNT_DIR" as alias)
    open
    set current view of container window to icon view
    set toolbar visible of container window to false
    set statusbar visible of container window to false
    set bounds of container window to {100, 100, 700, 460}
    set viewOptions to icon view options of container window
    set arrangement of viewOptions to not arranged
    set icon size of viewOptions to 96
    set position of item "SnapGit.app" of container window to {150, 150}
    set position of item "Applications" of container window to {420, 150}
    set position of item "安装说明.txt" of container window to {285, 295}
    update without registering applications
    delay 2
    close container window
  end tell
end tell
APPLESCRIPT
  then
    echo "  ! Finder 图标排列失败" >&2
    exit 73
  fi
  sleep 1   # 等 Finder 把 .DS_Store 真正落盘

  # 6. SetFile -a V 隐藏 Icon\r（用户不应看到这个文件）
  echo "  [6/8] SetFile -a V (隐藏 Icon\r) ..."
  "$SETFILE" -a V "$ICON_DEST"

  # 7. 卸载 → 转回 UDZO
  echo "  [7/8] 卸载 + 转 UDZO ..."
  hdiutil detach "$MOUNT_DIR" >/dev/null
  MOUNT_DIR=""  # 已卸载，避免 trap 重做

  if ! retry bash -c 'rm -f "$0"; hdiutil convert "$1" -format UDZO -imagekey zlib-level=9 -o "$0" >/dev/null' "$FINAL_DMG" "$RW_DMG"; then
    echo "  ! UDZO 转换失败" >&2
    exit 72
  fi

  # 8. 替换原 dmg
  mv "$FINAL_DMG" "$DMG"

  rm -rf "$TMPDIR_ICON"
  TMPDIR_ICON=""

  echo "  ✓ 完成: $DMG"
done

echo
echo "[dmg-icon] 全部完成 ✓"
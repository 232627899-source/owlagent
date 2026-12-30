#!/bin/sh
# OwlAgent Linux 桌面版卸载。只删程序和菜单项，对话、配置和文件（data）、证书（cert）都留着。
# 云服务器请运行：sudo app/deploy/linux/uninstall-server.sh
set -eu

HERE=$(CDPATH='' cd -P -- "$(dirname -- "$0")" && pwd)
say() { printf '%s\n' "$*"; }
[ -f "$HERE/owlagent-version.json" ] && [ -d "$HERE/app/scripts" ] || { say "$HERE 不是 OwlAgent 的安装文件夹，没有做任何改动。" >&2; exit 2; }
unit=/etc/systemd/system/owlagent.service
if [ -e "$HERE/owlagent-server-install" ] || { [ -f "$unit" ] && grep -qF "ExecStart=$HERE/owlagent.sh " "$unit"; }; then
  say "这里装的是系统服务。请运行：sudo \"$HERE/app/deploy/linux/uninstall-server.sh\"" >&2
  exit 2
fi

if [ "${1:-}" != --yes ]; then
  printf '将停止 OwlAgent 并删除 %s 里的程序，数据会保留。输入 y 后回车继续：' "$HERE"
  read -r answer || answer=''
  [ "$answer" = y ] || [ "$answer" = Y ] || { say "没有卸载。"; exit 0; }
fi

if [ -x "$HERE/owlagent.sh" ]; then
  "$HERE/owlagent.sh" autostart off >/dev/null 2>&1 || say "没能关闭开机自动启动，卸载后可以在系统设置里移除。"
  "$HERE/owlagent.sh" stop || { say "OwlAgent 没有停下来，没有删除任何文件。" >&2; exit 1; }
fi

data_home=${XDG_DATA_HOME:-$HOME/.local/share}
entry=$data_home/applications/owlagent.desktop
# 菜单项指向别的安装位置时不动它。
. "$HERE/app/deploy/linux/install-files.sh"
exec_path="\"$(quote "$HERE/owlagent.sh")\""
if [ -f "$entry" ] && [ ! -L "$entry" ] && [ "$(sed -n '/^Exec=/{p;q;}' "$entry")" = "Exec=$exec_path start" ]; then
  rm -f "$entry"
  icon=$data_home/icons/hicolor/scalable/apps/owlagent.svg
  if [ -f "$icon" ] && [ ! -L "$icon" ] && cmp -s "$HERE/app/deploy/linux/owlagent.svg" "$icon"; then rm -f "$icon"; fi
fi
rm -rf "$HERE/app" "$HERE/runtime" "$HERE/_upgrade-prev" "$HERE/.owlagent-upgrade"
rm -f "$HERE/owlagent.sh" "$HERE/install.sh" "$HERE/starting.html" "$HERE/使用说明.txt" "$HERE/owlagent-version.json" "$HERE/owlagent-manifest.txt" "$HERE/last-exit.js"
say "已卸载。你的数据还在：$HERE/data"
say "确定不再需要时，可以自己删掉这个文件夹。"
rm -f "$HERE/uninstall.sh"

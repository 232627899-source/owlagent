#!/bin/sh
# OwlAgent Linux 安装脚本。检查系统能不能运行，再把 OwlAgent 加进应用程序菜单。桌面版不需要管理员权限。
#   ./install.sh                     就地安装：程序留在当前文件夹
#   ./install.sh --dir <文件夹>      复制到指定文件夹再安装
#   ./install.sh --check             只检查系统，不做任何改动
#   sudo ./install.sh --server ...   装成云服务器上的系统服务，说明见 app/deploy/linux/云服务器部署说明.txt
set -eu

HERE=$(CDPATH='' cd -P -- "$(dirname -- "$0")" && pwd)
say() { printf '%s\n' "$*"; }
die() { printf '%s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,6s/^# \{0,1\}//p' "$0"; exit "$1"; }

target=''
mode=desktop
while [ $# -gt 0 ]; do
  case "$1" in
    --dir)
      [ "$mode" = desktop ] && [ -z "$target" ] && [ $# -ge 2 ] || usage 2
      case "$2" in ''|-*) usage 2 ;; esac
      target=$2; shift 2 ;;
    --check) [ "$mode" = desktop ] && [ -z "$target" ] && [ $# -eq 1 ] || usage 2; mode=check; shift ;;
    --server) [ "$mode" = desktop ] && [ -z "$target" ] || usage 2; mode=server; shift; break ;;
    -h|--help) usage 0 ;;
    *) printf '认不出的参数：%s\n' "$1" >&2; usage 2 ;;
  esac
done

field() { sed -n "s/^ *\"$1\": *\"\([^\"]*\)\".*/\1/p" "$HERE/owlagent-version.json" | head -n 1; }

# 1. 文件是否解压完整
for f in owlagent-version.json owlagent-manifest.txt app/scripts/package-manifest.mjs runtime/node/bin/node runtime/python/bin/python3; do
  [ -e "$HERE/$f" ] || { say "安装包不完整，缺 ${f}。请重新下载，并用 tar -xzf 完整解压。" >&2; exit 3; }
done

# 2. 芯片
want=$(field arch)
case "$(uname -m)" in
  x86_64|amd64) have=x64 ;;
  aarch64|arm64) have=arm64 ;;
  *) have=$(uname -m) ;;
esac
[ "$(uname -s)" = Linux ] || die "这个安装包是给 Linux 用的，当前系统是 $(uname -s)。"
[ "$want" = "$have" ] || die "这个安装包是给 $want 芯片用的，这台机器是 ${have}。请下载文件名带 linux-$have 的安装包。"

# 3. 系统基础库。musl 系统（例如 Alpine）没有 glibc，运行不了。
need=$(field minGlibc)
libc=$(getconf GNU_LIBC_VERSION 2>/dev/null | sed -n 's/^glibc \([0-9][0-9.]*\).*/\1/p') || libc=''
if [ -z "$libc" ]; then
  if ls /lib/ld-musl-* >/dev/null 2>&1; then
    die "这个系统用的是 musl 基础库（例如 Alpine），OwlAgent 需要 glibc $need 以上。请换用 Debian、Ubuntu、Fedora、RHEL 等系统。"
  fi
  die "认不出这个系统的 glibc 版本。OwlAgent 需要 glibc $need 以上。"
fi
older=$(printf '%s\n%s\n' "$need" "$libc" | sort -t. -k1,1n -k2,2n | head -n 1)
[ "$older" = "$need" ] || die "这个系统的 glibc 是 ${libc}，OwlAgent 需要 $need 以上。请升级系统（Debian 10、Ubuntu 20.04、RHEL 8 或更新的版本都可以）。"

# 4. 随包程序真跑一下。能查出缺系统库、分区禁止运行程序、解压时丢了权限这几类问题。
for f in runtime/node/bin/node runtime/python/bin/python3; do
  if ! reason=$("$HERE/$f" --version 2>&1); then
    say "随包的程序在这台机器上运行不起来：$f" >&2
    say "$reason" >&2
    case "$reason" in
      *libstdc++*) say "缺 C++ 运行库。Debian / Ubuntu 请运行 sudo apt install libstdc++6，Fedora / RHEL 请运行 sudo dnf install libstdc++。" >&2 ;;
      *libatomic*) say "缺 libatomic。Debian / Ubuntu 请运行 sudo apt install libatomic1，Fedora / RHEL 请运行 sudo dnf install libatomic。" >&2 ;;
      *ermission*) say "多半是这个分区禁止运行程序（noexec），或解压时丢了执行权限。请换一个文件夹，用 tar -xzf 重新解压。" >&2 ;;
    esac
    exit 1
  fi
done

# 5. 逐个核对文件，下载截断或解压没完在这里就能发现
"$HERE/runtime/node/bin/node" "$HERE/app/scripts/package-manifest.mjs" "$HERE" --installed \
  || { say "请重新下载安装包，解压到一个新文件夹再运行。" >&2; exit 3; }
say "系统检查通过：${have}，glibc ${libc}。"
[ "$mode" != check ] || exit 0

if [ "$mode" = server ]; then
  exec sh "$HERE/app/deploy/linux/install-server.sh" "$@"
fi
if [ "$(id -u)" = 0 ]; then
  say "桌面版请用平时登录的账号安装，不要加 sudo，否则数据会归管理员所有。" >&2
  say "要装成云服务器上的系统服务，请运行：sudo ./install.sh --server --help" >&2
  exit 2
fi

# 6. 放到哪里
. "$HERE/app/deploy/linux/install-files.sh"
prepare_target "$HERE" "${target:-$HERE}" desktop
copy_programs
finish_copy
[ -w "$root" ] || die "对 $root 没有写权限。请用 --dir 换一个文件夹，例如 --dir \"\$HOME/OwlAgent\"。"
case "$root/" in
  /tmp/*|/var/tmp/*) say "提醒：$root 在临时目录里，系统重启后可能被清空。建议用 --dir \"\$HOME/OwlAgent\" 安装到别处。" ;;
esac

# 7. 应用程序菜单。路径里的特殊字符按桌面文件的规矩转义。
data_home=${XDG_DATA_HOME:-$HOME/.local/share}
exec_path="\"$(quote "$root/owlagent.sh")\""
entry=$data_home/applications/owlagent.desktop
icon=$data_home/icons/hicolor/scalable/apps/owlagent.svg
menu_available() {
  # 已有的链接、目录和其他程序的文件都留在原处。
  for file in "$entry" "$icon"; do
    if present "$file" && { [ -L "$file" ] || [ ! -f "$file" ]; }; then return 1; fi
  done
  if [ -f "$entry" ]; then
    grep -qxF 'Name=OwlAgent' "$entry" && grep -q '^Exec=".*/owlagent.sh" start$' "$entry" || return 1
  fi
  [ ! -f "$icon" ] || cmp -s "$root/app/deploy/linux/owlagent.svg" "$icon"
}
if ! menu_available; then
  say "应用程序菜单中有同名文件或链接，已保留。仍可用下面的命令启动。"
elif mkdir -p "$data_home/applications" "$data_home/icons/hicolor/scalable/apps" 2>/dev/null; then
  cp "$root/app/deploy/linux/owlagent.svg" "$icon"
  cat > "$entry" <<DESKTOP
[Desktop Entry]
Type=Application
Name=OwlAgent
Comment=自己电脑上的 AI 助手
Exec=$exec_path start
Icon=owlagent
Terminal=false
Categories=Office;Utility;
Actions=restart;stop;

[Desktop Action restart]
Name=重新启动
Exec=$exec_path restart

[Desktop Action stop]
Name=停止
Exec=$exec_path stop
DESKTOP
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q "$data_home/applications" 2>/dev/null || :
  say "已加进应用程序菜单。"
else
  say "没能写入应用程序菜单（$data_home 不可写），不影响使用。"
fi

say ''
say "装好了。启动：\"$root/owlagent.sh\" start"
say "开机自动启动：\"$root/owlagent.sh\" autostart on"
say "数据放在 $root/data，更新和卸载都不会动它。"

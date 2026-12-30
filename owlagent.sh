#!/bin/sh
# OwlAgent 启动入口（macOS / Linux）。只负责找到 Node，其余都在 scripts/posix-launcher.mjs 里。
#   ./owlagent.sh            启动并打开网页
#   ./owlagent.sh stop       停止
#   ./owlagent.sh --help     全部命令
set -u

# 经由快捷方式（符号链接）启动时，先找到真正的安装位置。
case $0 in /*) self=$0 ;; *) self=./$0 ;; esac
while [ -L "$self" ]; do
  link=$(readlink "$self") || exit 3
  case $link in /*) self=$link ;; *) self=${self%/*}/$link ;; esac
done
here=$(CDPATH='' cd -P "${self%/*}/." && pwd -P) || exit 3

# 上次升级没换完就断了电：两边的文件都还在，先恢复完整再往下走，绝不让新旧混着的程序跑起来。
# 账本停在 swapped＝全换好了，照常启动；只有启动要用的文件是空的（内容没来得及写到盘上）才换回旧版。
work=$here/.owlagent-upgrade
unfinished=''
for phase in swapping undo settle moving; do [ ! -e "$work/journal-$phase.json" ] || unfinished=1; done
best=$here
if [ -e "$work/journal-swapped.json" ]; then
  [ -s "$here/app/scripts/posix-launcher.mjs" ] && [ -s "$here/runtime/node/bin/node" ] && [ -x "$here/runtime/node/bin/node" ] || unfinished=1
  best=$here/_upgrade-prev # 这时旧版那一份一定是完整的，用它来恢复
fi
if [ -n "$unfinished" ]; then
  with='' fix=''
  for part in "$work/failed" "$work/new" "$here/_upgrade-prev" "$here" "$best"; do
    [ ! -s "$part/runtime/node/bin/node" ] || [ ! -x "$part/runtime/node/bin/node" ] || with=$part/runtime/node/bin/node
    [ ! -s "$part/app/scripts/posix-upgrade.mjs" ] || fix=$part/app/scripts/posix-upgrade.mjs
  done
  echo "上次升级没有完成，正在恢复程序……" >&2
  "${with:-node}" "${fix:-missing}" --recover --root "$here" >&2 || { echo "没能恢复。请用安装时的账号重新运行；系统服务请运行 sudo owlagentctl start，它会先恢复。" >&2; exit 3; }
fi

root=$here
[ -f "$here/app/scripts/posix-launcher.mjs" ] && root=$here/app
launcher=$root/scripts/posix-launcher.mjs
if [ ! -s "$launcher" ]; then
  echo "程序文件不完整：找不到 ${launcher}。请重新解压安装包。" >&2
  exit 3
fi

if [ "$(uname -s)" = Linux ] && ls /lib/ld-musl-* >/dev/null 2>&1 && [ ! -e /lib64/ld-linux-x86-64.so.2 ] && [ ! -e /lib/ld-linux-aarch64.so.1 ]; then
  echo "这个系统使用 musl（例如 Alpine），OwlAgent 目前只支持使用 glibc 2.28 或更高版本的 Linux。" >&2
  exit 1
fi

# 随包 Node → 指定的 Node → PATH → 常见安装位置。
node=
for candidate in "$here/runtime/node/bin/node" "${OWLAGENT_NODE:-}" "$(command -v node 2>/dev/null)" \
  /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
  # 空文件带着执行权限也不算：sh 会一声不响地当它运行成功。
  if [ -n "$candidate" ] && [ -s "$candidate" ] && [ -x "$candidate" ]; then node=$candidate; break; fi
done
if [ -z "$node" ]; then
  echo "没有找到 Node.js。请安装 Node.js 22.19 或更高版本，或改用自带运行环境的安装包。" >&2
  exit 3
fi
exec "$node" "$launcher" "$@"

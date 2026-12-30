#!/bin/sh
# 移除 OwlAgent 系统服务和程序。数据（data）、证书（cert）和专用账号都保留，重新安装后可以接着用。
set -eu
ROOT=$(CDPATH='' cd -P -- "$(dirname -- "$0")/../../.." && pwd)
say() { printf '%s\n' "$*"; }
[ "$(id -u)" = 0 ] || { say "请在前面加 sudo。" >&2; exit 1; }
. "$ROOT/app/deploy/linux/install-files.sh"
unit=/etc/systemd/system/owlagent.service
proxy=/etc/systemd/system/owlagent-https.service
ctl=/usr/local/bin/owlagentctl
env_dir=/etc/owlagent
if ! present "$unit" && { [ ! -f "$ROOT/owlagent-server-install" ] || [ -L "$ROOT/owlagent-server-install" ]; }; then
  say "没有找到这个目录的系统服务安装记录，未进行卸载。" >&2
  exit 2
fi
if ! absent_or_owned "$unit" "ExecStart=$ROOT/owlagent.sh run" ||
   ! absent_or_owned "$proxy" "ExecStart=$ROOT/runtime/node/bin/node $ROOT/app/scripts/owlagent-https-proxy.js" ||
   ! absent_or_owned "$ctl" "ROOT='$ROOT'" ||
   [ -L "$env_dir" ] || ! absent_or_owned "$env_dir/server.env" "OWLAGENT_APP_DATA=$ROOT/data/app"; then
  say "系统服务、命令或配置与 $ROOT 不匹配，未进行卸载。" >&2
  exit 2
fi
if [ "${1:-}" != --yes ]; then
  printf '将停止服务并删除 %s 里的程序，数据和证书会保留。输入 y 后回车继续：' "$ROOT"
  read -r answer || answer=''
  [ "$answer" = y ] || [ "$answer" = Y ] || { say "没有卸载。"; exit 0; }
fi
if [ -f "$unit" ]; then
  systemctl stop owlagent.service || { say "服务没有停下来，没有删除任何文件。" >&2; exit 1; }
  systemctl disable --quiet owlagent-https.service 2>/dev/null || :
  systemctl disable --quiet owlagent.service 2>/dev/null || :
fi
[ "$(readlink /usr/bin/owlagentctl 2>/dev/null)" != /usr/local/bin/owlagentctl ] || rm -f /usr/bin/owlagentctl
rm -f "$unit" "$proxy" "$ctl"
# 安装时登记过 SELinux 标签的，把登记也删掉。删不掉不影响卸载。
label=$(sed -n 's/^SELINUX_FCONTEXT=//p' "$ROOT/owlagent-server-install" 2>/dev/null || :)
[ -z "$label" ] || semanage fcontext -d "$label" >/dev/null 2>&1 || :
systemctl daemon-reload
rm -f "$env_dir/server.env"
rmdir "$env_dir" 2>/dev/null || :
rm -rf "$ROOT/_upgrade-prev" "$ROOT/.owlagent-upgrade" "$ROOT/runtime"
rm -f "$ROOT/owlagent-server-install" "$ROOT/owlagent.sh" "$ROOT/install.sh" "$ROOT/uninstall.sh" "$ROOT/starting.html" "$ROOT/使用说明.txt" "$ROOT/owlagent-version.json" "$ROOT/owlagent-manifest.txt"
say "已移除服务和程序。数据还在 $ROOT/data，证书还在 $ROOT/cert。"
rm -rf "$ROOT/app"

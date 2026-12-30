#!/bin/sh
# 把 OwlAgent 装成云服务器上的系统服务（systemd）。请从安装包根目录运行：sudo ./install.sh --server <访问方式> [选项]
# 访问方式（必选一个）：
#   --https           用自带的 HTTPS 入口，证书放在安装目录的 cert 里
#   --behind-proxy    前面已有 nginx 或 Caddy，OwlAgent 只听本机
#   --http            明文 HTTP，只适合可信内网
# 选项：
#   --dir <目录>      安装位置，缺省 /opt/owlagent
#   --user <账号>     运行服务的专用账号，缺省 owlagent，没有会自动建
#   --port <端口>     后台服务端口，缺省 8787
#   --https-port <端口>  --http-port <端口>   HTTPS 入口和跳转端口，缺省 443 和 80；--http-port 0 关闭跳转
#   --no-start        只安装，先不启动
set -eu
umask 022 # 加固过的服务器常把缺省权限收得很紧，照那样建出来的目录，服务账号进不去

SRC=$(CDPATH='' cd -P -- "$(dirname -- "$0")/../../.." && pwd)
UNITS=/etc/systemd/system
ENV_DIR=/etc/owlagent
CTL=/usr/local/bin/owlagentctl
LINK=/usr/bin/owlagentctl
say() { printf '%s\n' "$*"; }
die() { printf '%s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,14s/^# \{0,1\}//p' "$0"; exit "$1"; }
# 红帽系的 sudo 不在 /usr/local/bin 里找命令，所以在 /usr/bin 里再放一个入口。没有这个入口时，提示一律写全路径。
# 不看当前的 PATH：直接用 root 登录来安装时查得到，别的账号加 sudo 照样找不到。
ctl_name() { if [ "$(readlink "$LINK" 2>/dev/null)" = "$CTL" ]; then printf owlagentctl; else printf '%s' "$CTL"; fi; }
number() {
  case "$2" in ''|*[!0-9]*) die "$1 要填数字端口。" ;; esac
  # systemd 写入设置前统一成十进制，避免 0443 与 443 被当成两个端口。
  value=$(printf '%s\n' "$2" | sed 's/^0*//; s/^$/0/')
  [ "${#value}" -le 5 ] && [ "$value" -le 65535 ] || die "$1 超过 65535。"
  printf '%s\n' "$value"
}

mode='' ; root=/opt/owlagent ; user=owlagent ; port=8787 ; https_port=443 ; http_port=80 ; start=1
seen=""
while [ $# -gt 0 ]; do
  case " $seen " in *" $1 "*) say "参数 $1 只能指定一次。" >&2; usage 2 ;; esac
  seen="$seen $1"
  case "$1" in
    --https|--behind-proxy|--http) [ -z "$mode" ] || die "访问方式只能选一个。"; mode=${1#--}; shift; continue ;;
    --no-start) start=0; shift; continue ;;
    -h|--help) usage 0 ;;
    --dir|--user|--port|--https-port|--http-port)
      [ $# -ge 2 ] || usage 2
      case "$2" in ''|-*) usage 2 ;; esac ;;
    *) printf '认不出的参数：%s\n' "$1" >&2; usage 2 ;;
  esac
  case "$1" in
    --dir) root=$2 ;; --user) user=$2 ;; --port) port=$2 ;; --https-port) https_port=$2 ;; --http-port) http_port=$2 ;;
  esac
  shift 2
done
[ -n "$mode" ] || { say "请选一种访问方式：--https、--behind-proxy 或 --http。" >&2; usage 2; }
port=$(number --port "$port")
https_port=$(number --https-port "$https_port")
http_port=$(number --http-port "$http_port")
[ "$port" -ge 1024 ] || die "--port 请用 1024 以上的端口。对外的 443 由 HTTPS 入口负责。"
[ "$https_port" != 0 ] || die "--https-port 不能是 0。"
if [ "$mode" = https ] && { [ "$https_port" = "$port" ] || [ "$http_port" = "$port" ] || [ "$http_port" = "$https_port" ]; }; then die "几个端口不能相同。"; fi
case "$root" in /*) ;; *) die "--dir 要写完整路径。" ;; esac
case "$root" in *[!A-Za-z0-9/._-]*) die "云服务器的安装路径请只用英文、数字、点、横线和下划线，systemd 对其他字符有特殊解释。" ;; esac
case "$user" in ''|-*|*[!a-z0-9_-]*) die "账号名只能用小写字母、数字、横线和下划线。" ;; esac

[ "$(id -u)" = 0 ] || die "安装系统服务需要管理员权限，请在前面加 sudo。"
[ -d /run/systemd/system ] || die "这台机器没有在用 systemd。可以改用自己的服务管理程序运行：$SRC/owlagent.sh run"
[ -x "$SRC/owlagent.sh" ] || die "安装包不完整，缺 owlagent.sh。"
[ ! -e "$UNITS/owlagent.service" ] || die "系统里已经有 owlagent 服务。要更新版本请运行：sudo $(ctl_name) upgrade <新安装包>；要换访问方式，请先运行安装目录里的 app/deploy/linux/uninstall-server.sh（数据会保留），再重新安装。"

. "$SRC/app/deploy/linux/install-files.sh"
for file in "$UNITS/owlagent.service" "$UNITS/owlagent-https.service"; do
  if present "$file"; then die "服务配置 $file 已经存在，请先核对原服务，未进行安装。"; fi
done
prepare_target "$SRC" "$root" server
absent_or_owned "$CTL" "ROOT='$root'" || die "原有命令 $CTL 不属于这个安装位置，已保留。"
[ ! -L "$ENV_DIR" ] && absent_or_owned "$ENV_DIR/server.env" "OWLAGENT_APP_DATA=$root/data/app" \
  || die "原有服务器配置 $ENV_DIR/server.env 不属于这个安装位置，已保留。"
# 开着 SELinux 时，systemd 只肯运行标成系统程序的文件。/opt 和 /usr 下面缺省就是；装到别处要登记，否则服务一次都起不来。
# 这里只看登记工具在不在。真正登记放在程序复制好之后：目录里有别的文件时会先停下，不能把别人的目录也登记进去。
label=''
case "$root/" in
  /opt/*|/usr/*) ;;
  *)
    case "$(getenforce 2>/dev/null || cat /sys/fs/selinux/enforce 2>/dev/null || :)" in
      Enforcing|1)
        command -v semanage >/dev/null 2>&1 || die "这台机器开着 SELinux，服务装在 $root 会被它拦住，起不来。请装到 /opt 下面，例如 --dir /opt/owlagent。一定要装在这里的话，请先安装 policycoreutils-python-utils（例如 sudo dnf install policycoreutils-python-utils），再重新运行同一条命令。"
        label="$(printf '%s' "$root" | sed 's/[.]/\\&/g')(/.*)?" ;;
    esac ;;
esac

# 专用账号：不能登录，主目录放在数据目录里。
if ! id "$user" >/dev/null 2>&1; then
  shell=/usr/sbin/nologin; [ -x "$shell" ] || shell=/sbin/nologin; [ -x "$shell" ] || shell=/bin/false
  useradd --system --user-group --no-create-home --home-dir "$root/data/home" --shell "$shell" "$user" || die "没能创建账号 ${user}。"
  say "已创建专用账号 ${user}。"
fi
[ "$(id -u "$user")" != 0 ] || die "不能用管理员账号运行服务，请换一个专用账号。"
group=$(id -gn "$user")

# 程序归管理员所有，服务账号只能读；数据归服务账号。
copy_programs
# 日常操作的命令。/usr/bin 里已经有别人的同名文件就不动它。
# 先在同一目录生成完整文件。写到一半失败，下次安装仍能认出原有的设置。
tmp_ctl=$(mktemp "$CTL.XXXXXXXX")
trap 'rm -f -- "$tmp_ctl"' EXIT
trap 'exit 1' HUP INT TERM
sed -e "s|@@ROOT@@|$root|g" -e "s|@@USER@@|$user|g" "$root/app/deploy/linux/owlagentctl" > "$tmp_ctl"
chmod 755 "$tmp_ctl"
mv -f -- "$tmp_ctl" "$CTL"
trap - EXIT HUP INT TERM
[ -e "$LINK" ] || [ -L "$LINK" ] || ln -s "$CTL" "$LINK" 2>/dev/null || :
ctl=$(ctl_name)
# 启动器和后端见到这个标记，就只认 systemd 启动、而且开着公开模式的后台，不会在旁边另起一个不设防的。
say "这里装的是系统服务。启动、停止、升级请用 sudo ${ctl}，不要直接运行 owlagent.sh。" > "$mark"
[ -z "$label" ] || say "SELINUX_FCONTEXT=$label" >> "$mark" # 卸载时照这一行删掉登记
# 解压时的缺省权限可能收得很紧，统一成服务账号能读、不能写。
for f in $names owlagent-server-install; do
  chown -R root:root "$root/$f"
  chmod -R u=rwX,go=rX "$root/$f"
done
chown root:root "$root"; chmod 755 "$root"
mkdir -p "$root/data/app" "$root/data/agent" "$root/data/home"
chown -R "$user:$group" "$root/data"; chmod 700 "$root/data"
chown -R "root:$group" "$root/cert"; chmod 750 "$root/cert"; find "$root/cert" -type f -exec chmod 640 {} +
if [ -n "$label" ]; then
  why=$(semanage fcontext -a -t usr_t "$label" 2>&1) || semanage fcontext -m -t usr_t "$label" >/dev/null 2>&1 \
    || die "这台机器开着 SELinux，没能登记安装位置 ${root}：${why}。请处理后重新运行同一条命令，或者装到 /opt 下面。"
  restorecon -R "$root" || die "这台机器开着 SELinux，没能给 $root 换上能运行的标签，服务会起不来。请处理上面的报错，再重新运行同一条命令；也可以装到 /opt 下面。"
else
  command -v restorecon >/dev/null 2>&1 && restorecon -R "$root" 2>/dev/null || :
fi

# 设置。以后改端口只改这一个文件，再运行 sudo owlagentctl restart（没有这个命令时写全路径）。
mkdir -p "$ENV_DIR"
tmp_env=$(mktemp "$ENV_DIR/.server.env.XXXXXXXX")
trap 'rm -f -- "$tmp_env"' EXIT
trap 'exit 1' HUP INT TERM
{
  say "# OwlAgent 服务器设置。改完运行：sudo $ctl restart"
  say "OWLAGENT_PUBLIC_MODE=1"
  say "OWLAGENT_PORT=$port"
  say "OWLAGENT_APP_DATA=$root/data/app"
  say "OWLAGENT_AGENT_DATA=$root/data/agent"
  # 云主机缺省多是 UTC：不设的话，每天凌晨的自动备份、「今天」「下周」这类判断都会差 8 小时。
  say "TZ=${OWLAGENT_TZ:-Asia/Shanghai}"
  case "$mode" in
    https)
      say "OWLAGENT_HOST=127.0.0.1"; say "OWLAGENT_PROXY_PROTOCOL=1"; say "OWLAGENT_SECURE_COOKIES=1"
      say "OWLAGENT_HTTPS_PORT=$https_port"; say "OWLAGENT_HTTP_PORT=$http_port" ;;
    behind-proxy)
      say "OWLAGENT_HOST=127.0.0.1"; say "OWLAGENT_SECURE_COOKIES=1"
      say "# 前面的 nginx / Caddy 必须用真实来源覆写 X-Forwarded-For，范例见 $root/app/deploy/linux"
      say "OWLAGENT_TRUST_PROXY=1" ;;
    http) say "OWLAGENT_HOST=0.0.0.0" ;;
  esac
} > "$tmp_env"
chmod 640 "$tmp_env"; chown "root:$group" "$tmp_env"
mv -f -- "$tmp_env" "$ENV_DIR/server.env"
trap - EXIT HUP INT TERM

# 装在 /home 或 /root 下面时，服务要能看见自己的文件。
protect='ProtectHome=yes'
case "$root/" in /home/*|/root/*|/run/user/*) protect='ProtectHome=no' ;; esac
# 同一目录先生成完整配置，确认模式、内容和权限无误后才登记服务。
# 写满磁盘时不能留下半份配置，否则下次会被当成已安装。
tmp_main=''
tmp_https=''
cleanup_units() {
  [ -z "$tmp_main" ] || rm -f -- "$tmp_main"
  [ -z "$tmp_https" ] || rm -f -- "$tmp_https"
}
trap cleanup_units EXIT
trap 'exit 1' HUP INT TERM
render_unit() {
  sed -e "s|@@ROOT@@|$root|g" -e "s|@@USER@@|$user|g" -e "s|@@PROTECT_HOME@@|$protect|g" \
    "$root/app/deploy/linux/$1" > "$2" || return 1
  [ -s "$2" ] && chmod 644 "$2"
}
tmp_main=$(mktemp "$UNITS/.owlagent.service.XXXXXXXX")
render_unit owlagent.service "$tmp_main" || die "后台服务配置没有写完。请检查磁盘空间后重新安装。"
if [ "$mode" = https ]; then
  tmp_https=$(mktemp "$UNITS/.owlagent-https.service.XXXXXXXX")
  render_unit owlagent-https.service "$tmp_https" || die "HTTPS 服务配置没有写完。请检查磁盘空间后重新安装。"
  ln -- "$tmp_https" "$UNITS/owlagent-https.service" || die "没有登记 HTTPS 服务，请检查服务目录。"
fi
if ! ln -- "$tmp_main" "$UNITS/owlagent.service"; then
  if [ -n "$tmp_https" ] && [ "$tmp_https" -ef "$UNITS/owlagent-https.service" ]; then
    rm -f -- "$UNITS/owlagent-https.service"
  fi
  die "没有登记后台服务，请检查服务目录。"
fi
cleanup_units
trap - EXIT HUP INT TERM
finish_copy
retry_service() {
  die "程序已复制，系统服务没有启用。请检查 systemd 提示，处理后运行 sudo $root/app/deploy/linux/uninstall-server.sh 保留数据并移除服务，再重新安装。"
}
systemctl daemon-reload || retry_service
systemctl enable --quiet owlagent.service || retry_service
if [ "$mode" = https ]; then systemctl enable --quiet owlagent-https.service || retry_service; fi

say ''
case "$mode" in
  https)
    say "访问地址：https://<你的域名>$([ "$https_port" = 443 ] || printf ':%s' "$https_port")"
    say "请在云厂商安全组和系统防火墙放行 $https_port$([ "$http_port" = 0 ] || printf ' 和 %s' "$http_port")，不要放行 ${port}。" ;;
  behind-proxy) say "后台服务只听 127.0.0.1:${port}。nginx 和 Caddy 的范例在 $root/app/deploy/linux。" ;;
  http) say "访问地址：http://<服务器内网地址>:$port 。这是明文连接，只在可信内网使用，并只向需要的来源放行 ${port}。" ;;
esac
say "数据：$root/data    设置：$ENV_DIR/server.env"
say "日常操作：sudo $ctl start | stop | restart | status | logs | upgrade <新安装包>"

if [ "$mode" = https ] && ! { [ -s "$root/cert/fullchain.pem" ] && [ -s "$root/cert/privkey.pem" ]; }; then
  say ''
  say "还没有证书，暂不启动。请放好这两个文件再启动："
  say "  sudo install -o root -g $group -m 640 <证书文件> $root/cert/fullchain.pem"
  say "  sudo install -o root -g $group -m 640 <私钥文件> $root/cert/privkey.pem"
  say "  sudo $ctl start"
  exit 0
fi
[ "$start" = 1 ] || { say "已安装，没有启动。启动：sudo $ctl start"; exit 0; }
"$CTL" start
pw=$root/data/app/initial-admin-password.txt
[ ! -f "$pw" ] || say "管理员账号 admin 的初始密码在 ${pw}（用 sudo 查看），首次登录后请立即修改。"

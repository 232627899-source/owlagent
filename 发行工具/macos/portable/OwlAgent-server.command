#!/bin/bash
# Finder entry for the portable Mac build and OwlAgent.app. macOS Bash 3.2 or later.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
unset CDPATH
# A help request should also work before the app is installed.
for option; do
    case "$option" in
        -h|--help)
            /bin/cat <<'USAGE'
OwlAgent  ·  Mac 云服务器版
  /bin/bash "OwlAgent-server.command" [--check] [--app "$HOME/Applications/OwlAgent-QA22"]

  --check     只核对程序、目录、账号记录、端口及进程，不创建数据目录，不启动服务。
  --app 路径  选择便携版根目录或 OwlAgent.app。 Choose an extracted folder or OwlAgent.app.
  -h, --help  显示本页，无需安装应用。

正常使用需要 macOS 14 或更新版本。用普通账号双击入口，直接回车取消。
输入 y 在前台启动，仅监听 http://127.0.0.1:18787 并要求登录。按 Ctrl+C 停止。
首次请在本机登录并修改初始密码。数据保存在 ~/.owlagent-server 。
仅在改密并配置可信的同机 HTTPS 反向代理后，才可输入 https。
升级前请停止服务、退出桌面程序并备份数据，再安装对应芯片的新版本。原程序请保留至验证完成。
USAGE
            exit 0 ;;
    esac
done
fail() { printf '\n%s\n' "$*" >&2; exit 1; }
cancel() { printf '\n已取消，没有执行操作。\n'; exit 0; }
absolute_dir() {
    local dir=$1
    case "$dir" in '~/'*) dir="$HOME/${dir:2}" ;; esac
    [[ -n "$dir" && -d "$dir" ]] && (cd -P -- "$dir" && pwd -P)
}
[[ "$(/usr/bin/uname -s)" == Darwin ]] || fail '这个入口只能在 Mac 上使用。'
[[ "$EUID" != 0 ]] || fail '请用普通用户双击运行，不需要 sudo。'
[[ -n "${HOME:-}" && "$HOME" == /* && -d "$HOME" ]] || fail '未找到当前用户的个人文件夹。'
mac_version=$(/usr/bin/sw_vers -productVersion)
[[ "${mac_version%%.*}" =~ ^[0-9]+$ && "${mac_version%%.*}" -ge 14 ]] || fail '需要 macOS 14 或更新版本。'

app=''
check=no
scope=server
while (( $# )); do
    case "$1" in
        --check) check=yes ;;
        --app)
            shift
            (( $# )) && [[ -n "$1" && "$1" != --* && -z "$app" ]] || fail '请输入 --app 和解压目录路径。'
            app=$1 ;;
        *) fail '无法识别选项。请加 --help 查看用法。' ;;
    esac
    shift
done

if [[ -z "$app" ]]; then
    here=$(cd -P -- "$(/usr/bin/dirname "$0")" && pwd -P)
    if [[ -f "$here/owlagent-version.json" && -f "$here/app/scripts/posix-launcher.mjs" ]]; then
        app=$here
    elif [[ -d "$HOME/Applications/OwlAgent-QA22" && ! -L "$HOME/Applications/OwlAgent-QA22" ]]; then
        app=$HOME/Applications/OwlAgent-QA22
    fi
fi
if [[ -z "$app" ]]; then
    personal="$HOME/Applications/OwlAgent.app"
    system=/Applications/OwlAgent.app
    if [[ -d "$personal" && -d "$system" && ! "$personal" -ef "$system" ]]; then
        [[ "$check" != yes ]] || fail '发现两份 OwlAgent。请用 --app 指定要检查的 OwlAgent.app 路径。'
        printf '发现两份 OwlAgent。输入 1 使用个人应用程序，输入 2 使用系统应用程序，直接回车取消。\n'
        IFS= read -r choice || cancel
        case "$choice" in 1) app=$personal ;; 2) app=$system ;; *) cancel ;; esac
    elif [[ -d "$personal" ]]; then app=$personal
    else app=$system
    fi
fi
app=$(absolute_dir "$app") || fail '请先安装 Mac 主包，或用 --app 指定解压目录。 Choose a Mac package using --app.'
case "$app" in
    /Volumes/OwlAgent*/*|*/AppTranslocation/*) fail '请先把程序安装到本地。 Copy the package to a local folder first.' ;;
    *.app)
        identifier=$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$app/Contents/Info.plist" 2>/dev/null) || fail '无法读取应用信息。'
        [[ "$identifier" == com.owlagent.desktop ]] || fail '选择的应用不是 OwlAgent。'
        resources="$app/Contents/Resources" ;;
    *)
        resources=$app
        [[ -f "$resources/owlagent-version.json" && -f "$resources/owlagent-manifest.txt" ]] || fail '请选择已解压的 Mac 主包。 Choose an extracted Mac package.'
        [[ -O "$resources" && ! -L "$resources/runtime" && ! -L "$resources/app" ]] || fail '请使用当前用户拥有的独立程序目录。 Use a local folder that you own.' ;;
esac
node="$resources/runtime/node/bin/node"
launcher="$resources/app/scripts/posix-launcher.mjs"
[[ -x "$node" && -s "$launcher" && -s "$resources/app/apps/backend/dist/index.js" ]] || fail '主程序不完整。请重新安装对应芯片的 OwlAgent。'
cd -- "$HOME"
user=$(/usr/bin/id -un)
base_env=(/usr/bin/env -i "HOME=$HOME" "USER=$user" "LOGNAME=$user" "PATH=$PATH" "LANG=en_US.UTF-8" "TMPDIR=${TMPDIR:-/tmp}")
arch=$("${base_env[@]}" "$node" -p 'process.platform+"-"+process.arch') || fail '无法运行主程序自带的 Node。请检查处理器架构和应用权限。'
hardware=$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null || true)
case "$hardware/$arch" in
    1/darwin-arm64|0/darwin-x64|/darwin-x64) ;;
    *) fail '应用与芯片不匹配。Apple 芯片请装 arm64 版，Intel 芯片请装 x64 版。' ;;
esac
if [[ "$resources" == "$app" ]]; then
    "${base_env[@]}" "$node" "$resources/app/scripts/package-manifest.mjs" "$resources" --installed
fi
printf '\nOwlAgent  ·  %s\n程序目录  %s\n' "$arch" "$app"
server_root="$HOME/.owlagent-server"
check_server_data() {
    local dir other
    for dir in "$server_root" "$server_root/app" "$server_root/agent" "$server_root/components" "$server_root/home" "$server_root/tmp"; do
        [[ ! -L "$dir" ]] || fail '服务器数据目录存在符号链接。请检查后再运行。'
        [[ ! -e "$dir" || ( -d "$dir" && -O "$dir" && -w "$dir" && -x "$dir" ) ]] || fail '服务器数据目录须由当前用户拥有且可访问和写入。'
        # A desktop link can point at a different server subdirectory.
        if [[ -d "$dir" ]]; then
            for other in "$HOME/.owlagent" "$HOME/.owlagent/app" "$HOME/.owlagent/agent" "$HOME/.owlagent/components"; do
                [[ ! "$dir" -ef "$other" ]] || fail '检测到服务器与桌面数据目录重合，已停止。请核对目录。'
            done
        fi
    done
    for dir in users.json initial-admin-password.txt supervisor.lock backend-guard.json backend.stop; do
        [[ ! -L "$server_root/app/$dir" ]] || fail '服务器状态文件存在符号链接，已停止。'
        [[ ! -e "$server_root/app/$dir" || ( -f "$server_root/app/$dir" && -r "$server_root/app/$dir" ) ]] || fail '服务器状态记录须为可读的普通文件，已停止。'
    done
    if [[ -d "$server_root" ]]; then
        "${base_env[@]}" "$node" -e '
const fs=require("node:fs"), path=require("node:path"), root=process.argv[1];
if ((fs.statSync(root).mode & 0o077)!==0) {
    console.error("服务器数据目录对其他用户开放。请检查 ~/.owlagent-server 的权限，限制为当前用户。");
    process.exit(1);
}
for (const name of ["users.json","initial-admin-password.txt","supervisor.lock","backend-guard.json","backend.stop"]) {
    const info=fs.lstatSync(path.join(root,"app",name),{throwIfNoEntry:false});
    if (info && (!info.isFile() || info.nlink!==1)) {
        console.error(name+" 存在硬链接或类型异常。请核对服务器与桌面目录中的文件，保留独立的状态记录。");
        process.exit(1);
    }
}
' "$server_root" || fail '无法核实服务器状态目录，已停止。'
    fi
}
server_environment() {
    base_env=(/usr/bin/env -i "HOME=$server_root/home" "USER=$user" "LOGNAME=$user" "PATH=$PATH" "LANG=en_US.UTF-8" "TMPDIR=$server_root/tmp")
    base_env+=("OWLAGENT_APP_DATA=$server_root/app" "OWLAGENT_AGENT_DATA=$server_root/agent" "OWLAGENT_COMPONENTS_DIR=$server_root/components")
}
prepare_server_data() {
    check_server_data
    local dir
    for dir in "$server_root" "$server_root/home" "$server_root/tmp"; do
        if [[ ! -d "$dir" ]]; then /bin/mkdir "$dir" || fail '无法准备服务器目录，请检查权限和剩余空间。'; fi
    done
    cd -- "$server_root"
}

[[ -s "$resources/app/scripts/supervisor.mjs" && -x "$resources/runtime/python/bin/python3" ]] || fail '应用缺少后端运行文件。请重新安装。'
# The bundled launcher removes backend.stop before entering its supervisor.
# Refuse a duplicate launch or an uncertain state while the stop marker is intact.
check_idle() {
    if /usr/sbin/lsof -nP -iTCP:18787 -sTCP:LISTEN -t >/dev/null 2>&1; then
        fail '端口 18787 已被占用。请核实已有服务，未启动第二个实例。'
    elif [[ $? -ne 1 ]]; then
        fail '无法检查端口 18787，请确认系统 lsof 工具可用。'
    fi
    if [[ -d "$server_root/app" ]]; then
        "${base_env[@]}" "$node" -e '
const fs=require("node:fs"), path=require("node:path");
for (const name of ["supervisor.lock","backend-guard.json"]) {
    const item=path.join(process.env.OWLAGENT_APP_DATA,name);
    let record;
    try { record=JSON.parse(fs.readFileSync(item,"utf8")); }
    catch(e) { if (e.code==="ENOENT") continue; process.exit(2); }
    const pid=record?.pid;
    if (!Number.isSafeInteger(pid) || pid<2 || pid>0x7fffffff) process.exit(2);
    try { process.kill(pid,0); }
    catch(error) { if (error.code==="ESRCH") continue; }
    process.exit(1);
}
' || fail '发现存活的服务进程或无法核实的状态记录。请先确认旧服务已停止。'
    fi
}
check_accounts() {
    local file="$server_root/app/users.json" first="$server_root/app/initial-admin-password.txt"
    if [[ ! -e "$file" ]]; then
        [[ "$existing_accounts" == no && "$had_initial" == no && ! -e "$first" ]] || fail '缺少 users.json。请核对备份，避免重新生成管理员记录。'
        [[ "$1" == local ]] || fail '请先在本机完成首次登录并修改管理员初始密码。'
        return 0
    fi
    # A first boot has no file. An existing but invalid file must never be
    # treated as a first boot. The launcher removes backend.stop before the
    # bundled backend reads users.json and can recreate the built-in account.
    "${base_env[@]}" "$node" -e '
const fs=require("node:fs");
try {
    const {users}=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
    const present=s=>typeof s==="string" && s.trim().length>0;
    // Older accounts use a missing value, null or zero for no expiry.
    // Do not let JSON strings, booleans or arrays coerce to a timestamp.
    const validDate=v=>v==null || (Number.isSafeInteger(v) && Math.abs(v)<=8640000000000000);
    if (!Array.isArray(users) || users.some(u=>!present(u?.username) || !["user","admin"].includes(u.role) || !validDate(u.expiresAt)) ||
        new Set(users.map(u=>u.username)).size!==users.length ||
        !users.some(u=>u.username==="admin" && u.role==="admin")) process.exit(1);
    const now=Date.now();
    const usable=users.some(u=>u.role==="admin" && !u.disabled &&
        (u.expiresAt==null || u.expiresAt===0 || u.expiresAt>=now) && present(u.passwordHash) && present(u.passwordSalt));
    if (!usable) process.exit(1);
} catch { process.exit(1); }
' "$file" || fail 'users.json 账号或管理员记录不完整、重复或不可用。请备份服务器目录，核对账号及到期时间，或从可靠备份恢复。不要删除账号文件。'
    [[ "$1" == local || ( "$had_initial" == no && ! -e "$first" && ! -L "$first" ) ]] || fail '请先在本机完成首次登录并修改管理员初始密码。不要手动移除密码文件。'
}

check_server_data
server_environment
base_env+=("OWLAGENT_HOST=127.0.0.1" "OWLAGENT_PORT=18787" "OWLAGENT_PUBLIC_MODE=1")
existing_accounts=no
had_initial=no
if [[ -f "$server_root/app/users.json" ]]; then existing_accounts=yes; fi
if [[ -f "$server_root/app/initial-admin-password.txt" ]]; then had_initial=yes; fi
printf '\nMac 云服务器版  ·  前台运行\n'
printf '仅监听本机  http://127.0.0.1:18787  ·  强制登录\n'
printf '服务器数据  %s\n' "$server_root"
printf '不注册系统服务。运行期间请保持窗口打开，按 Ctrl+C 停止。\n'
printf '外部访问须另配同机 HTTPS 反向代理。请先在本机确认登录并修改初始密码。\n'
if [[ "$check" == yes ]]; then
    check_idle
    check_accounts local
    printf '目录、运行文件、账号记录、端口和服务状态检查通过。未创建目录，未启动服务。\n'
    exit 0
fi
printf '\n输入 y 并回车在本机运行。首次使用请选此项。\n'
printf '仅在已修改初始密码且本机已配置可信 HTTPS 反向代理后，才可输入 https。\n'
printf '直接回车取消。 '
IFS= read -r answer || cancel
case "$answer" in
    y|Y|yes|YES|是|https|HTTPS) ;;
    *) cancel ;;
esac
check_server_data
check_idle
if [[ "$answer" == https || "$answer" == HTTPS ]]; then
    check_accounts proxy
    base_env+=("OWLAGENT_SECURE_COOKIES=1" "OWLAGENT_TRUST_PROXY=1")
    printf '已启用代理模式。前置代理必须覆盖传入的 X-Forwarded-For 并使用 HTTPS。\n'
else
    check_accounts local
fi
prepare_server_data
if [[ ! -s "$server_root/app/users.json" || -e "$server_root/app/initial-admin-password.txt" ]]; then
    printf '\n首次管理员账号为 admin。密码由程序生成并写入\n%s/app/initial-admin-password.txt\n' "$server_root"
else
    printf '\n请使用已配置的账号登录。\n'
fi
printf '服务就绪后再登录。若端口冲突或启动失败，请勿输入凭据。\n\n'
exec "${base_env[@]}" "$node" "$launcher" run

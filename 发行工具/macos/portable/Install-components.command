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
OwlAgent  ·  Mac 一键安装可选依赖
  /bin/bash "Install-components.command" [--desktop | --server] [--check]
        [--app "$HOME/Applications/OwlAgent-QA24"] [--from "$HOME/Downloads/OwlAgent资源"] [--check-assets]

  --desktop   使用本机目录 ~/.owlagent/components 。
  --server    使用独立服务器目录 ~/.owlagent-server/components 。
  --check     只检查清单和目标目录，默认检查本机版。不下载，不验证资源完整性。
  --check-assets 与 --from 同用。只核对待安装项的本地资源和语音依赖包摘要，缺件返回失败。
  --app 路径  选择便携版根目录或 OwlAgent.app。 Choose an extracted folder or OwlAgent.app.
  --from 路径 优先读取本地资源，缺件或校验失败仍可能联网。语音所需 .whl 请备齐。
  -h, --help  显示本页，无需安装应用。

正常使用需要 macOS 14 或更新版本。用普通账号双击入口选择安装位置。
查看清单后输入 y 同意联网下载安装，直接回车取消。入口会保留识别到的手工文件。
上次安装中断时会单独询问是否恢复。恢复后重新检查，安装前会再次确认。
支持音视频、文档转换、浏览器、本地语音。离线对话自动安装仅适用于 Apple 芯片。
USAGE
            exit 0 ;;
    esac
done
fail() { printf '\n%s\n' "$*" >&2; exit 1; }
recovered=no
cancel() {
    if [[ "$recovered" == yes ]]; then
        printf '\n已完成恢复，已取消新安装。没有下载或安装新组件。\n'
    else
        printf '\n已取消，没有执行操作。\n'
    fi
    exit 0
}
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
check_assets=no
scope=auto
from=''
while (( $# )); do
    case "$1" in
        --check) check=yes ;;
        --check-assets) check=yes; check_assets=yes ;;
        --server|--desktop)
            [[ "$scope" == auto || "$scope" == "${1#--}" ]] || fail '不能同时指定 --server 和 --desktop。'
            scope=${1#--} ;;
        --from)
            shift
            (( $# )) && [[ -z "$from" && "$1" != --* ]] || fail '请在 --from 后指定一个本地资源文件夹。'
            from=$(absolute_dir "$1") || fail '未找到可读取的本地资源文件夹。'
            [[ -r "$from" ]] || fail '无法读取本地资源文件夹。' ;;
        --app)
            shift
            (( $# )) && [[ -n "$1" && "$1" != --* && -z "$app" ]] || fail '请输入 --app 和解压目录路径。'
            app=$1 ;;
        *) fail '无法识别选项。请加 --help 查看用法。' ;;
    esac
    shift
done
[[ "$check_assets" != yes || -n "$from" ]] || fail '--check-assets 需要用 --from 指定本地资源文件夹。'

if [[ -z "$app" ]]; then
    here=$(cd -P -- "$(/usr/bin/dirname "$0")" && pwd -P)
    if [[ -f "$here/owlagent-version.json" && -f "$here/app/scripts/posix-launcher.mjs" ]]; then
        app=$here
    elif [[ -d "$HOME/Applications/OwlAgent-QA24" && ! -L "$HOME/Applications/OwlAgent-QA24" ]]; then
        app=$HOME/Applications/OwlAgent-QA24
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

scripts="$resources/app/scripts"
for name in install-optional.mjs optional-sources.json; do
    [[ -s "$scripts/$name" ]] || fail '没有找到程序自带的组件安装器。请核对安装包。'
done
if [[ "$scope" == auto ]]; then
    if [[ "$check" == yes ]]; then
        scope=desktop
    else
        printf '\n选择安装位置。按回车或输入 1 选本机版，输入 2 选独立云服务器版。其他输入取消。\n'
        IFS= read -r choice || cancel
        case "$choice" in 1|'') scope=desktop ;; 2) scope=server ;; *) printf '已取消。\n'; exit 0 ;; esac
    fi
fi
if [[ "$scope" == server ]]; then
    check_server_data
    root=$server_root
    server_environment
    printf '目标  Mac 云服务器版\n'
else
    root="$HOME/.owlagent"
    printf '目标  Mac 本机版\n'
fi
dest="$root/components"
if [[ "$scope" == desktop ]]; then
    base_env+=("OWLAGENT_APP_DATA=$root/app" "OWLAGENT_AGENT_DATA=$root/agent" "OWLAGENT_COMPONENTS_DIR=$dest")
fi
check_target() {
    local item ancestor
    for item in "$root" "$dest" "$dest/.downloads"; do
        [[ ! -L "$item" && ( ! -e "$item" || ( -d "$item" && -O "$item" && -r "$item" && -x "$item" && -w "$item" ) ) ]] || fail '组件目录须由当前用户拥有、可读写，且不能是符号链接。请核对数据位置。'
    done
    for item in installed.json installed.json.new .install.lock .install-journal.json; do
        [[ ! -L "$dest/$item" && ( ! -e "$dest/$item" || ( -f "$dest/$item" && -r "$dest/$item" ) ) ]] || fail "组件记录 $item 须为可读的普通文件。"
    done
    if [[ -d "$dest" ]]; then
        "${base_env[@]}" "$node" -e '
const fs=require("node:fs"), path=require("node:path");
for (const name of ["installed.json","installed.json.new",".install.lock",".install-journal.json"]) {
    const info=fs.lstatSync(path.join(process.argv[1],name),{throwIfNoEntry:false});
    if (info && (!info.isFile() || info.nlink!==1)) {
        console.error(name+" 存在硬链接或类型异常。请先备份并核对，组件记录应独立保存。");
        process.exit(1);
    }
}
' "$dest" || fail '无法核实组件记录，已停止。'
    fi
    if [[ -n "$from" ]]; then
        [[ -d "$from" && -r "$from" && -x "$from" ]] || fail '本地资源目录不可用。'
        # Compare directory identities. APFS can resolve several spellings of
        # one path, including case differences and equivalent Unicode forms.
        ancestor=$from
        while [[ -n "$ancestor" && "$ancestor" != / ]]; do
            [[ ! -d "$dest" || ! "$ancestor" -ef "$dest" ]] || fail '请把本地资源放在组件安装目录外。'
            ancestor="${ancestor%/*}"
        done
    fi
}
# The DMG installer treats unreadable records as missing and swaps whole
# directories. Protect untracked contents and interrupted updates first.
plan_install() {
    local listing
    listing=$("${base_env[@]}" "$node" "$launcher" components --list --json) || return 1
    printf '%s' "$listing" | "${base_env[@]}" "$node" -e '
(function plan() {
const fs=require("node:fs"), path=require("node:path");
const [manifest,arch,mode,expected]=process.argv.slice(1);
const log=(s)=>{if(mode==="show") console.error(s)};
const fail=(s)=>{console.error(s);process.exit(2)};
const target=path.resolve(process.env.OWLAGENT_COMPONENTS_DIR);
const labels={media:"音视频处理",office:"文档转换",browser:"浏览器自动化",voice:"本地语音",chat:"离线对话"};
const record=(v)=>v && typeof v==="object" && !Array.isArray(v);
const read=(file)=>JSON.parse(fs.readFileSync(file,"utf8"));
const stat=(p)=>fs.lstatSync(p,{throwIfNoEntry:false});
const full=(rel)=>path.join(target,rel);
const catalog=read(manifest), spec=catalog.modules, v=read(0);
if (v.platform!==arch || path.resolve(v.target)!==target || !Array.isArray(v.modules) || !v.modules.length) process.exit(2);
const names=stat(target)?fs.readdirSync(target):[];
const snapshot=[];
function capture(file) {
    const s=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
    snapshot.push([file,s?[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].map(String):null]);
}
// Recheck the whole tree at confirmation. Editing an existing file need
// not change its parent directory timestamps. Never traverse symlinks.
function captureTree(file) {
    const first=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
    if (!first) return;
    const digest=require("node:crypto").createHash("sha256"), stack=[file];
    while (stack.length) {
        const p=stack.pop(), s=fs.lstatSync(p,{bigint:true});
        if (s.dev!==first.dev) fail("恢复目录包含其他文件系统，请保留现场并核对。");
        digest.update(JSON.stringify([p,...[s.dev,s.ino,s.mode,s.nlink,s.size,s.mtimeNs,s.ctimeNs].map(String)]));
        if (s.isDirectory()) for (const child of fs.readdirSync(p).sort()) stack.push(path.join(p,child));
    }
    snapshot.push([file,digest.digest("hex")]);
}
let lockPid="", journalPid="";
// Use the same canonical file names as the DMG. A case-insensitive volume
// may enumerate e.g. Installed.JSON while opening installed.json succeeds.
if (stat(full(".install.lock"))) {
    let owner;
    try { owner=read(full(".install.lock")); } catch {}
    const pid=record(owner)?owner.pid:owner;
    if (record(owner) && Object.hasOwn(owner,"recovering"))
        fail("安装锁 .install.lock 来自其他版本的恢复操作。请保留现场，用写入该记录的版本完成恢复。");
    if (!Number.isSafeInteger(pid) || pid<2 || pid>0x7fffffff ||
        (record(owner) && owner.mark!==undefined && typeof owner.mark!=="string"))
        fail("安装锁 .install.lock 无法识别。请先确认其他安装程序已退出，并核对原文件。");
    // Never let the old installer take over an ambiguous, still-live lock.
    let stopped=false;
    try { process.kill(pid,0); }
    catch(e) { stopped=e.code==="ESRCH"; }
    if (!stopped) fail("发现活动或无法核实的安装锁 .install.lock。请等待原安装程序结束后再试。");
    lockPid=String(pid);
    capture(full(".install.lock"));
}
if (stat(full("installed.json.new")))
    fail("存在尚未提交的 installed.json.new。请先备份组件目录并核对该文件，避免覆盖上次安装记录。");
if (stat(full(".downloads"))) {
    for (const file of Object.values(catalog.files)) {
        // The downloader reopens .part files for writing. Do not let a
        // resumed transfer overwrite another copy of a user-owned file.
        const cache=full(".downloads/"+file.sha256.slice(0,12)+"-"+file.name);
        const ready=stat(cache), partial=stat(cache+".part");
        if ((ready && (!ready.isFile() || ready.nlink!==1)) || (partial && (!partial.isFile() || partial.nlink!==1)))
            fail("下载缓存中存在链接或非普通分片文件。请先备份并核对 .downloads 目录。");
    }
}
if (stat(full("installed.json"))) {
    let entries;
    try { entries=read(full("installed.json")); } catch {}
    if (!record(entries) || Object.values(entries).some(r=>!record(r) || typeof r.signature!=="string" || !/^[a-f0-9]{64}$/i.test(r.signature)))
        fail("组件记录 installed.json 无法识别。请先备份并核对，未修改任何组件。");
}
const pendingBackups=new Set();
let recovery="";
if (stat(full(".install-journal.json"))) {
    const bad=()=>fail("安装恢复记录 .install-journal.json 异常。请保留备份并核对组件目录。");
    let journal;
    try { journal=read(full(".install-journal.json")); } catch { bad(); }
    if (!record(journal)) bad();
    const {moves}=journal;
    // The 2026.12.25 DMG cannot distinguish an interrupted swap from
    // a completed installation that only needs its backups removed.
    if (["format","before","after"].some(k=>Object.hasOwn(journal,k)) ||
        (Array.isArray(moves) && moves.some(m=>record(m) &&
            (Object.hasOwn(m,"original") || Object.hasOwn(m,"incoming")))))
        fail("安装恢复记录 .install-journal.json 使用其他版本的格式。请保留现场，用写入该记录的版本完成恢复。");
    if (!Array.isArray(moves) || !moves.length) bad();
    const id=Object.keys(labels).find(key=>spec[key]?.places?.length===moves.length &&
        spec[key].places.every((rel,i)=>moves[i]?.place===full(rel)));
    if (typeof moves[0]?.backup!=="string") bad();
    const pid=/^\.old-([1-9]\d*)-0$/.exec(path.basename(moves[0].backup))?.[1];
    if (!id || !pid || Number(pid)<2 || Number(pid)>0x7fffffff || (lockPid && pid!==lockPid)) bad();
    journalPid=pid;
    capture(full(".install-journal.json"));
    snapshot.push(moves);
    for (const [i,rel] of spec[id].places.entries()) {
        const backup=".old-"+pid+"-"+i;
        const original=stat(full(backup)), current=stat(full(rel)), parent=stat(path.dirname(full(rel)));
        if (moves[i].backup!==full(backup) || moves[i].staged!==full(".staging-"+pid+"/"+rel) ||
            (parent && !parent.isDirectory()) || (current && !current.isDirectory()) ||
            (original && (!original.isDirectory() || !parent))) bad();
        if (original && current && fs.readdirSync(full(rel)).length)
            fail("恢复记录与非空组件目录并存。恢复会替换现有文件，请先备份并核对 "+rel+" 和 "+backup+"。");
        capture(full(backup));
        capture(full(rel));
        captureTree(full(backup));
        captureTree(full(rel));
        pendingBackups.add(backup);
    }
}
if (names.some(n=>/^\.old-/i.test(n) && !pendingBackups.has(n)))
    fail("发现无法关联安装记录的旧备份。请先将备份移到组件目录外，避免原安装器清理。");
// The original installer sweeps every .staging-* entry, even regular files.
const places=Object.values(spec).flatMap(m=>m.places);
let staged=false;
for (const n of names.filter(n=>/^\.staging-/i.test(n))) {
    const bad=()=>fail("发现原安装器可能清理的非标准暂存文件。请先核对并移到组件目录外。");
    const pid=/^\.staging-([1-9]\d*)$/.exec(n)?.[1];
    if (!pid || (pid!==lockPid && pid!==journalPid) || !stat(full(n))?.isDirectory()) bad();
    staged=true;
    capture(full(n));
    captureTree(full(n));
    for (const top of fs.readdirSync(full(n))) {
        const dir=path.join(full(n),top);
        if (!stat(dir)?.isDirectory()) bad();
        capture(dir);
        if (top===".tmp") {
            for (const name of fs.readdirSync(dir)) {
                const item=path.join(dir,name), info=stat(item);
                capture(item);
                if (name==="pip" && info?.isDirectory()) continue;
                if (name==="dmg" && info?.isDirectory() && !fs.readdirSync(item).length) continue;
                if (["one.deb","requirements.txt"].includes(name) && info?.isFile() && info.nlink===1) continue;
                bad();
            }
            continue;
        }
        if (!places.some(place=>place.startsWith(top+"/"))) bad();
        for (const child of fs.readdirSync(dir)) {
            if (!places.includes(top+"/"+child) || !stat(path.join(dir,child))?.isDirectory()) bad();
            capture(path.join(dir,child));
        }
    }
}
if (journalPid || staged) {
    capture(target);
    recovery="recover-"+require("node:crypto").createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}
if (mode==="recover" && expected!==recovery) fail("安装恢复记录已变化，请重新核对。");
if (recovery) {
    if (mode==="recover") {
        const url=require("node:url").pathToFileURL(path.join(path.dirname(manifest),"install-optional.mjs"));
        // Use the bundled lock and journal implementation. No component IDs
        // means recovery only. Never apply the stale selection from before it.
        import(url.href).then(({install})=>install([],{target,log:()=>{}})).then(()=>{
            if (stat(full(".install-journal.json"))) fail("恢复记录仍然存在，请保留现场并核对。");
        }).catch(()=>fail("原安装器无法完成恢复。请保留组件目录和备份，核对后再试。"));
    } else {
        log("发现上次中断的安装。请单独确认按记录恢复，再重新核对待安装的组件。");
        process.stdout.write(recovery);
    }
    return;
}
if (mode==="recover") fail("安装恢复记录已变化，请重新核对。");
function protectedPlace(rel,untracked) {
    const parts=rel.split("/");
    if (parts.some(p=>!p || p==="." || p==="..")) process.exit(2);
    let p=target;
    for (const name of parts) {
        p=path.join(p,name);
        const s=stat(p);
        if (!s) return false;
        if (!s.isDirectory()) return true;
    }
    return untracked && fs.readdirSync(p).length>0;
}
function systemReady(m) {
    if (!m.inUse) return false;
    if (m.id==="office") return true;
    if (m.id!=="media") return false;
    // The list only tells us about ffmpeg. Media also requires its companion.
    try {
        const probe=path.join(path.dirname(m.inUse),"ffprobe");
        fs.accessSync(probe,fs.constants.X_OK);
        return fs.statSync(probe).isFile();
    } catch { return false; }
}
function canExecute(id) {
    // The DMG list only checks non-empty files. A copied folder may have
    // lost the POSIX execute bits. Preserve the files and report that fact.
    const darwin=v=>Array.isArray(v)?v:v?.darwin;
    const commands=(darwin(spec[id].try)??[]).map(row=>row[0]);
    if (id==="browser") commands.push(darwin(spec[id].need)[0]);
    try {
        for (const name of commands) fs.accessSync(full(name),fs.constants.X_OK);
        return true;
    } catch { return false; }
}
const pick=[], seen=new Set();
let bytes=0;
for (const m of v.modules) {
    if (!Object.hasOwn(labels,m.id)) continue;
    if (seen.has(m.id)) process.exit(2);
    seen.add(m.id);
    const label=labels[m.id];
    if (m.supported!==true || (m.id==="chat" && arch==="darwin-x64")) {
        log("跳过    "+label+"，当前芯片不支持自动安装");
    } else if (m.state==="installed" || m.state==="manual") {
        if (!canExecute(m.id)) log("保留    "+label+"，找到了文件但无法执行。请检查组件权限和来源。");
        else log("保留    "+label+(m.state==="manual"?"，已有手工文件，未试运行":"，已登记同版本，未试运行"));
    } else if (["missing","broken","outdated"].includes(m.state)) {
        const places=spec[m.id]?.places;
        if (!Array.isArray(places) || !places.length || !Number.isSafeInteger(m.downloadBytes) || m.downloadBytes<0) process.exit(2);
        if (places.some(rel=>protectedPlace(rel,m.state==="missing"))) {
            log("保留    "+label+"，目录有未登记的文件或链接。如需重装，请先备份并移出这些文件。");
            continue;
        }
        if (systemReady(m)) {
            log("保留    "+label+"，主程序已找到系统工具");
            continue;
        }
        bytes+=m.downloadBytes;
        pick.push(m.id);
        log("待安装  "+label+"，约 "+Math.ceil(m.downloadBytes/1e6)+" MB");
    } else process.exit(2);
}
if (!seen.size) process.exit(2);
log("\n共 "+pick.length+" 项待安装，完整下载预计约 "+Math.ceil(bytes/1e6)+" MB。");
process.stdout.write(pick.join(" "));
})();
' "$scripts/optional-sources.json" "$arch" "$1" "${2:-}"
}

# This command reads only the selected local folder. Unlike normal --from,
# a missing or damaged file can never trigger a network fallback here.
verify_assets() {
    "${base_env[@]}" "$node" - "$scripts/optional-sources.json" "$arch" "$from" "$1" <<'NODE'
const fs=require("node:fs"), path=require("node:path"), crypto=require("node:crypto");
const [manifest,arch,dir,pending]=process.argv.slice(2);
const sources=JSON.parse(fs.readFileSync(manifest,"utf8"));
const files=new Map(), requirements=new Map();
for (const id of pending.split(" ").filter(Boolean)) {
    for (const step of sources.modules[id].steps[arch]) {
        if (step.file) files.set(step.file,sources.files[step.file]);
        if (step.pip) for (const row of sources.pip[step.pip].requirements) {
            const [pin,...hashes]=row.trim().split(/\s+/);
            const [name,version]=pin.split("==");
            if (!name || !version || !hashes.length || hashes.some(h=>!/^--hash=sha256:[a-f0-9]{64}$/.test(h)))
                throw Error("无法识别随包语音依赖清单。");
            requirements.set(pin,{name,version,hashes:hashes.map(h=>h.slice(14))});
        }
    }
}
const packageName=n=>n.toLowerCase().replace(/[-_.]+/g,"-");
const wheelFits=(name,req)=>{
    const parts=name.slice(0,-4).split("-");
    if (![5,6].includes(parts.length) || packageName(parts[0])!==packageName(req.name) || parts[1]!==req.version)
        return false;
    // Reject another CPU or OS even if that wheel is also in the hash list.
    // Final Python and ABI compatibility still belongs to the bundled pip.
    return parts.at(-1).split(".").some(tag=>tag==="any" ||
        /^macosx_\d+_\d+_/.test(tag) && (tag.endsWith("_universal2") ||
        tag.endsWith(arch==="darwin-arm64"?"_arm64":"_x86_64")));
};
async function matches(name,hashes,bytes) {
    if (name!==path.basename(name) || name==="." || name==="..") return false;
    const file=path.join(dir,name);
    try {
        const stat=fs.lstatSync(file);
        if (!stat.isFile() || (bytes!==undefined && stat.size!==bytes)) return false;
        const hash=crypto.createHash("sha256");
        for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
        return hashes.includes(hash.digest("hex"));
    } catch { return false; }
}
async function check() {
    const wheels=fs.readdirSync(dir).filter(n=>n.endsWith(".whl"));
    let good=0;
    for (const file of files.values()) {
        const aliases=new Set([file.name,...file.urls.map(u=>decodeURIComponent(path.posix.basename(new URL(u).pathname)))]);
        let ok=false;
        for (const alias of aliases) if (await matches(alias,[file.sha256],file.bytes)) { ok=true; break; }
        if (ok) good++;
        else console.error("缺失或校验不符  "+file.name);
    }
    for (const [pin,req] of requirements) {
        let ok=false;
        for (const w of wheels) if (wheelFits(w,req) && await matches(w,req.hashes)) { ok=true; break; }
        if (ok) good++;
        else console.error("缺少匹配的 .whl  "+pin);
    }
    const total=files.size+requirements.size;
    console.log("本地资源 SHA-256 核对通过 "+good+"/"+total+" 项，含语音依赖 "+requirements.size+" 项。");
    console.log("仅核对待安装项的资源文件。没有下载或安装组件，实际安装时仍由原安装器核对兼容性。");
    if (good!==total) process.exitCode=1;
}
check().catch(()=>{ console.error("无法核对本地资源，请确认目录和清单可读。"); process.exitCode=1; });
NODE
}

check_target
printf '组件目录  %s\n\n' "$dest"
if [[ "$check_assets" == yes ]]; then
    printf '只核对本地资源  %s\n\n' "$from"
elif [[ -n "$from" ]]; then
    printf '优先从此目录读取资源  %s\n缺失或校验不符时原安装器会尝试联网。若目录中放有 .whl，请备齐语音依赖包。\n\n' "$from"
fi
ids=$(plan_install show) || fail '读取或核对组件清单失败。尚未下载安装。'
if [[ "$ids" == recover-* ]]; then
    [[ "$check_assets" != yes ]] || fail '请先核对并恢复上次中断的安装，再检查本地资源。'
    if [[ "$check" == yes ]]; then
        printf '检查结束。尚未恢复，没有下载或安装组件。\n'
        exit 0
    fi
    printf '\n输入 y 并回车只恢复上次中断的安装，不下载新组件。直接回车取消。 '
    IFS= read -r answer || cancel
    case "$answer" in y|Y|yes|YES|是) ;; *) cancel ;; esac
    if [[ "$scope" == server ]]; then check_server_data; fi
    check_target
    plan_install recover "$ids" || fail '未完成恢复。请先核对组件与备份。'
    recovered=yes
    printf '恢复结束，正在重新核对组件。\n'
    check_target
    ids=$(plan_install show) || fail '无法核对恢复后的组件。尚未下载安装。'
    [[ "$ids" != recover-* ]] || fail '再次检测到待恢复记录，请确认没有其他安装程序运行。'
fi
printf '三维动画和宣传片资源需自行准备。本入口会保留未登记的手工组件。\n'
if [[ "$check_assets" == yes ]]; then
    if [[ -z "$ids" ]]; then
        printf '当前没有待安装项，未检查本地文件。没有下载或安装组件。\n'
        exit 0
    fi
    verify_assets "$ids" || fail '本地资源校验未通过。请补齐正确架构和版本的文件后重试。'
    exit 0
fi
if [[ -z "$ids" || "$check" == yes ]]; then
    printf '检查结束。没有下载或安装组件。\n'
    exit 0
fi
IFS=' ' read -r -a selected <<< "$ids"
for id in "${selected[@]}"; do
    case "$id" in media|office|browser|voice|chat) ;; *) fail '组件编号无效。' ;; esac
done
printf '\n继续后将允许主程序联网下载、校验并安装上列组件，可用磁盘空间须充足。\n'
printf '只想安装个别功能时，可在本机版的菜单栏中选择「可选组件」。\n'
printf '输入 y 并回车开始。直接回车取消。 '
IFS= read -r answer || cancel
case "$answer" in y|Y|yes|YES|是) ;; *) cancel ;; esac
# Do not apply an old selection if the app or a second terminal changed it.
if [[ "$scope" == server ]]; then check_server_data; fi
check_target
updated=$(plan_install quiet) || fail '无法再次核对安装状态，已停止。'
[[ "$ids" == "$updated" ]] || fail '待安装的组件已变化。请重新打开入口并核对列表。'
if [[ "$scope" == server ]]; then prepare_server_data; fi
if [[ -n "$from" ]]; then selected+=(--from "$from"); fi
if ! "${base_env[@]}" "$node" "$launcher" components "${selected[@]}" --yes; then
    fail '部分组件安装失败。请核对上方提示，修复后重新打开本入口。'
fi
printf '组件安装已完成。\n'

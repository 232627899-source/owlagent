#!/bin/bash
# Release template. Substitute the mode and hashes with the records from both checked archives.
# This script stages a new copy side by side and never writes into an older installation.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
unset CDPATH PERL5LIB PERL5OPT TAR_OPTIONS GZIP
mode='@MODE@'
check=no
archive=''
fail() { printf '\n%s\n' "$*" >&2; exit 1; }
while [[ $# -gt 0 ]]; do
    case "$1" in
        --help|-h)
            printf '%s\n' 'OwlAgent QA22 · macOS 14+ · [--check] [path/to/archive.tar.gz]' \
                '请将对应芯片的压缩包放在脚本旁边，或放进“下载”目录。' \
                'Place the matching archive beside this script or in Downloads.' \
                'Stop the previous version and back up ~/.owlagent and ~/.owlagent-server before switching.' \
                '--check verifies the download or installed package without starting the service.'
            exit 0 ;;
        --check) check=yes ;;
        --*) fail 'Unknown option. Run with --help.' ;;
        *) [[ -z "$archive" ]] || fail 'Choose one archive.'; archive=$1 ;;
    esac
    shift
done
case "$mode" in desktop|server) ;; *) fail 'Use the prepared installer from the release.' ;; esac
[[ "$(/usr/bin/uname -s)" == Darwin && "$EUID" != 0 ]] || fail '请在 Mac 上用普通用户运行。 Run as a regular user on macOS.'
[[ -n "${HOME:-}" && "$HOME" = /* && -d "$HOME" && -O "$HOME" ]] || fail 'Home directory unavailable.'
v=$(/usr/bin/sw_vers -productVersion)
[[ "${v%%.*}" =~ ^[0-9]+$ && "${v%%.*}" -ge 14 ]] || fail 'Requires macOS 14 or newer.'
hw=$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null || true)
case "$hw" in
    1) arch=arm64; expected='@ARM@'; manifest='@ARMM@'; nodehash='@ARMN@'; verifier='@ARMV@' ;;
    *) [[ "$(/usr/bin/uname -m)" == x86_64 && ( -z "$hw" || "$hw" == 0 ) ]] || fail 'Unknown hardware.'
       arch=x64; expected='@X64@'; manifest='@X64M@'; nodehash='@X64N@'; verifier='@X64V@' ;;
esac
for h in "$expected" "$manifest" "$nodehash" "$verifier"; do
    [[ "$h" =~ ^[0-9a-f]{64}$ ]] || fail 'Invalid release record.'
done
here=$(cd -P -- "$(/usr/bin/dirname "$0")" && pwd -P)
apps="$HOME/Applications"
target="$apps/OwlAgent-QA22"
name="OwlAgent-public-macos-$arch.tar.gz"
[[ ! -L "$apps" && ! -L "$target" ]] || fail '安装目录不可为链接。 Use an independent application directory.'
if [[ -e "$apps" ]]; then
    [[ -d "$apps" && -O "$apps" && -w "$apps" ]] || fail 'Check permissions on ~/Applications.'
fi
verify_file() {
    local hash
    [[ -f "$1" && ! -L "$1" ]] || fail '文件缺失或为链接。 Missing file or unexpected link.'
    hash=$(/usr/bin/shasum -a 256 < "$1")
    [[ "${hash%% *}" == "$2" ]] || fail '文件校验失败。 Checksum mismatch. Download the matching release again.'
}
verify_folder() {
    local root=$1 user
    [[ -d "$root" && -O "$root" && ! -L "$root" && ! -L "$root/runtime" && ! -L "$root/app" ]] || fail 'Unexpected application folder.'
    verify_file "$root/runtime/node/bin/node" "$nodehash"
    verify_file "$root/owlagent-manifest.txt" "$manifest"
    verify_file "$root/app/scripts/package-manifest.mjs" "$verifier"
    user=$(/usr/bin/id -un)
    /usr/bin/env -i "HOME=$HOME" "PATH=$PATH" "USER=$user" "LANG=en_US.UTF-8" \
        "$root/runtime/node/bin/node" "$root/app/scripts/package-manifest.mjs" "$root" --installed
}
if [[ -z "$archive" && ! -e "$target" ]]; then
    for dir in "$here" "$here/.." "$here/../.." "$HOME/Downloads"; do
        if [[ -f "$dir/$name" ]]; then archive="$dir/$name"; break; fi
    done
    [[ -n "$archive" ]] || fail "请先下载主包并放在脚本旁边。 Download $name and keep it beside the script."
fi
if [[ -n "$archive" ]]; then
    verify_file "$archive" "$expected"
    printf '%s\n' "$name · SHA-256 OK"
fi
if [[ -e "$target" ]]; then
    verify_folder "$target"
    [[ "$check" != yes ]] || exit 0
else
    [[ "$check" != yes ]] || exit 0
    printf '%s\n' "OwlAgent QA22 · $arch · $mode" "$target" \
       '请先停止旧版本并备份数据。旧程序会保留，数据目录继续沿用。' \
       'Stop the previous version and back up your data. The old program stays in place.' \
       '输入 y 安装并继续。 Press y to install and continue.'
    IFS= read -r answer || exit 0
    [[ "$answer" == y || "$answer" == Y ]] || exit 0
    if [[ ! -d "$apps" ]]; then /bin/mkdir -m 700 "$apps"; fi
    lock="$apps/.OwlAgent-QA22-install"
    /bin/mkdir -m 700 "$lock" || fail '安装任务已存在。 Check for an unfinished installation.'
    stage=''
    finish() {
        if [[ "$stage" == "$lock"/tmp.???????? && -d "$stage" && -O "$stage" && ! -L "$stage" && ! -L "$lock" && ! -L "$apps" ]]; then
            /bin/rm -rf -- "$stage"
        fi
        /bin/rmdir "$lock" 2>/dev/null || true
    }
    trap finish EXIT
    trap 'exit 130' INT TERM
    stage=$(/usr/bin/mktemp -d "$lock/tmp.XXXXXXXX")
    /bin/cp "$archive" "$stage/program.tar.gz"
    verify_file "$stage/program.tar.gz" "$expected"
    /usr/bin/tar -xzpf "$stage/program.tar.gz" -C "$stage"
    verify_folder "$stage/OwlAgent"
    [[ ! -e "$target" && ! -L "$target" ]] || fail '安装目录已存在。 Existing folder preserved.'
    /bin/mv -n "$stage/OwlAgent" "$target"
    [[ ! -e "$stage/OwlAgent" && -f "$target/owlagent-manifest.txt" ]] || fail 'Installation incomplete.'
    finish
    trap - EXIT INT TERM
fi
if [[ "$mode" == server ]]; then exec /bin/bash "$target/OwlAgent-server.command"; fi
exec /bin/bash "$target/OwlAgent.command"


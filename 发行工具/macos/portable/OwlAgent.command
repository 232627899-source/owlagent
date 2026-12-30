#!/bin/bash
# Finder and Terminal launcher. Keep the same data paths as the native desktop app.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
unset CDPATH
fail() { printf '\n%s\n' "$*" >&2; exit 1; }
case "${1:-start}" in
    -h|--help)
        printf '%s\n' 'OwlAgent.command [start|stop|status|open|restart|--check] [--no-open]' \
          '首次使用请双击启动，语言可在设置里切换。 Data stays in ~/.owlagent.' \
          'For an isolated macOS acceptance test, run Verify-on-macOS.command.'
        exit 0 ;;
    start|stop|status|open|restart|--check) ;;
    *) fail 'Unknown option. Run OwlAgent.command --help.' ;;
esac
[[ $# -le 2 && ( $# -lt 2 || "${2-}" == "--no-open" ) ]] || fail 'Use --help to see valid options.'
[[ "$(/usr/bin/uname -s)" == Darwin && "$EUID" != 0 ]] || fail '请在 Mac 上以普通用户运行。 Requires a Mac and a standard user account.'
[[ -n "${HOME:-}" && "$HOME" == /* && -d "$HOME" ]] || fail 'Home directory unavailable.'
version=$(/usr/bin/sw_vers -productVersion)
[[ "${version%%.*}" =~ ^[0-9]+$ && "${version%%.*}" -ge 14 ]] || fail 'Requires macOS 14 or newer.'
root=$(cd -P -- "$(/usr/bin/dirname "$0")" && pwd -P)
case "$root" in
    /Volumes/OwlAgent*/*|*/AppTranslocation/*) fail '请先把程序安装到本地。 Copy the package to a local folder first.' ;;
esac
[[ -O "$root" && ! -L "$root/runtime" && ! -L "$root/app" ]] || fail '请使用当前用户拥有的独立程序目录。 Use a local folder that you own.'
node="$root/runtime/node/bin/node"
launcher="$root/app/scripts/posix-launcher.mjs"
[[ -x "$node" && -s "$launcher" && -x "$root/runtime/python/bin/python3" && -s "$root/owlagent-version.json" ]] || fail '文件缺失，请重新解压。 Extract the complete package again.'
user=$(/usr/bin/id -un)
base=(/usr/bin/env -i "HOME=$HOME" "USER=$user" "LOGNAME=$user" "PATH=$PATH" "LANG=en_US.UTF-8" "TMPDIR=${TMPDIR:-/tmp}")
arch=$("${base[@]}" "$node" -p 'process.platform+"-"+process.arch') || fail '无法执行主程序，请核对芯片版本。 Check the hardware and runtime.'
hardware=$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null || true)
case "$hardware/$arch" in
    1/darwin-arm64|0/darwin-x64|/darwin-x64) ;;
    *) fail 'Apple silicon requires arm64. Intel requires x64.' ;;
esac
data="$HOME/.owlagent"
for dir in "$data" "$data/app" "$data/agent" "$data/components"; do
    [[ ! -L "$dir" && ( ! -e "$dir" || ( -d "$dir" && -O "$dir" && -w "$dir" && -x "$dir" ) ) ]] || fail '请检查数据目录权限。 Check data directory permissions.'
done
cd -- "$HOME"
if [[ "${1:-start}" == --check ]]; then
    "${base[@]}" "$node" "$root/app/scripts/package-manifest.mjs" "$root" --installed
    "${base[@]}" "$root/runtime/python/bin/python3" -B -I -c 'import docx, openpyxl, pptx, ssl, sqlite3; print("Python OK")'
    exit 0
fi
base+=("OWLAGENT_APP_DATA=$data/app" "OWLAGENT_AGENT_DATA=$data/agent" "OWLAGENT_COMPONENTS_DIR=$data/components" "OWLAGENT_HOST=127.0.0.1")
exec "${base[@]}" "$node" "$launcher" "$@"

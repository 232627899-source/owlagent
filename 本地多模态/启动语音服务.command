#!/bin/sh
# macOS 双击运行；Linux 在终端里运行。真正的内容在 scripts/start-speech.sh。
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
sh "$here/../scripts/start-speech.sh" "$@"
code=$?
[ -t 0 ] && { printf '\n按回车键关闭…'; read -r _ || true; }
exit $code

#!/bin/sh
# 在访达里双击停止（macOS，源码目录用）。逻辑都在 owlagent.sh。
case $0 in /*) self=$0 ;; *) self=./$0 ;; esac
CDPATH='' cd -P "${self%/*}/." || exit 1
./owlagent.sh stop || { printf '\n按回车键关闭窗口。'; read -r _; exit 1; }

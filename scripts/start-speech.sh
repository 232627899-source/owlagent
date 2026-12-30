#!/bin/sh
# 手动启动本地语音服务（macOS / Linux）。平时不用跑：OwlAgent 用到语音时会自己拉起、闲下来自动关。
# 用法：sh scripts/start-speech.sh [--check]
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root=$(dirname -- "$here")
# 显式目录不依赖 Node。只展开当前用户的主目录，保留路径中的空格和通配符。
is_program() { [ -f "$1" ] && [ -x "$1" ]; }
path_value() {
  value=$1
  value=${value#"${value%%[![:space:]]*}"}
  value=${value%"${value##*[![:space:]]}"}
  if [ "${2:-}" != literal ]; then
    case "$value" in '~'|'~/'*) value=$HOME${value#'~'} ;; esac
  fi
  case "$value" in ''|/*|[a-zA-Z]:[\\/]*) ;; *) value=$PWD/$value ;; esac
  printf '%s\n' "$value"
}
components=$(path_value "${OWLAGENT_COMPONENTS_DIR:-}")
local_mm=$(path_value "${OWLAGENT_LOCAL_MM_DIR:-}" literal)
python=$(path_value "${OWLAGENT_SPEECH_PYTHON:-}")
node="${OWLAGENT_NODE:-}"
if [ -z "$components" ]; then
  for one in "$root/../runtime/node/bin/node" "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node; do
    [ -n "$node" ] && break
    is_program "$one" && node="$one"
  done
  if [ -n "$node" ] && command -v "$node" >/dev/null 2>&1; then
    components=$("$node" "$here/install-optional.mjs" --where)
  elif [ -z "$local_mm" ] && ! is_program "$python"; then
    echo "没有找到 Node.js，无法确定组件装在哪。请从 OwlAgent 安装目录里运行这个脚本。" >&2
    exit 1
  fi
fi
OWLAGENT_COMPONENTS_DIR="${components:-$HOME/.owlagent/components}"
OWLAGENT_LOCAL_MM_DIR=$local_mm
export OWLAGENT_COMPONENTS_DIR OWLAGENT_LOCAL_MM_DIR
is_program "$python" || python="${local_mm:-$OWLAGENT_COMPONENTS_DIR}/engines/asr-python/bin/python3"
if ! is_program "$python" && [ -z "$local_mm" ]; then
  python="$root/本地多模态/engines/asr-python/bin/python3"
fi
if ! is_program "$python"; then
  echo "没有安装语音组件。请先运行：\"${node:-node}\" \"$here/install-optional.mjs\" voice" >&2
  exit 1
fi
OWLAGENT_SPEECH_PYTHON=$python
export OWLAGENT_SPEECH_PYTHON
exec "$python" "$root/本地多模态/engines/start_speech.py" "$@"

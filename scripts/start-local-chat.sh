#!/bin/sh
# 启动离线对话服务（macOS / Linux），参数与 Windows 的 start-local-chat.ps1 一致。
# 先装组件：node scripts/install-optional.mjs chat；自己装了 llama-server 的，只要有模型文件也能用。
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root=$(dirname -- "$here")
file=qwen2.5-1.5b-instruct-q4_k_m.gguf
port=18792
fail() { echo "$1" >&2; exit 1; }

# 显式目录不依赖 Node。只展开当前用户的主目录，保留路径中的空格和通配符。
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
if [ -z "$components" ]; then
  for one in "${OWLAGENT_NODE:-}" "$root/../runtime/node/bin/node" "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node; do
    [ -f "$one" ] && [ -x "$one" ] || continue
    components=$("$one" "$here/install-optional.mjs" --where) && break
  done
fi
OWLAGENT_COMPONENTS_DIR="${components:-$HOME/.owlagent/components}"
OWLAGENT_LOCAL_MM_DIR=$local_mm
export OWLAGENT_COMPONENTS_DIR OWLAGENT_LOCAL_MM_DIR
chat="${local_mm:-$OWLAGENT_COMPONENTS_DIR}/engines/local-chat"
bundled="$root/本地多模态/engines/local-chat"
[ -z "$local_mm" ] || bundled=$chat

# 顺序：环境变量 → 组件目录 → 随包位置 → 系统常见位置 → PATH
server=""
for one in "$(path_value "${OWLAGENT_LLAMA_SERVER:-}")" "$chat/runtime/llama-server" "$bundled/runtime/llama-server" /opt/homebrew/bin/llama-server /usr/local/bin/llama-server /usr/bin/llama-server "$(command -v llama-server 2>/dev/null || true)"; do
  if [ -f "$one" ] && [ -x "$one" ]; then server="$one"; break; fi
done
model=$(path_value "${OWLAGENT_CHAT_MODEL:-}")
if [ -z "$model" ]; then
  model="$chat/$file"
  if [ ! -e "$model" ] && [ -s "$bundled/$file" ]; then model="$bundled/$file"; fi
fi
if [ -z "$server" ]; then
  if [ "$(uname -s)-$(uname -m)" = Darwin-x86_64 ]; then
    fail "没有找到 llama-server。上游已不再发布 Intel 芯片的 Mac 版，请自己安装（brew install llama.cpp），再重新运行。"
  fi
  fail "没有找到 llama-server。请先安装「离线对话小模型」：node \"$here/install-optional.mjs\" chat"
fi
[ -f "$model" ] && [ -s "$model" ] || fail "没有找到模型文件 ${model}。请先安装「离线对话小模型」：node \"$here/install-optional.mjs\" chat；已经有模型的，用环境变量 OWLAGENT_CHAT_MODEL 指定。"
"$server" --version >/dev/null 2>&1 || fail "$server 在这台机器上运行不起来（多半是系统太旧，或缺少系统库）。可以自己安装适合本机的 llama-server，再用环境变量 OWLAGENT_LLAMA_SERVER 指定。"

# 本机访问密钥：第一次自动生成，只有自己能读；格式不对就停下，不悄悄覆盖
keys="$HOME/.owlagent/local-chat"
key_file="$keys/access.txt"
umask 077
mkdir -p "$keys"
if [ ! -e "$key_file" ]; then
  od -An -N24 -tx1 /dev/urandom | tr -d ' \n' > "$key_file.$$"
  ln "$key_file.$$" "$key_file" 2>/dev/null || true # 两个窗口同时第一次启动时，以先写成的那份为准
  rm -f "$key_file.$$"
fi
chmod 600 "$key_file"
key=$(cat "$key_file")
case "$key" in *[!0-9a-f]*) key="" ;; esac
[ "${#key}" -eq 48 ] || fail "本机访问密钥格式不正确，请检查 ${key_file}（删掉它会重新生成一个）。"

for name in $(env | sed -n 's/^\(LLAMA_ARG_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$name"; done
echo "在 OwlAgent 模型配置中添加 OpenAI 兼容服务。"
echo "地址    http://127.0.0.1:$port/v1"
echo "模型    Qwen2.5-1.5B-Instruct"
echo "API Key $key"
echo "密钥只供本机使用，请勿转发或截图。模型加载后保持窗口打开，按 Ctrl+C 停止。"
LLAMA_API_KEY="$key"
HF_HUB_OFFLINE=1
export LLAMA_API_KEY HF_HUB_OFFLINE
exec "$server" -m "$model" --offline --no-ui --no-ui-mcp-proxy --no-slots --host 127.0.0.1 --port "$port" \
  -np 1 --ctx-size 8192 --alias Qwen2.5-1.5B-Instruct -ngl 0 --temp 0.2 --cache-ram 0

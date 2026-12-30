"""MCP（Model Context Protocol）客户端 —— 净室同步实现（依官方公开协议，JSON-RPC 2.0 over stdio）。

为什么自实现：引擎是**全同步**的（agent 用生成器流式产出，无 asyncio），而官方 `mcp` Python 包是 asyncio 的；
把 async 客户端塞进同步流式循环会很别扭。MCP stdio 传输本身极简——**逐行 JSON-RPC**（每条消息一行 JSON、不含内嵌换行），
故用标准库裸实现一个**同步** stdio 客户端，正好契合引擎模型；协议细节只取自 MCP 官方公开规范（合净室红线）。

职责：spawn 本地 MCP server 子进程 → initialize 握手 → tools/list 发现工具 → tools/call 调用 → 关停清理。
后台一条读线程按 id 分发响应（容忍 server 穿插的通知/日志），一条线程抽干 stderr（防管道写满阻塞 server）。
远程传输：本模块另提供 **streamable-http** 客户端（McpHttpClient），与 stdio 客户端**同一套高层 API**
（start/stop/list_tools/call_tool），用于接火山方舟「专业数据集」等远程 HTTP MCP 服务（同样只用标准库、合净室红线）。
"""

import json
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request

from .net import build_opener, close_http_error
from .procutil import kill_tree, public_env, track_child, untrack_child

# 客户端声明的协议版本（server 会在 initialize 响应里回它支持的版本；这是广泛兼容的稳定版）。
_PROTOCOL_VERSION = "2024-11-05"
_CLIENT_INFO = {"name": "owlagent", "version": "1.0"}

# Windows 下隐藏子进程窗口（npx 等不弹黑框）。
_CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0

# ★T101 env 注入闸（与后端 mcp/store.ts 同一份清单，两端各剥一次，共三道）：
#   硬拒键的唯一作用就是「让解释器/加载器在起进程那一瞬间先执行别的代码」，没有正当的 MCP 用途 → 直接剥掉。
_MCP_REJECT_ENV = {
    "node_options",
    "pythonstartup",
    "ld_preload",
    "dyld_insert_libraries",
    "dyld_library_path",
    "dyld_framework_path",
    "dyld_fallback_library_path",
    "dyld_fallback_framework_path",
    "ld_audit",
    "bash_env",
    "zdotdir",
    "pathext",
    "comspec",
    "java_tool_options",
    "perl5opt",
    "rubyopt",
}
#   PATH / PYTHONPATH **不拒**：给 MCP server 补一段查找路径是正当能力，砍掉就是弱化。
#   改为「进程自身的值在前、用户填的值在后」追加合并 —— 扩展查找路径的能力原样保住，
#   劫持标准命令（把 node/python 指到恶意二进制）被堵死（shutil.which 也照进程 PATH 先命中系统真身）。
_MCP_MERGE_ENV = {"path", "pythonpath"}


def _mcp_env_policy():
    try:
        with open(os.path.join(os.path.dirname(__file__), "mcp_env_policy.json"), "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data.get("inherit", []), data.get("append", [])
    except Exception:  # 缺策略文件时只保留可执行查找路径，不继承整份环境
        return ["PATH"], ["PATH", "PYTHONPATH"]


_MCP_ENV_INHERIT, _MCP_ENV_APPEND = _mcp_env_policy()
_MCP_ENV_INHERIT = {str(k).lower() for k in _MCP_ENV_INHERIT}


def _merge_mcp_env(base, extra):
    """最小继承 + 显式配置；硬拒键剥掉、PATH/PYTHONPATH 追加合并。"""
    out = {k: v for k, v in (base or {}).items() if str(k).lower() in _MCP_ENV_INHERIT}
    lower_index = {k.lower(): k for k in out}
    for k, v in (extra or {}).items():
        key, val = str(k), str(v)
        lk = key.strip().lower()
        if lk in _MCP_REJECT_ENV:
            continue
        if lk in _MCP_MERGE_ENV:
            real = lower_index.get(lk, key)
            cur = out.get(real)
            out[real] = (cur + os.pathsep + val) if cur else val
            continue
        out[key] = val
    return out


class McpError(Exception):
    """MCP 调用出错（握手失败 / 工具报错 / 超时等）。
    code＝传输层 HTTP 状态码（如套餐密钥无效 401 / 额度不足 429），供上层把失败翻成人话；
    非传输层错（JSON-RPC 工具报错、连接被拒等）无状态码 → code 为 None（绝不臆造）。"""

    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


class McpStdioClient:
    """一个 stdio MCP server 连接：起进程、握手、列工具、调工具、收尾。线程安全（请求串行化）。"""

    def __init__(self, command, args=None, env=None, cwd=None, timeout=30):
        self.command = command
        self.args = list(args or [])
        self.env = dict(env or {})
        self.cwd = cwd
        self.timeout = timeout
        self.proc = None
        self._id = 0
        self._send_lock = threading.Lock()
        self._pending = {}  # id -> {"event": Event, "msg": dict|None}
        self._pending_lock = threading.Lock()
        self._reader = None
        self._stderr_reader = None
        self._closed = False
        self.server_info = None

    # —— 生命周期 ——
    def start(self):
        """起子进程并完成 initialize 握手；失败抛 McpError。"""
        exe = shutil.which(self.command) or self.command  # Windows 上把 npx 解析成 npx.cmd 全路径
        full_env = _merge_mcp_env(public_env(), self.env)  # ★T101 第三道 env 闸（注入键剥掉·PATH/PYTHONPATH 追加合并）；第三方插件拿不到系统内部令牌（2026-09-27）
        try:
            self.proc = subprocess.Popen(
                [exe] + self.args,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                cwd=self.cwd or None,
                env=full_env,
                text=True,
                encoding="utf-8",
                bufsize=1,
                creationflags=_CREATE_NO_WINDOW,
                **({} if os.name == "nt" else {"start_new_session": True}),  # 自成一组：npx 自己先退了，它拉起的 node 也认得出、收得掉
            )
        except FileNotFoundError as e:
            raise McpError(f"启动 MCP server 失败：找不到命令 {self.command}") from e
        except Exception as e:  # noqa: BLE001
            raise McpError(f"启动 MCP server 失败：{e}") from e

        track_child(self.proc)
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()
        self._stderr_reader = threading.Thread(target=self._drain_stderr, daemon=True)
        self._stderr_reader.start()

        # initialize 握手 → 再发 initialized 通知（协议要求）。
        result = self._request(
            "initialize",
            {
                "protocolVersion": _PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": _CLIENT_INFO,
            },
        )
        self.server_info = (result or {}).get("serverInfo")
        self._notify("notifications/initialized", {})
        return result

    def stop(self):
        """关停子进程并收齐读写线程、关闭管道。幂等。"""
        if self._closed:
            return
        self._closed = True
        p = self.proc
        if not p:
            return
        try:
            if p.stdin and not p.stdin.closed:
                p.stdin.close()
        except Exception:  # noqa: BLE001
            pass
        try:
            kill_tree(p, grace=3.0)  # npx / uvx 只是启动器，真正的服务是它拉起的子进程：只结束启动器会留下一个没人管的
        except Exception:  # noqa: BLE001
            pass
        untrack_child(p)
        for stream in (p.stdout, p.stderr):
            try:
                if stream and not stream.closed:
                    stream.close()
            except Exception:  # noqa: BLE001
                pass
        current = threading.current_thread()
        for reader in (self._reader, self._stderr_reader):
            try:
                if reader and reader is not current:
                    reader.join(timeout=3)
            except Exception:  # noqa: BLE001
                pass

    # —— 高层 API ——
    def list_tools(self):
        """返回 server 暴露的工具列表（[{name, description, inputSchema}, ...]）。"""
        result = self._request("tools/list", {})
        return (result or {}).get("tools", []) or []

    def call_tool(self, name, arguments=None):
        """调用一个工具，返回 {content:[...], isError?:bool}。content 文本由 result_to_text 提炼。"""
        return self._request("tools/call", {"name": name, "arguments": arguments or {}})

    # —— 内部：JSON-RPC 收发 ——
    def _next_id(self):
        with self._send_lock:
            self._id += 1
            return self._id

    def _send(self, msg):
        if not self.proc or not self.proc.stdin:
            raise McpError("MCP 连接未建立")
        line = json.dumps(msg, ensure_ascii=False) + "\n"
        with self._send_lock:
            try:
                self.proc.stdin.write(line)
                self.proc.stdin.flush()
            except Exception as e:  # noqa: BLE001
                raise McpError(f"写入 MCP server 失败：{e}") from e

    def _notify(self, method, params):
        self._send({"jsonrpc": "2.0", "method": method, "params": params})

    def _request(self, method, params):
        rid = self._next_id()
        ev = threading.Event()
        with self._pending_lock:
            self._pending[rid] = {"event": ev, "msg": None}
        self._send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        if not ev.wait(self.timeout):
            with self._pending_lock:
                self._pending.pop(rid, None)
            raise McpError(f"MCP 请求超时（{method}，{self.timeout}s）")
        with self._pending_lock:
            slot = self._pending.pop(rid, None)
        msg = slot.get("msg") if slot else None
        if msg is None:
            raise McpError(f"MCP 连接中断（{method}）")
        if "error" in msg and msg["error"]:
            err = msg["error"]
            raise McpError(f"MCP 工具出错：{err.get('message', err)}")
        return msg.get("result")

    def _read_loop(self):
        """后台读 stdout：逐行解析 JSON-RPC，按 id 分发给等待的请求；通知/无主响应忽略。"""
        stdout = self.proc.stdout if self.proc else None
        if not stdout:
            return
        try:
            for line in stdout:  # 逐行阻塞读，进程结束即 EOF 退出
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except Exception:  # noqa: BLE001
                    continue  # server 偶发的非 JSON 行（日志）跳过
                rid = msg.get("id")
                if rid is None:
                    continue  # 通知（无 id）→ 本期不处理
                with self._pending_lock:
                    slot = self._pending.get(rid)
                    if slot:
                        slot["msg"] = msg
                        slot["event"].set()
        except Exception:  # noqa: BLE001
            pass
        finally:
            # 进程/流结束：唤醒所有还在等的请求，让它们以"连接中断"收尾、不卡死。
            with self._pending_lock:
                for slot in self._pending.values():
                    slot["event"].set()

    def _drain_stderr(self):
        """抽干 stderr，防管道写满阻塞 server（内容不用，丢弃即可）。"""
        stderr = self.proc.stderr if self.proc else None
        if not stderr:
            return
        try:
            for _ in stderr:
                pass
        except Exception:  # noqa: BLE001
            pass


def _parse_jsonrpc_messages(raw_text, content_type):
    """把一次 HTTP 响应体解析成若干 JSON-RPC 消息（dict 列表）。两种响应形态都认：
      · application/json —— 单条 JSON（对象或数组）；
      · text/event-stream（SSE）—— 逐个事件，取其 data: 行拼成 JSON（一个事件可跨多行 data:）。
    解析不出的片段安静跳过（绝不抛，交由上层按"无有效响应"处理）。"""
    ctype = (content_type or "").lower()
    text = raw_text or ""
    msgs = []

    def _add(obj):
        if isinstance(obj, list):
            msgs.extend(x for x in obj if isinstance(x, dict))
        elif isinstance(obj, dict):
            msgs.append(obj)

    if "text/event-stream" in ctype:
        for block in re.split(r"\r?\n\r?\n", text):
            data_lines = [ln[5:].lstrip() for ln in block.splitlines() if ln.startswith("data:")]
            if not data_lines:
                continue
            payload = "\n".join(data_lines).strip()
            if not payload:
                continue
            try:
                _add(json.loads(payload))
            except Exception:  # noqa: BLE001
                continue
        return msgs
    # 默认按 application/json（含 content-type 缺失/不规范时的兜底）。
    s = text.strip()
    if not s:
        return msgs
    try:
        _add(json.loads(s))
    except Exception:  # noqa: BLE001
        pass
    return msgs


class McpHttpClient:
    """一个 **streamable-http** MCP server 连接：所有 JSON-RPC 消息经 HTTP POST 发送，响应兼容
    application/json 与 text/event-stream 两种形态，携带 Mcp-Session-Id 会话头。高层 API 与
    McpStdioClient **完全一致**（start/stop/list_tools/call_tool），可直接接进 tools.py 的 MCP 注册/分发，
    或被专用工具（如火山方舟「专业数据集」datapro）即用即连地调用。

    网络分流（用户 2026-06-30）：走**大模型轨道**的 net.build_opener——火山方舟(volces)等国产域名一律直连、
    绝不误走 VPN 代理；仅 OpenAI/Claude 等白名单域名才过代理（datapro.hqd.cn-beijing.volces.com → 直连）。"""

    def __init__(self, url, headers=None, timeout=30):
        self.url = url
        self.headers = {str(k): str(v) for k, v in (headers or {}).items()}
        self.timeout = timeout
        self._id = 0
        self._session_id = None
        self._protocol_version = _PROTOCOL_VERSION
        self._closed = False
        self.server_info = None

    # —— 生命周期 ——
    def start(self):
        """initialize 握手 → 记录会话 id / 协议版本 → 发 initialized 通知。失败抛 McpError。"""
        result = self._request(
            "initialize",
            {
                "protocolVersion": _PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": _CLIENT_INFO,
            },
        )
        self.server_info = (result or {}).get("serverInfo")
        pv = (result or {}).get("protocolVersion")
        if isinstance(pv, str) and pv:
            self._protocol_version = pv
        self._notify("notifications/initialized", {})
        return result

    def stop(self):
        """尽力而为地结束会话（DELETE 带会话头；服务器不支持也无妨）。幂等。"""
        if self._closed:
            return
        self._closed = True
        if not self._session_id:
            return
        try:
            req = urllib.request.Request(self.url, method="DELETE")
            self._apply_headers(req, is_init=False)
            build_opener(self.url).open(req, timeout=min(self.timeout, 8)).close()
        except Exception as e:  # noqa: BLE001 结束会话是清理动作，失败无所谓
            close_http_error(e)

    # —— 高层 API（与 McpStdioClient 同签名）——
    def list_tools(self):
        result = self._request("tools/list", {})
        return (result or {}).get("tools", []) or []

    def call_tool(self, name, arguments=None):
        return self._request("tools/call", {"name": name, "arguments": arguments or {}})

    # —— 内部：HTTP JSON-RPC 收发 ——
    def _apply_headers(self, req, is_init):
        req.add_header("Content-Type", "application/json")
        req.add_header("Accept", "application/json, text/event-stream")
        for k, v in self.headers.items():
            req.add_header(k, v)
        if not is_init:  # 初始化前还没有会话 id / 协商好的协议版本（协议要求 initialize 后再带）
            if self._session_id:
                req.add_header("Mcp-Session-Id", self._session_id)
            if self._protocol_version:
                req.add_header("MCP-Protocol-Version", self._protocol_version)

    def _post(self, payload, expect_reply, is_init):
        if self._closed:
            raise McpError("MCP 连接已关闭")
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(self.url, data=body, method="POST")
        self._apply_headers(req, is_init=is_init)
        try:
            resp = build_opener(self.url).open(req, timeout=self.timeout)
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read().decode("utf-8", "replace")[:300]
            except Exception:  # noqa: BLE001
                pass
            finally:
                close_http_error(e)
            raise McpError(f"MCP 服务返回 HTTP {e.code}：{detail or e.reason}", code=e.code) from e
        except urllib.error.URLError as e:
            raise McpError(f"连接 MCP 服务失败：{getattr(e, 'reason', e)}") from e
        except Exception as e:  # noqa: BLE001
            raise McpError(f"连接 MCP 服务失败：{e}") from e
        with resp:
            sid = resp.headers.get("Mcp-Session-Id")
            if sid:
                self._session_id = sid
            ctype = resp.headers.get("Content-Type") or ""
            raw = resp.read()
        if not expect_reply:
            return []
        return _parse_jsonrpc_messages(raw.decode("utf-8", "replace"), ctype)

    def _next_id(self):
        self._id += 1
        return self._id

    def _request(self, method, params):
        rid = self._next_id()
        msgs = self._post(
            {"jsonrpc": "2.0", "id": rid, "method": method, "params": params},
            expect_reply=True,
            is_init=(method == "initialize"),
        )
        chosen = next((m for m in msgs if m.get("id") == rid and ("result" in m or "error" in m)), None)
        if chosen is None:  # 兜底：id 对不上但确有一条结果/错误（个别 server 的宽松实现）
            chosen = next((m for m in msgs if "result" in m or "error" in m), None)
        if chosen is None:
            raise McpError(f"MCP 服务无有效响应（{method}）")
        if chosen.get("error"):
            err = chosen["error"]
            msg = err.get("message", err) if isinstance(err, dict) else err
            raise McpError(f"MCP 工具出错：{msg}")
        return chosen.get("result")

    def _notify(self, method, params):
        try:
            self._post({"jsonrpc": "2.0", "method": method, "params": params}, expect_reply=False, is_init=False)
        except McpError:
            pass  # 通知失败非致命（多数 server 对 initialized 直接 202 空响应）


def result_to_text(result):
    """把 tools/call 的结果 content（[{type:'text',text}, {type:'image',...}, ...]）提炼成纯文本喂给模型。"""
    if not isinstance(result, dict):
        return ""
    parts = []
    for item in result.get("content", []) or []:
        if not isinstance(item, dict):
            continue
        t = item.get("type")
        if t == "text" and isinstance(item.get("text"), str):
            parts.append(item["text"])
        elif t == "image":
            parts.append("[图片]")
        elif t == "resource":
            res = item.get("resource") or {}
            parts.append(res.get("text") or f"[资源 {res.get('uri', '')}]")
    text = "\n".join(p for p in parts if p)
    if result.get("isError"):
        return f"（工具返回错误）{text}".strip()
    return text

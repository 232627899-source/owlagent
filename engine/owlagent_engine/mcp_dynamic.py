# -*- coding: utf-8 -*-
"""MCP 动态工具的可见性、资源与执行授权，以及外部资料边界。"""
import json
import os

from . import agenttrunc, fsafety
from .attachops import _close_open_wrap, _defuse_fence_marks, _wrap_external
from .runtime import tool_authorization as _ta


_PATH_ARG_KEYS = ("path", "source_path", "target", "source", "destination", "file")


def is_read_only(entry):
    annotations = entry.get("annotations") if isinstance(entry, dict) else {}
    return isinstance(annotations, dict) and annotations.get("readOnlyHint") is True


def can_expose(name, entry, disabled, gate_ok):
    if name in disabled:
        return False
    return bool(gate_ok({"gated": "fs_read" if is_read_only(entry) else "fs_write"}))


def _resource_scope(arguments, readonly):
    resolve = fsafety.resolve_for_read if readonly else fsafety.resolve_in_root
    paths = [
        str(resolve(arguments[key]))
        for key in _PATH_ARG_KEYS
        if isinstance(arguments.get(key), str) and arguments[key].strip()
    ]
    if not paths:
        return None
    if len(paths) == 1:
        return paths[0]
    try:
        return os.path.commonpath(paths)
    except ValueError:
        return None


def execute_mcp_tool(name, entry, arguments, disabled, gate_ok):
    if not can_expose(name, entry, disabled, gate_ok):
        return f"「{name}」这项能力已被关闭、当前不可用。", {"refused": True}
    if isinstance(arguments, str):
        try:
            arguments = json.loads(arguments or "{}")
        except json.JSONDecodeError:
            if agenttrunc.looks_truncated_json(arguments):
                return agenttrunc.ARG_TRUNC_HEAD + agenttrunc.ARG_TRUNC_GUIDE, {"refused": True}
            arguments = {}
    if not isinstance(arguments, dict):
        arguments = {}

    readonly = is_read_only(entry)
    scope = None
    try:
        scope = _resource_scope(arguments, readonly)
        if not readonly:
            _ta.HIGH_RISK_TOOLS.add(name)
            if _ta.enforce_enabled():
                ok, reason, _decision = _ta.authorize(name, scope)
                if not ok:
                    return reason or "这个 MCP 操作没有被授权，未执行。", {"refused": True}
        result = entry["client"].call_tool(entry["tool"], arguments)
        from .mcp_client import result_to_text

        out = result_to_text(result) or "（工具无输出）"
    except fsafety.SafetyError as e:
        return f"（MCP 资源范围未通过：{e}）", {"refused": True}
    except Exception as e:  # noqa: BLE001 协议/连接错误如实回执
        out = f"（MCP 工具「{entry['tool']}」调用失败：{e}）"
    finally:
        if not readonly:
            _ta.HIGH_RISK_TOOLS.discard(name)
    out = _wrap_external(_defuse_fence_marks(out), "MCP")
    if len(out) > 12000:
        out = out[:12000] + "\n…（内容过长已截断）" + _close_open_wrap(out[:12000])
    return out, {}

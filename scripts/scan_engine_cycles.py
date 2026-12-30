# -*- coding: utf-8 -*-
"""引擎（Python）循环依赖清点（2026-08-30·诊断用）：
解析 owlagent_engine/*.py 的包内 import（from .x import / from owlagent_engine.x import），
构建模块图找环。只清点不动手——修复与否按环的数量与风险另定。"""
import os
import re

ROOT = os.path.join("engine", "owlagent_engine")
IMP = re.compile(r"^\s*from\s+(\.|owlagent_engine\.)([\w.]*)\s+import", re.M)


def norm(mod_prefix, dotted):
    """相对/绝对前缀 → 顶层模块名（如 cli_image / tools）。"""
    parts = [p for p in dotted.split(".") if p]
    name = parts[0] if parts else ""
    return name


def build():
    graph = {}
    for fn in sorted(os.listdir(ROOT)):
        if not fn.endswith(".py") or fn.startswith("__"):
            continue
        mod = fn[:-3]
        src = open(os.path.join(ROOT, fn), encoding="utf-8", errors="replace").read()
        deps = set()
        for m in IMP.finditer(src):
            name = norm(m.group(1), m.group(2))
            if name and name != mod and os.path.exists(os.path.join(ROOT, name + ".py")):
                deps.add(name)
        graph[mod] = deps
    return graph


def find_cycles(graph):
    cycles = set()

    def dfs(node, path, in_path):
        for dep in sorted(graph.get(node, [])):
            if dep in in_path:
                i = path.index(dep)
                cyc = path[i:] + [dep]
                n = len(cyc) - 1
                mini = min(range(n), key=lambda k: cyc[k])
                cycles.add(tuple(list(cyc[mini:n]) + list(cyc[:mini]) + [cyc[mini]]))
            elif len(path) < 30:
                dfs(dep, path + [dep], in_path | {dep})

    for f in sorted(graph):
        dfs(f, [f], {f})
    return cycles


if __name__ == "__main__":
    g = build()
    cs = find_cycles(g)
    print("modules:", len(g), " cycles:", len(cs))
    for c in sorted(cs):
        print("  " + " -> ".join(c))

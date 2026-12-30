# -*- coding: utf-8 -*-
"""后端源码循环依赖扫描器（2026-08-30·断环收口的系统化收尾）：
解析 src/**/*.ts 的相对 import（含动态 import），构建模块图，DFS 找所有环并规范化去重输出。
用后即弃的体检工具，不进测试门禁（环的正确性判据在 channel-import-graph 门禁）。"""
import os
import re

ROOT = "src"
IMP = re.compile(r"""(?:import|export)\s[^'"]*?from\s*['"](\.[^'"]+)['"]|import\s*\(\s*['"](\.[^'"]+)['"]\s*\)""")
SEP = os.sep


def resolve(frm, spec):
    p = os.path.normpath(os.path.join(os.path.dirname(frm), spec))
    if os.path.exists(p + ".ts"):
        return p + ".ts"
    if os.path.exists(os.path.join(p, "index.ts")):
        return os.path.join(p, "index.ts")
    return None


def build():
    graph = {}
    for dirp, _dirs, files in os.walk(ROOT):
        if "node_modules" in dirp or "dist" in dirp:
            continue
        for fn in files:
            if not fn.endswith(".ts"):
                continue
            f = os.path.join(dirp, fn).replace(SEP, "/")
            src = open(f, encoding="utf-8", errors="replace").read()
            deps = set()
            for m in IMP.finditer(src):
                spec = m.group(1) or m.group(2)
                r = resolve(f, spec)
                if r:
                    deps.add(r.replace(SEP, "/"))
            graph[f] = deps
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
                norm = tuple(cyc[mini:n] + cyc[:mini] + (cyc[mini],))
                cycles.add(norm)
            elif len(path) < 40:
                dfs(dep, path + [dep], in_path | {dep})

    for f in sorted(graph):
        dfs(f, [f], {f})
    return cycles


if __name__ == "__main__":
    g = build()
    cs = find_cycles(g)
    print("模块数:", len(g), " 环数:", len(cs))
    for c in sorted(cs):
        print("  " + " -> ".join(x.replace("src/", "") for x in c))

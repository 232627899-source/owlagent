# -*- coding: utf-8 -*-
"""后端/前端源码重复块清点（2026-08-30·诊断用）：
滑窗取 N 行规范化块 hash，找「连续 ≥N 行在 ≥2 个文件出现」的重复段。
只清点不动手；输出按 (出现文件数, 块行数) 排序，供人工决断收口目标。
排除 test/dist/node_modules/纯注释行抖动。"""
import hashlib
import os
import sys

N = int(sys.argv[1]) if len(sys.argv) > 1 else 10
ROOTS = [("apps/backend/src", ".ts"), ("apps/frontend/src", (".ts", ".vue"))]
EXCL_DIR = {"node_modules", "dist", "test", "tests", "coverage"}


def norm_lines(path, ext):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            raw = f.read()
    except OSError:
        return []
    lines = raw.replace("\r\n", "\n").split("\n")
    out = []
    for ln in lines:
        s = ln.strip()
        if not s or s.startswith("//") or s.startswith("<!--") or s.startswith("*") or s.startswith("/*"):
            continue  # 去掉空行/注释行抖动，只看代码骨架
        if s.startswith("import ") or s.startswith("export {") or s.startswith("} from "):
            continue  # import 面重复是正常共享，不算逻辑重复
        out.append(s)
    return out


def collect():
    blocks = {}  # block_hash -> {file: first_line_no}
    for root, exts in ROOTS:
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in EXCL_DIR]
            for fn in filenames:
                if not fn.endswith(exts):
                    continue
                fp = os.path.join(dirpath, fn)
                ls = norm_lines(fp, exts)
                for i in range(0, len(ls) - N + 1):
                    chunk = ls[i:i + N]
                    h = hashlib.sha256("\n".join(chunk).encode()).hexdigest()[:16]
                    blocks.setdefault(h, {"files": {}, "sample": chunk})
                    blocks[h]["files"].setdefault(fp, i)
    return blocks


if __name__ == "__main__":
    blks = collect()
    dups = [b for b in blks.values() if len(b["files"]) >= 2]
    dups.sort(key=lambda b: (-len(b["files"]), -N))
    # 合并同文件族的连续报告：只按「首现文件对」去重给摘要
    seen_pairs = set()
    print(f"重复块（≥{N} 连续代码行·出现在 ≥2 文件）：{len(dups)} 组")
    for b in dups[:40]:
        files = list(b["files"].keys())
        pair = tuple(sorted(files))
        if pair in seen_pairs:
            continue
        seen_pairs.add(pair)
        print(f"\n--- {len(files)} 文件 × {N} 行 ---")
        for f in files[:6]:
            print(f"  {f}:{b['files'][f]}")
        print("  样例：")
        for ln in b["sample"][:5]:
            print(f"    | {ln[:100]}")
        if len(seen_pairs) >= 15:
            break

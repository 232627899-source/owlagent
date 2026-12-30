/**
 * 构建信息（2026-09-27·自检提示词第二版）：构建后端时由 scripts/gen-build-info.mjs 写进 dist/build-info.json——
 * 提交号、构建时刻、README 最近几天升级记录的标题。安装包里没有代码仓库，这是程序说清「我是哪一版、最近修了什么」的唯一来源：
 * 版本接口拿不到 git 时用它的提交号；系统体检把升级记录交给自检的 AI，好分清「还没修」和「修了但这台没装新版」。
 * 没有 / 坏了就如实留空，绝不挡启动。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface BuildNote {
  date: string;
  title: string;
  items: string[];
}

export interface BuildInfo {
  commit: string;
  builtAt: string;
  notes: BuildNote[];
}

const EMPTY: BuildInfo = { commit: '', builtAt: '', notes: [] };

/** 读 <distDir>/build-info.json；字段形状不对的一律丢掉（只认字符串与字符串数组），读不到 → 空的。 */
export function readBuildInfo(distDir: string): BuildInfo {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(distDir, 'build-info.json'), 'utf8'));
  } catch {
    return { ...EMPTY, notes: [] };
  }
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  const notes: BuildNote[] = [];
  for (const n of Array.isArray(o.notes) ? o.notes : []) {
    const r = (n && typeof n === 'object' ? n : {}) as Record<string, unknown>;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(str(r.date))) continue;
    notes.push({ date: str(r.date), title: str(r.title), items: Array.isArray(r.items) ? r.items.filter((x): x is string => typeof x === 'string') : [] });
  }
  return { commit: /^[0-9a-f]{4,40}$/.test(str(o.commit)) ? str(o.commit) : '', builtAt: str(o.builtAt), notes };
}

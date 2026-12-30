/**
 * 系统体检·数据健康（2026-09-27·自检提示词第二版）：把散在各处、平时没人看的数据毛病一次数清——
 *   · 出厂内容：哪些账号的出厂内容版本落后（开机一分钟后会自动补，还落后＝补播没跑到）；
 *   · 技能：启用的技能里同一工作区重名的、正文引用了模型手上没有的东西的（别家工具名 / 技能编号 / 相对位置 / 找不到的路径）；
 *   · 知识库：单条超长（几十万字一条，检索只能按整条命中）、同一工作区标题重复的、标了「超长被截断」的；
 *   · 记忆：条数、有时限且已过期的（注入时本来就不用，列出来供清理参考）；
 *   · 数据文件：最大的几个。
 * 只读：技能、记忆直接读数据文件（没有「全体账号」的读口），知识库走 store 的只读快照；绝不打开凭据类文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe } from '../core/safe-store.js';
import type { KnowledgeEntry } from '../knowledge/store.js';
import { describeForeignRefs, skillForeignRefs } from './skill-refs.js';

export interface DataHealth {
  seed: { manifest: number; behind: string[]; inactive: string[] };
  skills: { enabled: number; duplicates: string[]; foreign: string[]; foreignCount: number; byKind: Record<string, number>; inactiveSkipped: number };
  knowledge: { entries: number; huge: string[]; duplicates: number; dupExamples: string[]; truncated: number };
  memory: { items: number; expired: number };
  bigFiles: string[];
}

/** 凭据类文件：连大小都不去 stat（名单与引擎敏感清单同口径的那几份）。 */
const CREDENTIAL_NAMES = new Set(['models.json', '.token', '.vault-key', 'users.json', 'sessions.json', 'initial-admin-password.txt', 'browser-internal-token']);
const HUGE_KB_CHARS = 200_000;

const normName = (s: unknown): string => String(s ?? '').replace(/\s+/g, '').toLowerCase();
const mb = (n: number): string => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export function dataHealth(
  appDataRoot: string,
  deps: { seedManifest: number; knowledge?: { snapshotAll(): Record<string, KnowledgeEntry[]> }; publicMode?: boolean; now?: number; usableAccounts?: string[] },
): DataHealth {
  const now = deps.now ?? Date.now();
  const out: DataHealth = {
    seed: { manifest: deps.seedManifest, behind: [], inactive: [] },
    skills: { enabled: 0, duplicates: [], foreign: [], foreignCount: 0, byKind: {}, inactiveSkipped: 0 },
    knowledge: { entries: 0, huge: [], duplicates: 0, dupExamples: [], truncated: 0 },
    memory: { items: 0, expired: 0 },
    bigFiles: [],
  };
  // ① 出厂内容版本
  const st = readJsonSafe<{ accounts?: Record<string, { seedVersion?: number; roles?: Record<string, { workspaceKey?: string }> }> }>(path.join(appDataRoot, 'seed-state.json'), {});
  const usable = deps.usableAccounts ? new Set(deps.usableAccounts) : null;
  const inactiveWs = new Set<string>(); // 已停用 / 已删除账号名下的工作区：它们的数据单独计数，不混进正常账号的体检里
  for (const [u, a] of Object.entries(st.accounts || {})) {
    if (!u) continue;
    if (usable && !usable.has(u)) {
      inactiveWs.add(u);
      for (const r of Object.values(a?.roles || {})) if (r?.workspaceKey) inactiveWs.add(r.workspaceKey);
    }
    if ((a?.seedVersion || 0) >= deps.seedManifest) continue;
    (usable && !usable.has(u) ? out.seed.inactive : out.seed.behind).push(u); // 已停用 / 已删除的账号开机补播本来就不管（等它再登录）
  }
  // ② 技能
  const sk = readJsonSafe<{ users?: Record<string, { list?: Array<Record<string, unknown>> }> }>(path.join(appDataRoot, 'skills.json'), {});
  for (const [ws, u] of Object.entries(sk.users || {})) {
    if (inactiveWs.has(ws)) {
      out.skills.inactiveSkipped += (u?.list || []).length;
      continue;
    }
    const seen = new Map<string, number>();
    // 老版出厂技能的名字自带编号（「技能七 · 排行动、算本钱」）：同一工作区里引用「技能七」对得上，不算用不上
    const named = new Set<string>();
    for (const s of u?.list || []) {
      const m = /^\s*(技能(?:[一二三四五六七八九十]{1,3}|\d{1,2}))\s*[·・.、:：]/.exec(String(s.name ?? ''));
      if (m) named.add(m[1]);
    }
    for (const s of u?.list || []) {
      if (s.enabled === false) continue;
      out.skills.enabled += 1;
      const nm = normName(s.name);
      seen.set(nm, (seen.get(nm) || 0) + 1);
      const text = [s.prompt, ...(Array.isArray(s.steps) ? s.steps : [])].map((x) => (typeof x === 'string' ? x : '')).join('\n');
      const refs = skillForeignRefs(text, { publicMode: deps.publicMode })
        .map((r) => (r.kind === 'ordinal' ? { ...r, items: r.items.filter((x) => !named.has(x)) } : r))
        .filter((r) => r.items.length);
      for (const r of refs) out.skills.byKind[r.kind] = (out.skills.byKind[r.kind] || 0) + 1;
      if (refs.length) {
        out.skills.foreignCount += 1;
        if (out.skills.foreign.length < 8) out.skills.foreign.push(`${ws}「${String(s.name ?? '')}」：${describeForeignRefs(refs, deps.publicMode)}`);
      }
    }
    for (const [nm, c] of seen) if (c > 1 && out.skills.duplicates.length < 8) out.skills.duplicates.push(`${ws}「${nm}」×${c}`);
  }
  // ③ 知识库
  try {
    const snap = deps.knowledge?.snapshotAll() || {};
    const huge: Array<{ ws: string; title: string; n: number }> = [];
    for (const [ws, list] of Object.entries(snap)) {
      const titles = new Map<string, number>();
      const srcs = new Map<string, Set<string>>(); // 同名的几条来源是不是同一份（2026-09-27 云端自检 F-13：只给了个「重复 20 条」，看不出是不是自然重名）
      for (const e of list) {
        out.knowledge.entries += 1;
        const n = (e.content || '').length;
        if (n > HUGE_KB_CHARS) huge.push({ ws, title: e.title, n });
        if (e.truncated) out.knowledge.truncated += 1;
        const t = normName(e.title);
        if (t) titles.set(t, (titles.get(t) || 0) + 1);
        if (t) (srcs.get(t) || srcs.set(t, new Set()).get(t)!).add(String((e as { source?: string }).source || ''));
      }
      for (const [t, c] of titles) {
        if (c < 2) continue;
        out.knowledge.duplicates += c - 1;
        if (out.knowledge.dupExamples.length < 8) out.knowledge.dupExamples.push(`${ws}「${t}」×${c}（${(srcs.get(t)?.size || 0) > 1 ? '来源不同' : '来源相同'}）`);
      }
    }
    out.knowledge.huge = huge.sort((a, b) => b.n - a.n).slice(0, 5).map((h) => `${h.ws}「${h.title}」约 ${Math.round(h.n / 10_000)} 万字`);
  } catch {
    /* 知识库读不到：这一块留空，不连累别的 */
  }
  // ④ 记忆
  const mem = readJsonSafe<{ users?: Record<string, { facts?: Array<Record<string, unknown>>; preferences?: Array<Record<string, unknown>> }> }>(path.join(appDataRoot, 'memory.json'), {});
  for (const u of Object.values(mem.users || {})) {
    for (const it of [...(u?.facts || []), ...(u?.preferences || [])]) {
      out.memory.items += 1;
      const until = Number(it.validUntil);
      if (Number.isFinite(until) && until > 0 && until < now) out.memory.expired += 1;
    }
  }
  // ⑤ 最大的数据文件（只看数据根第一层，凭据类不碰）
  try {
    const files = fs
      .readdirSync(appDataRoot, { withFileTypes: true })
      .filter((d) => d.isFile() && !CREDENTIAL_NAMES.has(d.name))
      .map((d) => {
        try {
          return { n: d.name, s: fs.statSync(path.join(appDataRoot, d.name)).size };
        } catch {
          return { n: d.name, s: 0 };
        }
      })
      .sort((a, b) => b.s - a.s)
      .slice(0, 6);
    out.bigFiles = files.filter((f) => f.s > 0).map((f) => `${f.n} ${mb(f.s)}`);
  } catch {
    /* 列不出来就留空 */
  }
  return out;
}

/**
 * 技能「带东西」（优化清单第 7 条·2026-09-21·用户「技能能带东西」）：技能除了指令 / 知识 / 模板 / 能力 / 编排，还能挂两样**资产**——
 *   · 关联流程（flows）：本工作区的 RPA 流程（id + 名字快照）——被召回 / 点选时注入一行「关联流程：「X」（需要时用 rpa_run_flow 按此名执行）」，
 *     模型用现成的 rpa_run_flow 工具真去跑，不必用户再说「跑一下 XX」；
 *   · 附带文件（assets）：上传到本人媒体目录的文件（范本 / 表格 / 图片…）——注入一行「附带文件：名 → 绝对路径（需要时用 read_file 读）」，
 *     模型用现成的 read_file 读它、照它的样子出稿（媒体目录本就在引擎可读根里）。
 * 纯函数：归一 / 渲染；文件落盘由路由经 MediaStore 完成。拆成独立文件而不是堆进 store.ts（热点文件有封顶）。
 */
export interface SkillFlowLink {
  id: string;
  name: string;
}
export interface SkillAsset {
  /** 显示名（上传时的文件名）。 */
  name: string;
  /** 同源相对 URL（面板打开 / 下载）。 */
  url: string;
  /** 磁盘绝对路径（注入给模型·引擎 read_file 按它读）。 */
  path: string;
  mime?: string;
  size?: number;
}

export const MAX_FLOW_LINKS = 20;
export const MAX_ASSETS = 20;
const MAX_ID = 64;
const MAX_NAME = 80;
const MAX_PATH = 400;

/** 关联流程归一：只认 {id, name} 数组（id 字母数字 _-，≤64；name ≤80）；去重（按 id）、封顶；空 → undefined。 */
export function sanitizeFlowLinks(v: unknown): SkillFlowLink[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const seen = new Set<string>();
  const out: SkillFlowLink[] = [];
  for (const x of v) {
    if (!x || typeof x !== 'object') continue;
    const id = typeof (x as { id?: unknown }).id === 'string' ? (x as { id: string }).id.trim() : '';
    const name = typeof (x as { name?: unknown }).name === 'string' ? (x as { name: string }).name.trim().slice(0, MAX_NAME) : '';
    if (!id || id.length > MAX_ID || !/^[A-Za-z0-9_-]+$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: name || id });
    if (out.length >= MAX_FLOW_LINKS) break;
  }
  return out.length ? out : undefined;
}

/** 附带文件归一：{name, url, path} 齐全才认；按 name 去重、封顶；空 → undefined。 */
export function sanitizeAssets(v: unknown): SkillAsset[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const seen = new Set<string>();
  const out: SkillAsset[] = [];
  for (const x of v) {
    if (!x || typeof x !== 'object') continue;
    const o = x as { name?: unknown; url?: unknown; path?: unknown; mime?: unknown; size?: unknown };
    const name = typeof o.name === 'string' ? o.name.trim().slice(0, MAX_NAME) : '';
    const url = typeof o.url === 'string' ? o.url.trim().slice(0, MAX_PATH) : '';
    const p = typeof o.path === 'string' ? o.path.trim().slice(0, MAX_PATH) : '';
    if (!name || !url || !p || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, url, path: p, ...(typeof o.mime === 'string' && o.mime ? { mime: o.mime.slice(0, 80) } : {}), ...(typeof o.size === 'number' && o.size >= 0 ? { size: o.size } : {}) });
    if (out.length >= MAX_ASSETS) break;
  }
  return out.length ? out : undefined;
}

/**
 * 资产两行（供 renderSkillLines 在预算内追加）：整行放不下就静默跳过（指令本体已注入，不算 overBudget）。
 * 返回追加后的 total。
 */
export function renderAssetLines(s: { flows?: SkillFlowLink[]; assets?: SkillAsset[] }, lines: string[], total: number, budget: number): number {
  if (s.flows?.length) {
    const fl = `  ↳ 关联流程：${s.flows.map((f) => `「${f.name}」`).join('、')}——需要执行时用 rpa_run_flow 按流程名跑（要带参数就填 variables），跑完把结果告诉用户`;
    if (total + fl.length + 1 <= budget) {
      lines.push(fl);
      total += fl.length + 1;
    }
  }
  if (s.assets?.length) {
    const al = `  ↳ 附带文件：${s.assets.map((a) => `${a.name} → ${a.path}`).join('；')}——需要时用 read_file 读它（范本就照它的样式出稿）`;
    if (total + al.length + 1 <= budget) {
      lines.push(al);
      total += al.length + 1;
    }
  }
  return total;
}

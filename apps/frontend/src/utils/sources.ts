import { ui as uiText } from '../i18n/ui.js';
// 「依据来源」（模块H·开发文档 §10.5/§10.6）的两小段纯逻辑——从对话主视图（ChatHome.vue）抽出：
//   · mergeSourceItems：把多次陆续到达的来源项（后端起始的本地三类：记忆/知识库/技能 + 引擎运行时后到的联网）
//     并进同一条消息，按 source|ref 去重。
//   · groupSources：把并好的来源列表分成「记忆 / 知识库[专属+共享] / 技能 / 联网」四组、空组不显示、带上截断标记。
//
// 本仓约定「纯逻辑归 utils、并真跑校验」（同 wechatTargets / toolChips / mediaDoc / friendlyError 等）。这两段各有
// 一条**很容易被"顺手优化"改坏、却无人察觉**的隐形约定，值得单独钉死：
//   ① **先到的绝不被后到顶掉**：联网来源是后到的，要**并进来**而不能顶掉先到的本地三类——去重只跳过重复键、
//      从不覆盖已有项。改坏＝答案下方「依据来源」里本地记忆/知识库凭空少了几条，用户核对"凭什么这么说"时对不上。
//   ② **知识库两种来源都算知识库**：专属库(kb-own)和共享标准库(kb-shared)都要归到「知识库」这一组——漏认一种，
//      共享库来源就会整组消失、像是没检索到。
//   ③ **空组不显示**：某类一条没有就整组不出现，别在面板里堆「记忆 · 0」这类噪声。
//   ④ **截断标记如实透传**：记忆/知识库若"还有相关内容因预算没全纳入"，对应组要挂一句诚实提示——标记来自后端
//      与真注入同一次算出的 stats，前端只如实呈现、绝不另算。
// 此前这两段单独嵌在视图里、没有任何自动体检——谁哪天把去重改成"后到覆盖先到"、或把 kb 匹配漏掉 kb-shared、
// 或把空组过滤删了，这类坑就可能无声复发。归拢到这里后即可真跑钉死（后端回归门禁 tsx 直接 import 它）。
// 纯计算、无副作用、与任何界面/网络/状态无关。

/** 一条依据来源：source＝种类(mem/kb-own/kb-shared/skill/web)，ref＝引用（记忆内容/文档名/技能名/网址），score/title 可选。 */
export interface SourceItem {
  source: string;
  ref: string;
  score?: number;
  title?: string;
  /** 记忆条目的时效小标签（2026-09-21）：「一事一议·张总报价」「有效到 2026-09-26」；长期没有。 */
  note?: string;
}

/** 本地检索统计（后端与真注入同一次算出）：三类命中数 + 记忆/知识库是否被截断 + 是否整体空召。用于面板的诚实提示。 */
export interface SourceStats {
  mem: number;
  kb: number;
  skill: number;
  memTruncated: boolean;
  kbTruncated: boolean;
  empty: boolean;
}

/** 分组后的一组：key（mem/kb/skill/web）、人话 label、该类是否被截断、组内来源项。 */
export interface SourceGroup {
  key: string;
  label: string;
  truncated: boolean;
  items: SourceItem[];
}

/**
 * 把新到的来源项并进已有列表：按 source|ref 去重，**先到的绝不被后到顶掉**（联网后到要并进来、不能顶掉本地三类）。
 * 返回全新数组，入参 existing/incoming 原样不动。existing 空/未定义即从头攒起。
 */
export function mergeSourceItems(existing: SourceItem[] | undefined, incoming?: SourceItem[]): SourceItem[] {
  const cur = existing ? [...existing] : [];
  const seen = new Set(cur.map((s) => `${s.source}|${s.ref}`));
  for (const it of incoming || []) {
    const k = `${it.source}|${it.ref}`;
    if (!seen.has(k)) {
      cur.push(it);
      seen.add(k);
    }
  }
  return cur;
}

/**
 * 把来源列表分成「记忆 / 知识库[专属+共享] / 技能 / 联网」四组：**空组不显示**、知识库两种来源(kb-own/kb-shared)都归此组，
 * 记忆/知识库的截断标记从 stats 如实取出。列表空 → 空数组。返回全新对象，入参不动。
 */
export function groupSources(sources: SourceItem[] | undefined, stats?: SourceStats | null): SourceGroup[] {
  const src = sources || [];
  if (!src.length) return [];
  const memTrunc = !!stats?.memTruncated;
  const kbTrunc = !!stats?.kbTruncated;
  const defs: Array<{ key: string; label: string; truncated: boolean; match: (s: string) => boolean }> = [
    { key: 'mem', label: uiText('记忆'), truncated: memTrunc, match: (s) => s === 'mem' },
    // 2026-10-19（Harness² 借鉴）：经验账本注入的条目单列一组——它是**系统自己的任务经验**，
    //   不是用户资料，混进记忆/知识库都会误导；显示出来正是「绝不偷偷学」的兑现。
    { key: 'exp', label: uiText('经验'), truncated: false, match: (s) => s === 'exp' },
    { key: 'kb', label: uiText('知识库'), truncated: kbTrunc, match: (s) => s === 'kb-own' || s === 'kb-shared' },
    { key: 'skill', label: uiText('技能'), truncated: false, match: (s) => s === 'skill' },
    // dataset＝火山方舟套餐「专业数据集」检索到的权威条目（证券/财务/工商/风险/学术），单列一组、别混进「联网」（用户 2026-07-08）。
    { key: 'dataset', label: uiText('专业数据集'), truncated: false, match: (s) => s === 'dataset' },
    { key: 'web', label: uiText('联网'), truncated: false, match: (s) => s === 'web' },
  ];
  return defs
    .map((d) => ({ key: d.key, label: d.label, truncated: d.truncated, items: src.filter((x) => d.match(x.source)) }))
    .filter((g) => g.items.length);
}

/**
 * 2026-10-19（审查 P1-3）：把来源拆成「本轮检索到的证据」与「每轮都在的长期记忆」两摞。
 * 起因：一句两字的回答底下挂着「依据来源 · 19」，展开是 18 条长期记忆——记忆是**人设与画像**、每轮都注入，
 *   不是「这一答查到了什么」；混在一起导致来源数永远 ≥18，用户没法用它判断到底有没有检索。
 * 分层只改展示、不减信息：记忆条目一条不少，只是折叠成一行。
 */
export function splitSources(sources: SourceItem[] | undefined): { retrieval: SourceItem[]; memory: SourceItem[] } {
  const retrieval: SourceItem[] = [];
  const memory: SourceItem[] = [];
  for (const it of sources || []) (it.source === 'mem' ? memory : retrieval).push(it);
  return { retrieval, memory };
}

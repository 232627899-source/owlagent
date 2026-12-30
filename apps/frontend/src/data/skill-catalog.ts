/**
 * 推荐技能目录（一键添加）——**数据改走 JSON 按需加载**（2026-10-19 审查 P3-2）。
 *
 * 原先 127 条技能全文（含每个技能的完整提示词）以 TS 常量编进 SkillsPanel 的 chunk（单文件 499 KB）；
 * 这个面板一天开不了几次，却让每次打开都要解析几百 KB。现在：
 *   · 数据在 `public/skill-catalog.json`（服务端静态托管，浏览器缓存），面板打开时 `fetch` 一次；
 *   · SUGGESTIONS 改成 `shallowRef`——数据到位后依赖它的 computed 自动重算，不需要谁手动触发；
 *   · 拉不到就保持空目录（面板照常打开，只是没有推荐），绝不因为一个可选目录把整块弄挂。
 */
import { shallowRef } from 'vue';

export interface SkillSuggestion {
  name: string;
  category: string;
  description: string;
  prompt: string;
  /** 触发信号（入口层·与出厂种子同源自带）：triggers＝触发关键词、examples＝示例问法——一键装齐即带匹配信号，
   *  让「向量大模型 + 严格」灵敏度下也能按口语问法自动触发（缺了只能拿技能名比、相似度卡阈值下不触发）。 */
  triggers?: string;
  examples?: string;
  /** 富层（七位专家技能与出厂种子同源自带；手写技能可不填）：订阅知识/能力标签/步骤/模板——一键装齐即带齐六层、不只装个提示词。 */
  knowledge?: string;
  capabilities?: string[];
  steps?: string[];
  templates?: string;
}

const CATALOG_URL = '/skill-catalog.json';

/** 推荐目录（响应式）：加载前是空数组，加载后整体替换。 */
export const SUGGESTIONS = shallowRef<SkillSuggestion[]>([]);

let inflight: Promise<SkillSuggestion[]> | null = null;

/** 按需拉取目录（并发只发一次；失败保持空目录，面板照常可用）。 */
export function loadSkillCatalog(): Promise<SkillSuggestion[]> {
  if (SUGGESTIONS.value.length) return Promise.resolve(SUGGESTIONS.value);
  if (!inflight) {
    inflight = fetch(CATALOG_URL, { cache: 'force-cache' })
      .then((r) => (r.ok ? r.json() : []))
      .then((list: unknown) => {
        SUGGESTIONS.value = Array.isArray(list) ? (list as SkillSuggestion[]) : [];
        return SUGGESTIONS.value;
      })
      .catch(() => {
        SUGGESTIONS.value = [];
        return SUGGESTIONS.value;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/** 仅测试用：直接灌入目录（Node 里没有浏览器 fetch，测试读 public/skill-catalog.json 灌进来，跑的还是真数据）。 */
export function _seedSkillCatalogForTest(list: SkillSuggestion[]): void {
  SUGGESTIONS.value = list;
}

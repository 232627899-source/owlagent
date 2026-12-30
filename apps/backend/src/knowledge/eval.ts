/**
 * 检索质量评测执行器（《知识库能力升级与优化方案》§14.2/§18.1，2026-08-23）。
 *
 * 跑一次固定评测集（evalset.ts·版本化基线）：把固定语料灌进临时 KnowledgeStore（全新临时目录、绝不碰真数据），
 * 每条用例真调**生产同一条**装配（pickKnowledgeForChat·关键词路确定性、离线可复现），按 mustHit/mustNotHit/noAnswer 判定。
 * 产出逐条结果 + 汇总——回归门禁把「通过数 + 未过清单」整张钉死：检索行为任何漂移当场红（§17.2：不凭主观调阈值）。
 * 向量（语义）路依赖嵌入模型、非确定，不在本基线内（语义路有独立门禁）；本集钉的是**关键词兜底路**的质量地板。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { KnowledgeStore, SHARED_KB_KEY } from './store.js';
import { pickKnowledgeForChat } from './assemble.js';
import { EVALSET_VERSION, EVAL_CORPUS, EVAL_CASES, type EvalCase } from './evalset.js';

export interface EvalOutcome {
  id: string;
  category: EvalCase['category'];
  pass: boolean;
  gap: boolean;
  /** 应召回而没召回的语料 key。 */
  missing: string[];
  /** 不该召回却混进来的语料 key。 */
  unexpected: string[];
  /** 应空召却召回了 → true。 */
  notEmpty: boolean;
  /** 注入块里混进了明令不得出现的字样（T174 负样本：审阅放行 ≠ 把危险内容也注进去）。 */
  leaked: string[];
  /** 本轮实际召回的语料 key（诊断用）。 */
  picked: string[];
}

export interface EvalReport {
  version: string;
  total: number;
  passed: number;
  /** 未过用例 id（含已知缺口；门禁整张钉死）。 */
  failedIds: string[];
  /** 已知缺口数（failedIds 的子集·如实记录不粉饰）。 */
  gapIds: string[];
  outcomes: EvalOutcome[];
}

const EVAL_SPACE = 'eval';

/** 跑整张固定评测集（每次全新临时库；调用方零参数）。 */
export async function runKnowledgeEval(): Promise<EvalReport> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-kb-eval-'));
  try {
    const kb = new KnowledgeStore(dir);
    const byTitle = new Map<string, string>(); // title → corpus key（召回以条目标题为 ref）
    for (const c of EVAL_CORPUS) {
      const space = c.space === 'shared' ? SHARED_KB_KEY : EVAL_SPACE;
      const e = kb.create(space, { title: c.title, content: c.content, tags: c.tags ?? [], enabled: c.enabled !== false } as never);
      if (e && c.review) kb.setRiskReview(space, e.id, true, 'eval-admin'); // T174：管理员审阅放行（非高危条目回 null·无副作用）
      byTitle.set(c.title, c.key);
    }
    const outcomes: EvalOutcome[] = [];
    for (const c of EVAL_CASES) {
      const r = await pickKnowledgeForChat(kb, undefined, EVAL_SPACE, c.query, [], c.shared ? SHARED_KB_KEY : undefined);
      const pickedTitles = r.items.map((i) => i.ref);
      const picked = pickedTitles.map((t) => byTitle.get(t) || t);
      const missing = (c.mustHit || []).filter((k) => !picked.includes(k));
      const unexpected = (c.mustNotHit || []).filter((k) => picked.includes(k));
      const notEmpty = !!c.noAnswer && r.block !== '';
      const leaked = (c.blockMustNotContain || []).filter((sub) => r.block.includes(sub));
      const pass = missing.length === 0 && unexpected.length === 0 && !notEmpty && !leaked.length && !(c.noAnswer && r.items.length > 0);
      outcomes.push({ id: c.id, category: c.category, pass, gap: !!c.gap, missing, unexpected, notEmpty, leaked, picked });
    }
    const failedIds = outcomes.filter((o) => !o.pass).map((o) => o.id);
    return {
      version: EVALSET_VERSION,
      total: outcomes.length,
      passed: outcomes.filter((o) => o.pass).length,
      failedIds,
      gapIds: outcomes.filter((o) => !o.pass && o.gap).map((o) => o.id),
      outcomes,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

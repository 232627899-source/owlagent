/**
 * 经验账本（Harness² 借鉴·2026-10-19）：把「这一轮到底怎么成的 / 怎么砸的」按证据记下来，
 * 下次遇到同类编程任务时**限量注入**，让系统对自己的工作方式有连续记忆。
 *
 * 与「长期记忆」的区别：
 *   · 长期记忆记的是**用户的事**（偏好、事实、一事一议），来源是人说过的；
 *   · 经验账本记的是**系统自己的事**（验证没过 / 中途停止 / 反复重试），来源是作业事件，
 *     每条都带 evidence（哪条命令、哪种结局），**绝不凭模型自觉编经验**。
 *
 * 三条硬口径：
 *   ① 只从确定性信号派生（不做模型总结）——没有证据就不记；
 *   ② 注入限量（最多 3 条、约 480 字），且**只给编程轮**，普通对话零影响；
 *   ③ 注入的内容会作为「依据来源·经验」显示给用户（绝不偷偷学）。
 */

export interface HarnessLesson {
  id: string;
  /** 一句话经验（给模型看的指令式短句）。 */
  text: string;
  /** 证据：哪条命令 / 哪种结局，供人核对（也用于去重）。 */
  evidence: string;
  /** 关键词（用于命中同题）。 */
  tags: string[];
  createdAt: number;
  /** 被注入过几次（供排序与观察，不参与正确性）。 */
  uses: number;
  /** 来自哪次对话（2026-10-19）：证据要能点回去看那一轮到底发生了什么。 */
  convId?: string;
}

/** 单个工作区最多留多少条（超出丢最久没用过的）。 */
export const LESSON_MAX_PER_SCOPE = 200;
/** 单轮注入条数上限。 */
export const LESSON_PICK_LIMIT = 3;
/** 单轮注入总字数上限。 */
export const LESSON_BLOCK_MAX_CHARS = 480;

/** 作业结局里与经验相关的那几个确定性信号。 */
export interface LessonOutcome {
  verifyFailed?: boolean;
  verifyCmd?: string;
  subagentFailed?: number;
  stopped?: boolean;
  /** 结束时还挂着的计划步骤数（doing/pending）。 */
  openPlanSteps?: number;
  /** 同一需求在本端重试过几次（>=2 才记）。 */
  retries?: number;
  /** 本轮的产出/任务一句话（用于抽关键词）。 */
  task?: string;
}

const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'this', 'that', '一个', '一下', '帮我', '给我', '生成', '做一', '请', '的', '了', '要']);

/** 从文本里抽关键词（中英混排，取 2+ 字的词/单词，去停用词，最多 6 个）。 */
export function lessonTags(text: string): string[] {
  const raw = String(text || '').toLowerCase();
  const out: string[] = [];
  // 中文按**二元组**取词（「这个要验证」→ 这个/个要/要验/验证）：中文没有空格，整段切词在纯规则里不可靠，
  //   二元组足够让「验证」「导出」这类关键词命中，又不会把整句当标签。
  for (const run of raw.match(/[\u4e00-\u9fa5]{2,}/g) || []) {
    for (let i = 0; i + 2 <= run.length; i++) {
      const t = run.slice(i, i + 2);
      if (STOP_WORDS.has(t) || out.includes(t)) continue;
      out.push(t);
      if (out.length >= 8) return out;
    }
  }
  for (const t of raw.match(/[a-z0-9_.#-]{3,}/g) || []) {
    if (STOP_WORDS.has(t) || out.includes(t)) continue;
    out.push(t);
    if (out.length >= 8) return out;
  }
  return out;
}

/**
 * 从结局派生经验（纯函数·确定性）：**只认已有登记的事件**。
 *   · 同一需求在对话里重试 ≥2 次 → 「动手前先复述需求」（只数消息，不消费引擎事件）；
 *   · 用户中途停止、且收尾时计划还挂着 doing/pending → 「先做最小可交付」；
 *   · 其余结局（顺利收尾 / 正常完成）→ 空：**顺利不写经验**，免得账本被废话撑满。
 * 说明：验证没过那条规则暂不落地——`coding_verify` 还没进三面清单（闸⑧ 只许降），
 *   不为一条经验去涨缺席棘轮；等它进清单再开。
 */
export function deriveLessons(o: LessonOutcome): Array<{ text: string; evidence: string; tags: string[] }> {
  const out: Array<{ text: string; evidence: string; tags: string[] }> = [];
  const baseTags = lessonTags(o.task || '');
  if ((o.retries || 0) >= 2) {
    out.push({
      text: `同一需求重试 ${o.retries} 次：动手前先用一句话复述需求与产出物，别猜`,
      evidence: `retries=${o.retries}`,
      tags: [...baseTags, '重试', '需求'],
    });
  }
  if (o.stopped && (o.openPlanSteps || 0) > 0) {
    out.push({
      text: '用户中途停止时，先把最小可交付做完再扩展（别停在半截计划上）',
      evidence: `stopped=true openPlanSteps=${o.openPlanSteps}`,
      tags: [...baseTags, '停止', '最小可交付'],
    });
  }
  if (o.verifyFailed) {
    const cmdHint = o.verifyCmd ? `（命令：${String(o.verifyCmd).trim().slice(0, 56)}）` : '';
    out.push({
      text: `交付前必须先跑通验证并修完报错再结束${cmdHint}`,
      evidence: `verifyFailed=true${o.verifyCmd ? ' cmd=' + String(o.verifyCmd).trim().slice(0, 72) : ''}`,
      tags: [...baseTags, '验证', 'verify', '测试'],
    });
  }
  if ((o.subagentFailed || 0) > 0) {
    out.push({
      text: '并行拆分子任务时写清目标文件与验收条件，子任务失败后在主流程兜底核查',
      evidence: `subagentFailed=${o.subagentFailed}`,
      tags: [...baseTags, '子任务', '拆分'],
    });
  }
  return out;
}

/** 命中分：query 的关键词在经验文本/标签里出现的次数（0＝不相关，绝不硬塞）。 */
export function scoreLesson(l: HarnessLesson, queryTags: string[]): number {
  if (!queryTags.length) return 0;
  const hay = (l.text + ' ' + l.tags.join(' ')).toLowerCase();
  let n = 0;
  for (const t of queryTags) if (t && hay.includes(t.toLowerCase())) n += 1;
  return n;
}

/** 挑本轮要注入的经验：先按命中分降序，再按最近使用排序；只取有命中的。 */
export function pickLessons(list: HarnessLesson[], query: string, limit = LESSON_PICK_LIMIT): HarnessLesson[] {
  const qt = lessonTags(query);
  const scored = (list || [])
    .map((l) => ({ l, s: scoreLesson(l, qt) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || (b.l.createdAt || 0) - (a.l.createdAt || 0));
  return scored.slice(0, Math.max(0, limit)).map((x) => x.l);
}

/** 渲染注入块；超字数上限就少给几条（绝不在半句处截断）。 */
export function renderLessonsBlock(list: HarnessLesson[]): string {
  if (!list || !list.length) return '';
  const head = '【经验·来自你自己过往的任务记录（有证据、可核对）】';
  const lines: string[] = [];
  let used = head.length;
  for (const l of list) {
    const line = `- ${l.text}`;
    if (used + line.length + 1 > LESSON_BLOCK_MAX_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length ? `${head}\n${lines.join('\n')}` : '';
}

/** 账本落盘形状（v2）：经验列表按 scope 分桶 + 关掉注入的 scope 名单。 */
export interface LessonsFile {
  lessons: Record<string, HarnessLesson[]>;
  /** 关掉「参考经验」的工作区（用户主动关 = 既不记也不注入）。 */
  disabled: string[];
}

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * 账本存储（每工作区一份，落 <appDataRoot>/harness/lessons.json）：
 *   · 同一句经验（text 归一后同 hash）**只留一条**，重复只更新证据与时间；
 *   · 每工作区最多 200 条，超出丢「最久没用过」的；
 *   · 文件坏了当作空账本（绝不影响启动与对话）。
 */
export class HarnessLessonStore {
  private file: string;
  private data: LessonsFile = { lessons: {}, disabled: [] };

  constructor(root: string) {
    this.file = path.join(root, 'harness', 'lessons.json');
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object') {
        const anyParsed = parsed as { lessons?: unknown; disabled?: unknown };
        if (anyParsed.lessons && typeof anyParsed.lessons === 'object') {
          this.data = { lessons: anyParsed.lessons as Record<string, HarnessLesson[]>, disabled: Array.isArray(anyParsed.disabled) ? anyParsed.disabled.map(String) : [] };
        } else {
          // v1（直接是 scope→数组）→ 迁移
          this.data = { lessons: parsed as Record<string, HarnessLesson[]>, disabled: [] };
        }
      }
    } catch {
      this.data = { lessons: {}, disabled: [] };
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.data), 'utf8');
    } catch {
      /* 落盘失败绝不影响主链：本进程内仍可用 */
    }
  }

  list(scope: string): HarnessLesson[] {
    return [...(this.data.lessons[scope] || [])];
  }

  /** 记一条；返回 true＝新增，false＝同句已存在（只更新证据/时间）。 */
  record(scope: string, l: { text: string; evidence: string; tags?: string[]; convId?: string }, now = Date.now()): boolean {
    const text = String(l.text || '').trim();
    if (!text) return false;
    const id = 'lsn-' + crypto.createHash('sha1').update(scope + '|' + text).digest('hex').slice(0, 12);
    const arr = this.data.lessons[scope] || (this.data.lessons[scope] = []);
    const hit = arr.find((x) => x.id === id);
    if (hit) {
      hit.evidence = String(l.evidence || hit.evidence);
      if (l.convId) hit.convId = l.convId;
      hit.createdAt = now;
      this.save();
      return false;
    }
    arr.push({ id, text, evidence: String(l.evidence || ''), tags: (l.tags || []).slice(0, 8), createdAt: now, uses: 0, ...(l.convId ? { convId: l.convId } : {}) });
    if (arr.length > LESSON_MAX_PER_SCOPE) {
      arr.sort((a, b) => (a.uses || 0) - (b.uses || 0) || a.createdAt - b.createdAt);
      arr.splice(0, arr.length - LESSON_MAX_PER_SCOPE);
    }
    this.save();
    return true;
  }

  remove(scope: string, id: string): boolean {
    const arr = this.data.lessons[scope] || [];
    const i = arr.findIndex((x) => x.id === id);
    if (i < 0) return false;
    arr.splice(i, 1);
    this.save();
    return true;
  }

  /** 清空某个工作区的经验（用户在面板上「全部删除」）。返回删了几条。 */
  removeAll(scope: string): number {
    const n = (this.data.lessons[scope] || []).length;
    if (n) {
      delete this.data.lessons[scope];
      this.save();
    }
    return n;
  }

  /** 这个工作区还开着「参考经验」吗？（关掉＝既不记也不注入） */
  isEnabled(scope: string): boolean {
    return !this.data.disabled.includes(scope);
  }

  /** 开/关「参考经验」：关掉后不再记录、也不再注入（已记的条目保留，随时可再打开）。返回是否真的变了。 */
  setEnabled(scope: string, enabled: boolean): boolean {
    const has = this.data.disabled.includes(scope);
    if (enabled && !has) return false;
    if (!enabled && has) return false;
    this.data.disabled = enabled ? this.data.disabled.filter((x) => x !== scope) : [...this.data.disabled, scope];
    this.save();
    return true;
  }

  /** 挑本轮注入的经验，并给命中项记一次 uses（供后续排序）。 */
  pick(scope: string, query: string, limit = LESSON_PICK_LIMIT): HarnessLesson[] {
    const picked = pickLessons(this.list(scope), query, limit);
    if (picked.length) {
      for (const p of picked) {
        const hit = (this.data.lessons[scope] || []).find((x) => x.id === p.id);
        if (hit) hit.uses = (hit.uses || 0) + 1;
      }
      this.save();
    }
    return picked;
  }
}


import { ui as uiText } from '../i18n/ui.js';
/**
 * 输入框辅助纯逻辑（2026-11-22 桌面编码体验升级）：
 *   1. `/` 斜杠快捷指令与已启用技能检索；
 *   2. `@` 工作区文件引用解析、合并排序与光标处插入；
 *   3. 空框/单行 `↑` / `↓` 历史提问回溯。
 * 纯函数、零 DOM/Vue 依赖，单测可直接 import 验证。
 */

export interface SlashSkillCandidate {
  id?: string;
  name: string;
  description?: string;
  triggers?: string;
  prompt: string;
  enabled?: boolean;
  pinned?: boolean;
}

export interface SlashItem {
  kind: 'command' | 'skill';
  key: string;
  trigger: string;
  label: string;
  hint: string;
  skill?: { id?: string; name: string; prompt: string };
}

export interface ComposerTrigger {
  mode: 'slash' | 'mention';
  query: string;
  start: number;
  end: number;
}

export interface MentionFileItem {
  path: string;
  recent: boolean;
}

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<SlashItem> = [
  { kind: 'command', key: 'new', trigger: '/new', get label() { return uiText('新建对话'); }, get hint() { return uiText('开启一条全新对话'); } },
  { kind: 'command', key: 'diff', trigger: '/diff', get label() { return uiText('改动总览'); }, get hint() { return uiText('查看本次对话改过的全部文件，逐个对比或批量还原'); } },
  { kind: 'command', key: 'workbench', trigger: '/workbench', get label() { return uiText('对话工作台'); }, get hint() { return uiText('查看任务进度、生成文件和对话目录'); } },
  { kind: 'command', key: 'minimal', trigger: '/minimal', get label() { return uiText('切换极简模式'); }, get hint() { return uiText('开关极简直答（跳过自动注入、降低推理档）'); } },
  { kind: 'command', key: 'models', trigger: '/models', get label() { return uiText('模型配置'); }, get hint() { return uiText('打开模型与服务商配置面板'); } },
  { kind: 'command', key: 'lessons', trigger: '/lessons', get label() { return uiText('经验账本'); }, get hint() { return uiText('查看或删除系统记录的编程任务经验'); } },
  { kind: 'command', key: 'skills', trigger: '/skills', get label() { return uiText('技能管理'); }, get hint() { return uiText('打开技能面板，新建或管理常用技能'); } },
];

/**
 * 识别光标处的 `/` 指令或 `@` 文件提及触发器。
 * - `/` 只在整段输入最开头（允许前导空格）且光标仍在首个词内时触发，不误伤路径 `/api/chat` 或网址。
 * - `@` 在行首或空白/常见左标点之后触发，直到光标前不含空白与第二个 `@`（不误伤邮箱 `a@b.com`）。
 */
export function detectComposerTrigger(text: string, cursor: number): ComposerTrigger | null {
  const pos = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, pos);

  const slashMatch = /^(\s*)\/([^\s/]*)$/.exec(before);
  if (slashMatch) {
    const leadLen = slashMatch[1].length;
    const afterRest = text.slice(pos);
    const tailWord = /^[^\s]*/.exec(afterRest)?.[0] || '';
    // 光标移回路径开头时也检查后半段，避免把 /new/notes 当成新建对话。
    if (tailWord.includes('/')) return null;
    return {
      mode: 'slash',
      query: slashMatch[2],
      start: leadLen,
      end: pos + tailWord.length,
    };
  }

  // 往左找最近一个未闭合的 @
  let atIdx = -1;
  for (let i = pos - 1; i >= 0; i--) {
    const ch = before[i];
    if (/\s/.test(ch)) break;
    if (ch === '@') {
      const prev = i > 0 ? before[i - 1] : '';
      if (i === 0 || /[\s([{'"“‘，。；：、]/.test(prev)) {
        atIdx = i;
      }
      break;
    }
  }
  if (atIdx >= 0) {
    const query = before.slice(atIdx + 1);
    if (!query.includes('@') && query.length <= 120) {
      const afterRest = text.slice(pos);
      const tailToken = /^[^\s,，。；：)"'\]}]*/.exec(afterRest)?.[0] || '';
      return {
        mode: 'mention',
        query,
        start: atIdx,
        end: pos + tailToken.length,
      };
    }
  }

  return null;
}

function scoreField(hay: string, needle: string): number {
  if (!needle) return 1;
  const h = hay.toLowerCase();
  if (h === needle) return 120;
  if (h.startsWith(needle)) return 90;
  const idx = h.indexOf(needle);
  if (idx >= 0) return 60 - Math.min(idx, 30);
  // 按字符顺序子序列兜底（如 /wb 命中 /workbench）
  let qi = 0;
  for (let i = 0; i < h.length && qi < needle.length; i++) {
    if (h[i] === needle[qi]) qi++;
  }
  return qi === needle.length ? 25 : 0;
}

/** 匹配 `/` 候选：内置快捷指令 + 已启用的技能（置顶优先），最多返回 limit 条。 */
export function matchSlashItems(
  query: string,
  skills: ReadonlyArray<SlashSkillCandidate>,
  limit = 10,
): SlashItem[] {
  const q = query.trim().toLowerCase();
  const scored: Array<{ score: number; item: SlashItem }> = [];

  for (const cmd of BUILTIN_SLASH_COMMANDS) {
    const keyPart = cmd.trigger.slice(1);
    const s = q
      ? Math.max(scoreField(keyPart, q), scoreField(cmd.label, q), scoreField(cmd.hint, q) > 40 ? 40 : 0)
      : 80;
    if (s > 0) scored.push({ score: s + 10, item: cmd });
  }

  for (const sk of skills) {
    if (sk.enabled === false || !sk.name || !sk.prompt?.trim()) continue;
    const s = q
      ? Math.max(
          scoreField(sk.name, q),
          sk.triggers ? scoreField(sk.triggers, q) - 5 : 0,
          sk.description ? (scoreField(sk.description, q) > 40 ? 35 : 0) : 0,
        )
      : 60;
    if (s > 0) {
      scored.push({
        score: s + (sk.pinned ? 8 : 0),
        item: {
          kind: 'skill',
          key: 'skill:' + (sk.id || sk.name),
          trigger: '/' + sk.name,
          label: sk.name,
          hint: (sk.description || sk.prompt).replace(/\s+/g, ' ').trim().slice(0, 60),
          skill: { id: sk.id, name: sk.name, prompt: sk.prompt },
        },
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label));
  return scored.slice(0, Math.max(1, limit)).map((x) => x.item);
}

export function normalizeMentionPath(p: string): string {
  return String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

/** 合并「本次对话改过的文件」与「工作区搜索结果」：去重、改动文件置顶、按查询打分。 */
export function mergeMentionFiles(
  query: string,
  changedPaths: ReadonlyArray<string>,
  workspacePaths: ReadonlyArray<string>,
  limit = 12,
): MentionFileItem[] {
  const q = normalizeMentionPath(query).toLowerCase();
  const seen = new Set<string>();
  const out: Array<{ score: number; item: MentionFileItem }> = [];

  const addCandidate = (rawPath: string, recent: boolean, rankIdx: number) => {
    const clean = normalizeMentionPath(rawPath);
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const base = clean.split('/').pop() || clean;
    let s = recent ? 50 : 20;
    if (q) {
      const bs = scoreField(base, q);
      const ps = scoreField(clean, q);
      const best = Math.max(bs > 0 ? bs + 15 : 0, ps);
      if (best <= 0) return;
      s += best;
    } else {
      s += Math.max(0, 20 - rankIdx);
    }
    out.push({ score: s, item: { path: clean, recent } });
  };

  changedPaths.forEach((p, idx) => addCandidate(p, true, idx));
  workspacePaths.forEach((p, idx) => addCandidate(p, false, idx));

  out.sort((a, b) => b.score - a.score || a.item.path.length - b.item.path.length);
  return out.slice(0, Math.max(1, limit)).map((x) => x.item);
}

/** 把选中的文件路径插回输入框 `@...` 区间，并在末尾自动留一个空格便于继续打字。 */
export function applyMentionInsertion(
  text: string,
  start: number,
  end: number,
  filePath: string,
): { text: string; cursor: number } {
  const clean = normalizeMentionPath(filePath);
  const token = /\s/.test(clean) ? `@"${clean}"` : `@${clean}`;
  const after = text.slice(end);
  const needSpace = !after.startsWith(' ');
  const inserted = token + (needSpace ? ' ' : '');
  const nextText = text.slice(0, start) + inserted + after;
  return {
    text: nextText,
    cursor: start + inserted.length,
  };
}

/**
 * 提取本对话最近发过的用户提问（去重相邻重复、过滤空串，按旧→新返回），供输入框 `↑`/`↓` 回溯。
 */
export function collectUserPromptHistory(
  messages: ReadonlyArray<{ role?: string; content?: string }>,
  maxItems = 50,
): string[] {
  const list: string[] = [];
  for (const m of messages) {
    if (m.role !== 'user') continue;
    const txt = String(m.content || '').trim();
    if (!txt) continue;
    if (list[list.length - 1] !== txt) list.push(txt);
  }
  return list.length > maxItems ? list.slice(list.length - maxItems) : list;
}

/**
 * `↑` / `↓` 历史提问回溯状态迁移：
 * - `index = -1` 表示当前停在用户自己的草稿上；
 * - 按 `↑` 从最新一条用户提问往前翻，首次进入回溯时把当前草稿存进 `savedDraft`；
 * - 按 `↓` 往后翻，翻过最后一条即恢复 `savedDraft`（不丢刚打了一半的字）。
 */
export function stepPromptHistory(
  history: ReadonlyArray<string>,
  index: number,
  direction: 'up' | 'down',
  currentInput: string,
  savedDraft: string,
): { index: number; text: string; savedDraft: string } | null {
  if (!history.length) return null;
  if (direction === 'up') {
    if (index < 0) {
      if (currentInput.includes('\n') && currentInput.trim().length > 0) return null;
      const nextIdx = history.length - 1;
      return { index: nextIdx, text: history[nextIdx], savedDraft: currentInput };
    }
    if (index === 0) return { index: 0, text: history[0], savedDraft };
    const nextIdx = index - 1;
    return { index: nextIdx, text: history[nextIdx], savedDraft };
  }
  if (index < 0) return null;
  if (index >= history.length - 1) {
    return { index: -1, text: savedDraft, savedDraft: '' };
  }
  const nextIdx = index + 1;
  return { index: nextIdx, text: history[nextIdx], savedDraft };
}

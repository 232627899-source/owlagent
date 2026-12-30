import { ui as uiText } from '../i18n/ui.js';
import type { ChannelMessage } from '../api/channels';

type Envelope = NonNullable<ChannelMessage['envelope']>;
export type ChannelSteps = NonNullable<Envelope['codingPlan']>['steps'];
export type ChannelTask = {
  key: string;
  at: number;
  title: string;
  steps: ChannelSteps;
  statuses: string[];
  tools: NonNullable<Envelope['toolCalls']>;
  skills: string[];
  files: { name: string; url: string; kind: 'image' | 'file' }[];
};

// 文件卡属于同一轮最近的回复。新问题或下一条有过程的回复开始新的分组。
export function channelTasks(messages: ChannelMessage[]): ChannelTask[] {
  const tasks: ChannelTask[] = [];
  let title = '';
  let task: ChannelTask | undefined;
  for (const m of messages) {
    if (m.direction === 'in') {
      title = m.text?.trim().replace(/\s+/g, ' ') || m.fileName || '';
      task = undefined;
      continue;
    }
    const { codingPlan, statuses = [], toolCalls = [], skills = [] } = m.envelope ?? {};
    const steps = codingPlan?.steps ?? [];
    if (steps.length || statuses.length || toolCalls.length || skills.length) {
      task = {
        key: m.id, at: m.ts, title: title || uiText('任务'), steps, statuses, tools: toolCalls,
        skills: skills.map(s => s.name || uiText('未命名技能')), files: [],
      };
      tasks.push(task);
    }
    if (task && m.url && (m.kind === 'file' || m.kind === 'image')) {
      task.files.push({ kind: m.kind, url: m.url, name: m.fileName || (m.kind === 'image' ? uiText('图片') : uiText('文件')) });
    }
  }
  return tasks.slice(-30).reverse();
}

// 接口只返回 JSON 数据。逐项比较，避免每轮都把长消息和技能正文重新序列化。
function sameChannelData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameChannelData(item, b[i]));
  }
  if (Array.isArray(b)) return false;
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && sameChannelData(left[key], right[key]));
}

// 历史消息的计划、引用和反馈也可能单独更新。
export function sameMessages(a: ChannelMessage[], b: ChannelMessage[]): boolean {
  return sameChannelData(a, b);
}

/**
 * 外部通道记录·消息检索（2026-10-19 从 ChannelRecordsView 抽出）：纯函数，模板里只调它。
 *
 * 一次搜索要同时看几处（漏一处＝用户搜不到自己明明看到过的字）：
 *   正文、思考、工具、附件、任务步骤、阶段记录和技能。
 * 空查询＝原样返回（不过滤，也不复制数组——调用方只读）。
 */
export interface ChannelSearchMessage {
  text?: string;
  fileName?: string;
  envelope?: {
    think?: string;
    codingPlan?: { steps: ChannelSteps };
    statuses?: string[];
    skills?: Array<{ name?: string }>;
    toolCalls?: Array<{ name?: string; summary?: string }>;
  };
}

export function matchChannelMessage(m: ChannelSearchMessage, query: string): boolean {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  if ((m.text || '').toLowerCase().includes(q)) return true;
  if ((m.envelope?.think || '').toLowerCase().includes(q)) return true;
  if (m.envelope?.toolCalls?.some((t) => (t.name || '').toLowerCase().includes(q) || (t.summary || '').toLowerCase().includes(q))) return true;
  if (m.envelope?.codingPlan?.steps?.some(st => st.text?.toLowerCase().includes(q) || st.note?.toLowerCase().includes(q))) return true;
  if (m.envelope?.statuses?.some(st => st.toLowerCase().includes(q))) return true;
  if (m.envelope?.skills?.some(sk => sk.name?.toLowerCase().includes(q))) return true;
  if ((m.fileName || '').toLowerCase().includes(q)) return true;
  return false;
}

export function filterChannelMessages<T extends ChannelSearchMessage>(messages: T[], query: string): T[] {
  const q = String(query || '').trim();
  if (!q) return messages;
  return messages.filter((m) => matchChannelMessage(m, q));
}

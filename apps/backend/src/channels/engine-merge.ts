/**
 * 通道侧两轮结果的合并（2026-10-21）：计划没做完时自动再跑一轮，两轮的产出必须**只增不失**。
 *
 * 为什么单独拎出来：这段逻辑一旦漏并一个字段，就等于「续跑反而丢东西」——比不续更糟。
 * 纯函数、逐字段列清，单测按字段钉着。
 */
import { mergeUsageBits } from '../chat/usage-collect.js';

type AnyRec = Record<string, unknown>;

function cat<T>(a?: T[], b?: T[]): T[] | undefined {
  const all = [...(a || []), ...(b || [])];
  return all.length ? all : undefined;
}

/** 合并两轮：标量以「后一轮」为准（它是最新状态），数组一律拼接，用量相加。 */
export function mergeChatRounds(prev: AnyRec, next: AnyRec): AnyRec {
  const out: AnyRec = { ...next };
  const textParts = [prev.text, next.text].filter((t): t is string => typeof t === 'string' && t.trim().length > 0);
  out.text = textParts.join(String.fromCharCode(10, 10));
  for (const key of [
    'files', 'images', 'videos', 'memories', 'forgets', 'schedules', 'skillWrites',
    'knowledgeWrites', 'todos', 'kbTaskStarts', 'bigdataCalls', 'sources', 'toolCalls', 'statuses', 'mcpStatus',
  ]) {
    const merged = cat(prev[key] as unknown[] | undefined, next[key] as unknown[] | undefined);
    if (merged) out[key] = merged;
  }
  const models = [...new Set([...((prev.localModels as string[] | undefined) || []), ...((next.localModels as string[] | undefined) || [])])];
  if (models.length) out.localModels = models;
  const usage = mergeUsageBits(prev.usage as Parameters<typeof mergeUsageBits>[0], next.usage as Parameters<typeof mergeUsageBits>[1]);
  if (usage) out.usage = usage;
  if (prev.kbTaskCancel || next.kbTaskCancel) out.kbTaskCancel = true;
  return out;
}
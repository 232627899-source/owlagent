import { createLogger } from '../core/logger.js';
import { saveSkillFromChat } from '../skills/chatsave.js';
import type { SkillsStore } from '../skills/store.js';
import type { KnowledgeStore } from '../knowledge/store.js';
import type { KnowledgeVectorIndex } from '../knowledge/vector-store.js';
import type { JobsStore } from '../jobs/store.js';
import { gatewayCreateBatchId, gatewayCreateEntries, gatewayCreateFailureNote, supersedeMissNote } from '../knowledge/gateway.js';

const log = createLogger('chat-jobs');

export interface ChatToolJob {
  id: string;
  username: string;
  workspaceKey: string;
}

export function handleSkillEvent(line: string, job: ChatToolJob, store?: SkillsStore): boolean {
  if (!store || !line.includes('"skill"')) return false;
  try {
    const ev = JSON.parse(line) as { type?: string; name?: string; prompt?: string; category?: string; description?: string };
    if (ev.type !== 'skill' || !ev.name || !ev.prompt) return false;
    const result = saveSkillFromChat(store, job.workspaceKey, { name: ev.name, prompt: ev.prompt, category: ev.category, description: ev.description });
    log.info(`用户 ${job.username}（工作区 ${job.workspaceKey}）经对话${result?.updated ? '更新已有技能' : '创建技能'}「${ev.name}」（${result ? '成功' : '失败/超上限'}）`);
    return true;
  } catch {
    return false;
  }
}

export function handleKnowledgeEvent(
  line: string,
  job: ChatToolJob,
  knowledge: KnowledgeStore | undefined,
  knowledgeVec: KnowledgeVectorIndex | undefined,
  emit: (json: string) => void,
): boolean {
  if (!knowledge || !line.includes('"knowledge"')) return false;
  try {
    const ev = JSON.parse(line) as { type?: string; id?: string; title?: string; content?: string; tags?: string[]; source?: string; supersedes?: string };
    if (ev.type !== 'knowledge' || !ev.title || !ev.content) return false;
    const input = {
      title: ev.title,
      content: ev.content,
      tags: Array.isArray(ev.tags) ? ev.tags : [],
      source: ev.source,
      ...(typeof ev.supersedes === 'string' && ev.supersedes ? { supersedes: ev.supersedes.slice(0, 80) } : {}),
      ...(typeof ev.id === 'string' && ev.id ? { id: ev.id.slice(0, 40) } : {}),
    };
    const scope = { account: job.username, workspaceKey: job.workspaceKey, channel: 'web' as const };
    const result = gatewayCreateEntries({ knowledge, vectorIndex: knowledgeVec }, scope, input, {
      batchId: gatewayCreateBatchId(`web:${job.id}`, input),
    });
    const miss = supersedeMissNote(input, result.entries[0] || null);
    if (miss) emit(JSON.stringify({ type: 'delta', text: `\n（${miss}）` }));
    if (result.complete) {
      log.info(`用户 ${job.username} 经对话把「${ev.title}」完整存入知识库（${result.total} 块，workspace=${job.workspaceKey}）`);
    } else {
      log.warn(`用户 ${job.username} 经对话入库「${ev.title}」不完整：${result.entries.length}/${result.total}`);
      emit(JSON.stringify({ type: 'delta', text: `\n（${gatewayCreateFailureNote(input, result)}。）` }));
    }
    return true;
  } catch {
    return false;
  }
}

export function handleTodoEvent(line: string, job: ChatToolJob, store?: JobsStore): boolean {
  if (!store || !line.includes('"todo"')) return false;
  try {
    const ev = JSON.parse(line) as { type?: string; action?: string; text?: string };
    if (ev.type !== 'todo' || !ev.action || !ev.text) return false;
    if (ev.action === 'add') store.addManualTask(job.workspaceKey, ev.text);
    else if (ev.action === 'done') store.completeManualTask(job.workspaceKey, ev.text);
    else if (ev.action === 'remove') store.removeManualTask(job.workspaceKey, ev.text);
    else return true;
    log.info(`用户 ${job.username} 经对话管理待办（${ev.action}：${ev.text.slice(0, 40)}）→ 定时任务·手动项`);
    return true;
  } catch {
    return false;
  }
}

export function handleConfirmEvent(
  line: string,
  job: ChatToolJob & { convId: string },
  setPending: (key: string, value: string, kind: 'shell' | 'operate') => void,
  emit: (json: string) => void,
): boolean {
  if (!line.includes('"confirm"')) return false;
  try {
    const ev = JSON.parse(line) as { type?: string; command?: string; kind?: string; fingerprint?: string; action?: string; human?: string; title?: string; risk?: string };
    if (ev.type === 'confirm' && ev.kind === 'operate' && ev.fingerprint) {
      setPending(`${job.workspaceKey}:${job.convId}`, ev.fingerprint, 'operate');
      emit(JSON.stringify({ type: 'confirm', kind: 'operate', fingerprint: ev.fingerprint, action: ev.action, human: ev.human, title: ev.title, risk: ev.risk }));
      return true;
    }
    if (ev.type === 'confirm' && ev.command) {
      setPending(`${job.workspaceKey}:${job.convId}`, ev.command, 'shell');
      emit(JSON.stringify({ type: 'confirm', command: ev.command, title: ev.title, risk: ev.risk }));
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

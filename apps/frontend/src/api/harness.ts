// 经验账本（Harness² 借鉴·2026-10-19）：查看 / 删除——注入的每一条都必须能看能删。
import { authHeaders } from './client';

export interface HarnessLesson {
  id: string;
  text: string;
  evidence: string;
  tags: string[];
  createdAt: number;
  uses: number;
  /** 来自哪次对话（点得回去看那一轮）。 */
  convId?: string;
}

export async function listLessons(): Promise<{ lessons: HarnessLesson[]; enabled: boolean }> {
  const r = await fetch('/api/harness/lessons', { headers: authHeaders() });
  if (!r.ok) throw new Error(String(r.status));
  const j = (await r.json()) as { lessons?: HarnessLesson[]; enabled?: boolean };
  return { lessons: j.lessons || [], enabled: j.enabled !== false };
}

export async function deleteLesson(id: string): Promise<void> {
  const r = await fetch('/api/harness/lessons/' + encodeURIComponent(id), { method: 'DELETE', headers: authHeaders() });
  if (!r.ok) throw new Error(String(r.status));
}

/** 开/关「参考经验」：关掉后既不记也不注入（已记的条目保留）。 */
export async function setLessonsEnabled(enabled: boolean): Promise<boolean> {
  const r = await fetch('/api/harness/lessons/enabled', {
    method: 'POST',
    headers: { ...authHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
  if (!r.ok) throw new Error(String(r.status));
  const j = (await r.json()) as { enabled?: boolean };
  return j.enabled !== false;
}

/** 全部删除（面板「全部删除」）。返回删了几条。 */
export async function deleteAllLessons(): Promise<number> {
  const r = await fetch('/api/harness/lessons', { method: 'DELETE', headers: authHeaders() });
  if (!r.ok) throw new Error(String(r.status));
  const j = (await r.json()) as { removed?: number };
  return j.removed || 0;
}

import { ui as uiText } from '../i18n/ui.js';
import { ref, type Ref } from 'vue';
import { cancelKbTask, deleteKbTask, listKbTasks, resumeKbTask, type KbTask } from '../api/kbtask';
import { createTaskFeed, withBusy } from './kbcompileops';

/** 能不能续跑：暂停、中止、出错的都能从断点接着来；做完的，只有几批没整理成、断点还留着的才能。 */
export function canResumeKbTask(t: Pick<KbTask, 'status' | 'retryable'>): boolean {
  return t.status === 'paused' || t.status === 'cancelled' || t.status === 'error' || (t.status === 'done' && t.retryable === true);
}

export function kbTaskStatusText(t: Pick<KbTask, 'status' | 'phase' | 'retryable'>): string {
  if (t.status === 'running') return t.phase === 'reducing' ? uiText('汇总中') : uiText('整理中');
  if (t.status === 'done') return t.retryable ? uiText('已入库，缺几批') : uiText('已入库');
  return { paused: '已暂停', error: '出错', cancelled: '已中止' }[t.status];
}

const kbTaskApi = { list: listKbTasks, cancel: cancelKbTask, resume: resumeKbTask, remove: deleteKbTask };

/** 在对话里让 AI 整理的文件夹（整理完直接入库，和面板表单发起的出 Word 那种是两回事）：列表和中止、续跑、删除。 */
export function useKbTasks(error: Ref<string>, api: typeof kbTaskApi = kbTaskApi) {
  const { kbTasks: tasks, load, dispose, loadError } = createTaskFeed(async () => (await api.list()).tasks);
  const busy = ref(false);
  const confirmDel = ref('');
  const act = (fn: () => Promise<unknown>, failMsg: string): Promise<void> => withBusy(busy, error, async () => {
    await fn();
    confirmDel.value = '';
    await load(true);
  }, failMsg);
  return {
    tasks, load, dispose, loadError, busy, confirmDel,
    cancel: (id: string) => act(() => api.cancel(id), uiText('中止失败')),
    resume: (id: string) => act(() => api.resume(id), uiText('续跑失败')),
    remove: (id: string) => act(() => api.remove(id), uiText('删除失败')),
  };
}

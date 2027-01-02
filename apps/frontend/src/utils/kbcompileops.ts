import { ui as uiText } from '../i18n/ui.js';
/**
 * 知识库汇编任务操作组合式（2026-08-25 从 FolderKbBody.vue 与 MaterialsBody.vue 双头归一）：
 * 「批量整理文件夹成知识库」与「微信资料整理成知识库」两个面板的任务区操作原是**逐字节全同**的 10 个函数
 * （路径清洗/类型推断/耗时与状态文案/任务定位高亮/选目录/删/导入/续跑）——同一逻辑只留一处。
 */
import { ref, shallowRef, type Ref } from 'vue';
import { createFocusHighlight } from './focusitem';
import { listKbCompileTasks, type KbCompileOrigin, type KbCompileTask, importKbCompileTask, resumeKbCompileTask, deleteKbCompileTask, cancelKbCompileTask, type KbCompileStatus } from '../api/kbcompile';

/** 组件注入的任务区 refs（两面板同名同形）+ 回调。 */
export interface KbCompileOpsDeps {
  error: Ref<string>;
  picking: Ref<boolean>;
  dest: Ref<string>;
  kbBusy: Ref<boolean>;
  kbConfirmDel: Ref<string>;
  kbHighlightId: Ref<string | null>;
  now: Ref<number>;
  /** 选文件夹：系统窗口或应用内选择框，返回完整路径，取消为空（utils/folderChoice）。 */
  choose: (start?: string) => Promise<string>;
  /** 刷新任务列表（删/导入/续跑后都重拉）。 */
  load: (afterStart?: boolean) => Promise<void> | void;
}

/** 耗时文案：秒/分秒/小时分三档（模块级纯函数·elapsed 与面板共用·测试直接钉它）。 */
export function fmtDur(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return uiText('{0}秒', [s]);
  const m = Math.floor(s / 60);
  if (m < 60) return uiText('{0}分{1}秒', [m, s % 60]);
  return uiText('{0}小时{1}分', [Math.floor(m / 60), m % 60]);
}

/** 任务动作的公共骨架：防连点、置忙、清掉上次的错误、失败给人话。 */
export async function withBusy(busy: Ref<boolean>, error: Ref<string>, fn: () => Promise<void>, failMsg: string): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await fn();
  } catch (e) {
    error.value = (e as Error).message || failMsg;
  }
  busy.value = false;
}

/** 建一台汇编任务操作控制器（每面板挂一台；模板照返回件接线）。 */
export function useKbCompileOps(deps: KbCompileOpsDeps) {
  const { error, picking, dest, kbBusy, kbConfirmDel, kbHighlightId, now, load, choose } = deps;
  function cleanPath(p: string): string {
    return p.trim().replace(/^["'“”]+/, '').replace(/["'“”]+$/, '').trim();
  }

  function deriveKbType(name: string): string {
    const n = cleanPath(name);
    if (!n) return uiText('销售');
    const t = n.replace(/[\s·]*(知识库|知識庫|知识手册|知識手冊|手册|手冊|大全|宝典|寶典|word|文档|文件|资料|資料)\s*$/i, '').trim();
    return t || uiText('销售');
  }

  function elapsed(t: { startedAt?: number; finishedAt?: number; updatedAt: number; status: string }): string {
    if (!t.startedAt) return '';
    const end = t.finishedAt || (t.status === 'running' ? now.value : t.updatedAt);
    return fmtDur(end - t.startedAt);
  }

  function kbStatusText(s: KbCompileStatus): string {
    return uiText({ running: '整理中', done: '已生成', error: '出错', cancelled: '已中止' }[s] || s);
  }

  const focusKbTask = createFocusHighlight(kbHighlightId, 'kb-task-');

  async function onBrowse(): Promise<void> {
    if (picking.value) return;
    picking.value = true;
    error.value = '';
    try {
      const path = await choose(cleanPath(dest.value));
      if (path) dest.value = path;
    } finally {
      picking.value = false;
    }
  }

  const withKbBusy = (fn: () => Promise<void>, failMsg: string): Promise<void> => withBusy(kbBusy, error, fn, failMsg);

  async function onKbDelete(id: string): Promise<void> {
    await withKbBusy(async () => {
      await deleteKbCompileTask(id);
      kbConfirmDel.value = '';
      await load();
    }, uiText('删除失败'));
  }

  async function onKbImport(id: string): Promise<void> {
    await withKbBusy(async () => {
      await importKbCompileTask(id);
      await load(); // 导入后 task.kbImported / entriesCreated 已更新，列表会显示「已导入 N 条」
    }, uiText('导入失败'));
  }

  async function onKbResume(id: string): Promise<void> {
    await withKbBusy(async () => {
      await resumeKbCompileTask(id);
      await load(true);
      focusKbTask(id); // 滚到这条并高亮，免得以为没反应又点一次
    }, uiText('继续失败'));
  }

  /** 中止一条在跑的汇编任务（防连点·中止后重拉列表）。 */
  async function onKbCancel(id: string): Promise<void> {
    await withKbBusy(async () => {
      await cancelKbCompileTask(id);
      await load();
    }, uiText('中止失败'));
  }

  return {
    cleanPath,
    deriveKbType,
    elapsed,
    kbStatusText,
    focusKbTask,
    onBrowse,
    onKbDelete,
    onKbImport,
    onKbResume, onKbCancel,
  };
}


/** 输入单位为万字，保留小数，提交前统一换算。 */
export function kbTargetWords(value: number | ''): number | null {
  if (value === '') return 100000;
  if (!Number.isFinite(value) || value < 1 || value > 200) return null;
  return Math.round(value * 10000);
}

/** 某个面板自己的汇编任务列表：按来源筛，没标来源的老任务按有没有源文件夹认。 */
export function createKbTaskFeed(
  origin: KbCompileOrigin,
  onUpdate?: (tasks: KbCompileTask[]) => void,
  fetchTasks = listKbCompileTasks,
) {
  return createTaskFeed(async () => {
    const { tasks } = await fetchTasks(origin);
    return tasks.filter(t => (t.origin ?? (t.sourceDir ? 'folder-kb' : 'materials')) === origin);
  }, onUpdate);
}

/** 共用任务列表。只接受最近一次刷新，慢请求不会覆盖已完成的任务或重复清理上传目录。 */
export function createTaskFeed<T extends { status: string }>(fetchTasks: () => Promise<T[]>, onUpdate?: (tasks: T[]) => void) {
  const kbTasks = shallowRef<T[]>([]);
  const now = ref(Date.now());
  const loadError = ref('');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  let disposed = false;

  async function load(afterStart = false): Promise<void> {
    if (disposed) return;
    clearTimeout(timer);
    const current = ++revision;
    try {
      const next = await fetchTasks();
      if (current !== revision) return;
      kbTasks.value = next;
      loadError.value = '';
      now.value = Date.now();
      onUpdate?.(next);
    } catch (e) {
      if (current === revision) loadError.value = (e as Error).message || uiText('任务列表加载失败');
    }
    if (current === revision && (afterStart || kbTasks.value.some(t => t.status === 'running'))) {
      timer = setTimeout(() => void load(), 2000);
    }
  }
  function dispose(): void {
    disposed = true;
    revision++;
    clearTimeout(timer);
  }
  return { load, dispose, kbTasks, now, loadError };
}

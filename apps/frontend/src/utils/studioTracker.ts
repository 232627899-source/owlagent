import { ref, shallowRef } from 'vue';
import { ui } from '../i18n/ui.js';
import type { StudioJob } from '../api/studio.js';

type ReadJob = (id: string, signal: AbortSignal) => Promise<StudioJob>;
interface TrackingOptions {
  kind: 'text-video' | 'oneclick';
  list: (signal: AbortSignal) => Promise<StudioJob[]>;
  read: ReadJob;
  cancel: ReadJob;
  onUpdate: (job: StudioJob) => void;
  onLost: (message: string) => void;
}

/** 每个面板只跟踪一个作业。关闭页面只取消查看进度，只有明确确认停止才请求后端取消。 */
export function createStudioTracker(opts: TrackingOptions) {
  const job = shallowRef<StudioJob | null>(null);
  const stopping = ref(false);
  const restoring = ref(false);
  const restoreError = ref('');
  let receipt: string | undefined;
  const problem = ref('');
  const paused = ref(false);
  let disposed = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current: AbortController | undefined;

  function clear() {
    clearTimeout(timer);
    timer = undefined;
    current?.abort();
    current = undefined;
  }

  function schedule(ms: number) {
    timer = setTimeout(() => { void check(false); }, ms);
  }

  function accept(next: StudioJob) {
    failures = 0;
    problem.value = '';
    paused.value = false;
    job.value = next;
    opts.onUpdate(next);
    if (next.status === 'running' && !disposed) {
      schedule(typeof document !== 'undefined' && document.hidden ? 8000 : 2000);
    }
  }

  async function check(stop: boolean) {
    const id = job.value?.id;
    if (disposed || !id || job.value?.status !== 'running' || stopping.value) return;
    clear();
    const request = new AbortController();
    current = request;
    stopping.value = stop;
    const deadline = setTimeout(() => request.abort(), 15_000);
    try {
      const next = await (stop ? opts.cancel : opts.read)(id, request.signal);
      if (request !== current || disposed) return;
      if (!next || next.id !== id || next.kind !== opts.kind) {
        throw Object.assign(new Error(ui('任务已变更，请重新打开创作台。')), { status: 409 });
      }
      accept(next);
    } catch (e) {
      if (request !== current || disposed) return;
      const status = (e as { status?: number })?.status;
      if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        job.value = null;
        problem.value = '';
        opts.onLost((e as Error).message || ui('任务已变更，请重新打开创作台。'));
        return;
      }
      // 停止请求即使没有回执也绝不自动重发。只通过 GET 确认作业实际状态。
      paused.value = ++failures >= 5;
      problem.value = paused.value ? ui('暂时无法获取进度，任务可能仍在后台运行。')
        : stop ? ui('停止请求未确认，正在核对进度…') : ui('进度更新中断，正在重新连接…');
      if (!paused.value) schedule(Math.min(16_000, 2000 * 2 ** (failures - 1)));
    } finally {
      clearTimeout(deadline);
      if (request === current) {
        current = undefined;
        stopping.value = false;
      }
    }
  }

  // 页面恢复与提交丢回执共用一次只读查询。后者必须按提交编号精确匹配，不能拿「最新」顶替。
  async function restore(requestId = receipt) {
    if (disposed || restoring.value || job.value?.status === 'running') return;
    clear();
    receipt = requestId;
    restoring.value = true;
    const request = new AbortController();
    current = request;
    const deadline = setTimeout(() => request.abort(), 15_000);
    try {
      const items = (await opts.list(request.signal)).filter(j => j.kind === opts.kind);
      if (request !== current || disposed) return;
      const next = requestId ? items.find(j => j.requestId === requestId)
        : items.find(j => j.status === 'running') || items[0];
      receipt = undefined;
      restoreError.value = '';
      if (next && (requestId || next.status !== 'cancelled')) accept(next);
      else if (requestId) opts.onLost(ui('未查到本次提交的任务，请核对后再试。'));
    } catch {
      if (request !== current || disposed) return;
      restoreError.value = requestId ? ui('提交结果暂未确认，请重新连接核对，避免重复生成。')
        : ui('暂时无法读取后台任务，请重新连接。');
    } finally {
      clearTimeout(deadline);
      if (request === current) {
        restoring.value = false;
        current = undefined;
      }
    }
  }

  function watch(next: StudioJob) {
    if (disposed || !next.id || next.kind !== opts.kind) return;
    clear();
    restoring.value = false;
    restoreError.value = '';
    receipt = undefined;
    stopping.value = false;
    accept(next);
  }

  function reconnect() {
    if (!paused.value || disposed) return;
    paused.value = false;
    failures = 0;
    problem.value = ui('正在重新连接…');
    return check(false);
  }

  function dispose() {
    disposed = true;
    clear();
  }

  return { job, restoring, restoreError, restore, stopping, problem, paused, watch, reconnect, cancel: () => check(true), dispose };
}

export type StudioTracker = ReturnType<typeof createStudioTracker>;

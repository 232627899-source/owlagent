<script setup lang="ts">
import { computed, inject, reactive, ref, shallowRef, useId, watch } from 'vue';
import { ui as uiText } from '../../i18n/ui';
import {
  cleanToolSummary, effectivePlanStatus, failedFirst, planFrozenElapsed,
  progressLabel, stepLabel, toolLabel,
} from '../../utils/chatfmt';
import type { ViewMessage } from '../../utils/conversation';
import type { QueuedTask } from '../../utils/chatSend';
import { formatFullTimeMin } from '../../utils/datetime';
import {
  canStopDockTask, collectDockTasks, isCurrentDockTask, taskBucket, taskProgress, type DockTask,
} from '../../utils/dockTasks';
import { ICONS } from '../../utils/icons';
import { fmtElapsed, isTimedStatus } from '../../utils/timedStatus';
import { collectChangedFiles, type ChangedFile } from '../../utils/workbenchReview';
import { CHAT_COMPOSER_CTX, CHAT_THREAD_CTX, WORKBENCH_DOCK_CTX } from './ctx';
import DockSection from './DockSection.vue';

const props = defineProps<{ sessionTitle: string; confirmation: boolean }>();
const emit = defineEmits<{
  locate: [index: number];
  review: [index: number, title: string, reason: string];
  confirm: [];
  stop: [convId: string, jobId: string, event: MouseEvent];
}>();
const { currentId, messages, sending, activeJobs, nowTs, fileReadOnlyReason, openFileDiff, revertFile, revertedFiles, revertingFiles } =
  inject(WORKBENCH_DOCK_CTX)!;
const composer = inject(CHAT_COMPOSER_CTX, null);
const thread = inject(CHAT_THREAD_CTX, null);
const id = useId();
const queue = computed(() => currentId.value && composer?.currentId.value === currentId.value ? composer.queuedTasks.value : []);
const scheduled = computed(() => currentId.value ? thread?.currentScheduledPreview.value : null);

// activeJobs 是发送管线的普通 Map。每次操作都重新取值，避免沿用上次渲染时的作业编号。
function scope() {
  return {
    convId: currentId.value, sessionTitle: props.sessionTitle, sending: sending.value,
    confirmation: props.confirmation, activeJobId: activeJobs.get(currentId.value),
  };
}
const tasks = computed(() => collectDockTasks(messages.value, scope()));
type Bucket = ReturnType<typeof taskBucket>;
const expanded = ref<Bucket>();
const selected = shallowRef<ViewMessage>();
const restoring = shallowRef<ChangedFile>();
const showQueue = ref(false);
const queueEntry = shallowRef<QueuedTask>();
const removing = ref(false);
function selectQueued(item?: QueuedTask) {
  queueEntry.value = queueEntry.value === item ? undefined : item;
  removing.value = false;
}
function removeQueued(item: QueuedTask, index: number) {
  // 等待中也可能自动出队，确认时必须重新核实同一会话、同一项和当前序号。
  if (!composer || composer.currentId.value !== currentId.value || !showQueue.value ||
      queueEntry.value !== item || queue.value[index] !== item) return;
  if (!removing.value) {
    removing.value = true;
    return;
  }
  selectQueued();
  composer.cancelQueued(index);
}
const showScheduled = ref(false);
const pageSize = 6;
const limit = ref(pageSize);
const queueLimit = ref(pageSize);
const childLimit = ref(4);
const scheduledLimit = ref(pageSize);
const sizes = () => ({ plan: pageSize, delegated: pageSize, changes: pageSize, runs: pageSize, tools: pageSize, issues: pageSize });
const size = reactive(sizes());
const groups = computed(() => {
  const buckets: Record<Bucket, DockTask[]> = { current: [], ended: [], failed: [] };
  for (const task of tasks.value) buckets[taskBucket(task)].push(task);
  const grouped: Array<{ id: Bucket; name: string; icon: string; items: DockTask[] }> = [
    { id: 'current', name: '', icon: '', items: buckets.current },
    { id: 'ended', name: uiText('已结束'), icon: ICONS.history, items: buckets.ended },
    { id: 'failed', name: buckets.failed.some(t => t.state === 'issues') ? uiText('含失败项') : uiText('失败'),
      icon: ICONS.warn, items: buckets.failed },
  ];
  return grouped.filter(g => g.items.length);
});
const task = computed(() => selected.value && tasks.value.find(t => t.message === selected.value));
const progress = computed(() => task.value && taskProgress(task.value.message));
const runs = computed(() => failedFirst(task.value?.message.shellRuns || []));
const tracks = computed(() => {
  const m = task.value?.message;
  const plan = (m?.codingPlan || []).map(s => ({ ...s, title: s.text, elapsed: undefined }));
  return [
    { id: 'plan' as const, name: uiText('任务计划'), steps: plan },
    { id: 'delegated' as const, name: uiText('子任务'), steps: task.value?.state === 'running' ? [] : m?.delegateProgress || [] },
  ].filter(track => track.steps.length > 0);
});
const changes = computed(() => {
  const message = selected.value;
  if (!message) return [];
  return collectChangedFiles([message]).map(file => ({
    ...file, readOnly: file.backup ? fileReadOnlyReason(message, file.path, file.backup) : '',
  }));
});

watch(currentId, () => {
  childLimit.value = 4;
  selected.value = undefined;
  expanded.value = undefined;
  showQueue.value = showScheduled.value = false;
  limit.value = queueLimit.value = scheduledLimit.value = pageSize;
}, { flush: 'sync' });
watch(selected, () => {
  restoring.value = undefined;
  Object.assign(size, sizes());
}, { flush: 'sync' });
watch(() => scheduled.value?.jobId, () => {
  showScheduled.value = false;
  scheduledLimit.value = pageSize;
});
watch(showQueue, () => selectQueued());
watch(() => queue.value.length, n => {
  if (queueEntry.value && !queue.value.includes(queueEntry.value)) selectQueued();
  if (n) return;
  showQueue.value = false;
  queueLimit.value = pageSize;
});
// 运行中展开的任务收尾时，将详情跟到对应的历史分组。
watch(() => task.value && taskBucket(task.value), (bucket, prev) => {
  if (!bucket) selected.value = undefined;
  else if (bucket !== 'current' && prev) expanded.value = bucket;
});

function toggleGroup(id: Bucket) {
  selected.value = undefined;
  expanded.value = expanded.value === id ? undefined : id;
  limit.value = pageSize;
}
function toggleTask(row: DockTask) {
  if (isCurrentDockTask(row, messages.value, currentId.value)) {
    selected.value = selected.value === row.message ? undefined : row.message;
  }
}
function stateText(row: DockTask): string {
  switch (row.state) {
    case 'running': {
      if (row.message.status === '排队中…') return uiText('排队中');
      const p = taskProgress(row.message);
      const clock = stageTime(row);
      return uiText('执行中') + (p ? ' · ' + p.done + '/' + p.total : clock ? ' · ' + clock : '');
    }
    case 'confirm': return uiText('待确认');
    case 'stopped': return uiText('已停止');
    case 'failed': return uiText('失败');
    case 'issues': return uiText('含失败项');
    case 'review': return uiText('待核对');
    case 'ended': {
      const m = row.message;
      const duration = planFrozenElapsed(m);
      if (duration) return duration;
      if (m.codingPlanEndedAt && m.codingPlanEndedAt > 0 && Number.isFinite(m.codingPlanEndedAt)) {
        return formatFullTimeMin(m.codingPlanEndedAt * 1000).slice(5);
      }
      if (m.codingVerify?.ok) return uiText('验证通过');
      // at 是消息创建时间，首响也不是任务总耗时。只有后者能单独标明口径。
      if (m.firstDeltaMs != null && m.firstDeltaMs >= 0 && Number.isFinite(m.firstDeltaMs)) {
        return uiText('首响') + ' ' + uiText('{0} 秒', [(m.firstDeltaMs / 1000).toFixed(1)]);
      }
      return '';
    }
  }
}
function iconFor(row: DockTask) {
  if (row.state === 'stopped') return ICONS.stop;
  if (row.issue) return ICONS.warn;
  return taskBucket(row) === 'current' ? ICONS.clock : ICONS.todo;
}
function stageTime(row: DockTask) {
  const { status, statusSince } = row.message;
  if (row.state === 'running' && statusSince && isTimedStatus(status) && nowTs.value >= statusSince) {
    return fmtElapsed(nowTs.value - statusSince);
  }
  return '';
}
function stepTime(seconds?: number) {
  return seconds != null && Number.isFinite(seconds) && seconds >= 0 ? fmtElapsed(seconds * 1000) : '';
}
function fileAction(op: string) {
  switch (op) {
    case 'write': return uiText('写入');
    case 'edit': return uiText('编辑');
    case 'delete': return uiText('删除');
    case 'copy': return uiText('复制');
    case 'send': return uiText('发送');
    default: return uiText('改动');
  }
}
function editFile(row: DockTask, file: ChangedFile, index: number, restore: boolean) {
  if (!isCurrentDockTask(row, messages.value, currentId.value) || selected.value !== row.message || !file.backup) return;
  const match = changes.value[index];
  if (!match || match !== file) return;
  if (!restore) {
    void openFileDiff(file.path, file.backup, row.message);
    return;
  }
  if (match.readOnly || sending.value || revertingFiles.value.has(file.path) || revertedFiles.value.has(file.path)) return;
  if (restoring.value !== file) {
    restoring.value = file;
    return;
  }
  restoring.value = undefined;
  void revertFile(file.path, file.backup, row.message);
}
function canStop(row: DockTask): row is DockTask & { jobId: string } {
  return composer?.currentId.value === currentId.value && canStopDockTask(row, messages.value, scope(), queue.value.length);
}
function act(row: DockTask, action: 'locate' | 'confirm' | 'review' | 'stop', event: MouseEvent) {
  if (!isCurrentDockTask(row, messages.value, currentId.value) || selected.value !== row.message) return;
  if (action === 'locate') emit('locate', row.index);
  if (action === 'confirm' && props.confirmation && task.value?.state === 'confirm') emit('confirm');
  if (action === 'review' && row.issue && !sending.value && !props.confirmation) emit('review', row.index, row.title, row.issue);
  if (action === 'stop' && canStop(row)) emit('stop', row.convId, row.jobId, event);
}
</script>

<template>
  <DockSection v-slot="{ open }" :title="uiText('后台任务')">
    <p v-if="!groups.length && !queue.length && !scheduled" class="dock-empty">{{ uiText('暂无后台任务') }}</p>
    <template v-if="scheduled">
      <button class="dock-row" type="button" :aria-expanded="showScheduled"
              :aria-controls="showScheduled ? id + '-scheduled' : undefined" @click="showScheduled = !showScheduled">
        <span class="dock-icon" aria-hidden="true" v-html="ICONS.clock"></span>
        <span class="dock-name">{{ uiText('定时任务') }}</span>
        <span class="dock-meta">{{ thread?.schedElapsedLabel.value || uiText('执行中') }}</span>
      </button>
      <div v-if="open && showScheduled" :id="id + '-scheduled'" class="dock-detail task-detail">
        <p>{{ scheduled.status && scheduled.status !== 'AI 正在处理…' ? progressLabel(scheduled.status) : uiText('AI 正在处理…') }}</p>
        <p v-if="thread?.schedElapsedLabel.value">{{ uiText('用时') }} {{ thread.schedElapsedLabel.value }}</p>
        <p v-if="scheduled.text" class="scheduled-text">{{ scheduled.text }}</p>
        <div v-for="(tool, i) in scheduled.tools.slice(0, scheduledLimit)" :key="i" class="record">
          <p>{{ toolLabel(tool.name) }} · {{ tool.done ? uiText('已结束') : uiText('执行中') }}</p>
          <p v-if="tool.summary" class="subtle">{{ cleanToolSummary(tool.summary) }}</p>
        </div>
        <button v-if="scheduled.tools.length > scheduledLimit" class="dock-action" type="button"
                @click="scheduledLimit += pageSize">{{ uiText('显示更多') }}</button>
      </div>
    </template>
    <template v-if="queue.length">
      <button class="dock-row" type="button" :aria-expanded="showQueue"
              :aria-controls="showQueue ? id + '-queue' : undefined" @click="showQueue = !showQueue">
        <span class="dock-icon" aria-hidden="true" v-html="ICONS.clock"></span>
        <span class="dock-name">{{ uiText('排队中') }}</span>
        <span class="dock-meta">{{ queue.length }}</span>
      </button>
      <div v-if="open && showQueue" :id="id + '-queue'" class="dock-detail task-detail">
        <div v-for="(q, i) in queue.slice(0, queueLimit)" :key="i" class="queue-item">
          <button type="button" class="dock-row" :aria-expanded="queueEntry === q"
            :aria-controls="queueEntry === q ? id + '-queued-' + i : undefined" @click="selectQueued(q)">
            <span class="dock-meta">{{ i + 1 }}</span>
            <span class="dock-name task-title">{{ q.text?.trim() || q.attachments?.[0]?.name || uiText('附件任务') }}</span>
          </button>
          <div v-if="queueEntry === q" :id="id + '-queued-' + i" class="queue-detail">
            <p v-if="q.expected?.model">{{ uiText('模型') }} · {{ q.expected.model }}</p>
            <p v-for="(file, n) in q.attachments" :key="n">{{ uiText('附件') }} · {{ file?.name }}</p>
            <p v-if="q.skillIds?.length">{{ uiText('技能') }} · {{ uiText('已选 {0} 项', [q.skillIds.length]) }}</p>
            <div class="task-actions">
              <button class="dock-action issue" type="button" @click="removeQueued(q, i)">
                {{ removing ? uiText('确认移出队列') : uiText('取消这条排队') }}
              </button>
              <button v-if="removing" class="dock-action" type="button" @click="removing = false">{{ uiText('取消') }}</button>
            </div>
          </div>
        </div>
        <button v-if="queue.length > queueLimit" class="dock-action" type="button"
                @click="queueLimit += pageSize">{{ uiText('显示更多') }}</button>
      </div>
    </template>
    <template v-for="group in groups" :key="group.id">
      <button v-if="group.id !== 'current'" class="dock-row" type="button"
              :aria-expanded="expanded === group.id" @click="toggleGroup(group.id)">
        <span class="dock-icon" aria-hidden="true" v-html="group.icon"></span>
        <span class="dock-name">{{ group.name }}</span>
        <span class="dock-meta">{{ group.items.length }}</span>
      </button>
      <template v-if="open && (group.id === 'current' || expanded === group.id)">
        <template v-for="row in group.items.slice(0, limit)" :key="row.index + '-' + (row.jobId || row.message.id || '')">
          <button class="dock-row" :class="{ 'past-task': group.id !== 'current' }" type="button"
                  :aria-expanded="selected === row.message" :aria-controls="selected === row.message ? id + '-' + row.index : undefined"
                  @click="toggleTask(row)">
            <span class="dock-icon" aria-hidden="true" v-html="iconFor(row)"></span>
            <span class="dock-name task-title">{{ selected === row.message ? row.title : row.title.slice(0, 160) }}</span>
            <span v-if="stateText(row)" class="dock-meta" :class="{ issue: taskBucket(row) === 'failed' }">{{ stateText(row) }}</span>
          </button>
          <div v-if="selected === row.message" :id="id + '-' + row.index" class="dock-detail task-detail">
            <p v-if="row.message.at" class="subtle">{{ formatFullTimeMin(row.message.at) }}</p>
            <p v-if="row.state === 'running' && row.message.status && row.message.status !== '排队中…'">{{ progressLabel(row.message.status) }}</p>
            <p v-if="stageTime(row)" class="subtle">{{ uiText('当前阶段用时') }} {{ stageTime(row) }}</p>
            <p v-if="row.issue && row.issue !== stateText(row) && row.issue !== row.title" class="issue">{{ row.issue }}</p>
            <p v-if="progress">{{ uiText('计划 {0}/{1} 步{2}', [progress.done, progress.total, '']) }}</p>
            <p v-if="row.state !== 'ended' && planFrozenElapsed(row.message)" class="subtle">
              {{ row.issue ? uiText('起止间隔') : uiText('用时') }} {{ planFrozenElapsed(row.message) }}
            </p>
            <div class="task-actions">
              <button class="dock-action" type="button" @click="act(row, 'locate', $event)">{{ uiText('定位原文') }}</button>
              <button v-if="row.state === 'confirm'" class="dock-action" type="button" @click="act(row, 'confirm', $event)">
                {{ uiText('去确认') }}
              </button>
              <button v-if="row.issue && !sending && !confirmation" class="dock-action" type="button"
                      :title="uiText('把核对要求填入输入框，由你确认后再发送')" @click="act(row, 'review', $event)">
                {{ uiText('起草核对请求') }}
              </button>
              <button v-if="canStop(row)" class="dock-action issue" type="button" @click="act(row, 'stop', $event)">
                {{ uiText('停止生成') }}
              </button>
            </div>

            <details v-for="track in tracks" :key="track.id" open>
              <summary>{{ track.name }} · {{ track.steps.length }}</summary>
              <ol class="steps">
                <li v-for="(step, i) in track.steps.slice(0, size[track.id])" :key="i">
                  <span :class="{ issue: step.status === 'failed' }">
                    {{ stepLabel(effectivePlanStatus(step.status, row.state === 'running')) }} · {{ step.title }}
                  </span>
                  <span v-if="stepTime(step.elapsed)" class="subtle"> · {{ stepTime(step.elapsed) }}</span>
                  <p v-if="step.note" class="subtle">{{ step.note }}</p>
                </li>
              </ol>
              <button v-if="track.steps.length > size[track.id]" type="button" class="dock-action"
                      @click="size[track.id] += pageSize">{{ uiText('显示更多') }}</button>
            </details>

            <details v-if="changes.length">
              <summary>{{ uiText('文件改动') }} · {{ changes.length }}</summary>
              <div v-for="(file, index) in changes.slice(0, size.changes)" :key="file.path" class="record">
                <p>{{ fileAction(file.op) }} · {{ file.path }}</p>
                <div v-if="file.backup" class="task-actions">
                  <button type="button" class="dock-action" @click="editFile(row, file, index, false)">{{ uiText('对比') }}</button>
                  <span v-if="file.readOnly">{{ file.readOnly }}</span>
                  <button v-else type="button" class="dock-action"
                          :disabled="revertingFiles.has(file.path) || revertedFiles.has(file.path)"
                          @click="editFile(row, file, index, true)">
                    {{ revertedFiles.has(file.path) ? uiText('已还原') : restoring === file ? uiText('确认还原') : uiText('还原') }}
                  </button>
                  <button v-if="!file.readOnly && restoring === file" type="button" class="dock-action" @click="restoring = undefined">{{ uiText('取消') }}</button>
                </div>
              </div>
              <button v-if="changes.length > size.changes" type="button" class="dock-action"
                      @click="size.changes += pageSize">{{ uiText('显示更多') }}</button>
            </details>

            <details v-if="runs.length || row.message.codingVerify || row.message.codingSummary?.checkup?.issues?.length">
              <summary>{{ uiText('执行记录') }}<span v-if="runs.length"> · {{ runs.length }}</span></summary>
              <p v-if="row.message.codingVerify" :class="{ issue: !row.message.codingVerify.ok }">
                {{ row.message.codingVerify.ok ? uiText('验证通过') : uiText('验证未通过') }} · {{ row.message.codingVerify.cmd }}
              </p>
              <div v-for="(note, i) in row.message.codingSummary?.checkup?.issues?.slice(0, size.issues)" :key="i" class="record issue">
                {{ note.file }} · {{ note.problem }}
              </div>
              <button v-if="(row.message.codingSummary?.checkup?.issues?.length || 0) > size.issues" type="button" class="dock-action"
                      @click="size.issues += pageSize">{{ uiText('显示更多') }}</button>
              <div v-for="(run, i) in runs.slice(0, size.runs)" :key="i" class="record">
                <p><span :class="{ issue: run.code !== 0 }">{{ run.code === 0 ? uiText('成功') : uiText('退出码 {0}', [run.code]) }}</span> · <code>{{ run.cmd }}</code></p>
                <p v-if="run.cwd" class="subtle">{{ run.cwd }}</p>
                <pre v-if="run.out || run.err">{{ [run.out, run.err].filter(Boolean).join('\n') }}</pre>
                <p v-if="run.hint" class="subtle">{{ run.hint }}</p>
              </div>
              <button v-if="runs.length > size.runs" type="button" class="dock-action"
                      @click="size.runs += pageSize">{{ uiText('显示更多') }}</button>
            </details>

            <details v-if="row.message.tools?.length">
              <summary>{{ uiText('工具调用') }} · {{ row.message.tools.length }}</summary>
              <div v-for="(tool, i) in row.message.tools.slice(0, size.tools)" :key="i" class="record">
                <p>{{ toolLabel(tool.name) }} · {{ tool.done ? uiText('已结束') : row.state === 'running' ? uiText('执行中') : uiText('待核对') }}</p>
                <p v-if="tool.dryRun" class="subtle">{{ uiText('试运行·未扣费') }}</p>
                <p v-if="tool.summary" class="subtle">{{ cleanToolSummary(tool.summary) }}</p>
              </div>
              <button v-if="row.message.tools.length > size.tools" type="button" class="dock-action"
                      @click="size.tools += pageSize">{{ uiText('显示更多') }}</button>
            </details>
          </div>
          <template v-if="row.state === 'running' && row.message.delegateProgress?.length">
            <details v-for="(item, n) in row.message.delegateProgress.slice(0, childLimit)" :key="n + '-' + item.title" class="active-child">
              <summary class="dock-row">
                <span class="dock-icon" aria-hidden="true" v-html="ICONS.branch"></span>
                <span class="dock-name task-title">{{ item.title }}</span>
                <span class="dock-meta" :class="{ issue: item.status === 'failed' }">
                  {{ stepLabel(item.status) }}<template v-if="stepTime(item.elapsed)"> · {{ stepTime(item.elapsed) }}</template>
                </span>
              </summary>
              <div class="dock-detail">
                <div>{{ uiText('子任务') }} {{ n + 1 }} / {{ row.message.delegateProgress.length }}</div>
                <div v-if="item.note" class="subtask-note">{{ item.note }}</div>
                <button type="button" class="dock-action" @click="isCurrentDockTask(row, messages, currentId) && emit('locate', row.index)">
                  {{ uiText('定位原文') }}
                </button>
              </div>
            </details>
            <button v-if="row.message.delegateProgress.length > childLimit" class="dock-action task-more" type="button"
                    @click="childLimit += pageSize">{{ uiText('显示更多') }}</button>
          </template>
        </template>
        <button v-if="group.items.length > limit" class="dock-action task-more" type="button"
                @click="limit += pageSize">{{ uiText('显示更多') }}</button>
      </template>
    </template>
  </DockSection>
</template>

<style scoped>
.dock-row.past-task { padding-inline-start: 16px; }
.task-title { unicode-bidi: plaintext; }
.active-child { margin-inline-start: 12px; }
.active-child > summary { list-style: none; cursor: pointer; }
.active-child > summary::-webkit-details-marker { display: none; }
.active-child[open] > summary { background: var(--dock-wash); }
.active-child:not([open]) .task-title { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.subtask-note { margin-top: 4px; white-space: pre-wrap; user-select: text; }
.queue-detail { padding: 3px 4px 8px 22px; }
.queue-item [aria-expanded=true] .task-title { white-space: pre-wrap; user-select: text; }
.dock-row[aria-expanded=false] .task-title { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.task-detail { line-height: 1.55; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; user-select: text; }
.task-detail p { margin: 3px 0; }
.scheduled-text { white-space: pre-wrap; }
.task-detail details { margin-top: 5px; }
.task-detail summary { cursor: pointer; color: var(--fg); padding-block: 4px; }
.task-detail pre { max-height: 11em; white-space: pre-wrap; overflow: auto; font-size: inherit; margin: 4px 0; }
.task-detail .subtle { color: var(--fg-faint); }
.task-detail .record { padding: 5px 0; }
.task-detail .record + .record { border-top: 1px solid var(--line-soft); }
.task-detail .steps { margin-block: 4px; padding-inline-start: 1.55em; }
.task-detail li + li { margin-top: 6px; }
.task-actions { display: flex; flex-wrap: wrap; gap: 2px 9px; }
.task-detail .issue, .dock-meta.issue { color: var(--danger); }
.task-more { margin-inline-start: 16px; }
</style>

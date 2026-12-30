<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { ChannelTask } from '../utils/channelRecords';
import type { getChannelProgress } from '../api/channels';
import { ICONS } from '../utils/icons';
import { useNativeDialog } from '../utils/nativeDialog';
import { relTs } from '../utils/msgstream';
import ChannelHistory from './ChannelHistory.vue';

const props = defineProps<{
  open: boolean;
  live: Awaited<ReturnType<typeof getChannelProgress>> | null;
  elapsedLabel: string;
  tasks: ChannelTask[];
}>();
const emit = defineEmits<{ open: []; close: []; locate: [id: string] }>();
const drawer = ref<HTMLDialogElement>();
const running = computed(() => props.live?.active && props.live.generating);
const folded = ref(new Map<string, boolean>());
function isOpen(key: string, index: number) {
  return folded.value.get(key) ?? index === 0;
}
const { show, hide } = useNativeDialog(drawer, () => emit('close'));
watch(() => props.open, open => {
  if (open) show();
  else hide();
}, { flush: 'post' });

function locate(key: string) {
  emit('close');
  void nextTick(() => emit('locate', key));
}
</script>

<template>
  <button v-if="running || tasks.length" type="button" class="cr-wb-fab" aria-haspopup="dialog"
    title="查看任务进度和文件" :aria-expanded="open" @click="emit('open')">
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
      <path d="m3 7 2 2 4-5M12 7h9M3 16l2 2 4-5m3 3h9"/>
    </svg>
    任务<span v-if="running" class="running">进行中</span><span v-else class="count">{{ tasks.length }}</span>
  </button>
  <dialog ref="drawer" class="cr-wb-mask" aria-label="任务工作台" @click.self="emit('close')" @cancel.self.prevent="emit('close')">
    <aside v-if="open" class="cr-wb-panel">
      <header>
        <strong>任务工作台</strong>
        <button type="button" autofocus class="cr-wb-x" aria-label="关闭任务工作台" @click="emit('close')">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M6 18 18 6"/></svg>
        </button>
      </header>
      <div class="cr-wb-body">
        <section v-if="running && live" class="live">
          <div class="line"><strong>进行中</strong><span>{{ elapsedLabel }}</span></div>
          <p v-if="live.statuses?.length">{{ live.statuses.at(-1) }}</p>
          <p v-if="live.think" class="hint">正在思考 · {{ live.think.length }} 字</p>
          <ChannelHistory v-if="live.statuses && live.statuses.length > 1" :records="live.statuses" />
          <ChannelHistory :tools="live.toolCalls" />
        </section>
        <section v-for="(task, i) in tasks" :key="task.key" class="cr-wb-task">
          <button type="button" class="cr-wb-task-head" :aria-expanded="isOpen(task.key, i)"
            @click="folded.set(task.key, !isOpen(task.key, i))">
            <span class="cr-wb-task-title" :title="task.title">{{ task.title }}</span>
            <span class="caret" aria-hidden="true" v-html="ICONS.down"></span>
            <span class="meta">
              <span>{{ relTs(task.at) }}</span>
              <span v-if="!isOpen(task.key, i) && task.steps.some(s => s.status === 'failed')" class="failed">有失败步骤</span>
              <span v-else-if="!isOpen(task.key, i) && task.steps.length">完成 {{ task.steps.filter(s => s.status === 'done').length }}/{{ task.steps.length }}</span>
              <span v-else-if="!isOpen(task.key, i) && task.statuses.length">{{ task.statuses.length }} 条记录</span>
              <span v-if="task.files.length">{{ task.files.length }} 个文件</span>
            </span>
          </button>
          <div v-if="isOpen(task.key, i)" class="cr-wb-task-body">
            <ChannelHistory :steps="task.steps" expanded />
            <a v-for="f in task.files" :key="f.url" class="file" :href="f.url" :download="f.name">
              <span v-html="f.kind === 'image' ? ICONS.image : ICONS.files" aria-hidden="true"></span>
              <span>{{ f.name }}</span><span v-html="ICONS.download" aria-hidden="true"></span>
            </a>
            <ChannelHistory :records="task.statuses" />
            <ChannelHistory :tools="task.tools" />
            <div v-if="task.skills.length" class="skills">
              <span class="hint">技能</span><span v-for="(skill, n) in task.skills" :key="n">{{ skill }}</span>
            </div>
            <button type="button" class="locate" @click="locate(task.key)">
              <span aria-hidden="true" v-html="ICONS.chat"></span>查看原消息
            </button>
          </div>
        </section>
        <p v-if="!running && !tasks.length" class="hint">暂无任务记录</p>
      </div>
    </aside>
  </dialog>
</template>

<style scoped>
button { color: inherit; background: none; border: 0; font: inherit; cursor: pointer; }
.cr-wb-fab, .locate, .file { display: inline-flex; align-items: center; gap: 6px; min-height: 38px; padding: 0 10px; border-radius: var(--button-radius); }
.cr-wb-fab { flex: none; }
.cr-wb-fab:hover, .locate:hover, .file:hover, .cr-wb-task-head:hover { background: var(--chip-bg); }
.count, .running { padding: 0 8px; border-radius: 999px; background: var(--ui-selected); color: var(--action-ink); font-size: 12px; line-height: 1.6; font-variant-numeric: tabular-nums; }
.cr-wb-mask { margin: 0; border: 0; padding: 0; background: transparent; width: 100%; height: 100%; max-width: none; max-height: none; color: var(--fg); overflow: hidden; }
.cr-wb-mask::backdrop { background: var(--overlay-bg-soft); }
.cr-wb-panel {
  display: flex;
  flex-direction: column;
  width: min(406px, 100%);
  height: 100%;
  margin-left: auto;
  background: var(--dialog-surface);
  box-shadow: var(--ui-shadow);
  font-size: var(--font-control);
  line-height: 1.55;
}
@media (prefers-reduced-motion: no-preference) {
  .cr-wb-panel { animation: enter .16s ease-out; }
  @keyframes enter { from { transform: translateX(18px); opacity: .75; } }
}
header { display: flex; align-items: center; gap: 10px; min-height: 54px; padding: calc(8px + env(safe-area-inset-top)) 16px 8px 12px; border-bottom: 1px solid var(--line-soft); font-size: 16px; }
strong { font-weight: 600; }
/* 关闭在左上角，和其他弹窗一样。读屏和 Tab 顺序仍按模板来。 */
.cr-wb-x { order: -1; display: grid; place-items: center; flex: none; width: 30px; height: 30px; padding: 0; border-radius: 50%; color: var(--fg-dim); background: var(--chip-bg); }
.cr-wb-x:hover { color: var(--fg); background: var(--chip-hover); }
.cr-wb-x svg { width: 15px; height: 15px; }
.cr-wb-body { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 6px 12px calc(16px + env(safe-area-inset-bottom)); overflow-wrap: anywhere; }
.live { margin: 10px 0 12px; padding: 12px 14px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.line { display: flex; align-items: center; justify-content: space-between; gap: 10px; color: var(--action-ink); font-variant-numeric: tabular-nums; }
.cr-wb-task { padding: 6px 0; }
.cr-wb-task + .cr-wb-task { border-top: 1px solid var(--line-soft); }
.cr-wb-task-head { display: grid; width: 100%; grid-template-columns: minmax(0,1fr) auto; gap: 6px 10px; padding: 10px; border-radius: 8px; text-align: left; }
.cr-wb-task-title { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
[aria-expanded="true"] .cr-wb-task-title { -webkit-line-clamp: 3; }
.meta { grid-column: 1 / -1; display: flex; align-items: center; gap: 6px 14px; flex-wrap: wrap; }
.meta, .hint { color: var(--fg-dim); font-size: var(--font-caption); }
.failed { color: var(--danger); }
.caret { margin-top: 3px; color: var(--fg-dim); }
.caret, .file :deep(svg), .locate :deep(svg), .caret :deep(svg) { display: block; width: 17px; height: 17px; }
[aria-expanded="false"] .caret { transform: rotate(-90deg); }
.cr-wb-task-body { padding: 0 10px 8px; }
.file { width: calc(100% + 20px); display: grid; grid-template-columns: auto 1fr auto; gap: 10px; margin-inline: -10px; padding-block: 8px; border-radius: 8px; color: inherit; text-decoration: none; }
.file :deep(svg) { color: var(--fg-dim); }
p { margin: 6px 0; }
.skills { display: flex; gap: 6px; align-items: baseline; flex-wrap: wrap; margin: 8px 0 12px; }
.skills span + span { padding: 2px 10px; background: var(--chip-bg); border-radius: 999px; font-size: var(--font-caption); }
.locate { margin-left: -10px; color: var(--action-ink); }
@media (hover: none) {
  .file, .locate { min-height: 44px; }
  .cr-wb-fab { min-height: 40px; }
  .cr-wb-x { width: 40px; height: 40px; }
}
</style>

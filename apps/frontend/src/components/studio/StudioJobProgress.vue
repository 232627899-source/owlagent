<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import type { StudioTracker } from '../../utils/studioTracker';
import LineIcon from './LineIcon.vue';

const props = defineProps<{ tracker: StudioTracker }>();
const { job, restoring, restoreError, stopping, problem, paused } = props.tracker;
const confirming = ref(false);
const stopButton = ref<HTMLButtonElement>();
const waitButton = ref<HTMLButtonElement>();

function confirmStop(value: boolean) {
  if (confirming.value === value) return;
  confirming.value = value;
  void nextTick(() => (value ? waitButton : stopButton).value?.focus({ preventScroll: true }));
}
function escape(event: KeyboardEvent) {
  if (!confirming.value) return;
  event.preventDefault();
  event.stopPropagation();
  confirmStop(false);
}

watch(() => [job.value?.id, job.value?.status, job.value?.canStop === false].join('/'), () => { confirming.value = false; });
function stop() {
  confirming.value = false;
  void props.tracker.cancel();
}
</script>

<template>
  <div v-if="restoreError" class="job-progress">
    <span class="stage" role="status">{{ restoreError }}</span>
    <button type="button" :disabled="restoring" @click="tracker.restore()">{{ restoring ? '正在重新连接…' : '重新连接' }}</button>
  </div>
  <div v-else-if="job?.status === 'running'" class="job-progress" @keydown.esc="escape">
    <span class="stage" role="status">
      <LineIcon v-if="!paused" name="busy" />
      <span class="stage-message">{{ problem || job.stage || '正在后台出片…' }}</span>
    </span>
    <button v-if="paused" type="button" @click="tracker.reconnect">重新连接</button>
    <template v-if="confirming">
      <span class="confirm-text">停止后无法从当前进度继续。</span>
      <button ref="waitButton" type="button" @click="confirmStop(false)">继续等待</button>
      <button type="button" class="stop" @click="stop">确认停止</button>
    </template>
    <button v-else-if="job.canStop !== false" ref="stopButton" type="button" :disabled="stopping" @click="confirmStop(true)">停止任务</button>
  </div>
</template>

<style scoped>
.job-progress, .stage { display: flex; align-items: center; gap: 8px; min-width: 0; }
.job-progress {
  flex-wrap: wrap;
  color: var(--fg);
  font-size: var(--font-control);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.stage { flex: 1 1 13em; }
.stage-message { flex: 1 1 auto; min-width: 0; }
.confirm-text { flex-basis: 100%; }
button {
  background: var(--chip-bg);
  color: var(--action-ink);
  border: 0;
  border-radius: var(--button-radius);
  font: inherit;
  padding: 5px 10px;
  min-height: 32px;
  cursor: pointer;
  max-width: 100%;
}
button:focus-visible { outline: 2px solid var(--action-ink); outline-offset: 2px; }
button:hover { background: var(--chip-hover); }
button.stop { color: var(--danger, #c33); }
button:disabled { cursor: wait; opacity: 0.65; }
</style>

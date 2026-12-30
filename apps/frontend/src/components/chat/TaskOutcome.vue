<script setup lang="ts">
import { computed } from 'vue';
import { reviewStatus, stepProgress, type TaskReview } from '../../utils/workbenchReview';
import { changedPaths } from '../../utils/changeLedger';

const props = defineProps<{ task: TaskReview }>();
const state = computed(() => reviewStatus(props.task));
const summary = computed(() => props.task.codingSummary);
const files = computed(() => changedPaths(props.task).size);
</script>

<template>
  <div v-if="summary" class="outcome" role="status">
    <strong :data-tone="state.tone">{{ state.label }}</strong>
    <span>已完成 {{ stepProgress(task) }} 步</span>
    <span v-if="summary.failed" class="bad">{{ summary.failed }} 步失败</span>
    <span>改动 {{ files }} 个文件</span>
    <template v-if="summary.checkup">
      <span v-if="summary.checkup.issues?.length" class="checkup-bad">体检发现 {{ summary.checkup.issues.length }} 处问题</span>
      <span v-else-if="summary.checkup.ok" class="checkup-ok">体检通过</span>
      <span v-else class="checkup-bad">体检未通过</span>
    </template>
  </div>
</template>

<style scoped>
.outcome {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 14px;
  margin: 4px 0;
  color: var(--fg-dim);
  font-size: var(--font-control);
  line-height: 1.65;
  font-variant-numeric: tabular-nums;
}
.outcome strong { font-weight: 600; }
.outcome [data-tone='ok'], .checkup-ok { color: var(--ok); }
.outcome [data-tone='bad'], .outcome .bad, .checkup-bad { color: var(--danger); }
.outcome [data-tone='pending'] { color: var(--text-amber); }
</style>

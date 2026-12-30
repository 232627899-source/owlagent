<script setup lang="ts">
/**
 * ★方案选择卡子组件（2026-08-29 第十六轮·propose_plans·与主对话向导卡同能力）：
 * AI 要用户拍板时渲染编号方案卡（推荐项带「推荐」徽标）——点选项即发编号（与 IM 端打数字同语义）。
 * 无人值守场景**不做倒计时**（不替用户做主——主对话 30 秒自动选推荐是有人盯着的场景，通道消息可能半夜来）。
 */
const props = defineProps<{
  question?: string;
  steps: Array<{ question?: string; items: Array<{ title: string; detail?: string }>; recommended?: number }>;
}>();
const emit = defineEmits<{ (e: 'pick', n: string): void }>();
void props;
void emit;
</script>

<template>
  <div class="chatapp wb-sources cr-plans">
    <div v-if="question" class="cr-plans-q">{{ question }}</div>
    <div v-for="(st, si) in steps" :key="si" class="cr-plans-step">
      <div v-if="steps.length > 1 && st.question" class="cr-plans-step-q">第 {{ si + 1 }} 步 · {{ st.question }}</div>
      <div v-else-if="st.question" class="cr-plans-step-q">{{ st.question }}</div>
      <button
        v-for="(it, ii) in st.items"
        :key="ii"
        class="cr-plans-item"
        :class="{ rec: ii === (st.recommended ?? 0) }"
        type="button"
        @click="emit('pick', String(ii + 1))"
      >
        <span class="cr-plans-no">{{ ii + 1 }}</span>
        <span class="cr-plans-body">
          <span class="cr-plans-title">{{ it.title }}<em v-if="ii === (st.recommended ?? 0)" class="cr-plans-badge">推荐</em></span>
          <span v-if="it.detail" class="cr-plans-detail">{{ it.detail }}</span>
        </span>
      </button>
    </div>
    <div class="cr-plans-hint">点一个方案即回复对应编号（在外部 IM 里发数字也一样）；不合适可直接打字说您想要的。</div>
  </div>
</template>

<style scoped>
.cr-plans { margin-top: 10px; padding: 14px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.cr-plans-q { margin-bottom: 10px; color: var(--fg); font-size: 15px; font-weight: 600; line-height: 1.5; overflow-wrap: anywhere; }
.cr-plans-step { display: flex; flex-direction: column; gap: 6px; }
.cr-plans-step + .cr-plans-step { margin-top: 14px; }
.cr-plans-step-q { color: var(--fg-dim); font-size: var(--font-caption); overflow-wrap: anywhere; }
.cr-plans-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: 100%;
  padding: 10px 12px;
  border: 0;
  border-radius: var(--control-radius);
  background: var(--input-bg);
  color: var(--fg);
  text-align: left;
  cursor: pointer;
  transition: background .15s;
}
.cr-plans-item:hover { background: var(--chip-bg); }
.cr-plans-no { display: grid; place-items: center; flex: none; min-width: 22px; height: 22px; padding: 0 5px; border-radius: 11px; background: var(--chip-bg); color: var(--fg); font-size: 12px; font-weight: 600; }
/* 推荐的那项编号是蓝底，扫一眼就能找到。 */
.rec .cr-plans-no { background: var(--primary-fill); color: #fff; }
.cr-plans-body { flex: 1 1 auto; min-width: 0; }
.cr-plans-title { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 8px; font-size: var(--font-control); font-weight: 500; line-height: 1.55; overflow-wrap: anywhere; }
.cr-plans-badge { flex: none; color: var(--action-ink); font-size: 12px; font-style: normal; font-weight: 600; }
.cr-plans-detail { display: block; margin-top: 2px; color: var(--fg-dim); font-size: var(--font-caption); line-height: 1.6; overflow-wrap: anywhere; }
.cr-plans-hint { margin-top: 10px; color: var(--fg-dim); font-size: 12px; line-height: 1.6; }
@media (hover: none) { .cr-plans-item { min-height: 44px; } }
</style>

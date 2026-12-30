<script setup lang="ts">
import { computed, watch, defineAsyncComponent } from 'vue';
import { studioOpen, studioRecordingActive } from '../utils/recsession';
import { useAuthStore } from '../stores/auth';

const auth = useAuthStore();

/**
 * 录屏创作面板·全局宿主（挂在 App 顶层、路由 <router-view> 之外）。
 *
 * 为什么把它从首页里提到这里：管理员一边录屏一边「代登」到别的用户时，切身份会把路由子树（首页 ChatHome）
 *   整棵按新身份重挂，好让记忆 / 技能 / 知识库 / 对话等各身份分区数据干净重载、绝不串台。若录屏面板还长在首页里，
 *   就会跟着被卸载——而卸载会把浏览器那台 MediaRecorder 一并销毁、录制被迫中断。把它挪到路由树之外，重挂首页时
 *   这里纹丝不动，getDisplayMedia 采集与 MediaRecorder 继续跑，录制一秒不断（用户 2026-07-18）。
 */
const StudioPanel = defineAsyncComponent(() => import('./StudioPanel.vue'));

// 挂载条件＝想看（studioOpen）或 正在录（studioRecordingActive）：录着即便把页面收起也留在 DOM 里继续录（只 v-show 隐藏）；
//   既没在看又没在录时才真正卸载（省内存·保持懒加载）。
const mounted = computed(() => studioOpen.value || studioRecordingActive.value);

// 后台那场录制若自己停了（用户点了浏览器原生「停止共享」，或被录窗口被关）——把录屏页面自动亮回来，
//   让用户看到刚录这段的结果 / 进剪辑器，绝不在收尾半途把面板拆掉丢了成片。sync 抢在渲染前把开关顶起来，杜绝「两者都假」的一瞬卸载。
watch(
  studioRecordingActive,
  (active, was) => {
    if (was && !active && !studioOpen.value) studioOpen.value = true;
  },
  { flush: 'sync' },
);

// 切身份（代登进入 / 退回本人 → 身份纪元自增）时：正在录就原样留着继续录（这正是把面板提到路由树外的初衷）；
//   没在录却只是开着剪辑器时，则把面板收起给它一块干净地——否则这块唯一不随身份重挂的区域会把上一个身份的
//   「我的录像」等私有数据留在眼前串台。收起后下次再打开即按新身份重新拉取，绝不跨身份泄露（隐私底线极高）。
watch(
  () => auth.identityEpoch,
  () => {
    if (!studioRecordingActive.value) studioOpen.value = false;
  },
);

function closeStudio(): void {
  studioOpen.value = false;
}
function openStudio(): void {
  studioOpen.value = true;
}
</script>

<template>
  <!-- 录制中即便「关掉」也只是隐藏（v-show），组件留在 DOM 里继续录；只有既没在看又没在录时才真正卸载。 -->
  <div v-if="mounted" v-show="studioOpen"><StudioPanel @close="closeStudio" /></div>
  <!-- 录着但把录屏页面收起来了 → 顶部亮一枚「● 录制中·点此返回」浮标，一点即回去暂停 / 停止（用户 2026-07-16）。 -->
  <button
    v-if="studioRecordingActive && !studioOpen"
    type="button"
    class="rec-return-chip"
    @click="openStudio"
    title="屏幕录制仍在后台进行——点此回到录屏创作页面暂停或停止录制"
  >
    <span class="rec-return-dot"></span>录制中 · 点此返回
  </button>
</template>

<style scoped>
/* 还在录、但把录屏页面收起来了：顶部留一枚浮标，点它回去暂停或停止。 */
.rec-return-chip {
  position: fixed;
  top: 14px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 5000;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  max-width: calc(100vw - 24px);
  padding: 6px 16px;
  border: none;
  border-radius: var(--button-radius);
  background: var(--material);
  -webkit-backdrop-filter: var(--material-blur);
  backdrop-filter: var(--material-blur);
  box-shadow: var(--menu-shadow);
  color: var(--fg);
  font: inherit;
  font-size: var(--font-caption);
  font-weight: 500;
  cursor: pointer;
}
.rec-return-chip:hover {
  background: var(--dialog-surface);
}
.rec-return-dot {
  flex: none;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: var(--danger-fill);
  animation: recReturnPulse 1.4s ease-in-out infinite;
}
@keyframes recReturnPulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.3; }
}
@media (hover: none) {
  .rec-return-chip { min-height: 40px; }
}
@media (prefers-reduced-motion: reduce) {
  .rec-return-dot { animation: none; }
}
</style>

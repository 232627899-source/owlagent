<!-- 首页与设置并排，对话页使用侧边工具栏。 -->
<script setup lang="ts">
import { inject } from 'vue';
import { serviceHost, localAccess } from '../../utils/deviceAccess';
import { useAuthStore } from '../../stores/auth';
import { SIDE_DOCK_CTX } from './ctx';

defineProps<{ workbench?: boolean }>();
const auth = useAuthStore();
const { showBrowser, operateOn } = inject(SIDE_DOCK_CTX)!;
</script>

<template>
  <div v-if="(auth.can('operate_computer') || auth.can('browser')) && !showBrowser" class="side-dock" :class="{ workbench }">
    <button v-if="auth.can('operate_computer')"
        class="dock-btn operate"
        :class="{ on: operateOn }"
        type="button"
        @click="operateOn = !operateOn"
        :title="'允许当前对话查看' + serviceHost + '屏幕。切换对话后自动关闭。每次点击或输入仍需确认。'"
        :aria-pressed="operateOn"
      >
        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
          <rect x="2.3" y="2.8" width="19.4" height="13.4" rx="2" fill="none" stroke="currentColor" stroke-width="1.7" />
          <path d="M8.8 20.4h6.4M12 16.2v4.2" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
          <path d="M8.4 5 8.4 13.6 10.5 11.6 12 15 13.5 14.3 12 11 15.1 11 Z" fill="currentColor" />
        </svg>
        <span v-if="operateOn" class="operate-dot" aria-hidden="true"></span>
        <span class="dock-cap">{{ localAccess ? '操作电脑' : '操作服务器' }}</span>
    </button>
    <button v-if="auth.can('browser')"
        class="dock-btn browser"
        type="button"
        title="内置浏览器 · 点开看 AI 操作网页"
        @click="showBrowser = true"
      >
        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
          <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.7" />
          <path d="M3 12h18" fill="none" stroke="currentColor" stroke-width="1.7" />
          <path d="M12 3c2.6 2.4 3.9 5.5 3.9 9s-1.3 6.6-3.9 9c-2.6-2.4-3.9-5.5-3.9-9s1.3-6.6 3.9-9z" fill="none" stroke="currentColor" stroke-width="1.7" />
        </svg>
        <span class="dock-cap">{{ workbench ? '操作浏览器' : '浏览器' }}</span>
    </button>
  </div>
</template>

<style scoped>
.side-dock {
  display: flex;
  flex-flow: row wrap;
  align-items: center;
  justify-content: center;
  gap: 4px;
}
.dock-btn {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 13px;
  min-height: 36px;
  color: var(--fg-dim);
  background: transparent;
  border: none;
  border-radius: var(--button-radius);
  cursor: pointer;
  font-size: var(--font-control);
}
.dock-btn svg { width: 18px; height: 18px; }
.dock-btn:hover { background: var(--chip-bg); color: var(--fg); }
.dock-btn.on { background: var(--primary-fill); color: white; }
.dock-btn.on:hover { background: var(--primary-hover); }
@media (hover: none) { .dock-btn { min-height: 42px; } }
.dock-cap { line-height: 1.4; white-space: nowrap; letter-spacing: .02em; }
@media (max-width: 680px) {
  .side-dock { gap: 0; }
  .dock-btn { padding: 0 7px; gap: 5px; font-size: var(--font-caption); }
}
.workbench { flex-wrap: nowrap; gap: 8px; }
.workbench .dock-btn {
  flex: 1;
  min-width: 0;
  min-height: 44px;
  justify-content: center;
  padding: 0 4px;
  font-size: var(--font-control);
}
.workbench .dock-btn:not(.on) { background: var(--chip-bg); color: var(--fg); }
.workbench .dock-btn:not(.on):hover { background: var(--chip-hover); }
.workbench .dock-btn:focus-visible { outline-offset: -2px; }
/* —— 操作电脑开关上的呼吸亮点（按钮本体在 .dock-btn.operate）：开启后一颗绿点呼吸，提示「正盯着屏幕、随时可代你动手」。 —— */
.operate-dot {
  position: absolute;
  top: 4px;
  right: 7px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--ok);
  border: 1.5px solid var(--input-bg);
  animation: operate-breathe 1.8s ease-in-out infinite;
}
@keyframes operate-breathe {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.55;
    transform: scale(0.82);
  }
}
</style>

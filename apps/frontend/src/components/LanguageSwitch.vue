<script setup lang="ts">
import { computed, ref } from 'vue';
import { useAppStore } from '../stores/app';
import { loadingEnglish, localeIssue, normalizeLocale } from '../i18n/ui';

defineProps<{ compact?: boolean }>();
const app = useAppStore();
const control = ref<HTMLSelectElement>();
const title = computed(() => app.locale === 'en' ? 'Language' : app.locale === 'zh-TW' ? '語言' : '语言');

async function choose(event: Event) {
  const select = event.currentTarget as HTMLSelectElement;
  await app.setLocale(normalizeLocale(select.value));
  // 加载失败时浏览器仍会显示刚选中的选项。与实际显示语言对齐，下次可重选。
  select.value = app.locale;
}
function dismiss() {
  localeIssue.value = undefined;
  control.value?.focus({ preventScroll: true });
}
</script>

<template>
  <div class="language-switch" :class="{ compact }" translate="no">
    <label class="language-control" title="语言 / Language">
      <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <ellipse cx="12" cy="12" rx="4" ry="9" />
        <path d="M3 12h18" />
      </svg>
      <span aria-hidden="true">{{ compact ? (app.locale === 'en' ? 'EN' : app.locale === 'zh-TW' ? '繁' : '中') : title }}</span>
      <select ref="control" :value="app.locale" :aria-busy="loadingEnglish" aria-label="语言 / Language" @change="choose">
        <option value="zh-CN" lang="zh-CN">简体中文</option>
        <option value="zh-TW" lang="zh-TW">繁體中文</option>
        <option value="en" lang="en">English</option>
      </select>
    </label>
    <span v-if="loadingEnglish || localeIssue" class="language-status" role="status">
      <button v-if="localeIssue" type="button" class="dismiss" :aria-label="app.locale === 'en' ? 'Dismiss language message' : '关闭语言提示'" @click="dismiss">×</button>
      <template v-if="loadingEnglish">正在加载 / Loading…</template>
      <template v-else-if="localeIssue === 'load'">英文加载失败。请保存工作后刷新。 / English unavailable. Save your work and reload.</template>
      <template v-else>{{ app.locale === 'en' ? 'Language changed for this page only. Check browser storage.' : '语言仅在本页生效，请检查浏览器的存储权限。' }}</template>
    </span>
  </div>
</template>

<style scoped>
.language-switch { position: relative; min-width: 0; color: var(--fg); }
.language-control {
  position: relative; display: flex; align-items: center; gap: 7px;
  min-height: 36px; border-radius: 8px; font-size: var(--font-caption);
}
.language-control svg { flex: none; color: var(--fg-dim); }
.language-control select {
  flex: 0 1 auto; margin-inline-start: auto; min-width: 0; max-width: 100%; min-height: 32px;
  color: var(--fg); background: var(--chip-bg); padding: 4px; border: 1px solid var(--line);
  border-radius: 7px; font: inherit; cursor: pointer;
}
.language-control option { color: var(--fg); background: var(--page-bg); }
.language-control select:focus-visible, .compact .language-control:focus-within { outline: 2px solid var(--action-ink); outline-offset: 2px; }
.compact { flex: none; width: max-content; }
.compact .language-control { min-width: 54px; justify-content: center; padding: 0 6px; gap: 4px; }
.compact .language-control:hover { background: var(--chip-hover); }
.compact select { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; }
.language-status { display: block; max-width: 32ch; font-size: var(--font-caption); line-height: 1.5; overflow-wrap: anywhere; }
.language-status .dismiss {
  display: grid; place-items: center; float: right; margin: 0 0 2px 4px;
  min-width: 32px; width: 32px; height: 32px; padding: 0; border: 0; border-radius: 50%;
  color: var(--fg); background: var(--chip-bg); font-size: 19px; cursor: pointer;
}
.language-status .dismiss:focus-visible { outline: 2px solid var(--action-ink); outline-offset: 1px; }
.compact .language-status {
  position: absolute; z-index: 5; top: 100%; right: 0; padding: 8px 10px;
  width: min(228px, 68vw); background: var(--page-bg); box-shadow: var(--menu-shadow); border-radius: 8px;
}
@media (pointer: coarse) {
  .language-control, .language-control select { min-height: 40px; }
  .language-control select { font-size: 16px; }
}
</style>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useAppStore } from '../stores/app';
import { loadingLocale, failedLocale, localeIssue, normalizeLocale } from '../i18n/ui';

defineProps<{ compact?: boolean }>();
const app = useAppStore();
const control = ref<HTMLSelectElement>();
const title = computed(() => app.locale === 'en' ? 'Language' : app.locale === 'zh-TW' ? '語言' : '语言');

// 本控件在词典未下载或下载失败时也必须可读，提示不能依赖该词典。
const notice = computed(() => {
  const lang = failedLocale.value || loadingLocale.value || app.locale;
  if (loadingLocale.value) return lang === 'zh-TW' ? '正在載入繁體中文…' : 'Loading English…';
  if (localeIssue.value === 'load') return lang === 'zh-TW'
    ? '無法載入繁體中文，已保留目前的語言。請先儲存工作，再重新整理頁面。'
    : 'English unavailable. Save your work and reload.';
  return lang === 'en' ? 'Language changed for this page only. Check browser storage.' : lang === 'zh-TW'
    ? '語言只在本頁生效，請檢查瀏覽器的儲存權限。' : '语言仅在本页生效，请检查浏览器的存储权限。';
});

async function choose(event: Event) {
  const select = event.currentTarget as HTMLSelectElement;
  await app.setLocale(normalizeLocale(select.value));
  // 加载失败时浏览器仍会显示刚选中的选项。与实际显示语言对齐，下次可重选。
  select.value = loadingLocale.value || app.locale;
}
function dismiss() {
  localeIssue.value = undefined;
  control.value?.focus({ preventScroll: true });
}
</script>

<template>
  <div class="language-switch" :class="{ compact }" translate="no">
    <label class="language-control" :title="title">
      <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <ellipse cx="12" cy="12" rx="4" ry="9" />
        <path d="M3 12h18" />
      </svg>
      <span aria-hidden="true">{{ compact ? (app.locale === 'en' ? 'EN' : app.locale === 'zh-TW' ? '繁' : '中') : title }}</span>
      <select ref="control" :value="loadingLocale || app.locale" :aria-busy="!!loadingLocale" :aria-label="title" @change="choose">
        <option value="zh-CN" lang="zh-CN">简体中文</option>
        <option value="zh-TW" lang="zh-TW">繁體中文</option>
        <option value="en" lang="en">English</option>
      </select>
    </label>
    <span v-if="loadingLocale || localeIssue" class="language-status" role="status" :lang="failedLocale || loadingLocale || app.locale">
      <button v-if="localeIssue" type="button" class="dismiss"
              :aria-label="app.locale === 'en' ? 'Dismiss language message' : app.locale === 'zh-TW' ? '關閉語言提示' : '关闭语言提示'"
              @click="dismiss">×</button>
      {{ notice }}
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

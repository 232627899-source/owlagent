import { createI18n } from 'vue-i18n';
import { watch } from 'vue';
import { ui, uiLocale } from './ui';
import zhCN from './locales/zh-CN';
import zhTW from './locales/zh-TW';
import en from './locales/en';

declare module 'vue' {
  interface ComponentCustomProperties {
    $ui: typeof ui;
  }
}

export const i18n = createI18n({
  legacy: false,
  locale: uiLocale.value,
  fallbackLocale: 'zh-CN',
  messages: { 'zh-CN': zhCN, 'zh-TW': zhTW, en },
});

watch(uiLocale, locale => { i18n.global.locale.value = locale; }, { flush: 'sync' });

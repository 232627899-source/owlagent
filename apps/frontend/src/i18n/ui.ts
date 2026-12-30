import { ref, toDisplayString } from 'vue';
import { beginPrefetch, endPrefetch } from '../utils/chunkRecovery.js';

export type LocaleCode = 'zh-CN' | 'zh-TW' | 'en';
type Labels = Readonly<Record<string, string>>;
type Values = Readonly<Record<string, unknown>> | readonly unknown[];
const storageKey = 'owlagent.locale';

export function normalizeLocale(value: unknown): LocaleCode {
  return value === 'en' || value === 'zh-TW' ? value : 'zh-CN';
}

function readLocale(): LocaleCode {
  try { return normalizeLocale(localStorage.getItem(storageKey)); }
  catch { return 'zh-CN'; }
}

const initial = readLocale();
export const uiLocale = ref<LocaleCode>(initial === 'en' ? 'zh-CN' : initial);
export const loadingEnglish = ref(false);
export const localeIssue = ref<'load' | 'storage'>();
let english: Labels | undefined;
let loading: Promise<Labels> | undefined;
let request = 0;

/** 先查固定文案，再插入动态值。用户输入、文件名及代码不参与词条匹配。 */
export function formatUi(source: string, labels?: Labels, values?: Values): string {
  const text = labels && Object.hasOwn(labels, source) ? labels[source] : source;
  if (!values) return text;
  return text.replace(/\{([a-zA-Z_$][\w$]*|\d+)\}/g, (token, key: string) =>
    Object.hasOwn(values, key) ? String(values[key as keyof Values]) : token);
}

export function ui(source: string, values?: Values, mode?: 'interpolation'): string {
  // Vue 插值将空值显示为空串，将对象显示为格式化文本。普通脚本字符串仍沿用原本的转换。
  const args = mode === 'interpolation' && Array.isArray(values) ? values.map(value => toDisplayString(value)) : values;
  return formatUi(source, uiLocale.value === 'en' ? english : undefined, args);
}

async function loadEnglish(): Promise<Labels> {
  // 语言文件失败仍能使用当前界面，不能触发全页自动重载而丢掉尚未发送的附件。
  beginPrefetch();
  try {
    const module = await import('./ui-text.js');
    if (!module?.default) throw new Error('Language file unavailable');
    return module.default;
  } finally {
    endPrefetch();
    loading = undefined;
  }
}

/** 仅在用户选择英文时加载词典。切回中文后，已发出的异步请求不能反过来改变语言。 */
export async function setUiLocale(value: LocaleCode, persist = true): Promise<void> {
  const target = normalizeLocale(value);
  const turn = ++request;
  localeIssue.value = undefined;
  loadingEnglish.value = target === 'en' && !english;
  if (target === 'en' && !english) {
    try {
      loading ??= loadEnglish();
      english = await loading;
      if (turn !== request) return;
    } catch {
      if (turn === request) localeIssue.value = 'load';
      return;
    } finally {
      if (turn === request) loadingEnglish.value = false;
    }
  }
  uiLocale.value = target;
  if (persist) {
    try { localStorage.setItem(storageKey, target); }
    catch { localeIssue.value = 'storage'; }
  }
}

export function restoreUiLocale(): void {
  if (initial === 'en') void setUiLocale(initial, false);
}

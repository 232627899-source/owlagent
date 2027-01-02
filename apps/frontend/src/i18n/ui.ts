import { ref, toDisplayString } from 'vue';
import { beginPrefetch, endPrefetch } from '../utils/chunkRecovery.js';

export type LocaleCode = 'zh-CN' | 'zh-TW' | 'en';
type Labels = Readonly<Record<string, string>>;
type Values = Readonly<Record<string, unknown>> | readonly unknown[];
const storageKey = 'owlagent.locale';

export function normalizeLocale(value: unknown): LocaleCode {
  if (value === 'en') return 'en';
  return typeof value === 'string' && /^zh[-_](?:Hant(?:[-_](?:TW|HK|MO))?|TW|HK|MO)$/i.test(value)
    ? 'zh-TW' : 'zh-CN';
}

// 浏览器使用繁体时，首次访问直接显示繁体。已选语言始终优先，包括手动选择简体。
export function preferredLocale(saved: string | null, browserLanguage: string | undefined): LocaleCode {
  if (saved !== null) return normalizeLocale(saved);
  return normalizeLocale(browserLanguage) === 'zh-TW' ? 'zh-TW' : 'zh-CN';
}

function readLocale(): LocaleCode {
  let saved: string | null = null;
  try { saved = localStorage.getItem(storageKey); } catch { /* 隐私模式仍可选择界面语言。 */ }
  return preferredLocale(saved, typeof navigator !== 'undefined' ? navigator.language : undefined);
}

const initial = readLocale();
type DictionaryLocale = Exclude<LocaleCode, 'zh-CN'>;
export const uiLocale = ref<LocaleCode>('zh-CN');
export const loadingLocale = ref<DictionaryLocale>();
export const localeIssue = ref<'load' | 'storage'>();
export const failedLocale = ref<DictionaryLocale>();
const dictionaries = new Map<DictionaryLocale, Labels>();
const requests = new Map<DictionaryLocale, Promise<Labels>>();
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
  return formatUi(source, uiLocale.value === 'zh-CN' ? undefined : dictionaries.get(uiLocale.value), args);
}

// 按需加载。两个语言请求可以交错完成；相同资源只请求一次。
async function loadLabels(target: DictionaryLocale): Promise<Labels> {
  beginPrefetch();
  try {
    const module = target === 'zh-TW' ? await import('./ui-text-tw.js') : await import('./ui-text.js');
    if (!module?.default) throw new Error('Language file unavailable');
    dictionaries.set(target, module.default);
    return module.default;
  } finally {
    endPrefetch();
    requests.delete(target);
  }
}

/** 只应用最后一次选择。词典未就绪时保留原语言，加载失败不刷新页面或丢弃草稿。 */
export async function setUiLocale(value: LocaleCode, persist = true): Promise<void> {
  const target = normalizeLocale(value);
  const turn = ++request;
  localeIssue.value = undefined;
  failedLocale.value = undefined;
  if (target !== 'zh-CN' && !dictionaries.has(target)) {
    loadingLocale.value = target;
    try {
      let pending = requests.get(target);
      if (!pending) {
        pending = loadLabels(target);
        requests.set(target, pending);
      }
      await pending;
      if (turn !== request) return;
    } catch {
      if (turn === request) {
        failedLocale.value = target;
        localeIssue.value = 'load';
      }
      return;
    } finally {
      if (turn === request) loadingLocale.value = undefined;
    }
  } else {
    loadingLocale.value = undefined;
  }
  uiLocale.value = target;
  if (persist) {
    try { localStorage.setItem(storageKey, target); }
    catch { localeIssue.value = 'storage'; }
  }
}

export function restoreUiLocale(): Promise<void> | undefined {
  if (initial !== 'zh-CN') return setUiLocale(initial, false);
}

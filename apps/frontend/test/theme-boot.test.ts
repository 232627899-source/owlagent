// 首屏主题：样式表加载前就要写好 data-theme，真跑 index.html 里的那段脚本。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const script = /<script>([\s\S]*?)<\/script>/.exec(html);

const WINDOWS = { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' };
const LINUX = { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' };
const MAC = { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' };
const PAD = { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 };
const PHONE = { platform: 'iPhone', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' };

type Agent = { platform: string; userAgent: string; maxTouchPoints?: number };
function start(read: () => string | null, navigator: Agent = WINDOWS, systemDark = false): Record<string, string> {
  const root: { dataset: Record<string, string> } = { dataset: {} };
  const matchMedia = (query: string) => ({ matches: query.includes('dark') && systemDark });
  vm.runInNewContext(script![1], { document: { documentElement: root }, localStorage: { getItem: read }, navigator, matchMedia, window: { matchMedia } });
  return root.dataset;
}
const boot = (read: () => string | null) => start(read).theme;

test('选过深色才用深色，没选过、坏值或读不到存储都用浅色', () => {
  const broken = () => { throw new Error('存储被禁用'); };
  const shown = [() => 'dark', () => 'light', () => null, () => 'blue', broken].map(boot);
  assert.deepEqual(shown, ['dark', 'light', 'light', 'light', 'light']);
});

test('三个系统没选过时都是浅色，选了「跟随系统」才看系统', () => {
  const agents = { WINDOWS, LINUX, MAC, PAD, PHONE };
  const shown = Object.entries(agents).map(([name, agent]) => [name,
    start(() => null, agent, true).theme, start(() => 'auto', agent, true).theme, start(() => 'auto', agent, false).theme]);
  assert.deepEqual(shown, Object.keys(agents).map((name) => [name, 'light', 'dark', 'light']));
});

test('首屏脚本认苹果设备和 Mac 窗口，与 utils/platform.ts 的判断一致', async () => {
  const { detectClientOs } = await import('../src/utils/platform');
  const window = { ...MAC, userAgent: MAC.userAgent + ' OwlAgentMac/2026.12.24' };
  const agents = [WINDOWS, LINUX, MAC, PAD, PHONE, window];
  const marks = agents.map((agent) => { const root = start(() => null, agent); return [root.ui, root.shell]; });
  assert.deepEqual(marks, agents.map((agent) => [
    ['darwin', 'ios'].includes(detectClientOs(agent)) ? 'apple' : undefined, agent === window ? 'mac' : undefined]));
});

test('没选过主题时，首屏脚本和应用状态的默认值一致', async () => {
  const { pickTheme } = await import('../src/stores/app');
  const cases = [WINDOWS, LINUX, MAC].flatMap((agent) => [null, 'dark', 'light', 'auto', 'blue'].flatMap((saved) =>
    [false, true].map((systemDark) => ({ agent, saved, systemDark }))));
  const fromPage = cases.map(({ agent, saved, systemDark }) => start(() => saved, agent, systemDark).theme);
  assert.deepEqual(fromPage, cases.map(({ saved, systemDark }) => {
    const choice = pickTheme(saved);
    return choice === 'auto' ? (systemDark ? 'dark' : 'light') : choice;
  }));
});

test('跟随系统：系统换深浅色，界面跟着换；选定以后不再跟', async () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const saved = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { value: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v), removeItem: (k: string) => saved.delete(k) }, configurable: true });
  try {
    const { createPinia, setActivePinia } = await import('pinia');
    const { useAppStore } = await import('../src/stores/app');
    setActivePinia(createPinia());
    const app = useAppStore();
    app.setTheme('auto');
    app.setSystemDark(true);
    assert.equal(app.theme, 'dark');
    app.setSystemDark(false);
    assert.equal(app.theme, 'light');
    app.setSystemDark(true);
    app.toggleTheme(); // 正显示深色，点一下就固定成浅色
    assert.equal(app.theme, 'light');
    assert.equal(saved.get('owlagent.theme'), 'light');
  } finally {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('设置里搜得到「跟随系统」，又不抢走搜「系统」「自动」时原来的第一条', async () => {
  const { searchSettings } = await import('../src/utils/settingsNav');
  const first = (word: string) => { const [page] = searchSettings(word, true); return [page?.id, page?.anchor].join(' '); };
  assert.equal(first('跟随系统'), 'display theme');
  assert.equal(first('系统'), 'system access');
  assert.equal(first('自动'), 'voice speech');
});

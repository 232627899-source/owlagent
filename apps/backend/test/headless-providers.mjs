// 服务商卡与零词元三个分组·无头亲验（真服务、真点真存）。
//   导入模型的规则（README R25「导入模型」）：先勾选要哪些型号，再决定要不要设成默认。
//   ① 已经有模型在用：默认不动任何分配，勾了「同时设为…默认模型」也只改那一个用途；
//   ② 同一把密钥、同一个分组再导一次：合进原来那条，已有的型号一个不丢；不同密钥各存各的；
//   ③ 从零开始配：一次把这个分组能干的用途全配上，干不了的不许乱设。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-providers.mjs`；打真机 8787 加 `--live`。
import { artifactsDir } from './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
let pass = 0, fail = 0;
const fails = [];
const ok = (c, l) => { c ? (pass++, console.log('  PASS', l)) : (fail++, fails.push(l), console.log('  FAIL', l)); };

const OUT = artifactsDir('providers');
const token = readFileSync(path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), '.token'), 'utf8').trim();
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); }, token);
const api = async (method, pathname, body) => {
  const r = await fetch(BASE + pathname, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, j: await r.json().catch(() => ({})) };
};
const modelState = async () => (await api('GET', '/api/models/providers')).j;

/** 命令面板 → 模型配置 → 添加模型，停在「选服务商」那一页。一个模型都没有时会先进新手引导，点「稍后设置」跳过。 */
async function openAddModel() {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('.composer-input, button.skip').first().waitFor({ timeout: 45000 });
  const skip = page.locator('button.skip:has-text("稍后设置")');
  if (await skip.count()) await skip.first().click();
  await page.locator('.composer-input').first().waitFor({ timeout: 20000 });
  await page.keyboard.press('ControlOrMeta+k');
  await page.locator('.cp-input').first().fill('模型');
  const item = page.locator('.cp-item[data-command=models]');
  await item.waitFor({ timeout: 10000 });
  const found = await item.count();
  await item.click();
  await page.waitForSelector('button.add', { timeout: 10000 }); // 模型管理页按需加载，等真出现
  const entry = await page.locator('button.add').count();
  await page.locator('button.add').first().click();
  await page.locator('button.prov').first().waitFor({ timeout: 10000 });
  return { found, entry };
}
const opened = await openAddModel();
ok(opened.found > 0, '命令面板搜到模型项');
ok(opened.entry > 0, '模型页有「添加模型」入口');

// 两张新卡断言
const kimi = page.locator('text=Kimi · 月之暗面').first();
const zhipu = page.locator('text=智谱 GLM').first();
ok(await kimi.count() > 0, 'Kimi · 月之暗面 卡出现');
ok(await zhipu.count() > 0, '智谱 GLM 卡出现');

// 点 Kimi 卡 → 只露密钥框（lockConfig：接入地址不外露）
await kimi.click();
await page.waitForTimeout(600);
const keyInput = page.locator('input[type="password"], input[placeholder*="Key"], input[placeholder*="密钥"]').first();
ok(await keyInput.count() > 0, 'Kimi 卡点开只有密钥框（lockConfig）');
const urlInputVisible = await page.locator('input[value*="api.kimi.com"]').count();
ok(urlInputVisible === 0, '接入地址不外露（免得改错）');

await page.locator('.actions button:has-text("换服务商")').click();
const lingke = page.locator('button.prov').filter({ hasText: '灵刻大模型' });
const zero = page.locator('button.prov').filter({ hasText: '零词元大模型' });
ok(await lingke.count() === 1, '原中转站显示为「灵刻大模型」');
ok(await zero.count() === 1, '新增「零词元大模型」卡');
const zeroHeight = await zero.evaluate((el) => el.getBoundingClientRect().height);
ok(zeroHeight > 0 && zeroHeight < 140, `服务商卡高度已压缩（${Math.round(zeroHeight)}px）`);
await page.screenshot({ path: path.join(OUT, 'zero-token-providers.png') });

const CLAUDE_FIXTURE = [
  'claude-fable-5', 'claude-fable-5-1', 'claude-haiku-4-5-20251001', 'claude-haiku-5-5',
  'claude-opus-4-5-20251101', 'claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8',
  'claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-4-5-20250929', 'claude-sonnet-4-6',
  'claude-sonnet-5', 'claude-sonnet-5-5',
];
const OPENAI_FIXTURE = [
  'codex-auto-review', 'gpt-4o-audio-preview', 'gpt-4o-realtime-preview', 'gpt-5.2',
  'gpt-5.2-2025-12-11', 'gpt-5.2-chat-latest', 'gpt-5.2-pro', 'gpt-5.2-pro-2025-12-11',
  'gpt-5.3-codex-spark', 'gpt-5.4', 'gpt-5.4-2026-03-05', 'gpt-5.4-mini', 'gpt-5.6',
  'gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-6', 'gpt-6-astra', 'gpt-6-luna',
  'gpt-6-sol', 'gpt-6.1-sol', 'gpt-image-1', 'gpt-image-1.5', 'gpt-image-2',
  'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst',
];
const CN_FIXTURE = [
  'deepseek-v4-pro', 'glm-5.3', 'kimi-k3', 'seedream-image-v5.0-pro', 'kling-video-v4',
  'hy-3d-3.1', 'minimax-speech-2.8-hd', 'hy-asr-3.0-preview', 'wand-asr-v1', 'minimax-music-v3.0',
  'kinfra-text-embedding-0.6b', 'hy-image-v3', 'indextts-2', 'deepseek/deepseek-v4-flash',
];

const zeroProviderIds = new Map();
const zeroProviderNames = { claude: '零词元大模型-claude', openai: '零词元大模型-openai', cn: '零词元大模型-国产模型' };
const realKeys = {
  claude: process.env.OWL_TEST_ZZQ_CLAUDE_KEY || process.env.OWL_TEST_ZZQ_KEY || '',
  openai: process.env.OWL_TEST_ZZQ_OPENAI_KEY || '',
  cn: process.env.OWL_TEST_ZZQ_CN_KEY || '',
};
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/** 导入清单一页 20 个，翻完全部页，把列出来的型号收齐。 */
async function listedModels() {
  const ids = [];
  for (;;) {
    ids.push(...await page.locator('.import-row bdi').allInnerTexts());
    const next = page.locator('.import-pager button:has-text("下一页")');
    if (!await next.count() || await next.isDisabled()) return ids;
    await next.click();
  }
}

/**
 * 走一遍界面：选零词元 → 选分组 → 填密钥 → 测试连通 → 保存。
 * asDefault＝要不要勾「同时设为…默认模型」。返回保存请求的内容、服务端回的那条服务商、存完后的整份模型配置。
 */
async function importGroup(group, fixture, { asDefault, note = '' }) {
  const key = realKeys[group];
  const tag = group + note;
  await page.unroute('**/api/models/test').catch(() => {});
  if (!key) {
    await page.route('**/api/models/test', (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, models: fixture }),
    }));
  }
  if (await page.locator('button.add').count()) await page.locator('button.add').first().click();
  await zero.click();
  const option = page.locator(`[data-testid="zero-group-${group}"]`);
  await option.click();
  ok(await option.getAttribute('aria-pressed') === 'true', `${tag} 分组选中`);
  await page.locator('input[type="password"]').fill(key || `e2e-zero-${group}`);
  const testResp = page.waitForResponse((r) => r.url().includes('/api/models/test'), { timeout: 90000 });
  await page.locator('.actions button:has-text("测试连通")').click();
  const discovered = await (await testResp).json();
  await page.locator('.import-choices').waitFor({ timeout: 10000 });
  const listed = await listedModels();
  ok(discovered.ok && same(listed, discovered.models), `${tag} 页面列出的就是这把密钥真实可用的 ${discovered.models.length} 个型号（实得 ${listed.length} 个）`);
  ok(await page.getByText(zeroProviderNames[group], { exact: true }).count() > 0, `${tag} 表单标题带分组名称`);
  const box = page.locator('.assign-defaults', { hasText: '默认模型' }).locator('input');
  const offered = await box.count() ? await box.isChecked() : null;
  if (await box.count()) await box.setChecked(asDefault);
  const preview = await page.locator('.assignment-preview dd').allInnerTexts(); // 保存前列给用户看的「将设置的默认模型」
  const providerReq = page.waitForRequest((r) => r.url().endsWith('/api/models/providers') && r.method() === 'POST', { timeout: 30000 });
  await page.locator('.actions button:has-text("保存")').click();
  const request = await providerReq;
  const provider = (await (await request.response()).json()).provider || {};
  await page.locator('button.add').first().waitFor({ timeout: 10000 }); // 存完回到模型列表
  ok(provider.name === zeroProviderNames[group], `${tag} 保存后显示为「${zeroProviderNames[group]}」`);
  const sent = request.postDataJSON();
  ok(same(sent.models, discovered.models), `${tag} 只把这 ${discovered.models.length} 个真实型号交去保存`);
  return { sent, provider, offered, preview, discovered: discovered.models, state: await modelState() };
}

// ══ ① 已经有模型在用：导入三个分组，不许动现有的默认 ══
const legacyCreated = await api('POST', '/api/models/providers', { type: 'openai-compatible', name: '既有生图服务', baseURL: 'http://127.0.0.1:1/v1', models: ['legacy-image'] });
const legacyProviderId = legacyCreated.j.provider?.id || '';
const legacyRole = await api('POST', '/api/models/roles', { role: 'image', providerId: legacyProviderId, model: 'legacy-image' });
ok(legacyRole.status === 200 && !!legacyProviderId, '预置一个不能被覆盖的旧生图默认');
await openAddModel();
const before = await modelState();
const keptImage = (state) => state.roles?.image?.providerId === legacyProviderId && state.roles?.image?.model === 'legacy-image';
const defaultsOf = (state) => JSON.stringify([state.defaultProvider, state.defaultModel, state.roles]);

const claude = await importGroup('claude', CLAUDE_FIXTURE, { asDefault: false });
zeroProviderIds.set('claude', claude.provider.id);
ok(claude.provider.models.every((id) => id.startsWith('claude-')), 'Claude 分组不混入 OpenAI 或国产模型');
ok(claude.offered === false, '已有模型在用时，「设为默认」不替用户勾上');
ok(defaultsOf(claude.state) === defaultsOf(before), '没勾「设为默认」：原来的对话默认和各用途一个都没动');

const openai = await importGroup('openai', OPENAI_FIXTURE, { asDefault: true });
zeroProviderIds.set('openai', openai.provider.id);
ok(openai.provider.models.every((id) => id.startsWith('gpt-') || id.startsWith('codex-')), 'OpenAI 分组不混入 Claude 或国产模型');
ok(!openai.provider.models.includes('deepseek-v4-pro'), 'OpenAI 分组不混入国产模型');
if (!realKeys.openai) ok(openai.provider.models.includes('gpt-5.2-2025-12-11') && openai.provider.models.includes('gpt-5.4-2026-03-05'), 'OpenAI 快照模型也按真实权限保存');
ok(openai.state.defaultProvider === openai.provider.id && openai.state.defaultModel === 'gpt-6.1-sol', `勾了「设为默认」：默认对话换成 GPT-6.1 Sol（实得 ${openai.state.defaultModel}）`);
ok(JSON.stringify(openai.state.roles) === JSON.stringify(before.roles) && keptImage(openai.state), '只改勾的那一个用途：原有的生图默认照旧');

const cn = await importGroup('cn', CN_FIXTURE, { asDefault: false });
zeroProviderIds.set('cn', cn.provider.id);
ok(cn.provider.models.every((id) => !id.startsWith('claude-') && !id.startsWith('gpt-') && !id.startsWith('codex-')), '国产分组不混入 Claude 或 OpenAI 模型');
ok(defaultsOf(cn.state) === defaultsOf(openai.state), '再导一个分组不勾默认：上一步设好的默认不变');

ok(zeroProviderIds.size === 3 && new Set(zeroProviderIds.values()).size === 3, '三个分组同时保留三个独立配置，互不覆盖');
const savedOf = (state, group) => state.providers.find((p) => p.id === zeroProviderIds.get(group))?.models || [];
ok(same(savedOf(cn.state, 'claude'), claude.discovered) && same(savedOf(cn.state, 'openai'), openai.discovered) && same(savedOf(cn.state, 'cn'), cn.discovered), '三条配置各自的型号都还在，一个不多一个不少');
const picker = await api('GET', '/api/models/chat-picker');
const pickerNames = (picker.j.groups || []).filter((g) => [...zeroProviderIds.values()].includes(g.id)).map((g) => g.name).sort();
ok(picker.status === 200 && JSON.stringify(pickerNames) === JSON.stringify(Object.values(zeroProviderNames).sort()), '输入框模型分组也显示三个不同的分组名称');

// ══ ② 同一把密钥、同一个分组再导：合进原来那条 ══
if (!realKeys.openai) {
  const chatBefore = [cn.state.defaultProvider, cn.state.defaultModel];
  const imageOnly = await importGroup('openai', ['gpt-image-2.5-sunburst'], { asDefault: true, note: '（只有生图权限）' });
  ok(imageOnly.provider.id === zeroProviderIds.get('openai'), '同分组再次保存复用原配置，不新增重复项');
  ok(same(imageOnly.provider.models, OPENAI_FIXTURE), `原来的型号一个不丢，也不重复（${imageOnly.provider.models.length} 个）`);
  ok(imageOnly.state.roles.image?.providerId === imageOnly.provider.id && imageOnly.state.roles.image?.model === 'gpt-image-2.5-sunburst', '勾了默认：媒体专用分组照样设好默认生图');
  ok(JSON.stringify(Object.keys(imageOnly.sent.assignments || {})) === '["image"]', `没有对话权限时，保存请求里只有生图一项（实得 ${JSON.stringify(imageOnly.sent.assignments)}）`);
  ok(imageOnly.state.defaultProvider === chatBefore[0] && imageOnly.state.defaultModel === chatBefore[1], '无对话权限时不写默认对话');
  ok(imageOnly.state.roles.coding?.providerId !== imageOnly.provider.id, '无对话权限时不写默认编程');

  const otherFamilies = ['dall-e-3', 'sora-2', 'tts-1-hd', 'whisper-1', 'text-embedding-3-large'];
  const others = await importGroup('openai', otherFamilies, { asDefault: true, note: '（其他模型族）' });
  ok(others.provider.id === zeroProviderIds.get('openai') && same(others.provider.models, [...OPENAI_FIXTURE, ...otherFamilies]), '其他 OpenAI 模型族仍合进 OpenAI 分组配置');
  ok(others.state.roles.image?.model === 'dall-e-3', '其他 OpenAI 生图模型进入正确用途');
}

// ══ ③ 从零开始配：能干的用途一次配齐，干不了的不乱设 ══
/** 清空全部服务商再导入这一个分组。第一次配没有「设为默认」这个勾：总得有默认可用，直接配上，并在保存前列出来。 */
async function fromScratch(group, fixture, note) {
  for (const p of (await modelState()).providers) await api('DELETE', `/api/models/providers/${p.id}`);
  const left = await modelState();
  ok(left.providers.length === 0 && !left.defaultModel && Object.keys(left.roles || {}).length === 0, `${group}${note} 前置：模型配置已清空`);
  await openAddModel();
  const r = await importGroup(group, fixture, { asDefault: true, note });
  ok(r.offered === null && r.preview.length > 0 && same(r.preview, Object.values(r.sent.assignments || {})), `${group}${note} 保存前列出了将设置的默认模型，和真正存下的一致（${r.preview.length} 项）`);
  return { ...r, uses: (role) => (r.state.roles?.[role]?.providerId === r.provider.id ? r.state.roles[role].model : undefined) };
}
if (!Object.values(realKeys).some(Boolean)) {
  const c = await fromScratch('claude', CLAUDE_FIXTURE, '（从零）');
  ok(c.state.defaultModel === 'claude-opus-5-5' && c.uses('coding') === 'claude-opus-5-5', 'Claude 默认对话与编程正确');
  ok(['image', 'video', 'threed', 'voice', 'music', 'asr'].every((role) => !c.state.roles?.[role]), 'Claude 分组不误设生图和其他媒体默认');

  const o = await fromScratch('openai', OPENAI_FIXTURE, '（从零）');
  ok(o.state.defaultModel === 'gpt-6.1-sol' && o.uses('coding') === 'gpt-6.1-sol', 'OpenAI 默认对话与编程＝GPT-6.1 Sol');
  ok(o.uses('image') === 'gpt-image-2.5-sunburst', 'OpenAI 默认生图＝GPT Image 2.5 Sunburst');

  const n = await fromScratch('cn', CN_FIXTURE, '（从零）');
  ok(n.state.defaultModel === 'deepseek-v4-pro' && n.uses('coding') === 'deepseek-v4-pro', '国产默认对话与编程正确');
  ok(n.uses('image') === 'seedream-image-v5.0-pro', '国产默认生图正确');
  ok(n.uses('video') === 'kling-video-v4' && n.uses('threed') === 'hy-3d-3.1', '国产默认视频与 3D 正确');
  ok(n.uses('voice') === 'minimax-speech-2.8-hd' && n.uses('music') === 'minimax-music-v3.0', '国产默认语音与音乐正确');
  // hy-asr-3.0-preview 要走单独的音频接口，现在只列在清单里、不能指定（README R25「分配用途」；zero-token-catalog.test.ts 钉着）
  ok(n.uses('asr') === 'wand-asr-v1' && n.provider.models.includes('hy-asr-3.0-preview'), '国产默认语音识别正确，用不了的那个留在清单里但不会被选上');

  const o3 = await fromScratch('openai', ['o3'], '（只有 o 系列）');
  ok(o3.state.defaultModel === 'o3' && o3.uses('coding') === 'o3', '只有 o 系列可用时也真实设置默认对话与编程');
}

await browser.close();
console.log(`\n通过 ${pass} · 失败 ${fail}`);
if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
process.exit(0);

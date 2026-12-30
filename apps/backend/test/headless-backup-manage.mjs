// 备份管理 UI 真机验收（2026-09-19·用户：「备份功能默认关闭（云端版一样）」「使用体验页面能删之前备份的文件」「加一个唯一备份」）：
//   隔离实例 + 无头 Chrome 走完整链——
//   ① 新装的实例：自动备份是关着的，徽章是灰色「自动备份已关闭」（不报红、不催）；
//   ② 立即备份三份 → 列表顶上如实写「共 3 个、占多少」，每份后面有「删除」；
//   ③ 点删除先弹确认、点「取消」一个字节不动；确认后删掉的是点的那份、盘上真没了、如实报腾出多少；
//   ④ 打开「唯一备份」先弹确认 → 当场只留最新一份、「保留 N 份」收起、设置里真存上了；
//   ⑤ 手机宽度（390）下文件名再长，删除按钮也不出界、页面不横向滚动；全程页面零报错。
// 跑法：node test/_run-rpa-isolated.mjs headless-backup-manage.mjs（隔离壳起好后端/前端 dist 与令牌，本脚本只管真点真验）。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（必须是第一条 import）
import { chromium } from 'playwright';
import { readFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const BASE = process.env.OWL_UI_BASE;
const appData = process.env.OWLAGENT_APP_DATA;
const artifacts = process.env.OWL_TEST_ARTIFACTS || process.cwd();
const TOKEN = readFileSync(path.join(appData, '.token'), 'utf8').trim();
const fail = (msg) => { console.error('✖ ' + msg); process.exit(1); };
const ok = (msg) => console.log('✔ ' + msg);
const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
const api = async (method, p, body) => {
  const r = await fetch(`${BASE}${p}`, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null;
  try { j = await r.json(); } catch { /* 空回执 */ }
  return { status: r.status, j };
};

// ① 新装的实例：自动备份默认关着（接口口径）
const st0 = await api('GET', '/api/admin/backup/status');
if (st0.status !== 200) fail(`读备份状态失败 HTTP ${st0.status}`);
if (st0.j.enabled !== false) fail(`新装的实例自动备份应默认关着，实际 enabled=${st0.j.enabled}`);
if (st0.j.single !== false) fail(`唯一备份应默认关着，实际 single=${st0.j.single}`);
ok('新装的实例：自动备份默认关着、唯一备份默认关着');

// 备份目录放在本次隔离根里（绝不碰真备份目录）；立即备份三份（同一分钟里名字自动顺延 -2、-3）
const target = path.join(path.dirname(appData), 'bk-e2e');
mkdirSync(target, { recursive: true });
const put = await api('PUT', '/api/admin/backup/settings', { targetDir: target, repoBundle: false });
if (put.status !== 200) fail(`存备份目录失败 HTTP ${put.status}：${JSON.stringify(put.j)}`);
if (put.j.settings.enabled !== false) fail('只存备份目录不该顺手把自动备份打开');
for (let i = 0; i < 3; i += 1) {
  const r = await api('POST', '/api/admin/backup/run-now');
  if (r.status !== 200 || !r.j.ok) fail(`第 ${i + 1} 份立即备份失败：${JSON.stringify(r.j)}`);
}
const zips = () => readdirSync(target).filter((n) => n.endsWith('.zip')).sort();
if (zips().length !== 3) fail(`应有 3 份备份，实际 ${zips().length}：${zips().join('、')}`);
const listed = (await api('GET', '/api/admin/backup/files')).j.files; // 新的在前
const oldest = listed[listed.length - 1].name;
const newest = listed[0].name;
ok(`立即备份三份：${zips().join('、')}`);

const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const pageErrors = [];
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((t) => {
    window.localStorage.setItem('owlagent.token', t);
    window.localStorage.setItem('owlagent.tourDone', '1');
    window.localStorage.setItem('owlagent.rpa.tourDone', '1');
  }, TOKEN);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 200)));
  const dialogs = [];
  let dialogAnswer = 'accept';
  page.on('dialog', async (d) => {
    dialogs.push(d.message());
    if (dialogAnswer === 'accept') await d.accept();
    else await d.dismiss();
  });
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('.composer, .chat-home, main').first().waitFor({ state: 'visible', timeout: 45000 });
  await page.keyboard.press('ControlOrMeta+k');
  await page.locator('.cp-input').first().fill('数据与备份');
  const block = page.locator('.bk-block').first();
  await block.waitFor({ state: 'visible', timeout: 30000 });
  await block.scrollIntoViewIfNeeded();

  // ① 徽章：灰色「自动备份已关闭」
  const badge = page.locator('[data-testid="backup-badge"]');
  await badge.waitFor({ state: 'visible', timeout: 15000 });
  const badgeText = (await badge.innerText()).trim();
  const badgeCls = (await badge.getAttribute('class')) || '';
  if (!badgeText.startsWith('自动备份已关闭')) fail(`徽章应写「自动备份已关闭」，实际「${badgeText}」`);
  if (!/\boff\b/.test(badgeCls) || /\bred\b/.test(badgeCls)) fail(`关着应是灰色徽章、不报红，实际 class="${badgeCls}"`);
  if (await page.locator('[data-testid="backup-auto-toggle"]').isChecked()) fail('「每天自动备份一次」应默认不勾');
  ok(`徽章如实：「${badgeText}」（灰色、不报红），「每天自动备份一次」默认不勾`);

  // ② 列表顶上如实写共几个、占多少；每份一个「删除」
  const total = page.locator('[data-testid="backup-total"]');
  await total.waitFor({ state: 'visible', timeout: 15000 });
  const totalText = (await total.innerText()).trim();
  if (!/^(?:共 )?3 个/.test(totalText)) fail(`总数不对：「${totalText}」`);
  await page.locator('details[data-entry="files"] > summary').click(); // 列表默认收起，先点开
  if ((await page.locator('[data-testid="backup-delete"]').count()) !== 3) fail('每份备份后面都该有一个「删除」');
  ok(`列表顶上：「${totalText}」，每份一个「删除」`);
  await page.screenshot({ path: path.join(artifacts, 'backup-manage-list.png') });

  // ③ 删除：先取消一次（一个字节不动），再确认删最旧那份
  const rowOf = (name) => page.locator('.bk-file', { has: page.locator('.bk-fname', { hasText: name }) }).first();
  dialogAnswer = 'dismiss';
  await rowOf(oldest).locator('[data-testid="backup-delete"]').click();
  await page.waitForTimeout(600);
  if (!existsSync(path.join(target, oldest))) fail('点了「取消」，文件却被删了');
  if (!dialogs.at(-1)?.includes('删除后无法恢复')) fail(`删除前的确认要说清删了恢复不了：${dialogs.at(-1)}`);
  if (dialogs.at(-1)?.includes('最新')) fail('最旧那份不该说成「最新」');
  ok('点删除先弹确认（说清删了恢复不了）；点「取消」一个字节不动');
  dialogAnswer = 'accept';
  await rowOf(oldest).locator('[data-testid="backup-delete"]').click();
  await page.locator('.bk-fname', { hasText: oldest }).waitFor({ state: 'detached', timeout: 20000 });
  if (existsSync(path.join(target, oldest))) fail('确认删除后，盘上那份还在');
  const msg = (await page.locator('.backup-msg.ok').first().innerText()).trim();
  if (!msg.includes('已删除') || !/腾出|释放/.test(msg)) fail(`删完要如实报腾出多少：「${msg}」`);
  if (zips().length !== 2) fail(`删完应剩 2 份，实际 ${zips().length}`);
  ok(`确认后删掉的正是最旧那份，盘上真没了：「${msg}」`);

  // ④ 打开唯一备份：先确认 → 当场只留最新一份、「保留 N 份」收起、设置真存上
  await page.locator('[data-testid="backup-single"]').click();
  await page.locator('.bk-file').nth(1).waitFor({ state: 'detached', timeout: 20000 });
  // 确认里要说清：留几份、清哪个目录、删了恢复不了、「立即备份」生成的也在清理之列（这三份就是它生成的）
  for (const part of ['每类只保留最新一份', target, '删除后无法恢复', '“立即备份”生成的也会清理']) {
    if (!dialogs.at(-1)?.includes(part)) fail(`打开唯一备份前的确认要说清「${part}」：${dialogs.at(-1)}`);
  }
  if (JSON.stringify(zips()) !== JSON.stringify([newest])) fail(`唯一备份应只留最新那份（${newest}），实际：${zips().join('、')}`);
  if (await page.locator('[data-testid="backup-keep"]').count()) fail('唯一备份打开后，「保留 N 份」应收起');
  if (!(await page.locator('[data-testid="backup-single"]').isChecked())) fail('唯一备份的勾没勾上');
  const st1 = (await api('GET', '/api/admin/backup/status')).j;
  if (st1.single !== true) fail('唯一备份没真存进设置');
  const msg2 = (await page.locator('.backup-msg.ok').first().innerText()).trim();
  if (!/^已清理 1 个旧备份，释放 \d/.test(msg2)) fail(`打开后的回执要如实报清掉几份、腾出多少：「${msg2}」`);
  ok(`打开唯一备份：当场只留最新一份（${newest}），「保留 N 份」收起：「${msg2}」`);
  await page.screenshot({ path: path.join(artifacts, 'backup-manage-single.png') });

  // ⑤ 手机宽度：长文件名下删除按钮不出界、页面不横向滚动
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  const geo = await page.evaluate(() => {
    const btn = document.querySelector('[data-testid="backup-delete"]');
    const r = btn ? btn.getBoundingClientRect() : null;
    return { right: r ? r.right : -1, width: window.innerWidth, scrollW: document.documentElement.scrollWidth };
  });
  if (geo.right < 0) fail('手机宽度下找不到删除按钮');
  if (geo.right > geo.width) fail(`手机宽度下删除按钮出界：右边 ${geo.right} > 屏宽 ${geo.width}`);
  if (geo.scrollW > geo.width + 1) fail(`手机宽度下页面横向滚动：内容宽 ${geo.scrollW} > 屏宽 ${geo.width}`);
  ok(`手机宽度（390）：删除按钮右边 ${Math.round(geo.right)} ≤ 屏宽 ${geo.width}，不横向滚动`);
  await page.screenshot({ path: path.join(artifacts, 'backup-manage-mobile.png') });
} finally {
  await browser.close();
}
if (pageErrors.length) fail(`页面报错：${pageErrors.join(' | ')}`);
ok('全程页面零报错');
console.log('\n备份管理 UI 全链验收通过：默认关闭 → 删除（取消/确认）→ 唯一备份 → 手机宽度。');
process.exit(0);

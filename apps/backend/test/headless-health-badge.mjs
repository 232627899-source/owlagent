// T143 模型列表访问被拒的红徽章·端到端验收（2026-09-10）：把「密钥坏了要让用户一眼看见」这件事从**后端真事件**一路验到**前端真 DOM**。
//
// 为什么不是「桩 /api/health」：卡面原话写的是桩 /api/health 的 issues，但落地时那条路被**刻意收窄**了——
//   /api/health 是**未鉴权**的公开探针，只报 issueCount / issueLevel 两个计数，明细（含用户名、服务商名、错误原文）
//   一律走已鉴权、已按用户隔离的 GET /api/models/providers.issues（bootstrap.ts 那几行注释写得很清楚）。
//   前端 ModelManager 的徽章也正是读后者。所以照卡面去桩 /api/health，桩了个**没人读的字段**，
//   徽章一辈子不会亮，闸也就一辈子咬不住东西——那是假绿，不是验收。
// 本支改成**一个桩都不打**：起一个本地的假模型服务商（先 401 后 200），走真的 POST /api/models/providers 建通道、
//   真的 GET /api/models/key-health?refresh=1 跑一轮真巡检 → 真的 alerts.raise/clear → 真的前端渲染。
//   验的东西比卡面口径更硬：连「巡检认不认 401」「恢复后清不清」这两段真链路一起咬住。
//
// 两个状态都要断到（卡面口径）：
//   ① 假服务商回 401 → 巡检记录访问被拒 → 打开「模型配置」，不用点就看见「服务商管理」旁边的提醒点；
//      点进去，**那一行**出现 [data-testid=model-issue-badge]，且是红的；
//   ② 假服务商改回 200 → 再巡一轮 → alerts.clear → 重开面板，提醒点和那一行的徽章都**没了**（别的行也不许冒出来）。
//
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-health-badge.mjs`；打真机 8787 加 `--live`。
//   退出码：全过 0，断言失败 1，环境问题 2（含隔离守卫拦下）。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（必须是第一条 import）
import { artifactsDir, freePort } from './_iso-guard.mjs';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
// 单次界面等待上限：面板/列表 8 秒还不出来本身就是要报的发现，绝不按 Playwright 默认 30 秒干等
// （并行门禁给单件的预算烧不起）。
const ACT_MS = Number(process.env.OWL_BADGE_ACT_MS || 8000);
// 通道名要够独特：面板里同时躺着隔离启动器建的那条假本地通道，行定位靠名字过滤，撞名就会定位到别人那行。
const PROVIDER_NAME = '徽章验收通道';
const PROVIDER_MODEL = 'probe-chat-1';
const BADGE = '[data-testid="model-issue-badge"]';
const DOT = '[data-testid="model-issue-dot"]'; // 「服务商管理」旁边的提醒点：面板一打开就在，不用点进去

let pass = 0;
let fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); } else { fail++; fails.push(label); console.log('  FAIL', label); }
}

/** 假模型服务商：OpenAI 兼容的 /v1/models，模式可现场切换——'bad' 拒绝访问，'wrong' 返回无效列表，'good' 返回正常列表。 */
function startFakeProvider(port) {
  const state = { mode: 'bad', hits: 0 };
  const srv = http.createServer((req, res) => {
    state.hits++;
    if (state.mode === 'bad') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(state.mode === 'wrong' ? { status: 'OK' } : { data: [{ id: PROVIDER_MODEL }] }));
  });
  return new Promise((resolve, reject) => {
    srv.on('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve({ srv, state }));
  });
}

async function api(pathname, token, init = {}) {
  const r = await fetch(BASE + pathname, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers || {}) },
  });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON 就留 null，由调用点按 status 处置 */ }
  return { status: r.status, json, text };
}

/** 开「模型配置」面板 → 数一眼提醒点 → 进「服务商管理」，等到通道列表真的渲染出来（列表是异步拉回来的，不等就会量到空面板）。 */
async function openModelPanel(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.locator('.composer, .chat-home, main').first().waitFor({ state: 'visible', timeout: ACT_MS * 2 });
  const skip = page.locator('button.skip:has-text("稍后设置")');
  if (await skip.count() > 0) {
    await skip.first().click();
    await page.locator('button.skip:has-text("稍后设置")').first().waitFor({ state: 'detached', timeout: ACT_MS }).catch(() => {});
  }
  await page.keyboard.press('ControlOrMeta+k');
  const input = page.locator('.cp-input').first();
  await input.waitFor({ state: 'visible', timeout: ACT_MS });
  await input.fill('模型配置', { timeout: ACT_MS });
  const hit = page.locator('.cp-item').filter({ has: page.locator('.cp-label', { hasText: '模型配置' }) }).first();
  await hit.waitFor({ state: 'visible', timeout: ACT_MS });
  await hit.click({ timeout: ACT_MS });
  const nav = page.locator('.purpose-nav [data-section="providers"]');
  await nav.waitFor({ state: 'visible', timeout: ACT_MS * 2 }); // 分类栏在列表拉回来以后才渲染
  const dots = await page.locator(DOT).count();
  const dotVisible = dots > 0 && await page.locator(DOT).first().isVisible();
  await nav.click({ timeout: ACT_MS });
  // 等**我们这条通道**那一行出现，而不是等个笼统的面板：列表没拉回来时面板早就在了。
  await rowOf(page).waitFor({ state: 'visible', timeout: ACT_MS * 2 });
  return { dots, dotVisible };
}
const rowOf = (page) => page.locator('article[data-provider]').filter({ hasText: PROVIDER_NAME }).first();

/**
 * 「红不红」按真实计算样式判：边框或底色里红分量明显压过绿蓝即算红（柔和红是 color-mix 出来的，别去比字面色值）。
 * 两种写法都得认：老的 `rgb(229, 72, 77)`（0-255 整数），以及 color-mix 求值后浏览器吐出的
 * `color(srgb 0.958 0.706 0.714 / 0.97)`（0-1 浮点·实测就是这一种）——只认前者会把真红判成不红。
 */
function isReddish(css) {
  const s = String(css || '');
  let rgb = null;
  const legacy = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(s);
  if (legacy) rgb = [Number(legacy[1]), Number(legacy[2]), Number(legacy[3])];
  const modern = /color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(s);
  if (modern) rgb = [Number(modern[1]) * 255, Number(modern[2]) * 255, Number(modern[3]) * 255];
  if (!rgb) return false;
  const [r, g, b] = rgb;
  return r > g + 8 && r > b + 8;
}

async function main() {
  const appData = process.env.OWLAGENT_APP_DATA || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.owlagent', 'app');
  let token = '';
  try { token = readFileSync(path.join(appData, '.token'), 'utf8').trim(); } catch {
    console.error(`✖ 读不到令牌 ${path.join(appData, '.token')}，环境问题`);
    process.exit(2);
  }
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch {
    console.error('✖ 没有 playwright，环境问题（不当违规判）');
    process.exit(2);
  }

  const OUT = artifactsDir('health-badge');
  const port = await freePort();
  const { srv, state } = await startFakeProvider(port);
  let providerId = '';
  let browser;
  try {
    // ── ① 建一条「密钥会 401」的真通道 ─────────────────────────────────────────
    const created = await api('/api/models/providers', token, {
      method: 'POST',
      body: JSON.stringify({
        type: 'openai-compatible',
        name: PROVIDER_NAME,
        baseURL: `http://127.0.0.1:${port}/v1`,
        apiKey: 'probe-bad-key',
        models: [PROVIDER_MODEL],
      }),
    });
    providerId = created.json?.provider?.id || '';
    if (!providerId) {
      console.error(`✖ 建通道失败（HTTP ${created.status}）：${created.text.slice(0, 200)}——环境问题`);
      process.exit(2);
    }
    console.log(`[准备] 假服务商 127.0.0.1:${port}（现回 401）· 通道 id=${providerId}`);

    // ── ② 真跑一轮密钥巡检：401 → 列表访问被拒 → 进告警总线 ────────────────────
    const bad = await api('/api/models/key-health?refresh=1', token);
    const badItem = (bad.json?.results || []).find((x) => x.providerId === providerId);
    ok(!!badItem && badItem.keyInvalid === true, `巡检记录了列表访问被拒，兼容原有字段（keyInvalid=${badItem && badItem.keyInvalid}）`);
    const issuesBad = (await api('/api/models/providers', token)).json?.issues || [];
    ok(
      issuesBad.some((i) => i.key.endsWith('/' + providerId)),
      `面板数据源带上了这条告警（issues 里有 …/${providerId}）`,
    );

    // ── ③ 前端 DOM：那一行出现红徽章 ──────────────────────────────────────────
    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addInitScript((t) => {
      window.localStorage.setItem('owlagent.token', t);
      window.localStorage.setItem('owlagent.rpa.tourDone', '1');
    }, token);
    const page = await ctx.newPage();

    const seen = await openModelPanel(page);
    ok(seen.dots === 1 && seen.dotVisible, `有问题时：面板一打开就看见「服务商管理」旁边的提醒点（实测 ${seen.dots} 个）`);
    const row = rowOf(page);
    const badge = row.locator(BADGE);
    await badge.first().waitFor({ state: 'visible', timeout: ACT_MS }).catch(() => {});
    const badgeCount = await badge.count();
    ok(badgeCount === 1, `有问题时：这一行恰好 1 个红徽章（实测 ${badgeCount} 个）`);
    if (badgeCount) {
      const txt = (await badge.first().innerText()).trim();
      ok(/密钥/.test(txt) && /失效/.test(txt), `徽章说清了是什么毛病：「${txt.slice(0, 40)}…」`);
      ok(txt.includes('列表访问被拒') && txt.includes('权限') && txt.includes('无法判断模型调用'), '提醒区分列表权限和实际调用');
      ok(!/密钥已失效|通道用不了|即可恢复/.test(txt), '提醒不把权限问题断言为密钥失效');
      const box = await badge.first().boundingBox();
      ok(!!box && box.width > 0 && box.height > 0, `徽章真占了版面（${box && Math.round(box.width)}×${box && Math.round(box.height)}）`);
      const style = await badge.first().evaluate((el) => {
        const cs = getComputedStyle(el);
        return { color: cs.color, plain: getComputedStyle(el.closest('article')).color };
      });
      // 现在是一行红字，没有底色和边框。拿同一行的普通文字作对照，普通文字不许也是红的
      ok(isReddish(style.color) && !isReddish(style.plain), `徽章是红的（字色 ${style.color} / 同一行普通文字 ${style.plain}）`);
    }
    // 徽章只该长在**出问题的那一行**，绝不能全表乱亮
    const allBadges = await page.locator(BADGE).count();
    ok(allBadges === badgeCount, `徽章没有溢到别的通道行（全表 ${allBadges} 个 · 这一行 ${badgeCount} 个）`);
    await page.screenshot({ path: path.join(OUT, 'badge-on.png') });

    // HTTP 200 也可能是网关返回的普通信息。先验列表结构，避免误报恢复。
    state.mode = 'wrong';
    const wrong = await api('/api/models/key-health?refresh=1', token);
    const wrongItem = (wrong.json?.results || []).find(x => x.providerId === providerId);
    ok(wrongItem?.ok === false && wrongItem.keyInvalid === false, '格式错误与认证被拒分开显示');
    const pending = (await api('/api/models/providers', token)).json?.issues || [];
    ok(pending.some(i => i.key.endsWith('/' + providerId)), '未能获取列表时保留原告警');

    // ④ 服务商恢复正常列表后，下一次巡检自动清除提醒。
    state.mode = 'good';
    const good = await api('/api/models/key-health?refresh=1', token);
    const goodItem = (good.json?.results || []).find((x) => x.providerId === providerId);
    ok(!!goodItem && goodItem.ok === true && goodItem.keyInvalid === false, `读到正常模型列表后巡检判恢复（ok=${goodItem && goodItem.ok}）`);
    const issuesGood = (await api('/api/models/providers', token)).json?.issues || [];
    ok(
      !issuesGood.some((i) => i.key.endsWith('/' + providerId)),
      `恢复后面板数据源里这条告警没了（剩 ${issuesGood.length} 条·都不是这条通道的）`,
    );

    // ── ⑤ 前端 DOM：重开面板，徽章消失 ───────────────────────────────────────
    const after = await openModelPanel(page);
    ok(after.dots === 0, `恢复后：「服务商管理」旁边的提醒点消失（实测 ${after.dots} 个）`);
    const rowAfter = rowOf(page);
    // 等它真的从 DOM 里没了（而不是「刚打开还没渲染出来」就抢着判 0——那是白捡的假绿）
    await rowAfter.locator(BADGE).first().waitFor({ state: 'detached', timeout: ACT_MS }).catch(() => {});
    const afterCount = await rowAfter.locator(BADGE).count();
    ok(afterCount === 0, `恢复后：这一行的红徽章消失（实测 ${afterCount} 个）`);
    // 这一行还在——徽章消失靠的是告警清掉，不是整条通道被抹了（那样也会数出 0，是另一种假绿）
    ok(await rowAfter.count() === 1, '徽章消失是因为问题没了，通道本身还好端端在列表里');
    await page.screenshot({ path: path.join(OUT, 'badge-off.png') });

    await ctx.close();
  } catch (e) {
    console.error('✖ 验收跑挂了（环境问题，不当违规判）：' + String(e).slice(0, 300));
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    try { srv.close(); } catch { /* ignore */ }
    process.exit(2);
  } finally {
    // 现场还原：把这条验收专用通道删掉（隔离跑法本来就会连数据根一起清，--live 时这一步才是真要紧的）
    if (providerId) await api(`/api/models/providers/${providerId}`, token, { method: 'DELETE' }).catch(() => {});
  }
  try { if (browser) await browser.close(); } catch { /* ignore */ }
  try { srv.close(); } catch { /* ignore */ }
  console.log(`\n假服务商共被巡检打了 ${state.hits} 次 · 截图：${OUT}`);
  console.log(`通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log(fails.map((f) => '  ✗ ' + f).join('\n')); process.exit(1); }
}

main().catch((e) => { console.error('环境失败：', e); process.exit(2); });

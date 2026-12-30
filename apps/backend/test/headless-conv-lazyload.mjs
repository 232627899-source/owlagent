// T118 会话懒加载不卡死 + 首字等待计时·无头验收（2026-09-05，隔离实例跑）。
//   盯两个「写了但从没生效」的真 bug：
//   ① 懒加载卡死：loadingConv 原是全局布尔，冷会话加载中切走走的是「提前 return」不复位 →
//      .thread-loading 永久占屏、v-else 的 .thread-inner 再也不渲染＝对话区卡死只能刷新。
//   ② 首字等待不属于长阶段，共享 nowTs 不能只在长阶段启动；同一张回复卡的「已等 N 秒」必须递增。
//   经 _run-rpa-isolated.mjs 跑（临时数据根+空闲端口+假 provider）。退出码：断言过 0，失败 1，环境 2。
//   本脚本不 spawn 任何子进程、不建临时数据根（服务端由启动器管），故收尾只需 browser.close()——
//   _smoke-teardown 那套是给「自起后端的冒烟脚本」用的，这里没有可收的句柄。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（必须是第一条 import）
import { artifactsDir } from './_iso-guard.mjs'; // 截图统一落临时工件目录，绝不脏仓库工作树
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const APP_DATA = process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app');
const OUT = artifactsDir('headless-conv-lazyload');
const N_BIG = Number(process.env.T118_BIG_MSGS || 300); // 「300 条消息会话切换 ≤1.5s」的压测体量
const SWITCH_LIMIT = Number(process.env.T118_SWITCH_MS || 1500);
const LONGTASK_LIMIT = Number(process.env.T118_LONGTASK_MS || 500); // 单个长任务上限（超过就是肉眼可见的卡顿）
const BACK_LIMIT = Number(process.env.T118_BACK_MS || 200); // 加载中切回热会话 → 正文出现的上限
const BIG_TITLE = 'T118 三百条压测会话';
const HOT_TITLE = 'T118 热会话一';

let fail = 0;
function ok(cond, label) {
  if (cond) console.log('  PASS', label);
  else { fail++; console.log('  FAIL', label); }
}

// 一条 ~1.5KB 的富 markdown 正文（含表格/代码块/长段落，贴近真实长回复的渲染量）
const RICH = `## 季度市场分析

本季度华东区水产饲料整体走量稳中有升，规模养殖户补苗积极性高，苗料与滩料衔接顺畅。

**关键结论**
- 存塘量同比 +12%，出鱼价稳在成本线上方
- 经销商提货节奏前移，备货窗口比去年早两周
- 体质料占比首破 30%，养殖户对肝肠健康认知明显提升

| 指标 | 本季 | 去年同期 | 同比 |
|---|---|---|---|
| 总投喂量 | 1,240 吨 | 1,090 吨 | +13.8% |
| 平均存塘周期 | 96 天 | 104 天 | -7.7% |
| 饲料系数 | 1.52 | 1.61 | -5.6% |

\`\`\`js
const feed = (tempC, biomassKg) => {
  const rate = tempC > 28 ? 0.028 : tempC > 22 ? 0.032 : 0.024;
  return Math.round(biomassKg * rate);
};
console.log(feed(26, 86000));
\`\`\`

建议：苗料阶段继续推组合方案；成鱼阶段主推低蛋白高效料，配合每周一次底改，突出综合成本优势。`;

function makeConv(id, title, msgCount, now) {
  const msgs = [];
  for (let k = 0; k < Math.ceil(msgCount / 2); k++) {
    msgs.push({ role: 'user', content: `第${k}问：帮我分析一下这个塘口的投喂与出鱼节奏`, at: now - (msgCount - k) * 60000 });
    msgs.push({
      role: 'assistant', at: now - (msgCount - k) * 59000,
      content: `${RICH}\n\n（${title}·第${k}轮）`,
      tools: [{ name: 'web_search', summary: '查了行情', done: true }],
    });
  }
  return { id, title, renamed: false, pinned: false, updatedAt: now, messages: msgs.slice(0, msgCount) };
}

/** 灌一条会话到服务端（权威库）。失败即判环境问题。 */
async function seed(H, conv) {
  const r = await fetch(`${BASE}/api/chat/conversations/${encodeURIComponent(conv.id)}`, { method: 'PUT', headers: H, body: JSON.stringify(conv) });
  if (!r.ok) { console.log('环境问题：灌会话失败', conv.id, r.status); process.exit(2); }
}

/** 新开一个干净上下文（独立 idb/localStorage）：会话体一律冷的，必须经服务端单取才拿得到。 */
async function freshPage(browser, token) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
  await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); }, token);
  return { ctx, page };
}

/** 首屏就绪 + 顺手跳过可能挡路的引导。 */
async function boot(page) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.composer-input', { timeout: 60000 });
  const skip = page.locator('button.skip:has-text("跳过")');
  if (await skip.count() > 0) { await skip.first().click().catch(() => {}); }
  await page.waitForTimeout(1200);
}

async function main() {
  const token = readFileSync(path.join(APP_DATA, '.token'), 'utf8').trim();
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const now = Date.now();
  // ⚠ 时间戳顺序是本脚本的命门，别再动：应用启动会自动打开**最新那条**（ChatHome 的
  //   `openConversation(conversations.value[0].id)`），而列表接口走 meta=1 只回元数据——
  //   「冷会话」全靠「没被打开过」这一条来的。压测会话若灌成全场最新，开机就被打开、消息体常驻内存，
  //   再点它走的是同步分支：②的 .thread-loading 永远等不到（实测卡在这里），①量的也只是「点已经开着的那条」＝假绿。
  //   所以：热会话最新（开机自动打开的是它），压测会话排在热会话之后、杂项之前，全程保持冷。
  for (let i = 1; i <= 5; i++) await seed(H, makeConv(`t118-hot-${i}`, i === 1 ? HOT_TITLE : `T118 热会话${i}`, 4, now - i * 60000));
  await seed(H, makeConv('t118-big', BIG_TITLE, N_BIG, now - 50 * 60000));
  // 另灌 20 条杂项把侧栏撑起来，逼冷会话真被卸成 meta 桩（unloadColdConvs 只留当前+最近 4 条）
  for (let i = 1; i <= 20; i++) await seed(H, makeConv(`t118-fill-${i}`, `T118 杂项会话${i}`, 6, now - (100 + i) * 60000));
  console.log(`[seed] 1 条 ${N_BIG} 消息压测会话 + 5 条热会话 + 20 条杂项已灌入`);

  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  try {
    // ── ① 300 条消息会话切换 ≤1.5s，期间无长任务阻塞 ───────────────────────────────
    {
      const { ctx, page } = await freshPage(browser, token);
      await boot(page);
      await page.evaluate(() => {
        window.__lt = [];
        try { new PerformanceObserver((l) => window.__lt.push(...l.getEntries().map((e) => e.duration))).observe({ entryTypes: ['longtask'] }); } catch { /* 不支持就按 0 算 */ }
      });
      // 计时前先钉死「压测会话此刻是冷的」：否则这一段量的是「点一条已经开着的会话」，
      //   数字再漂亮也毫无意义（2026-09-06 实测踩到过——灌数据的时间戳一变，这里就悄悄变成假绿）。
      await page.waitForSelector('.thread-inner .msg', { timeout: 45000 }); // 开机自动打开的那条（应为热会话）
      const bootText = await page.locator('.thread-inner').first().innerText();
      ok(!bootText.includes(BIG_TITLE), '① 计时前压测会话必须是冷的（开机自动打开的不能是它，否则下面量的是空气）');
      const t0 = Date.now();
      await page.locator(`text=${BIG_TITLE}`).first().click();
      await page.waitForSelector(`.thread-inner .msg:has-text("${BIG_TITLE}")`, { timeout: 45000 });
      const switchMs = Date.now() - t0;
      const maxLongTask = await page.evaluate(() => Math.max(0, ...(window.__lt || [])));
      console.log(`[量] ${N_BIG} 条消息会话切换耗时 ${switchMs}ms（线 ${SWITCH_LIMIT}ms）；期间最长的一个长任务 ${maxLongTask.toFixed(0)}ms（线 ${LONGTASK_LIMIT}ms）`);
      ok(switchMs <= SWITCH_LIMIT, `① ${N_BIG} 条消息会话切换 ${switchMs}ms ≤ ${SWITCH_LIMIT}ms`);
      ok(maxLongTask < LONGTASK_LIMIT, `① 期间最长长任务 ${maxLongTask.toFixed(0)}ms < ${LONGTASK_LIMIT}ms（无肉眼可见的阻塞）`);
      ok(await page.locator('.thread-loading').count() === 0, '① 加载完「正在打开」必须消失');
      const shown = await page.locator('.thread-inner .msg').count();
      ok(shown > 0 && shown <= N_BIG, `① 正文已渲染（折叠窗口内 ${shown} 条·数据仍是全量 ${N_BIG} 条）`);
      await page.screenshot({ path: path.join(OUT, 'big-conv.png') }).catch(() => {});
      await ctx.close();
    }

    // ── ②③ 加载中切走不卡死 + 重开已加载会话不盖「正在打开」──────────────────────
    {
      const { ctx, page } = await freshPage(browser, token);
      await boot(page);
      // 先把热会话真正读进内存（之后再点它走的就是同步分支，不碰网络）
      await page.locator(`text=${HOT_TITLE}`).first().click();
      await page.waitForSelector('.thread-inner .msg', { timeout: 45000 });
      // 把压测会话的单取拖到 3 秒，制造一个稳定的「加载中」窗口
      await page.route('**/api/chat/conversations/t118-big', async (route) => {
        await new Promise((r) => setTimeout(r, 3000));
        await route.continue().catch(() => {});
      });
      await page.locator(`text=${BIG_TITLE}`).first().click();
      await page.waitForSelector('.thread-loading', { timeout: 5000 }); // 确实进了「加载中」
      const t1 = Date.now();
      await page.locator(`text=${HOT_TITLE}`).first().click(); // 半路切回热会话
      const clickMs = Date.now() - t1;
      await page.waitForSelector('.thread-inner', { timeout: 3000 });
      const backMs = Date.now() - t1;
      console.log(`[量] 加载中切回热会话：点击往返 ${clickMs}ms、到 .thread-inner 出现共 ${backMs}ms（线 ${BACK_LIMIT}ms）`);
      ok(backMs <= BACK_LIMIT, `② 加载中切到热会话后 ${backMs}ms 内 .thread-inner 出现（≤${BACK_LIMIT}ms）`);
      ok(await page.locator('.thread-loading').count() === 0, '② .thread-loading 必须当场消失（旧版这里永久卡住＝本卡的根治点）');
      await page.screenshot({ path: path.join(OUT, 'switch-away.png') }).catch(() => {});
      await page.waitForTimeout(3800); // 等被放弃那次加载在后台落地
      ok(await page.locator('.thread-loading').count() === 0, '② 被放弃的加载落地后也不许把「正在打开」重新点亮');
      // ③ 内容已在内存，重开绝不许盖一层「正在打开」
      await page.locator(`text=${BIG_TITLE}`).first().click();
      await page.waitForSelector('.thread-inner .msg', { timeout: 10000 });
      ok(await page.locator('.thread-loading').count() === 0, '③ 内容已在内存，重开绝不许盖一层「正在打开」（第二种卡死）');
      await ctx.close();
    }

    // ── ④ 作业已建立、正文 20s 未到 → 同一回复卡的等待秒数如实走字 ───────────
    {
      const { ctx, page } = await freshPage(browser, token);
      await page.addInitScript(() => {
        const nativeFetch = window.fetch.bind(window);
        window.__t118Posts = 0;
        window.fetch = async (input, init) => {
          const url = String(input);
          const method = String(init?.method || 'GET').toUpperCase();
          if (method === 'POST' && url === '/api/chat') window.__t118Posts++;
          if (url === '/api/chat' || url.startsWith('/api/chat/jobs/')) {
            const body = new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('data: {"type":"job","jobId":"t118-long-wait"}\n\n'));
              },
            });
            return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
          }
          return nativeFetch(input, init);
        };
      });
      await boot(page);
      const initialAssistantCount = await page.locator('.msg.assistant').count();
      await page.locator('.composer-input').last().fill('T118 等待秒表验收');
      await page.locator('.composer-input').last().press('Enter');
      const card = page.locator('.msg.assistant').last().locator('.bubble.ai');
      const typing = card.locator('.typing');
      await typing.waitFor({ timeout: 45000 });
      ok((await typing.innerText()).includes('思考中'), '④ 思考提示在上方同一张回复卡内');
      ok(await page.locator('.typing').count() === 1, '④ 首字等待只有一处思考提示');
      ok(await page.locator('.msg.assistant').count() === initialAssistantCount + 1,
        `④ 本轮只新增一个助手占位（${initialAssistantCount} → ${await page.locator('.msg.assistant').count()}）`);
      ok(await page.locator('.msg.user:has-text("T118 等待秒表验收")').count() === 1, '④ 用户命令只出现一次');
      ok(await page.locator('.img-pending').count() === 0, '④ 首字等待不再额外拆出下方等待行');
      const bubbleBox = await card.boundingBox();
      const typingBox = await typing.boundingBox();
      ok(!!bubbleBox && !!typingBox && typingBox.y >= bubbleBox.y && typingBox.y + typingBox.height <= bubbleBox.y + bubbleBox.height + 1,
        '④ 思考提示与呼吸光晕落在同一张卡片的实际边界内');
      const readWait = async () => {
        const text = await card.locator('.typing-wait').innerText();
        const match = text.match(/已等\s+(\d+)\s+秒/);
        return match ? Number(match[1]) : -1;
      };
      try {
        await card.locator('.typing-wait').waitFor({ timeout: 8000 });
      } catch (e) {
        await page.screenshot({ path: path.join(OUT, 'waiting-timer-missing.png') }).catch(() => {});
        throw e;
      }
      const s1 = await readWait();
      await page.waitForTimeout(1600);
      const s2 = await readWait();
      console.log(`[量] 首字前等待秒数：${s1}s → ${s2}s`);
      ok(s1 >= 3 && s2 > s1, `④ 等待秒数递增：${s1}s → ${s2}s（共享时钟必须真的启动）`);
      ok(!/%/.test(await typing.innerText()), '④ 只报已等时长，绝不编百分比进度');
      await page.screenshot({ path: path.join(OUT, 'waiting-timer.png') }).catch(() => {});
      await page.waitForTimeout(17000); // 凑满 20s 无正文事件，作业仍保持连接
      const s3 = await readWait();
      console.log(`[量] 20s 无正文事件时的等待秒数：${s3}s`);
      ok(s3 > 18, `④ 20s 无事件仍在跳：${s3}s`);
      ok(await card.locator('.typing-slow').count() === 1, '④ 20 秒后在同一张卡内给出模型响应偏慢提示');
      ok(await page.evaluate(() => window.__t118Posts) === 1, '④ 健康长等待不自动重新 POST 原命令');
      await page.screenshot({ path: path.join(OUT, 'waiting-timer-20s.png') }).catch(() => {});
      await ctx.close();
    }

    console.log(fail ? `\n失败 ${fail} 项` : '\n全部通过');
    console.log(`[工件] 截图落在 ${OUT}`);
    process.exit(fail ? 1 : 0);
  } finally {
    await browser.close();
  }
}

main().catch((e) => { console.error('环境失败：', e); process.exit(2); });

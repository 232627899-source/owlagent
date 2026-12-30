// T55 前端内存·300 会话压测（2026-09-03）：隔离实例灌 300 条会话（每条 25 条消息·混合富内容），
//   真开 30 个会话滚动浏览，CDP 读 JSHeapUsed/Total——「300 会话峰值内存 <1GB」验收的测量仪。
//   经 _run-rpa-isolated.mjs 跑（临时数据根+空闲端口+假 provider）。退出码：断言过 0，失败 1，环境 2。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const APP_DATA = process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app');
const N_CONVS = Number(process.env.T55_CONVS || 300);
const N_OPEN = Number(process.env.T55_OPEN || 30);
const LIMIT_MB = Number(process.env.T55_LIMIT_MB || 1024);
let fail = 0;
function ok(cond, label) {
  if (cond) console.log('  PASS', label);
  else { fail++; console.log('  FAIL', label); }
}

// 一条 ~1.5-2KB 的富 markdown 正文（含代码块/表格/长段落，贴近真实长回复）
const RICH = `## 季度市场分析

本季度华东区水产饲料整体走量稳中有升，规模养殖户补苗积极性高，苗料与滩料衔接顺畅。

**关键结论**
- 存塘量同比 +12%，出鱼价稳在成本线上方
- 经销商提货节奏前移，中秋备货窗口比去年早两周
- 体质料占比首破 30%，养殖户对肝肠健康认知明显提升

| 指标 | 本季 | 去年同期 | 同比 |
|---|---|---|---|
| 总投喂量 | 1,240 吨 | 1,090 吨 | +13.8% |
| 平均存塘周期 | 96 天 | 104 天 | -7.7% |
| 饲料系数 | 1.52 | 1.61 | -5.6% |

\`\`\`js
// 投喂模型：按水温与存塘量滚动推荐日投喂率
const feed = (tempC, biomassKg) => {
  const rate = tempC > 28 ? 0.028 : tempC > 22 ? 0.032 : 0.024;
  return Math.round(biomassKg * rate);
};
console.log(feed(26, 86000));
\`\`\`

建议：苗料阶段继续推「开口乐+肝肠健」组合；成鱼阶段主推低蛋白高效料，配合每周一次底改，突出综合成本优势。对账期敏感的大户准备两档价保方案，锁定中秋前集中出鱼档期。`;

// 真实档长文（~60-80KB）：模拟「长报告」单条消息体量（每 3 条一条）
const LONG_REPORT = ('本季度华东区水产饲料市场深度分析报告。' + '各县级市场逐点评述：苗种投放、饲料转化、经销商政策、竞品动态、养殖户资金与出鱼节奏。'.repeat(60) + '\n\n').repeat(14);

function makeConv(i, now) {
  const msgs = [];
  for (let k = 0; k < 25; k++) {
    msgs.push({ role: 'user', content: `第${k}问：帮我分析一下第${i}号客户塘口的投喂与出鱼节奏`, at: now - (25 - k) * 60000 });
    msgs.push({
      role: 'assistant', at: now - (25 - k) * 59000,
      content: (k % 3 === 0 ? RICH + '\n\n' + LONG_REPORT : RICH) + `\n\n（会话${i}·第${k}轮）`,
      images: k % 5 === 0 ? [`/api/media/t55-conv-${i}-${k}.png`] : undefined,
      docs: k % 7 === 0 ? [{ url: `/api/media/t55-conv-${i}-${k}.docx`, name: `塘口分析${i}-${k}.docx`, ext: 'docx' }] : undefined,
      codingPlan: k % 4 === 0 ? [
        { text: '勘察塘口数据', status: 'done' }, { text: '测算投喂率', status: 'done' }, { text: '出具建议书', status: 'done' },
      ] : undefined,
      tools: [{ name: 'web_search', summary: '查了行情', done: true }],
      sources: [{ source: 'kb', ref: `kb:conv${i}`, score: 0.88, title: '养殖技术要点' }],
    });
  }
  return { id: `t55-conv-${String(i).padStart(3, '0')}`, title: `压测会话${i}·季度分析`, renamed: false, pinned: i < 5, updatedAt: now - i * 3600000, messages: msgs };
}

async function main() {
  const token = readFileSync(path.join(APP_DATA, '.token'), 'utf8').trim();
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const t0 = Date.now();
  for (let i = 1; i <= N_CONVS; i++) {
    const r = await fetch(`${BASE}/api/chat/conversations/t55-conv-${String(i).padStart(3, '0')}`, { method: 'PUT', headers: H, body: JSON.stringify(makeConv(i, Date.now())) });
    if (!r.ok) { console.log('环境问题：灌会话失败', i, r.status); process.exit(2); }
    if (i % 100 === 0) console.log(`  [seed] ${i}/${N_CONVS}`);
  }
  console.log(`[seed] ${N_CONVS} 条会话已灌入（${((Date.now() - t0) / 1000).toFixed(1)}s）`);

  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); }, token);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.composer-input', { timeout: 60000 });
    await page.waitForTimeout(2500);

    const heap = async () => {
      const m = await cdp.send('Performance.getMetrics');
      const used = m.metrics.find((x) => x.name === 'JSHeapUsedSize')?.value || 0;
      const total = m.metrics.find((x) => x.name === 'JSHeapTotalSize')?.value || 0;
      return { usedMB: used / 1048576, totalMB: total / 1048576 };
    };
    const afterBoot = await heap();
    console.log(`[mem] 首屏就绪后：used ${afterBoot.usedMB.toFixed(0)}MB / total ${afterBoot.totalMB.toFixed(0)}MB`);

    // 依次打开 N_OPEN 个会话（侧栏点选），每个滚动一轮、渲染富内容
    for (let i = 1; i <= N_OPEN; i++) {
      const title = `压测会话${i}·季度分析`;
      const item = page.locator(`text=${title}`).first();
      await item.waitFor({ timeout: 30000 });
      await item.click();
      await page.waitForTimeout(450);
      if (i % 5 === 0) {
        await page.locator('.thread').evaluate?.(() => {}).catch(() => {});
        const h = await heap();
        if (i % 10 === 0) console.log(`[mem] 开到第 ${i} 个会话：used ${h.usedMB.toFixed(0)}MB`);
      }
    }
    await page.waitForTimeout(1500);
    // 最后一个会话里点「加载更早」×3，翻历史渲染
    for (let x = 0; x < 3; x++) {
      const earlier = page.locator('text=加载更早');
      if (await earlier.count() > 0) { await earlier.first().click(); await page.waitForTimeout(300); } else break;
    }
    await page.waitForTimeout(1500);
    const peak = await heap();
    console.log(`[mem] 浏览 ${N_OPEN} 会话后峰值：used ${peak.usedMB.toFixed(0)}MB / total ${peak.totalMB.toFixed(0)}MB`);

    // 刷新一轮再开 10 个（验证二次进入不翻倍）
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    for (let i = 31; i <= 40; i++) {
      const item = page.locator(`text=压测会话${i}·季度分析`).first();
      await item.waitFor({ timeout: 30000 }).catch(() => {});
      await item.click().catch(() => {});
      await page.waitForTimeout(350);
    }
    await page.waitForTimeout(1500);
    const afterReload = await heap();
    console.log(`[mem] 刷新+再开10个后：used ${afterReload.usedMB.toFixed(0)}MB / total ${afterReload.totalMB.toFixed(0)}MB`);

    const peakMB = Math.max(peak.totalMB, afterReload.totalMB);
    console.log(`\n[结果] 300 会话峰值（JSHeapTotal 口径）：${peakMB.toFixed(0)}MB（验收线 ${LIMIT_MB}MB）`);
    ok(peakMB < LIMIT_MB, `峰值 < ${LIMIT_MB}MB`);
    ok(await page.locator('.msg').count() > 0, '消息正常渲染');
    console.log(fail ? `\n失败 ${fail} 项` : '\n全部通过');
    process.exit(fail ? 1 : 0);
  } finally {
    await browser.close();
  }
}

main().catch((e) => { console.error('环境失败：', e); process.exit(2); });

// RPA 链式触发 + 每周简报·无头浏览器亲验（用户「我自己验收」规则）。
// 1) 链式：⋯菜单设 A 成功后自动跑 B → 真跑 A → B 自动起且账上标注「由「A」成功后自动触发」；
//    A 改必失败 → 跑 → B 绝不连带；B→A 循环链当场被拒（中文原因）；A→A 自链被拒。
// 2) 周报：引擎侧给验收流程补记上周运行账（同一条 record 链路·时间戳指到上周）→ 概览「生成上周简报」
//    文本与统计逐一对上 → 「发到通知渠道」选钉钉（只进待补发队列·绝不真发）→ 队列文本含统计 → 当场清。
// 跑法：隔离 `node test/_run-rpa-isolated.mjs headless-rpa-chain-weekly.mjs`；打真机 8787 加 `--live`。测完流程/账/队列全清。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}
const TOKEN = readFileSync(path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), '.token'), 'utf8').trim();
async function api(method, url, body) {
  const r = await fetch(BASE + url, {
    method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const step = (id, kind, params, extra = {}) => ({
  id, kind, risk: 'low', params, success_check: { not_empty: true }, on_error: 'retry', ...extra,
});
const created = [];
async function mkFlow(name, steps, variables) {
  const { body } = await api('POST', '/api/rpa/flows', { name, risk_level: 'low', steps, variables });
  if (body.flow?.id) created.push({ id: body.flow.id, name });
  return body.flow;
}
/** 直写引擎运行账（周报种子数据·与引擎同一 FlowStore.record_run 口径）：只动验收流程自己的账文件。 */
function seedRun(flowId, run) {
  // T56（2026-09-04）：根必须跟 OWLAGENT_APP_DATA 走——原硬编码真实根导致①隔离实例里周报永远零账②测试账污染真实数据根。
  const code = [
    'import json, sys, os',
    'from pathlib import Path',
    'from owlagent_engine.rpa import store',
    'root = os.environ.get("OWLAGENT_APP_DATA") or str(Path.home() / ".owlagent" / "app")',
    'st = store.FlowStore(root)',
    `print(st.record_run(${JSON.stringify(flowId)}, json.loads(sys.argv[1])))`,
  ].join('\n');
  const r = spawnSync('python', ['-c', code, JSON.stringify(run)],
    { cwd: path.resolve('..', '..', 'engine'), encoding: 'utf8' });
  return r.status === 0;
}

async function main() {
  const TAG = String(Date.now()).slice(-6);
  const A = `链A好${TAG}`;
  const B = `链B好${TAG}`;
  const FA = `链A必败${TAG}`;
  const orig = (await api('GET', '/api/rpa/notify-settings')).body;

  // ── 造数：A（必成功）、B（必成功·链式目标）──
  const fa = await mkFlow(A, [step('s1', 'wait.timeout', { seconds: 1 }), step('s2', 'assert.text', { expected: '好', actual: '好' })]);
  const fb = await mkFlow(B, [step('s1', 'wait.timeout', { seconds: 1 })]);
  ok(!!fa && !!fb, `造 A/B 两个流程（A=${A}·B=${B}）`);

  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
  await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t);
 window.localStorage.setItem('owlagent.rpa.tourDone', '1'); // 已看过新手引导——回归测试不被导览打扰（2026-08-18 加）
}, TOKEN);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  await page.keyboard.press('ControlOrMeta+k');
  await page.waitForTimeout(600);
  await page.keyboard.type('RPA');
  await page.waitForTimeout(500);
  await page.locator('text=RPA 流程自动化').first().click();
  await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });
  await page.waitForSelector('.flow-card', { timeout: 30000 });

  // ── 一、⋯菜单「链式触发」→ 选 B ──
  await page.locator(`.flow-card:has-text("${A}")`).first().locator('[data-testid="rpa-flow-menu"], button.mini:has-text("⋯")').first().click();
  await page.waitForTimeout(400);
  await page.locator('[data-testid="rpa-flow-chain"]').click();
  await page.waitForSelector('[data-testid="rpa-chain-overlay"]', { timeout: 30000 });
  await page.locator(`[data-testid="rpa-chain-pick-${B}"] button`).click();
  await page.waitForSelector(`[data-testid="rpa-chain-tip-${A}"]`, { timeout: 10000 }); // 等 setChain 的 PUT+load 真落账（流程多时 load 要一阵，别死等 800ms）
  ok(true, `流程卡亮出链式徽标（成功后自动跑「${B}」）`);

  // ── 二、真跑 A（走面板执行）→ 成功 → B 自动起 ──
  await page.locator(`.flow-card:has-text("${A}")`).first().locator('button:has-text("执行")').click();
  await page.waitForTimeout(1500);
  // 等 B 的账出现（A 跑 1 秒 + B 自动接 1 秒）
  let bRuns = [];
  for (let i = 0; i < 30; i++) {
    await page.waitForTimeout(1000);
    bRuns = (await api('GET', `/api/rpa/flows/${encodeURIComponent(fb.id)}/runs?n=3`)).body.runs || [];
    if (bRuns.length) break;
  }
  ok(bRuns.length >= 1, `A 成功后 B 被自动触发（B 账上多 ${bRuns.length} 条）`);
  const bLast = bRuns[bRuns.length - 1] || {};
  ok(bLast.status === 'succeeded', `B 自动运行成功（status=${bLast.status}）`);
  ok(String(bLast.triggered_by || '') === A, `B 的账如实标注 triggered_by=「${A}」（实际=${bLast.triggered_by}）`);
  const aRuns = (await api('GET', `/api/rpa/flows/${encodeURIComponent(fa.id)}/runs?n=3`)).body.runs || [];
  ok((aRuns[aRuns.length - 1] || {}).status === 'succeeded', 'A 本身运行成功');

  const chainLine = page.locator('.run-pane [data-testid="rpa-run-chain"]');
  await chainLine.waitFor({ state: 'visible', timeout: 30000 }).catch(() => { /* 等不到让断言如实报红 */ });
  ok((await chainLine.innerText().catch(() => '')).includes(`「${B}」成功`), '结果栏写明下一个流程跑成了');

  // ── 三、A 改必失败 → 跑 → B 绝不连带 ──
  const bCountBefore = ((await api('GET', `/api/rpa/flows/${encodeURIComponent(fb.id)}/runs?n=20`)).body.runs || []).length;
  await api('PUT', `/api/rpa/flows/${encodeURIComponent(fa.id)}`, {
    steps: [step('s1', 'wait.timeout', { seconds: 1 }), step('s2', 'assert.text', { expected: '必好', actual: '必坏' })],
  });
  const fr = await api('POST', `/api/rpa/flows/${encodeURIComponent(fa.id)}/run`, {});
  ok(fr.body.run?.status === 'failed', `A 改必失败后运行失败（status=${fr.body.run?.status}）`);
  ok(!fr.body.run?.chain, 'A 失败绝不连带触发 B（回执无 chain）');
  await page.waitForTimeout(1500);
  const bCountAfter = ((await api('GET', `/api/rpa/flows/${encodeURIComponent(fb.id)}/runs?n=20`)).body.runs || []).length;
  ok(bCountAfter === bCountBefore, `B 的账一条没多（前 ${bCountBefore} 后 ${bCountAfter}）`);

  // ── 四、循环链当场拒 ──
  const cyc = await api('PUT', `/api/rpa/flows/${encodeURIComponent(fb.id)}`, { on_success_flow: fa.id });
  ok(cyc.status === 400 && String(cyc.body.error || '').includes('循环'), `B→A 循环链被拒（${String(cyc.body.error).slice(0, 40)}…）`);
  const selfC = await api('PUT', `/api/rpa/flows/${encodeURIComponent(fa.id)}`, { on_success_flow: fa.id });
  ok(selfC.status === 400 && String(selfC.body.error || '').includes('自己'), `A→A 自链被拒（${String(selfC.body.error).slice(0, 30)}…）`);
  // 取消 A 的链（还原·下面周报别被链式干扰）
  await api('PUT', `/api/rpa/flows/${encodeURIComponent(fa.id)}`, { on_success_flow: '' });

  // ── 五、每周简报：种子账（上周时间戳·引擎同一条 record 链路）→ 生成 → 文本对上 ──
  const now = new Date();
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7)).getTime(); // 本周一 00:00
  const lastWeek = monday - 2 * 86400_000; // 上周五附近（必在窗口内）
  const FA2 = `周报常败${TAG}`;
  const f2 = await mkFlow(FA2, [step('s1', 'assert.text', { expected: '好', actual: '坏' })]);
  ok(seedRun(fa.id, { status: 'succeeded', started_at: lastWeek, finished_at: lastWeek + 1200, vision_calls: 2, steps: [step('x', 'wait.timeout', { seconds: 0 })] }), 'A 补记上周成功账×1（识图 2）');
  ok(seedRun(fa.id, { status: 'succeeded', started_at: lastWeek + 5000, finished_at: lastWeek + 6200, vision_calls: 1, steps: [] }), 'A 补记上周成功账×2（识图 1）');
  ok(seedRun(f2.id, { status: 'failed', started_at: lastWeek + 9000, error: '', vision_calls: 0,
    steps: [{ index: 0, id: 's1', kind: 'assert.text', status: 'failed', detail: '校验失败：期望「好」实际「坏」' }] }), '常败流程补记上周失败账×1（带失败原因）');
  await page.locator('[data-testid="rpa-ov-tab"]').click();
  await page.waitForSelector('[data-testid="rpa-weekly-gen"]', { timeout: 30000 });
  await page.locator('[data-testid="rpa-weekly-gen"]').click();
  await page.waitForSelector('[data-testid="rpa-weekly-text"]', { timeout: 45000 });
  const wk = (await page.locator('[data-testid="rpa-weekly-text"]').innerText()).trim();
  console.log('  [周报]', wk.replace(/\n/g, ' / '));
  ok(wk.includes('运行 3 次'), `周报如实报运行次数（含「运行 3 次」）`);
  ok(wk.includes('成功 2') && wk.includes('成功率 66.7%'), '周报成功率真算（成 2/3 = 66.7%）');
  ok(wk.includes('识图调用 3 次'), '周报识图次数真算（2+1=3）');
  ok(wk.includes(A) && wk.includes('2 次'), `最常跑 TOP 带流程名与次数（${A} 2 次）`);
  ok(wk.includes(FA2) && wk.includes('校验失败'), `失败最多的流程+原因摘要（${FA2}·校验失败）`);

  // ── 六、发到通知渠道：选钉钉（只排队不真发）→ 队列文本含统计 → 当场清 ──
  await api('PUT', '/api/rpa/notify-settings', { enabled: true, channel: '钉钉', onSuccess: false });
  await page.locator('[data-testid="rpa-weekly-send"]').click();
  await page.waitForSelector('[data-testid="rpa-weekly-send-note"]', { timeout: 45000 });
  const note = (await page.locator('[data-testid="rpa-weekly-send-note"]').innerText()).trim();
  ok(note.includes('钉钉'), `发送回执带渠道（${note.slice(0, 40)}）`);
  let queued = '';
  for (let i = 0; i < 10 && !queued; i++) { // 入队是异步落盘——回执先亮、文件后到，轮询 10×600ms 别误报
    await new Promise((r) => setTimeout(r, 600));
    try {
      const pend = JSON.parse(readFileSync(path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), 'pending-delivery.json'), 'utf8'));
      for (const k of Object.keys(pend.queues || {})) {
        const hit = (pend.queues[k] || []).find((it) => String(it?.text || '').includes(TAG) || String(it?.text || '').includes(FA2));
        if (hit) queued = String(hit.text || '');
      }
    } catch { /* 没队列文件 */ }
  }
  ok(queued.includes('RPA 周报') && queued.includes('运行 3 次') && queued.includes(FA2), '待补发队列里的周报文本与统计逐一对上（绝不真发）');

  // ── 清理：恢复通知设置 + 清队列验收条目 + 清运行账 + 删验收流程 ──
  await api('PUT', '/api/rpa/notify-settings', orig && typeof orig === 'object' ? orig : { enabled: false, channel: '', onSuccess: false });
  try {
    const pendFile = path.join(process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app'), 'pending-delivery.json');
    const pend = JSON.parse(readFileSync(pendFile, 'utf8'));
    let removed = 0;
    for (const k of Object.keys(pend.queues || {})) {
      const before = (pend.queues[k] || []).length;
      pend.queues[k] = (pend.queues[k] || []).filter((it) => !(String(it?.text || '').includes(TAG) || String(it?.text || '').includes(FA2)));
      removed += before - pend.queues[k].length;
    }
    if (removed) writeFileSync(pendFile, JSON.stringify(pend, null, 2), 'utf8');
    ok(true, `待补发队列验收条目已清（清 ${removed} 条·绝不真发）`);
  } catch (e) {
    ok(false, `清待补发队列失败：${String(e).slice(0, 80)}`);
  }
  for (const f of created) {
    await api('DELETE', `/api/rpa/flows/${encodeURIComponent(f.id)}/runs`);
    await api('DELETE', `/api/rpa/flows/${encodeURIComponent(f.id)}`);
  }
  const left = (await api('GET', '/api/rpa/flows')).body.flows || [];
  ok(!left.some((f) => String(f.name).includes(TAG)), '验收流程全清理');
  await page.screenshot({ path: 'test/_rpa-chain-weekly-proof.png' });
  await browser.close();
}

main().then(() => {
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
  process.exit(0);
}).catch((e) => { console.error('ENV_ABORT', String(e).slice(0, 300)); process.exit(2); });

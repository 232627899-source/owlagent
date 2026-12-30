// RPA 流程分享（导出/导入）+ 运行日历·无头浏览器亲验（2026-08-18）：
// 隔离数据根起真服务（新 dist + 新引擎）→ 造带凭据变量的流程 → 卡菜单「导出分享」真下载 .owlflow.json →
// 读文件断言说明头在、凭据默认值被置空 → 删原流程 → 「导入」选同一文件 → 预览步骤 → 导入成新草稿 →
// 日历页签渲染当月 → 造一个明天到点的定时流程任务 → 对应格子有标记 → 点开列出流程名+时刻 → 跳流程卡 → 全程清理。
// 退出码：全过 0，失败 1，环境 2。绝不碰 ~/.owlagent/app/rpa/recording 真实录制数据（数据根全程隔离在临时目录）。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');

let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
async function waitReady(base, ms = 30000) {
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(base + '/api/rpa/flows'); if (r.status === 401 || r.status === 200) return true; } catch { /* 未起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

const FLOW_BODY = {
  name: '',
  risk_level: 'low',
  variables: {
    密码: { type: 'credential', desc: '登录密码', default: 'p@ss绝密不能外泄' },
    网址: { type: 'text', desc: '目标网址', default: 'https://example.com' },
  },
  steps: [
    { id: 's1', kind: 'browser.navigate', risk: 'low', params: { url: 'https://example.com' },
      success_check: { not_empty: true }, on_error: 'retry' },
    { id: 's2', kind: 'browser.scroll', risk: 'low', locator: { stable_id: '#page' },
      params: { direction: 'down', amount: 600 }, success_check: { not_empty: true }, on_error: 'retry' },
  ],
};

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-rpa-share-' + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-rpa-share-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  const fs = await import('node:fs');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');
  const dlDir = path.join(dataRoot, 'downloads');
  fs.mkdirSync(dlDir, { recursive: true });

  const child = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: { ...process.env, OWLAGENT_APP_DATA: appData, OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT), OWLAGENT_HOST: '127.0.0.1', OWLAGENT_PUBLIC_MODE: '' },
    stdio: 'ignore',
  });
  let childExited = false;
  child.on('exit', () => { childExited = true; });
  const teardown = () => {
    try { if (!childExited) child.kill(); } catch { /* ignore */ }
    try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  try {
    if (!await waitReady(BASE)) { console.error('SERVER_NOT_READY'); teardown(); process.exit(2); }
    const api = async (m, p, b) => {
      const r = await fetch(BASE + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      return { status: r.status, j };
    };

    // 造一个带凭据变量的流程（走正式创建接口·过 DSL 校验）
    // 先配一个本地测试模型（否则全新数据根会进五步新手向导、进不了主界面）
    await api('POST', '/api/models/providers', { type: 'ollama', name: '无头测试本地模型', baseURL: 'http://127.0.0.1:11434/v1', models: ['test-model'] });
    const NAME = '无头分享验收' + String(Date.now()).slice(-6);
    const created = await api('POST', '/api/rpa/flows', { ...FLOW_BODY, name: NAME });
    ok(created.status === 200 && created.j.flow?.id, 'API 造流程成功');
    const FLOW_ID = created.j.flow.id;

    const browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 200)));
    page.on('console', (m) => { if (m.type() === 'error') console.log('  [console.error]', m.text().slice(0, 200)); });
    page.on('dialog', (d) => void d.accept());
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
    await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 10000 });
    await page.waitForSelector(`[data-testid="flow-card-${NAME}"]`, { timeout: 10000 });

    // ── 一、导出分享：真下载 .owlflow.json，读文件断言 ──
    console.log('\n【一】导出分享');
    await page.locator(`[data-testid="flow-card-${NAME}"] .menu-wrap button.mini`).first().click();
    await page.waitForSelector('.card-menu', { timeout: 5000 });
    const dlPromise = page.waitForEvent('download', { timeout: 45000 });
    await page.locator('.card-menu button:has-text("导出分享")').click();
    const dl = await dlPromise;
    const dlPath = path.join(dlDir, dl.suggestedFilename());
    await dl.saveAs(dlPath);
    ok(dl.suggestedFilename().endsWith('.owlflow.json'), `下载文件名是 .owlflow.json（${dl.suggestedFilename()}）`);
    const exported = JSON.parse(readFileSync(dlPath, 'utf8'));
    ok(exported._owlflow === 'OwlAgent 流程文件·可直接导入', '文件含说明头「OwlAgent 流程文件·可直接导入」');
    ok(exported.variables?.密码?.default === '', '凭据变量 default 被置空（绝密不外泄）');
    ok(String(exported.variables?.密码?.desc || '').includes('不随文件导出'), '凭据说明里注明默认值不随文件导出');
    ok(exported.variables?.网址?.default === 'https://example.com', '普通变量默认值照常导出');
    ok(Array.isArray(exported.steps) && exported.steps.length === 2, '步骤完整导出（2 步）');

    // ── 二、删原流程 → 导入成新草稿 ──
    console.log('\n【二】导入');
    const del = await api('DELETE', `/api/rpa/flows/${FLOW_ID}`);
    ok(del.status === 200 && del.j.ok, '删除原流程成功');
    await page.waitForTimeout(600);
    await page.setInputFiles('label.btn.import-btn input[type="file"]', dlPath);
    await page.waitForSelector('[data-testid="rpa-import-preview"]', { timeout: 30000 });
    ok(await page.locator('[data-testid="rpa-import-preview"]').textContent().then((t) => t.includes(NAME)), `预览弹层显示流程名`);
    ok(await page.locator('[data-testid="rpa-import-preview"] .step-tag').count() === 2, '预览列出 2 个步骤');
    ok(await page.locator('[data-testid="rpa-import-preview"]').textContent().then((t) => t.includes('凭据变量')), '预览提示含凭据变量说明');
    await page.locator('button:has-text("导入成新草稿")').click();
    await page.waitForSelector(`[data-testid="flow-card-${NAME}"]`, { timeout: 10000 });
    ok(true, '导入成新草稿·流程卡重新出现');
    let re = null;
    for (let i = 0; i < 6 && !re; i++) {
      await new Promise((r2) => setTimeout(r2, 600));
      const list2 = await api('GET', '/api/rpa/flows');
      re = ((list2.j && list2.j.flows) || []).find((f) => f.name === NAME);
    }
    ok(!!re && re.status === 'draft', '导入的是新草稿（status=draft）');
    ok(re?.variables?.网址?.default === 'https://example.com' && re?.variables?.密码?.default === '', '导入后凭据默认仍为空、普通默认保留');

    // ── 三、日历：造明天到点的定时流程 → 格子标记 → 点开列出 → 跳流程卡 ──
    console.log('\n【三】运行日历');
    // T56（2026-09-04）：日历按北京时间(+8)归日（routes.ts rpa-calendar 的 cst 口径）——本机 UTC-8 下
    // 用本地「明天」会落到北京后天格子。全程在 +8 帧（getUTC* 读值）里算「北京时间明天 9:30」。
    const bjTomorrow = new Date(Date.now() + 8 * 3600_000 + 24 * 3600_000 + 60_000);
    const runAt = Date.UTC(bjTomorrow.getUTCFullYear(), bjTomorrow.getUTCMonth(), bjTomorrow.getUTCDate(), 9, 30) - 8 * 3600_000;
    const job = await api('POST', '/api/jobs', {
      name: `定时跑「${NAME}」`,
      runAt,
      prompt: `立即执行：调用 rpa_run_flow 工具运行 RPA 流程「${NAME}」（流程 id：${re.id}）。不要反问、不要再登记定时任务，跑完把关键结果简短汇报给我。`,
      output: '新建对话窗口',
    });
    ok(job.status === 200 && job.j.job?.id, '挂上明天 9:30 的定时任务成功');
    const JOB_ID = job.j.job.id;

    await page.locator('[data-testid="rpa-view-tabs"] button:has-text("日历")').click();
    await page.waitForSelector('[data-testid="rpa-calendar"]', { timeout: 10000 });
    ok(true, '日历页签渲染出来');
    await page.waitForSelector('.cal-grid', { timeout: 10000 });
    // 明天可能翻到下一个月
    const tStr = `${bjTomorrow.getUTCFullYear()}-${String(bjTomorrow.getUTCMonth() + 1).padStart(2, '0')}-${String(bjTomorrow.getUTCDate()).padStart(2, '0')}`;
    for (let i = 0; i < 2 && !(await page.locator(`.cal-cell[data-date="${tStr}"]`).count()); i++) {
      await page.locator('.cal-head button[title="下个月"]').click();
      await page.waitForTimeout(800);
    }
    const cell = page.locator(`.cal-cell[data-date="${tStr}"]`);
    ok(await cell.count() === 1, `明天的格子存在（${tStr}）`);
    ok(await cell.locator('.cal-dot').count() === 1, '明天的格子有定时标记（次数角标）');
    await cell.click();
    await page.waitForSelector('[data-testid="rpa-cal-detail"]', { timeout: 5000 });
    const detailText = await page.locator('[data-testid="rpa-cal-detail"]').textContent();
    ok(detailText.includes(NAME), `当天列表含流程名「${NAME}」`);
    ok(detailText.includes('09:30'), '当天列表含时刻 09:30');
    await page.locator('[data-testid="rpa-cal-detail"] button:has-text("去看流程")').click();
    await page.waitForTimeout(1500);
    ok(await page.locator(`[data-testid="flow-card-${NAME}"]`).count() === 1, '点「去看流程」跳回列表并看到流程卡（高亮）');
    ok((await page.locator('[data-testid="rpa-view-tabs"] button.on').textContent()) === '流程', '跳回后「流程」页签处于选中态');

    // ── 清理：删任务 + 删流程（数据根本来也整体删，这里按铁律测完即清） ──
    const delJob = await api('DELETE', `/api/jobs/${JOB_ID}`);
    ok(delJob.status === 200, '清理：定时任务已删');
    const del2 = await api('DELETE', `/api/rpa/flows/${re.id}`);
    ok(del2.status === 200 && del2.j.ok, '清理：流程已删');

    await browser.close();
    teardown();
    console.log(`\n结果：${pass} 过 / ${fail} 败`);
    if (fails.length) { console.log('失败项：' + fails.join('；')); process.exit(1); }
    process.exit(0);
  } catch (e) {
    console.error('HEADLESS_ERROR', e);
    teardown();
    process.exit(1);
  }
}

main();

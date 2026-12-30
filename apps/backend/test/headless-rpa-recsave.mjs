// 在隔离浏览器中回归验证录制、预览和保存流程。
// 启动隔离后端和引擎，注入合成事件和测试截图后停止录制。
// 预览弹层新 UI 断言（行内命名/一键认全部/行卡片化图标缩略图）→ 确认生成 → 草稿落库 → 编排器打开 → UI 删除清理。
// 退出时还原本次测试环境的录制状态。退出码为 0 表示通过、1 表示断言失败、2 表示环境异常。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { copyDirSync } from './_copy-dir.mjs';
import { fixturePng, fixtureImageDecoded } from './_fixture-png.mjs';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
// 数据根可被 OWLAGENT_APP_DATA 改道（隔离实例验收·绝不碰真实数据）；缺省 = 真机 8787 口径（原样保留）。
const APP_DATA = process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app');
const REC = path.join(APP_DATA, 'rpa', 'recording');
const BAK = path.join(APP_DATA, 'rpa', 'recording-bak-headless');
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

async function main() {
  const token = readFileSync(path.join(APP_DATA, '.token'), 'utf8').trim();
  // ① 备份他的录制现场（events.jsonl + shots；STOP 顺手清）
  if (existsSync(BAK)) rmSync(BAK, { recursive: true, force: true });
  mkdirSync(BAK, { recursive: true });
  const evFile = path.join(REC, 'events.jsonl');
  const hadEvents = existsSync(evFile);
  if (hadEvents) copyDirSync(evFile, path.join(BAK, 'events.jsonl'));
  if (existsSync(path.join(REC, 'shots'))) copyDirSync(path.join(REC, 'shots'), path.join(BAK, 'shots'), { recursive: true });
  try {
    rmSync(path.join(REC, 'STOP'), { force: true });
    const browser = await chromium.launch({ headless: true, channel: 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 160)));
    page.on('dialog', (d) => void d.accept());
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t);
 window.localStorage.setItem('owlagent.rpa.tourDone', '1'); // 已看过新手引导——回归测试不被导览打扰（2026-08-18 加）
}, token);

    const NAME = '无头录制保存验收' + String(Date.now()).slice(-6);
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForTimeout(600);
    await page.keyboard.type('RPA');
    await page.waitForTimeout(500);
    await page.locator('text=RPA 流程自动化').first().click();
    // ★等待预算按并行门禁负载放宽（2026-09-13）：原 8/15/20s 是空机口径，连续两趟 verify 各有一支
    //   （recsave/ime-window）在并发档被拖炸 TimeoutError——等的是「界面出现」不是「性能达标」，
    //   放宽只让它在重负载下不冤死，断言本身一字没动。
    await page.waitForSelector('[data-testid="rpa-page"]', { timeout: 30000 });

    // ── 场景A：空录制（起录后不塞事件 → 停止 → 空态引导；不给必败的「生成」按钮） ──
    try { rmSync(path.join(REC, 'meta.json'), { force: true }); } catch { /* 无 */ } // 删陈旧就绪标记（防秒过等待）
    await page.locator('button:has-text("● 录制")').first().click();
    // ★等录制目录真被引擎子进程建出来再停（2026-09-14·verify-0729 档实证）：冷启要数秒，
    //   目录还没建就点停止，后端的 STOP 旗标写不进不存在的目录→预览永远不来→45s 冤超时。等状态不等时间。
    {
      const t0 = Date.now();
      while (!existsSync(REC) && Date.now() - t0 < 30000) await page.waitForTimeout(250);
      if (!existsSync(REC)) throw new Error(`录制目录 30 秒未出现（引擎 record-loop 没起来？）：${REC}`);
    }
    await page.locator('button.rec-on').first().click();
    await page.waitForSelector('.runvars-card.wide', { timeout: 45000 });
    ok(await page.locator('.rec-empty').count() === 1, '空录制：显示引导文案');
    ok(await page.locator('button:has-text("确认生成流程草稿")').count() === 0, '空录制：不出现「生成」按钮（点了必报错）');
    ok(await page.locator('button:has-text("关闭，去重录")').count() === 1, '空录制：给「关闭，去重录」出口');
    await page.locator('button:has-text("关闭，去重录")').click();
    await page.waitForTimeout(500);

    // ── 场景B：正常录制（70 条·验证不截断 + 新 UI + 生成落库） ──
    const startResp = page.waitForResponse((r) => r.url().includes('/api/rpa/recording/start'), { timeout: 45000 })
      .then((r) => `${r.status()} ${r.url()}`).catch(() => 'no-response');
    try { rmSync(path.join(REC, 'meta.json'), { force: true }); } catch { /* 无 */ } // 删陈旧就绪标记
    await page.locator('button:has-text("● 录制")').first().click();
    console.log('  [recording/start]', await startResp);
    // 等录制器真就绪再注入（2026-08-21 根治竞态：重载下录制子进程启动慢，固定睡 900ms 会被它的
    // 「启动清空」反过来抹掉假事件——改等它写 meta.json（清空完成之后的启动标记）。
    // ★2026-09-14 补：10s 在门禁负载下也不够（record-loop 冷启实测约 8s 起）且超时会**无声**落到下游 ENOENT——
    //   放宽到 30s 并到点如实报错（等状态不等时间；起不来要怪就怪在明处）。
    {
      const t0 = Date.now();
      while (!existsSync(path.join(REC, 'meta.json')) && Date.now() - t0 < 30000) {
        await page.waitForTimeout(250);
      }
      if (!existsSync(path.join(REC, 'meta.json'))) {
        throw new Error(`录制器 30 秒未就绪（meta.json 未出现·引擎 record-loop 没起来？）：${path.join(REC, 'meta.json')}`);
      }
      await page.waitForTimeout(250); // meta 落盘后再留一小窗（shots 目录创建）
    }
    ok(await page.locator('button.rec-on').count() === 1, '录制中按钮出现（recording=true）');
    const now = Date.now();
    const evs = [
      { type: 'click', target: { x: 100, y: 200, window: '验收窗口 - Edge', label: '百度一下', button: 'left' },
        window: '验收窗口 - Edge', shot: 'shot_t1.png', timestamp: now },
    ];
    for (let i = 0; i < 69; i++) {
      evs.push({ type: 'input', value: `输入内容${i}`, target: { window: '验收窗口 - Edge' }, window: '验收窗口 - Edge', timestamp: now });
    }
    evs.push({ type: 'hotkey', value: 'enter', target: { window: '验收窗口 - Edge' }, window: '验收窗口 - Edge', timestamp: now });
    writeFileSync(evFile, evs.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    mkdirSync(path.join(REC, 'shots'), { recursive: true });
    writeFileSync(path.join(REC, 'shots', 'shot_t1.png'), fixturePng);
    await page.waitForTimeout(700);

    // ③ 停止（■ 停止（已录 N 个动作））→ 预览弹层（新 UI）
    await page.locator('button.rec-on').first().click();
    await page.waitForSelector('.runvars-card.wide', { timeout: 45000 });
    ok(true, '停止后预览弹层弹出');
    ok(await page.locator('input.rec-name').count() === 1, '行内命名输入框（不再弹原生 prompt）');
    const nameVal = await page.locator('input.rec-name').inputValue();
    ok(nameVal === '录制的流程', `默认流程名正确（${nameVal}）`);
    ok(await page.locator('button:has-text("AI 认全部元素")').count() === 1, '「✨ AI 认全部元素」批量按钮在');
    const rows = await page.locator('.rec-line').count();
    // ★录制器是**真的系统级输入钩子**（2026-09-20 verify-798492de-1621 实证）：门禁跑的那一刻，机器前的人动一下鼠标键盘、
    //   或别的验收正在驱动浏览器，真实动作就会混进这段录制——那一趟实得 73 条＝造的 71 条 + 多录进的 2 个真动作，
    //   原判据「恰好 71」于是冤红（缩略图也跟着多出一张）。「不截断」的真判据是：**录下多少就显示多少**，
    //   且造的 71 条一条不少（旧毛病是封顶 60 条）。录下多少以停下那一刻的 events.jsonl 为准（产品自己读的就是它）。
    let recorded = -1;
    try { recorded = readFileSync(evFile, 'utf8').split(/\r?\n/).filter((l) => l.trim()).length; } catch { /* 读不到就只按下限判 */ }
    ok(rows >= 71 && (recorded < 0 || rows === recorded),
      `预览不再截断 60 条（录下 ${recorded < 0 ? '？' : recorded} 条、显示 ${rows} 条——须录多少显示多少，且不少于造的 71 条）`);
    const icons = await page.locator('.rec-ico').allTextContents();
    ok(icons.includes('🖱') && icons.includes('⌨') && icons.includes('↵'), `动作图标齐全（${icons.slice(0, 3).join('')}…）`);
    // 缩略图同理：造的那张必须渲染出来；混进来的真动作可能各带一张，不算错
    const fixtureShot = page.locator('.rec-line:has-text("百度一下") img.rec-shot');
    ok(await page.locator('img.rec-shot').count() >= 1
      && await fixtureShot.count() === 1
      && await fixtureShot.evaluate(fixtureImageDecoded), '留证截图缩略图渲染（造的那一行带着它的那张）');
    ok(await page.locator('.rec-line:has-text("百度一下")').count() === 1, '点击行带目标文字');
    ok(await page.locator('.rec-line:has-text("输入内容0")').count() === 1
      && await page.locator('.rec-tag:has-text("当前焦点")').count() >= 1, '输入行显示内容＋「当前焦点」语义标签');
    // 大图查看（点缩略图放大核对，再点任意处关闭）
    await fixtureShot.click();
    ok(await page.locator('.rec-shotbig').count() === 1, '点缩略图放大查看留证截图');
    await page.locator('.rec-shotbig').click();
    ok(await page.locator('.rec-shotbig').count() === 0, '点任意处关闭大图');
    await page.screenshot({ path: 'test/_rpa-recsave-proof.png' });

    // ④ 行内命名 + 确认生成 → 草稿落库 + 编排器打开（真机「保存失败」的正主断言）
    const convResp = page.waitForResponse((r) => r.url().includes('/api/rpa/recording/convert-latest'), { timeout: 60000 });
    await page.locator('input.rec-name').fill(NAME);
    await page.locator('button:has-text("确认生成流程草稿")').first().click();
    await page.waitForSelector('[data-testid="rpa-builder"]', { timeout: 60000 });
    ok(true, '生成成功且编排器自动打开（修复前：保存失败·草稿校验一票否决）');
    const flowId = (await (await convResp).json())?.flow?.id || '';
    await page.waitForTimeout(800);

    // ⑤ 清理：按 convert 回执里的 flow id 走 API 删除（真·不留垃圾）
    if (flowId) {
      const del = await page.evaluate(async ({ id, base }) => {
        const t = window.localStorage.getItem('owlagent.token') || '';
        const r = await fetch(`${base}/api/rpa/flows/${encodeURIComponent(id)}`, {
          method: 'DELETE', headers: { Authorization: `Bearer ${t}` },
        });
        return r.status;
      }, { id: flowId, base: BASE });
      ok(del === 200 || del === 204, `验收流程已清理（DELETE ${del}）`);
    } else {
      ok(false, 'convert 回执里拿到 flow id（用于清理）');
    }
    await browser.close();
  } finally {
    // ⑥ 原样还原他的录制现场
    try { rmSync(path.join(REC, 'STOP'), { force: true }); } catch { /* 无 */ }
    try {
      if (hadEvents) copyDirSync(path.join(BAK, 'events.jsonl'), evFile, { force: true });
      else if (existsSync(evFile)) rmSync(evFile, { force: true });
      if (existsSync(path.join(BAK, 'shots'))) copyDirSync(path.join(BAK, 'shots'), path.join(REC, 'shots'), { recursive: true, force: true });
      else if (existsSync(path.join(REC, 'shots'))) rmSync(path.join(REC, 'shots'), { recursive: true, force: true });
      rmSync(BAK, { recursive: true, force: true });
      console.log('  已还原测试环境的录制状态（events.jsonl/shots 原样）');
    } catch (e) { console.log('  [还原失败]', String(e).slice(0, 120)); }
  }
  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail) { console.log(fails.map((f) => '  ✗ ' + f).join('\n')); process.exit(1); }
}
main().catch((e) => { console.error('环境失败：', e); process.exit(2); });

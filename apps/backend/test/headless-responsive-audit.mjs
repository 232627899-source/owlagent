// T154 三宽响应式体检（375 / 768 / 1280·2026-09-06）：把 panels/registry.ts 登记的每个面板在三个宽度下各打开一次，
//   断言「document.scrollingElement 与面板根元素（.overlay）scrollWidth <= clientWidth」——即不横向溢出。
//   **首轮只出报告不改界面**（卡面口径）：本脚本自身永远退 0，除非环境本身跑不起来（起不来/注册表解析不出＝退 2）。
//   报告落 <tmp>/owl-test-artifacts/responsive/report.json，结果回填 docs/acceptance-checklist.md 的 R-1 行。
//   截图只对**有违规**的 (宽度, 面板) 存一张——全绿的那格只记一行 json。这样常态耗时压在 1~2 分钟，
//   没人会因为「太慢」去把这道刚建好的闸加进 EXCLUDE（那正是 T152 反复批的假绿）。
//   跑法：隔离 `node test/_run-rpa-isolated.mjs headless-responsive-audit.mjs`；打真机 8787 加 `--live`。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（必须是第一条 import）
import { artifactsDir } from './_iso-guard.mjs'; // 工件统一落临时目录，绝不脏仓库工作树
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const WIDTHS = [375, 768, 1280];
// 单次界面交互的等待上限：面板 3 秒还打不开，那本身就是要记下来的发现，没必要按 Playwright 默认的 30 秒干等——
//   27 个面板 × 3 个宽度里只要有几个打不开，按默认值就能烧掉十几分钟，直接超过并行门禁给单件的预算被杀（2026-09-06 实测踩到）。
const ACT_MS = Number(process.env.OWL_RESP_ACT_MS || 3000);
const HEIGHT = 860;
const REGISTRY = path.resolve(HERE, '../../frontend/src/panels/registry.ts');

/**
 * 从注册表源码解析面板清单（唯一真源＝注册表本身，绝不在这里手抄一份——
 * 注册表加一个面板，这里必须自动跟上；抄一份就必然漏）。
 * 只取 PANEL_PLUGINS 那个数组，后面的 LayerPlugin 等不算面板入口。
 */
export function parsePanels(src) {
  const s = String(src || '');
  const start = s.indexOf('export const PANEL_PLUGINS');
  if (start < 0) return [];
  const end = s.indexOf('\n];', start);
  const block = end > start ? s.slice(start, end) : s.slice(start);
  return [...block.matchAll(/\{\s*key:\s*'([^']+)',\s*label:\s*'([^']+)'/g)].map(([, key, label]) => ({ key, label }));
}

async function main() {
  const OUT = artifactsDir('responsive');
  const panels = parsePanels(readFileSync(REGISTRY, 'utf8'));
  if (panels.length < 27) {
    console.error(`✖ 面板注册表只解析出 ${panels.length} 项（应 ≥27）——正则漂了，先修解析再体检`);
    process.exit(2);
  }
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch {
    console.error('✖ 没有 playwright，环境问题（不当违规判）');
    process.exit(2);
  }
  const appData = process.env.OWLAGENT_APP_DATA || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.owlagent', 'app');
  let token = '';
  try { token = readFileSync(path.join(appData, '.token'), 'utf8').trim(); } catch {
    console.error(`✖ 读不到令牌 ${path.join(appData, '.token')}，环境问题`);
    process.exit(2);
  }

  const items = [];
  const byWidth = {};
  let checked = 0;
  let violations = 0;
  let examined = 0;   // 真打开并量过的次数（violations 只在这里面数）
  let notOpened = 0;  // 没打开的次数：既不算通过也不算违规，单独报
  const loginOk = {};      // 每个宽度这一趟到底登录成功没有（false ＝ 该宽度的覆盖面不作数）
  const paletteSeen = {};  // 每个宽度实际看到的命令面板条数，写进报告备查
  let browser;
  try {
    browser = await chromium.launch({ headless: true, channel: 'chrome' });
    for (const width of WIDTHS) {
      byWidth[width] = 0;
      const ctx = await browser.newContext({ viewport: { width, height: HEIGHT } });
      await ctx.addInitScript((t) => {
        window.localStorage.setItem('owlagent.token', t);
        window.localStorage.setItem('owlagent.rpa.tourDone', '1');
      }, token);
      const page = await ctx.newPage();
      await page.goto(BASE, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(2200);
      const skip = page.locator('button.skip:has-text("跳过")');
      if (await skip.count() > 0) { await skip.first().click(); await page.waitForTimeout(600); }

      // ★ 先确认「真登录进去了」再开量（2026-09-09 查明的假信号）：
      //   命令面板按 auth.can(perm) 过滤，而 auth.can 在 auth.user 还没加载时**一律返回 false**
      //   （apps/frontend/src/stores/auth.ts:90）。塞完 token 就开量的话，32 个面板里
      //   25 个需权限 + 2 个仅管理员全被滤掉，目录里只剩 5 个没有 perm 的
      //   ——于是 81 次尝试「真打开 12 次」，读起来像「69 个面板打不开」，其实是量具没登录。
      //   判据：目录条数必须 ≥ PALETTE_MIN；等不到就**当场红**，绝不带着一份空目录往下走
      //   （量具在什么都没量到时给出一个像结论的数字，比不量更坏）。
      const PALETTE_MIN = 20;
      let paletteCount = 0;
      for (let i = 0; i < 20; i++) {           // 最多等 10 秒
        await page.keyboard.press('ControlOrMeta+k');
        await page.waitForTimeout(300);
        paletteCount = await page.locator('.cp-item').count();
        await page.keyboard.press('Escape');
        await page.waitForTimeout(120);
        if (paletteCount >= PALETTE_MIN) break;
        await page.waitForTimeout(500);
      }
      // 不判红（T154 卡面口径：这一支首轮只报数不改，硬闸那半是面板冒烟的分工，
      //   见 unit/panel-smoke.test.ts「两支的分工必须泾渭分明」）——
      //   但「这一趟其实什么都没量到」必须是报告里的一等结论，而不是摊成 69 条「目录里没有这一项」。
      loginOk[width] = paletteCount >= PALETTE_MIN;
      paletteSeen[width] = paletteCount;
      if (!loginOk[width]) {
        console.error(`  ⚠ ${width}px：命令面板只有 ${paletteCount} 项（正常应 ≥ ${PALETTE_MIN}）`
          + '——多半是用户资料还没加载好，auth.can 在 auth.user 为 null 时一律判 false，'
          + '于是需要权限的面板全被滤出目录。**这一趟这个宽度的覆盖面不作数**：'
          + '下面那些「目录里没有这一项」说的不是产品打不开，是这份体检没登录成功。');
      }

      for (const p of panels) {
        checked++;
        const rec = { width, key: p.key, label: p.label, opened: false, overlayFound: false, overflow: [], shot: '' };
        process.stdout.write(`  [${width}] ${p.label} … `);
        try {
          await page.keyboard.press('ControlOrMeta+k');
          await page.waitForTimeout(350);
          await page.locator('.cp-input').first().fill(p.label, { timeout: ACT_MS });
          await page.waitForTimeout(300);
          const hit = page.locator('.cp-item').filter({ has: page.locator('.cp-label', { hasText: p.label }) }).first();
          if (await hit.count() === 0) {
            // 权限/管理员/子页签口径下目录里没有这一项：如实记一行，不算违规也不算通过
            rec.note = '命令面板目录里没有这一项（权限或口径所致）';
            await page.keyboard.press('Escape');
            await page.waitForTimeout(200);
            items.push(rec);
            continue;
          }
          await hit.click({ timeout: ACT_MS });
          await page.waitForTimeout(900);
          rec.opened = true;
          const probe = await page.evaluate(() => {
            const out = [];
            const se = document.scrollingElement;
            if (se && se.scrollWidth > se.clientWidth) out.push({ el: 'document', scrollWidth: se.scrollWidth, clientWidth: se.clientWidth });
            const overlays = document.querySelectorAll('.overlay');
            for (const el of overlays) {
              if (el.scrollWidth > el.clientWidth) out.push({ el: '.overlay', scrollWidth: el.scrollWidth, clientWidth: el.clientWidth });
            }
            return { overflow: out, overlayFound: overlays.length > 0 };
          });
          rec.overflow = probe.overflow;
          rec.overlayFound = probe.overlayFound;
          if (probe.overflow.length) {
            violations++;
            byWidth[width]++;
            rec.shot = `${width}-${p.key}.png`;
            await page.screenshot({ path: path.join(OUT, rec.shot), fullPage: false }).catch(() => { rec.shot = ''; });
          }
        } catch (e) {
          rec.note = '打开失败：' + String(e).slice(0, 120);
        }
        // setup 是 route:'/setup' 不是面板——点完会跳路由，必须回首页，否则后续面板全打不开
        // ★2026-09-13 修复真因（12/81 之谜·第二部分）：SPA 的路由在 **hash** 里（http://…/#/setup 的
        //   pathname 恒为 '/'），原来判 pathname 等于没判——回首页这一步从来没真走过；而命令面板只挂在
        //   主界面壳上，/setup 向导页没有它，于是第 5 个面板起 Control+k 永远唤不出、全部超时。
        //   现在看 hash：不是 '#/' 就回首頁（与探针实测同款路径）。
        try {
          await page.keyboard.press('Escape');
          await page.waitForTimeout(250);
          const h = new URL(page.url()).hash;
          if (h && h !== '#/' && h !== '#/index.html') {
            await page.goto(BASE, { waitUntil: 'domcontentloaded' });
            await page.waitForTimeout(1200);
          }
        } catch { /* 收尾失败不影响记录 */ }
        if (rec.opened) examined++; else notOpened++;
        console.log(rec.opened ? (rec.overflow.length ? `溢出 ${rec.overflow.length} 处` : 'ok') : (rec.note || '未打开'));
        items.push(rec);
      }
      await ctx.close();
    }
  } catch (e) {
    console.error('✖ 体检跑挂了（环境问题，不当违规判）：' + String(e).slice(0, 200));
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    process.exit(2);
  }
  try { if (browser) await browser.close(); } catch { /* ignore */ }

  const report = {
    generatedAt: new Date().toISOString(),
    base: BASE,
    widths: WIDTHS,
    panels: panels.length,
    checked,
    examined,
    notOpened,
    violations,
    byWidth,
    // ★这一趟到底登录成功没有：false 的那个宽度，它的覆盖面**不作数**。
    //   2026-09-09 查明：auth.can 在 auth.user 还没加载时一律判 false（stores/auth.ts:90），
    //   命令面板据此过滤，于是需要权限的面板全不进目录——读起来像「几十个面板打不开」，
    //   实际是这份体检没登录。不写进报告的话，这条发现就只活在控制台里，等于没查。
    loginOk,
    paletteSeen,
    note: '首轮只报数不改（T154 卡面口径）；逐条整改按 D16 另排。本脚本永远退 0，除非环境跑不起来退 2。'
      + ' 口径：checked=尝试次数，examined=真打开并量过的次数，violations 只在 examined 里数——'
      + '「没打开」既不算通过也不算违规，绝不用它把违规数洗成 0。',
    items,
  };
  writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
  // 诚实收口：绝不把「没打开」混进「没违规」。真正体检到多少、没打开多少，两个数分开报。
  console.log(`\n三宽体检：${panels.length} 面板 × ${WIDTHS.length} 宽 = ${checked} 次尝试`);
  console.log(`  真打开并量过：${examined} 次，其中违规 ${violations} 处（${WIDTHS.map((w) => `${w} 宽 ${byWidth[w] || 0}`).join(' / ')}）`);
  console.log(`  没打开（权限/口径/该宽度下入口不在）：${notOpened} 次——这部分**未经体检**，不计通过也不计违规`);
  if (examined * 2 < checked) {
    console.log(`  ⚠ 真正量到的不足一半（${examined}/${checked}）：这份报告只能说明已量到的那部分，别当成「全都没问题」`);
  }
  console.log(`报告：${path.join(OUT, 'report.json')}`);
  process.exit(0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}

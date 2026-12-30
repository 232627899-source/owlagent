// T52 ChatHome 拆分·无头对照验收（2026-09-03）：在隔离实例上采集「界面基线工件」——
//   DOM 骨架几何+关键计算样式 JSON、若干状态截图、结构断言。拆分前后各跑一次，逐字段对比=交互零差异的证据。
//   经 _run-rpa-isolated.mjs 隔离实例跑（临时数据根+空闲端口+假 provider），绝不碰 8787 与真实数据根。
//   工件目录：env OWL_PARITY_OUT（缺省 %TEMP%/owl-chathome-parity）。
//   时序关键：onMounted 会自动打开最近一条会话——所以「真·首屏」必须在注入会话**之前**拍。
// 退出码：全过 0，失败 1，环境 2。
import './_iso-guard.mjs'; // T152 隔离守卫：没给隔离环境就零写盘拦下并指路（自足脚本自动放行）
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { fixturePng, fixtureImageDecoded } from './_fixture-png.mjs';

const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
const APP_DATA = process.env.OWLAGENT_APP_DATA || path.join(homedir(), '.owlagent', 'app');
const OUT = process.env.OWL_PARITY_OUT || path.join(tmpdir(), 'owl-chathome-parity');
mkdirSync(OUT, { recursive: true });
let pass = 0, fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; fails.push(label); console.log('  FAIL', label); }
}

// —— 采集目标：选择器 → 记录 rect + 指定计算样式。拆分前后这两份 JSON 逐字段相等=布局与观感零漂移 ——
const PROBES = [
  '.home.chatapp', '.topbar', '.stage', '.stage .welcome h1', '.stage .composer',
  '.thread', '.thread-inner', '.msg.user', '.msg.assistant', '.msg .bubble',
  '.composer-dock', '.composer-dock .composer', '.composer-dock .composer-input',
  '.side-dock', '.show-workbench', '#session-details', '.starters',
  '.settings-dialog', '.msg-menu', '.lightbox', '.gallery',
];
const STYLE_KEYS = ['display', 'position', 'visibility', 'width', 'height', 'top', 'left', 'right', 'bottom',
  'margin-top', 'padding', 'font-size', 'font-weight', 'line-height', 'color', 'background-color',
  'border-radius', 'border-top-width', 'box-shadow', 'z-index', 'overflow', 'opacity', 'flex-direction', 'gap'];

const CONV_ID = 'parity-conv-0001';
// T171 状态探针专用会话：必须与上面那条分开——同 id 复用会撞上「生成图对账 × 消息懒加载」那条坑（详见 main 里 ⑨ 段注释）
const STATE_CONV_ID = 'parity-state-0002';
// T171 探针③用的两份真文件：后端 /api/chat/file-diff 硬要求备份路径含「覆盖前备份」且两文件都存在
const DIFF_DIR = path.join(tmpdir(), 'owl-parity-diff');
const DIFF_BAK_DIR = path.join(DIFF_DIR, '覆盖前备份');
const DIFF_TARGET = path.join(DIFF_DIR, 'parity-diff.txt');
const DIFF_BACKUP = path.join(DIFF_BAK_DIR, 'parity-diff.txt');
const IMG = 'data:image/png;base64,' + fixturePng.toString('base64');

async function domOutline(page) {
  return page.evaluate(({ probes, styleKeys }) => {
    const out = {};
    for (const sel of probes) {
      const el = document.querySelector(sel);
      if (!el) { out[sel] = null; continue; }
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const styles = {};
      for (const k of styleKeys) styles[k] = cs.getPropertyValue(k);
      out[sel] = { rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }, styles };
    }
    return out;
  }, { probes: PROBES, styleKeys: STYLE_KEYS });
}

async function shot(page, name) {
  await page.screenshot({ path: path.join(OUT, name + '.png'), fullPage: false });
}

// ══════════════ T171 · dist 作用域校验（纯读盘，不开浏览器）══════════════
// T52 拆分把这 23 条规则留在了 ChatHome 的 <style scoped> 里，编译出来带的是 ChatHome 的 data-v ——
// 选择不到任何元素＝工具气泡不再 fixed、计划步骤不分色、diff 没红绿底。这段就是钉死「规则与它的基类同一把 data-v」。
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST_ASSETS = path.resolve(HERE, '..', '..', 'frontend', 'dist', 'assets');
const SFC_FILES = {
  thread: path.resolve(HERE, '..', '..', 'frontend', 'src', 'components', 'chat', 'ChatThread.vue'),
  preview: path.resolve(HERE, '..', '..', 'frontend', 'src', 'components', 'chat', 'ChatPreviewLayer.vue'),
  home: path.resolve(HERE, '..', '..', 'frontend', 'src', 'views', 'ChatHome.vue'),
};
// 基类锚点：拿它在 dist 里反查该 SFC 的 data-v 哈希
const SCOPE_ANCHORS = { thread: '.plan-step', preview: '.diff-modal' };
const SCOPED_RULES = {
  thread: ['.tool-tip-pop', '.tool-tip-pop.above', '.plans-item.rec', '.plans-item.chosen',
    '.wizfade-enter-active', '.wizfade-leave-active', '.wizfade-enter-from', '.wizfade-leave-to',
    '.doc-card-hint.saved', '.tool-line.running',
    '.plan-step.doing', '.plan-step.done', '.plan-step.failed', '.plan-step.unchecked',
    '.shell-card.failed'],
  preview: ['.diff-add', '.diff-del', '.diff-mode-switch button.on',
    '.hl-kw', '.hl-str', '.hl-com', '.hl-num', '.ov-row.disabled'],
};
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** dist CSS 里 23 条状态规则的 data-v 必须与其基类一致；错位＝T52 那种孤儿回潮。 */
function checkDistScopes() {
  if (!existsSync(DIST_ASSETS)) {
    console.log('环境问题：前端 dist 缺失（' + DIST_ASSETS + '），请先在 apps/frontend 跑 npm run build');
    process.exit(2);
  }
  const cssFiles = readdirSync(DIST_ASSETS).filter((f) => f.endsWith('.css')).map((f) => path.join(DIST_ASSETS, f));
  if (!cssFiles.length) {
    console.log('环境问题：前端 dist/assets 下没有 css 产物，请先在 apps/frontend 跑 npm run build');
    process.exit(2);
  }
  // 新鲜度：源码比产物新 → 这段校验拿的是旧产物，会给出误判的红。按环境问题退（绝不静默跳过假绿）。
  const distNewest = Math.max(...cssFiles.map((f) => statSync(f).mtimeMs));
  for (const [k, f] of Object.entries(SFC_FILES)) {
    if (existsSync(f) && statSync(f).mtimeMs > distNewest) {
      console.log(`环境问题：${k} 源码（${path.basename(f)}）比 dist 产物新——请先在 apps/frontend 跑 npm run build 再验 dist 作用域`);
      process.exit(2);
    }
  }
  const css = cssFiles.map((f) => readFileSync(f, 'utf8')).join('\n');
  const hashes = {};
  for (const [scope, anchor] of Object.entries(SCOPE_ANCHORS)) {
    const m = new RegExp(reEsc(anchor) + '\\[data-v-([0-9a-f]+)\\]').exec(css);
    if (!m) {
      console.log(`环境问题：dist CSS 里找不到基类锚点 ${anchor}[data-v-…]（产物太旧或没构建），请先 npm run build`);
      process.exit(2);
    }
    hashes[scope] = m[1];
  }
  for (const [scope, rules] of Object.entries(SCOPED_RULES)) {
    for (const sel of rules) {
      // 复合选择器（如 .diff-mode-switch button.on）：data-v 可能挂在选择器串里的任一段上
      const got = new Set();
      const re = new RegExp(reEsc(sel).replace(/ /g, '[^,{}]*') + '[^,{}]*', 'g');
      for (const seg of css.match(re) || []) for (const h of seg.match(/data-v-([0-9a-f]+)/g) || []) got.add(h.slice('data-v-'.length));
      const want = hashes[scope];
      ok(got.size === 1 && got.has(want),
        `T171 dist 作用域：${sel} 归 ${scope}（期望 data-v-${want}，实得 ${got.size ? [...got].map((h) => 'data-v-' + h).join('/') : '没找到这条规则'}）——不一致＝这条样式又漂到别的 SFC 了`);
    }
  }
  // .plans-countdown 是 T52 之前就已经死掉的类（全仓零元素），T171 顺手删掉——dist 里不该再有
  ok(!/\.plans-countdown\[data-v-/.test(css), 'T171 dist 作用域：死类 .plans-countdown 已从产物里消失');
}

async function main() {
  checkDistScopes(); // 先验产物作用域（纯读盘，不依赖浏览器）
  const token = readFileSync(path.join(APP_DATA, '.token'), 'utf8').trim();
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const browser = await chromium.launch({ headless: true, channel: 'chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', (e) => { fail++; fails.push('pageerror: ' + String(e).slice(0, 120)); console.log('  [pageerror]', String(e).slice(0, 200)); });
    await page.emulateMedia({ reducedMotion: 'reduce' }); // 冻结呼吸/光球动画，保证截图可逐像素对比
    await page.addInitScript((t) => { window.localStorage.setItem('owlagent.token', t); }, token);

    // ① 真·首屏：此刻会话库为空（还没注入），stage 稳定（onMounted 自动打开最近会话，故必须先拍再注入）
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    // 冷启动首屏：这是「等应用起来」，不是性能断言。并行门禁两路同跑时这一趟（起服务 + 首屏装配 +
    //   拉会话列表）实测能超过 20 秒，于是把机器忙判成了产品坏（2026-09-06 实测：单跑 38/0，
    //   并行门禁下卡在这一行 TimeoutError）。放宽到 45 秒——断言内容一字未改：.stage 真不出来照样红。
    await page.waitForSelector('.stage', { timeout: 45000 });
    // 问候语按钟点换（早上好 / 中午好 / 下午好 / 晚上好 / 夜深了），后半句固定
    const greeting = (await page.locator('.stage .welcome h1').allInnerTexts()).join('|').trim();
    ok(/^(早上好|中午好|下午好|晚上好|夜深了)，想做点什么？$/.test(greeting), `首屏问候在（实得「${greeting}」）`);
    ok(await page.locator('.stage .composer').count() === 1, '首屏输入区在');
    ok(await page.locator('.composer-dock').count() === 0, '首屏无 dock');
    await page.waitForTimeout(1000);
    const stageOutline = await domOutline(page);
    ok(!!stageOutline['.stage'] && stageOutline['.thread'] === null, '首屏工件未串台（.stage 在/.thread 无）');
    writeFileSync(path.join(OUT, 'outline-stage.json'), JSON.stringify(stageOutline, null, 1));
    await shot(page, 'stage');

    // ② 注入富内容会话（markdown/图片/文档卡/计划卡/工具/依据来源/反馈），thread 各渲染族都过一遍；刷新自动进入对话态
    const now = Date.now();
    const conv = {
      id: CONV_ID, title: 'T52对照会话', renamed: false, pinned: false, updatedAt: now,
      messages: [
        { role: 'user', content: '帮我做一份对照检查', at: now - 60000 },
        {
          role: 'assistant', at: now - 50000,
          content: '# 对照正文\n\n含**加粗**、列表与代码块：\n\n- 第一项\n- 第二项\n\n```js\nconsole.log("parity");\n```\n\n| 列A | 列B |\n|---|---|\n| 1 | 2 |',
          images: [IMG],
          docs: [{ url: '/api/media/parity-doc.docx', name: '对照文档.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ext: 'docx' }],
          tools: [{ name: 'read_file', summary: '读了 3 个文件', done: true }],
          sources: [{ source: 'kb', ref: 'kb:对照条目', score: 0.9, title: '对照知识条目' }],
          codingPlan: [
            { text: '第一步·勘察', status: 'done' },
            { text: '第二步·拆分', status: 'done' },
          ],
          codingPlanStartedAt: Math.floor((now - 50000) / 1000),
          codingPlanEndedAt: Math.floor((now - 40000) / 1000),
          feedback: { rating: 'up', at: now - 30000 },
        },
      ],
    };
    const put = await fetch(`${BASE}/api/chat/conversations/${CONV_ID}`, { method: 'PUT', headers: H, body: JSON.stringify(conv) });
    if (!put.ok) { console.log('环境问题：注入会话失败', put.status, await put.text()); process.exit(2); }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.thread-inner', { timeout: 60000 });
    await page.waitForTimeout(1500);
    ok(await page.locator('.composer-dock .composer').count() === 1, '对话态 dock 输入区在');
    ok((await page.locator('.msg').count()) >= 2, '消息流渲染≥2 条');
    // 头像也是图片，只认消息里的图片卡，还要真解码出来
    const inlineImg = page.locator('.msg.assistant .img-card img');
    ok(await inlineImg.count() === 1 && await inlineImg.evaluate(fixtureImageDecoded), '内联图片渲染');
    ok(await page.locator('pre code').count() >= 1, '代码块渲染');
    const threadOutline = await domOutline(page);
    ok(threadOutline['.thread'] !== null && threadOutline['.stage'] === null, '对话工件未串台（.thread 在/.stage 无）');
    writeFileSync(path.join(OUT, 'outline-thread.json'), JSON.stringify(threadOutline, null, 1));
    await shot(page, 'thread');

    // 已完成接续：本地还是空占位，服务端已有真实正文与 PPT；无需刷新或重生成即可补回。
    const recoveryId = 'parity-completed-recovery';
    let regenerationPosts = 0;
    page.on('request', (r) => {
      if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/chat') regenerationPosts++;
    });
    const recoveryBlank = {
      id: recoveryId, title: '已完成接续', updatedAt: Date.now(),
      messages: [
        { role: 'user', content: '新人培训 PPT，20 页', at: now - 30000 },
        { role: 'assistant', content: '初稿已生成', at: now - 29000 },
        { role: 'user', content: '（系统接续）继续收尾', at: now - 28000 },
        { role: 'assistant', content: '', at: now - 27000, jobId: 'parity-resume-job' },
      ],
    };
    const blankPut = await fetch(`${BASE}/api/chat/conversations/${recoveryId}`, { method: 'PUT', headers: H, body: JSON.stringify(recoveryBlank) });
    ok(blankPut.ok, '完成恢复夹具：本地空占位已落到隔离会话');
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.msg.assistant .empty-note', { timeout: 30000 });
    const putLatest = async (c) => {
      const current = await (await fetch(`${BASE}/api/chat/conversations/${c.id}`, { headers: H })).json();
      const revision = Number(current.revision ?? current.conversation?.revision ?? 0);
      const response = await fetch(`${BASE}/api/chat/conversations/${c.id}`, {
        method: 'PUT', headers: { ...H, 'If-Match': `"${revision}"` }, body: JSON.stringify({ ...c, revision }),
      });
      if (!response.ok) throw new Error(`更新会话 ${c.id} 失败：HTTP ${response.status} ${await response.text()}`);
      return response;
    };
    const completed = {
      ...recoveryBlank, updatedAt: Date.now(),
      messages: recoveryBlank.messages.map((m, i) => i === recoveryBlank.messages.length - 1 ? {
        ...m,
        content: '<think>内部核对过程</think>已完成：20 页 PPT 已逐页核对，下载卡片在上方。',
        docs: [{ url: '/api/media/parity-existing.pptx', name: '新人入职培训（20页）', ext: 'pptx' }],
      } : m),
    };
    await putLatest(completed);
    ok(true, '完成恢复夹具：服务端权威结果已更新');
    await page.waitForFunction(() => {
      const bubbles = document.querySelectorAll('.msg.assistant');
      return bubbles[bubbles.length - 1]?.querySelector('.md')?.textContent?.includes('已完成：20 页 PPT 已逐页核对');
    }, undefined, { timeout: 15000 });
    ok(await page.locator('.msg.assistant').last().locator('.empty-note').count() === 0, '完成结果补回后不再显示空气泡');
    ok(await page.locator('.msg.assistant').last().locator('.doc-card').count() === 1, '原 PPT 下载卡也一并恢复');
    const restoredText = await page.locator('.msg.assistant').last().locator('.md').innerText();
    ok(!restoredText.includes('内部核对过程'), '真实正文正常显示，思考过程仍按原规则隐藏');
    ok(regenerationPosts === 0, '恢复已有结果没有重新发送生成命令');
    conv.updatedAt = Date.now();
    await putLatest(conv);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.thread-inner', { timeout: 30000 });

    // ③ 消息右键菜单（点遮罩关闭——它不进 Esc 链）
    await page.locator('.msg').first().click({ button: 'right' });
    await page.waitForTimeout(500);
    const menuOpen = await page.locator('.msg-menu').count() === 1;
    ok(menuOpen, '消息右键菜单弹出');
    await shot(page, 'msg-menu');
    await page.locator('.msg-menu-mask').click({ position: { x: 8, y: 8 } });
    await page.waitForTimeout(300);

    // ④ 图片 lightbox（点背景关闭）
    await page.locator('.msg.assistant .img-card').first().click();
    await page.waitForTimeout(700);
    ok(await page.locator('.lightbox').count() === 1, 'lightbox 打开');
    await shot(page, 'lightbox');
    await page.locator('.lightbox').click({ position: { x: 8, y: 8 } });
    await page.waitForTimeout(400);

    // ⑤ 命令面板（Esc 链成员，Esc 可关）
    await page.keyboard.press('ControlOrMeta+k');
    await page.waitForTimeout(700);
    ok(await page.locator('.settings-dialog').count() === 1, '命令面板打开');
    await shot(page, 'palette');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);

    // ⑥ 对话工作台：宽屏默认停靠在右侧。收起后顶栏出现「工作台」按钮，点它再展开，里面是这条对话的任务
    const bench = page.locator('#session-details');
    if (await bench.count()) await bench.locator('.wb-close').click();
    await page.waitForTimeout(300);
    ok(await bench.count() === 0 && await page.locator('.show-workbench').isVisible(), '工作台收起后，顶栏的「工作台」按钮在');
    await page.locator('.show-workbench').click();
    await page.waitForTimeout(600);
    ok(await bench.isVisible() && (await bench.innerText()).includes('第一步·勘察'), '点「工作台」按钮展开面板，列出这条对话的任务步骤');
    await shot(page, 'workbench');

    // ⑦ 能力坞（管理员可见操作电脑/浏览器两钮），如今放在工作台底部，要趁工作台开着看
    const dockCount = await page.locator('.side-dock').count();
    console.log('  [info] side-dock count =', dockCount, '（0=当前账号无 operate_computer/browser 权限，属正常）');
    if (dockCount) await shot(page, 'side-dock');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);

    // ⑧ 输入区交互：键入文字（发送按钮点亮），不真发（无真模型）
    await page.locator('.composer-dock .composer-input').fill('对照输入');
    await page.waitForTimeout(300);
    ok(await page.locator('.composer-dock .send').first().getAttribute('class').then((c) => (c || '').includes('active')), '输入后发送钮点亮');
    await shot(page, 'composer-typed');

    // ⑨ T171 三项状态探针（工具气泡浮层 / 计划步骤失败态 / diff 新增行底色）——默认真跑，不带开关。
    //    2026-09-10 解封补记（真凶查实，写在这里免得后人再猜一遍）：这三条此前被 OWL_PARITY_PROBES 包着
    //    默认不跑，症状是「同一实例里再装载一次会话之后 thread 只剩一条带图助手消息」。真凶不是「装载第二次」，
    //    而是复用同一个会话 id：第一次装载时前端把消息里的 data: 内联图转存上盘，并在服务端「本会话已生成图」
    //    的账上记了一笔；测试随后又拿带 data: 图的同一 id 覆盖回去，于是下一次装载时前端那趟生成图对账
    //    （onMounted 里 loadConversations 之后那一次）发现服务端记着一张本地没有的图——而 T55 起消息体是按
    //    会话懒加载的，此刻列表里全是「只有元数据、没有 messages」的壳，对账便按「这条会话一条消息都没有」的
    //    假象补出一条只含那张图的助手消息；messages 从此成了数组，懒加载再看它就当「已加载」，真正的正文 /
    //    工具行 / 计划卡再也取不回来。服务端数据自始至终是全的（当初逐字读回没读错，只是坏的那份在内存里）。
    //    本文件的修法：状态探针另起一个会话 id，不去蹭那条已被记过生成图的会话；再用产品自己的「待打开对话」
    //    键点名打开它，不赌 updatedAt 谁新谁旧。三条探针的判据一个字没放宽，只是给了它们一个干净的舞台。
    //    前端「消息还没懒加载完就对账、还把补出来的假消息当成已加载」是真缺陷（会话在界面上少内容、
    //    服务端却是全的），属 T118 会话懒加载那一面，本文件只管把探针跑起来，不越界改前端。
    //    刻意放在 ②⑧ 之后另起一份会话内容——前面那份的 outline/截图工件保持原样，才好跟拆分前的基线逐字段比。
    //    两份真文件（含「覆盖前备份」目录名，后端 file-diff 的硬要求）跑完就地清掉，不留痕。
    mkdirSync(DIFF_BAK_DIR, { recursive: true });
    writeFileSync(DIFF_BACKUP, 'line1\nline2\nline3\n', 'utf8');
    writeFileSync(DIFF_TARGET, 'line1\nline2-CHANGED\nline3\nline4-NEW\n', 'utf8');
    const stateConv = JSON.parse(JSON.stringify(conv));
    stateConv.id = STATE_CONV_ID;
    stateConv.title = 'T171状态探针会话';
    stateConv.messages[1].codingPlan = [
      { text: '第一步·勘察', status: 'done' },
      { text: '第二步·拆分', status: 'done' },
      { text: '第三步·失败样例（T171 状态探针）', status: 'failed' },
      { text: '第四步·未开始', status: '' },
    ];
    stateConv.messages[1].filesChanged = [{ path: DIFF_TARGET, op: 'edit', backup: DIFF_BACKUP }];
    stateConv.updatedAt = Date.now();
    const put2 = await fetch(`${BASE}/api/chat/conversations/${STATE_CONV_ID}`, { method: 'PUT', headers: H, body: JSON.stringify(stateConv) });
    if (!put2.ok) { console.log('环境问题：注入状态探针会话失败', put2.status, await put2.text()); process.exit(2); }
    // 点名打开这条会话：借产品自己的「待打开对话」键（跨账号续接用的同一把钥匙，onMounted 消费一次即清）。
    // 比赌「列表第一条正好是我刚写的那条」稳——上一条会话在这一趟装载里还会被前端自己再写一次。
    await page.evaluate((id) => sessionStorage.setItem('owlagent.pendingOpenConv', id), STATE_CONV_ID);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.thread-inner', { timeout: 60000 });
    await page.waitForTimeout(1500);
    ok(await page.locator('.msg').count() >= 2, 'T171 探针前置：状态探针会话装载完整（消息流≥2 条，没被生成图对账顶掉）');

    // 探针①：工具行悬停 → 浮层必须 position:fixed / z-index:9999（作用域回到 ChatThread 才有）
    //   运行过程平时收起，先点开
    await page.locator('.msg.assistant .tool-collapsed').first().click();
    await page.waitForSelector('.tool-line', { timeout: 10000 });
    await page.locator('.tool-line').first().hover();
    await page.waitForTimeout(400);
    const tipPos = await page.evaluate(() => {
      const el = document.querySelector('.tool-tip-pop');
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { position: cs.position, zIndex: cs.zIndex, pointerEvents: cs.pointerEvents };
    });
    ok(!!tipPos && tipPos.position === 'fixed' && tipPos.zIndex === '9999',
      'T171 探针①：工具气泡浮层 position:fixed / z-index:9999（贴 body 也不跑位）');
    await shot(page, 'tool-tip-pop');
    await page.mouse.move(5, 5);
    await page.waitForTimeout(200);

    // 探针②：失败步骤取色 ≠ 无修饰步骤（不写死色值——--danger 深浅主题会变，钉「不同」既能验又保两套皮）
    if (!(await page.locator('.plan-step.failed').count())) await page.locator('.msg.assistant .workbench-head').first().click();
    const planColors = await page.evaluate(() => {
      const plain = document.querySelector('.plan-step:not(.failed):not(.done):not(.doing):not(.unchecked)');
      const failed = document.querySelector('.plan-step.failed');
      return failed ? { failed: getComputedStyle(failed).color, plain: plain ? getComputedStyle(plain).color : '' } : null;
    });
    ok(!!planColors && !!planColors.plain && planColors.failed !== planColors.plain,
      `T171 探针②：.plan-step.failed 与无修饰步骤取色不同（失败步骤真飘红；实得 ${planColors ? planColors.failed + ' vs ' + planColors.plain : '没找到失败步骤'}）`);
    await shot(page, 'plan-step-failed');

    // 探针③：改动对比弹窗里新增行底色非透明
    await page.waitForSelector('.plan-diff', { timeout: 10000 });
    await page.locator('.plan-diff').first().click();
    await page.waitForSelector('.diff-modal', { timeout: 10000 });
    await page.waitForTimeout(600);
    const addBg = await page.evaluate(() => {
      const el = document.querySelector('.diff-line.diff-add') || document.querySelector('.diff-add');
      return el ? getComputedStyle(el).backgroundColor : null;
    });
    ok(!!addBg && addBg !== 'transparent' && addBg !== 'rgba(0, 0, 0, 0)',
      `T171 探针③：diff 新增行底色非透明（实得 ${addBg || '没找到新增行'}）`);
    await shot(page, 'diff-modal');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);

    rmSync(DIFF_DIR, { recursive: true, force: true }); // 探针③的临时文件不留痕（process.exit 不走 finally，这里先清一遍）

    console.log(`\n结果：${pass} 过 / ${fail} 败；工件目录 ${OUT}`);
    if (fail) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
    process.exit(0);
  } finally {
    await browser.close();
    rmSync(DIFF_DIR, { recursive: true, force: true }); // 探针③的临时文件不留痕
  }
}

main().catch((e) => { console.error('环境失败：', e); process.exit(2); });

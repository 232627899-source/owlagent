// PPT「右击下载卡·在线编辑」真服务端到端自检（rule 7e「build→dist→隔离启动→真打接口·引擎真 spawn 真产物」）。
//
// 为什么单独有这一支：regression 里的 PPT 编辑门禁是**在引擎进程内**直调 cmd_ppt_source/cmd_ppt_edit——绕过了
//   HTTP 路由层与真 spawn。鉴权守卫、请求体解析、/ppt/edit→引擎子进程真出 .pptx→存媒体库→同源下载、
//   /ppt/source 真反解回大纲……这些只有真把 dist 起起来、真打接口、真下载那份 .pptx 才算数（tsx 绿≠真能用）。
//
// 本脚本：建临时数据根 + 静态令牌 → spawn 真正的 dist/index.js → 轮询起活 → 真打两个接口并真下载产物断言 → 收摊清场。
//   ① 无令牌 /ppt/edit、/ppt/source、/ppt/render → 401（证路由真注册进 dist 且有守卫·破"旧 dist 没路由→404"陷阱）
//   ② 带令牌 /ppt/edit（一段大纲·不配图）→ 200 且真产 .pptx：真下载该同源 URL、断言是真 zip(PK)+含 presentation 部件
//   ③ 大纲为空 /ppt/edit → 400（绝不产空壳·R8 诚实）
//   ④ 带令牌 /ppt/source（把刚产出的 .pptx 当 dataURL 传回）→ 200 且反解出的大纲含页标题、derived=true（真反解往返）
//   ⑤ 既无 url 又无 pptxDataUrl /ppt/source → 400
//   ⑥ 带令牌 /ppt/render（同一大纲·不配图）→ 200 且回「版面清单」：w/h 为标准 EMU、页数≥2、含真实文字（所见即所得预览地基）；空大纲→400
//
// 跑法：先 `npm run build`，再 `node test/e2e-ppt-edit.mjs`。退出码：全过 0；有失败 1；起服务/环境异常 2。绝不污染用户真实数据根。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_ENTRY = path.join(BACKEND_ROOT, 'dist', 'index.js');

let pass = 0,
  fail = 0;
const fails = [];
function ok(cond, label) {
  if (cond) {
    pass++;
    console.log('  PASS', label);
  } else {
    fail++;
    fails.push(label);
    console.log('  FAIL', label);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function waitReady(base, ms = 30000) {
  const t0 = Date.now();
  for (;;) {
    try {
      const r = await fetch(base + '/api/models/providers');
      if (r.status === 401 || r.status === 200) return true;
    } catch {
      /* 还没起 */
    }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-pptedit-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-pptedit-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  mkdirSync(appData, { recursive: true });
  mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');

  const child = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT),
      OWLAGENT_HOST: '127.0.0.1',
      OWLAGENT_PUBLIC_MODE: '', // 本地模式：静态令牌生效、媒体下载不设属主闸
    },
    stdio: 'ignore',
  });
  let childExited = false;
  child.on('exit', () => {
    childExited = true;
  });
  const teardown = () => {
    try {
      if (!childExited) child.kill();
    } catch {
      /* ignore */
    }
    try {
      rmSync(dataRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };

  try {
    const ready = await waitReady(BASE);
    if (!ready) {
      console.error('SERVER_NOT_READY');
      teardown();
      process.exit(2);
    }

    const api = async (m, p, b) => {
      const r = await fetch(BASE + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined });
      let j = null;
      try {
        j = await r.json();
      } catch {
        /* 非 JSON */
      }
      return { status: r.status, j };
    };

    console.log('\n【PPT 在线编辑·真 HTTP 端到端】/ppt/edit 真 spawn 引擎出 .pptx + /ppt/source 真反解回大纲');

    // 大纲：两页、Chinese 标题 + 版式提示 + 要点 + 小结（走 pages_to_markdown 的全套语法）
    const MD = [
      '## 市场概览',
      '版式：要点',
      '- 全年增长稳中向好',
      '- 三大区域齐头并进',
      '小结：基本盘扎实、结构持续优化',
      '',
      '## 下一步计划',
      '- 加大华南投入',
      '- 拓展线上渠道',
    ].join('\n');
    const TITLE = '季度经营汇报';

    // ① 无令牌 → 401（路由已注册且守卫·非 404）
    {
      const r1 = await fetch(BASE + '/api/chat/ppt/edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: TITLE, markdown: MD }),
      });
      ok(r1.status === 401, `无令牌 POST /api/chat/ppt/edit → 401（路由已注册且守卫·非 404·实际 ${r1.status}）`);
      const r2 = await fetch(BASE + '/api/chat/ppt/source', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pptxDataUrl: 'data:x;base64,AAAA' }),
      });
      ok(r2.status === 401, `无令牌 POST /api/chat/ppt/source → 401（路由已注册且守卫·非 404·实际 ${r2.status}）`);
      const r3 = await fetch(BASE + '/api/chat/ppt/render', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: TITLE, markdown: MD }),
      });
      ok(r3.status === 401, `无令牌 POST /api/chat/ppt/render → 401（路由已注册且守卫·非 404·实际 ${r3.status}）`);
    }

    // ② 带令牌 /ppt/edit（不配图·免依赖生图模型）→ 200 真产 .pptx
    let producedUrl = '';
    {
      const r = await api('POST', '/api/chat/ppt/edit', { title: TITLE, markdown: MD, withImages: false, useLogo: false });
      ok(r.status === 200 && r.j?.ok === true, `带令牌 /ppt/edit → 200 ok=true（实际 ${r.status}）`);
      ok(typeof r.j?.url === 'string' && r.j.url.startsWith('/api/media/'), `回同源下载 URL（/api/media/…·实际 ${r.j?.url}）`);
      ok(r.j?.ext === 'pptx' && r.j?.name?.endsWith('.pptx'), `回文件名 .pptx（实际 ${r.j?.name}）`);
      producedUrl = r.j?.url || '';
    }

    // ②b 真下载那份 .pptx：断言是真 zip(PK) 且含 PPT 主部件（证引擎真 spawn 真产物、下载链真能用）
    let producedB64 = '';
    if (producedUrl) {
      const dl = await fetch(BASE + producedUrl, { headers: { Authorization: `Bearer ${TOKEN}` } });
      const buf = Buffer.from(await dl.arrayBuffer());
      ok(dl.status === 200 && buf.length > 2000, `真下载产出 .pptx → 200 且非空（${buf.length} 字节）`);
      const isZip = buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04; // 'PK\x03\x04'
      ok(isZip, `产物是真 OOXML zip（PK 头·非空壳/非错误文本）`);
      const asLatin = buf.toString('latin1');
      ok(asLatin.includes('ppt/presentation.xml'), `zip 内含 ppt/presentation.xml 主部件（真 .pptx 结构）`);
      producedB64 = buf.toString('base64');
    }

    // ③ 大纲为空 → 400（绝不产空壳）
    {
      const r = await api('POST', '/api/chat/ppt/edit', { title: TITLE });
      ok(r.status === 400, `/ppt/edit 无 markdown 无 pages → 400（不产空壳·实际 ${r.status}）`);
    }

    // ④ /ppt/source 把刚产出的 .pptx 当 dataURL 传回 → 200 真反解出大纲（往返）
    if (producedB64) {
      const dataUrl =
        'data:application/vnd.openxmlformats-officedocument.presentationml.presentation;base64,' + producedB64;
      const r = await api('POST', '/api/chat/ppt/source', { pptxDataUrl: dataUrl, name: TITLE });
      ok(r.status === 200 && r.j?.ok === true, `/ppt/source 反解 → 200 ok=true（实际 ${r.status}）`);
      ok(typeof r.j?.markdown === 'string' && r.j.markdown.length > 0, `反解出非空大纲 Markdown（${r.j?.markdown?.length} 字）`);
      ok(r.j?.markdown?.includes('市场概览') && r.j?.markdown?.includes('下一步计划'), `反解出的大纲含两页标题（真读回内容·非编造）`);
      ok(r.j?.derived === true, `derived=true（如实标注是从成品反推·不冒充初稿）`);
      // 在线可视化编辑地基（真 dist·真 spawn）：/ppt/source 必带「可挑选版式目录」+ 每页「实际会用的版式」标注
      const cat = r.j?.catalog;
      ok(Array.isArray(cat) && cat.length >= 20, `返回可挑选版式目录 catalog（${cat?.length} 项·非空）`);
      ok(
        Array.isArray(cat) && cat.every((e) => e && typeof e.id === 'string' && e.name && e.group && e.thumb),
        `catalog 每项都含 id/name/group/thumb（前端分组下拉能直接渲染）`,
      );
      ok(Array.isArray(cat) && cat.some((e) => e.id === '' && e.thumb === 'auto'), `catalog 含「自动」项（id 空·thumb=auto）`);
      // 在线编辑「给要点配图标」选择器地基：/ppt/source 必带「图标目录」，每项＝名字＋中文标签＋分组＋内联 SVG（真 spawn 直出）
      const icons = r.j?.icons;
      ok(Array.isArray(icons) && icons.length >= 40, `返回图标目录 icons（${icons?.length} 枚·几十枚语义图标）`);
      ok(
        Array.isArray(icons) && icons.every((e) => e && e.name && e.label && e.group && typeof e.svg === 'string' && e.svg.startsWith('<svg')),
        `icons 每项都含 name/label/group/svg（内联 SVG·前端选择器能直接铺开渲染）`,
      );
      const catIds = new Set((cat || []).map((e) => e.id));
      const pages = r.j?.pages;
      ok(Array.isArray(pages) && pages.length >= 2, `逐页结构 pages 反解出来（${pages?.length} 页）`);
      ok(
        Array.isArray(pages) &&
          pages.every((p) => p && typeof p.layout === 'string' && p.layout_name && typeof p.locked === 'boolean'),
        `每页都带引擎标注 layout/layout_name/locked（可视化面板逐页展示）`,
      );
      ok(
        Array.isArray(pages) && pages.every((p) => catIds.has(p.layout)),
        `每页 layout 都是目录里的合法版式 id（前端能高亮/映射·绝不出现渲不出的版式）`,
      );

      // ④c 在线可视化编辑的**真实数据通路**：模拟用户在面板里挑了个版式、又加了一条要点，只回传 pages（markdown 留空）
      //     → 引擎据 pages→大纲→同一套渲染，真 spawn 出新 .pptx。这是「可视化逐页」按钮点下去后端真正走的那条路。
      const editIdx = Array.isArray(pages) ? pages.findIndex((p) => p && !p.locked) : -1;
      if (editIdx >= 0) {
        const pick = (cat || []).find((e) => e.id === 'cards_right') || (cat || []).find((e) => e.id && e.group !== '自动');
        const editedPages = JSON.parse(JSON.stringify(pages));
        if (pick) editedPages[editIdx].layout_hint = pick.id; // 用户挑了目录里的合法版式
        editedPages[editIdx].bullets = [{ text: '可视化编辑新增的一条要点', level: 0 }, ...(editedPages[editIdx].bullets || [])];
        const re = await api('POST', '/api/chat/ppt/edit', {
          title: TITLE,
          pages: editedPages,
          markdown: '', // 关键：markdown 空 → 后端采用 pages（可视化逐页模式）
          withImages: false,
          useLogo: false,
        });
        ok(re.status === 200 && re.j?.ok === true, `可视化逐页回传（仅 pages·markdown 空）/ppt/edit → 200 ok=true（实际 ${re.status}）`);
        ok(typeof re.j?.url === 'string' && re.j.url.startsWith('/api/media/'), `逐页重渲回同源下载 URL（实际 ${re.j?.url}）`);
        if (re.j?.url) {
          const dl2 = await fetch(BASE + re.j.url, { headers: { Authorization: `Bearer ${TOKEN}` } });
          const buf2 = Buffer.from(await dl2.arrayBuffer());
          const isZip2 = buf2[0] === 0x50 && buf2[1] === 0x4b && buf2[2] === 0x03 && buf2[3] === 0x04; // 'PK\x03\x04'
          ok(
            dl2.status === 200 && isZip2 && buf2.toString('latin1').includes('ppt/presentation.xml'),
            `逐页重渲真下载得 .pptx（PK 头 + ppt/presentation.xml 主部件·${buf2.length} 字节）`,
          );
        }
      }
    }

    // ④b 「真·源大纲」旁车往返（根治用户「很多排版没按原本的排版来」）：步②的 /ppt/edit 产出时，后端已把这次重渲的
    //     **真源大纲**随成品存成 <uuid>.pptx.source 旁车。现在**按同源 URL**再打开在线编辑 → 后端读旁车、交引擎直接用真源
    //     （derived=false），而非从 .pptx 反读（那才 derived=true·有损·重渲会漂移）。与步④（传 dataURL·无旁车→反读 derived=true）
    //     对照：只要走成品同源 URL，取回的就是**逐字未改的真源**，重渲即与原件分毫不差（也顺带修好 B「版式只影响选中页」的观感——
    //     没动的页拿真源重渲＝原样）。这是本次修复的**决定性证据**，只有真起 dist + 真 spawn + 真写/读旁车才算数。
    if (producedUrl) {
      const r = await api('POST', '/api/chat/ppt/source', { url: producedUrl, name: TITLE });
      ok(r.status === 200 && r.j?.ok === true, `/ppt/source 按同源URL读旁车 → 200 ok=true（实际 ${r.status}）`);
      ok(r.j?.derived === false, `derived=false（读的是真·源大纲旁车·不是反读·根治重渲漂移）`);
      ok(
        typeof r.j?.markdown === 'string' && r.j.markdown.trim() === MD.trim(),
        `取回的大纲＝首次生成的真源**逐字未改**（确定性重渲的唯一真源·非反读还原）`,
      );
      ok(
        r.j?.markdown?.includes('版式：要点') && r.j?.markdown?.includes('小结：'),
        `真源保留原始「版式：/小结：」语法（反读会把它们抹成注解、真源不会——这正是"排版按原本来"的根源）`,
      );
      ok(r.j?.withImages === false && r.j?.useLogo === false, `随真源回传首次生成的整份选项（配图/LOGO 与原件同口径·面板初始态不走样）`);
      const pages = r.j?.pages;
      ok(Array.isArray(pages) && pages.length >= 2, `真源旁车同样解析出逐页结构（${pages?.length} 页·可视化逐页面板照常可用）`);
    }

    // ⑤ 既无 url 又无 pptxDataUrl → 400
    {
      const r = await api('POST', '/api/chat/ppt/source', { name: '空' });
      ok(r.status === 400, `/ppt/source 既无 url 又无 pptxDataUrl → 400（实际 ${r.status}）`);
    }

    // ⑥ /ppt/render 所见即所得预览：同一大纲·不配图 → 200 回「版面清单」（真 spawn 引擎反读成品 .pptx）
    {
      const r = await api('POST', '/api/chat/ppt/render', { title: TITLE, markdown: MD, withImages: false, useLogo: false });
      ok(r.status === 200 && r.j?.ok === true, `带令牌 /ppt/render → 200 ok=true（实际 ${r.status}）`);
      const lay = r.j?.layout;
      ok(lay && lay.w === 12192000 && lay.h === 6858000, `版面清单页宽高为标准 16:9 EMU（实际 ${lay?.w}×${lay?.h}）`);
      ok(Array.isArray(lay?.pages) && lay.pages.length >= 2, `版面清单页数≥2（${lay?.pages?.length} 页·与大纲对齐）`);
      // 每页都带背景 + 元素列表；坐标为 EMU 整数、落在页内（前端换算成百分比绝对定位的地基）
      const W = lay?.w || 0, H = lay?.h || 0;
      let geomOk = Array.isArray(lay?.pages) && lay.pages.length > 0;
      let allText = '';
      for (const pg of lay?.pages || []) {
        if (!pg || !pg.bg || !Array.isArray(pg.shapes)) { geomOk = false; break; }
        for (const it of pg.shapes) {
          if (!Number.isInteger(it.x) || !Number.isInteger(it.y) || !Number.isInteger(it.w) || !Number.isInteger(it.h)) { geomOk = false; }
          if (it.x > W || it.y > H || it.w < 0 || it.h < 0) { geomOk = false; }
          for (const para of it.paras || []) for (const run of para.runs || []) allText += run.t || '';
        }
      }
      ok(geomOk, `每页含背景+元素、坐标为落在页内的 EMU 整数（所见即所得几何地基）`);
      ok(allText.includes('市场概览') && allText.includes('下一步计划'), `预览清单含大纲真实文字（改文字→预览就变·非编造·真读回）`);
      // 逐页角色 roles：与版面清单逐页对齐（封面在首·结尾在尾·内容页带 0 基源节序号），供三栏编辑把缩略图对应到可编辑源页
      const roles = r.j?.roles;
      ok(Array.isArray(roles) && roles.length === lay.pages.length, `roles 与版面清单逐页一一对齐（${roles?.length}/${lay?.pages?.length}）`);
      ok(roles?.[0]?.role === 'cover' && roles?.[roles.length - 1]?.role === 'closing', `roles 首为封面、尾为结尾页（缩略图↔编辑映射地基）`);
      const contentRoles = (roles || []).filter((x) => x?.role === 'content');
      const secOk = contentRoles.length > 0 && contentRoles.every((x) => Number.isInteger(x.section) && x.section >= 0);
      ok(secOk, `内容页 roles 带 0 基源节序号整数（点缩略图能编到对应源页·防拆页错位）`);
    }

    // ⑥b /ppt/render 空大纲 → 400（绝不产空清单·R8 诚实）
    {
      const r = await api('POST', '/api/chat/ppt/render', { title: TITLE });
      ok(r.status === 400, `/ppt/render 无 markdown 无 pages → 400（不产空清单·实际 ${r.status}）`);
    }

    // ⑦ 「在线编辑＝在成品上改」两模式（用户明令：编辑态要和原来的 PPT 一模一样、含背景图）——都以步②真产出的
    //    成品同源 URL 当 base，真 spawn 引擎、真读回版面清单，且**两条路各自可鉴别**（证 baseUrl+pristine 真被转发进引擎）：
    if (producedUrl) {
      const flatText = (lay) => {
        let s = '';
        for (const pg of lay?.pages || []) for (const it of pg.shapes || []) for (const p of it.paras || []) for (const run of p.runs || []) s += run.t || '';
        return s;
      };
      // ⑦a 首屏直读（pristine=true）：读的是**成品文件本身**，故意传一段毫不相干的大纲——结果必须仍是成品原文，
      //     绝不含那段假大纲（证「直读成品·不重渲·不漂移」，这正是用户要的「和原来一模一样」）。
      {
        const r = await api('POST', '/api/chat/ppt/render', {
          title: '完全不同的假标题',
          markdown: '## 张三李四王五毫不相干\n- 一条与成品无关的假要点',
          baseUrl: producedUrl,
          pristine: true,
        });
        ok(r.status === 200 && r.j?.ok === true, `/ppt/render 直读成品(pristine)→ 200 ok=true（实际 ${r.status}）`);
        const t = flatText(r.j?.layout);
        ok(t.includes('市场概览') && t.includes('下一步计划'), `直读回的是**成品原文**（含「市场概览/下一步计划」·读的是文件本身）`);
        ok(!t.includes('张三李四王五毫不相干'), `直读**无视**传进来的假大纲（证不重渲·不漂移·和原来一模一样）`);
        const roles = r.j?.roles;
        ok(Array.isArray(roles) && roles.length === (r.j?.layout?.pages?.length || -1), `直读的 roles 与版面逐页对齐（${roles?.length}/${r.j?.layout?.pages?.length}）`);
      }
      // ⑦b 编辑后重渲（pristine=false·带 base）：按**编辑后的大纲**重渲、同时复用成品那份的整套背景——
      //     故意加一页，结果必须含新页文字（证走的是重渲路径、base 只用来复用背景、不是直读）。
      {
        const r = await api('POST', '/api/chat/ppt/render', {
          title: TITLE,
          markdown: MD + '\n\n## 编辑新增的一页\n- 这一页是编辑时加的',
          baseUrl: producedUrl,
          pristine: false,
        });
        ok(r.status === 200 && r.j?.ok === true, `/ppt/render 复用背景重渲(非 pristine·带 base)→ 200 ok=true（实际 ${r.status}）`);
        const t = flatText(r.j?.layout);
        ok(t.includes('编辑新增的一页'), `重渲回的是**编辑后大纲**（含新增页·证按大纲重排、base 只复用背景不直读）`);
      }
    }

    // ⑧ 导出也「在成品上改」：/ppt/edit 带 base（成品同源 URL）→ 真产 .pptx（证 baseUrl 真转发进导出、复用背景不炸、向后兼容）。
    //    背景是否**逐字节复用**由引擎单测（离线注入可辨识红/绿背景夹具）钉死；这里证 HTTP 这条路把 base 正确带到引擎、且导出照常成功。
    if (producedUrl) {
      const r = await api('POST', '/api/chat/ppt/edit', {
        title: TITLE, markdown: MD, withImages: false, useLogo: false, baseUrl: producedUrl,
      });
      ok(r.status === 200 && r.j?.ok === true, `/ppt/edit 带 base(成品同源URL)→ 200 ok=true（导出＝在成品上改·实际 ${r.status}）`);
      ok(typeof r.j?.url === 'string' && r.j.url.startsWith('/api/media/'), `带 base 导出仍回同源下载 URL（实际 ${r.j?.url}）`);
      if (r.j?.url) {
        const dl = await fetch(BASE + r.j.url, { headers: { Authorization: `Bearer ${TOKEN}` } });
        const b = Buffer.from(await dl.arrayBuffer());
        const isZip = b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04; // 'PK\x03\x04'
        ok(
          dl.status === 200 && isZip && b.toString('latin1').includes('ppt/presentation.xml'),
          `带 base 导出真下载得合法 .pptx（PK 头 + 主部件·${b.length} 字节·复用背景不炸）`,
        );
        // ⑧b 「另存为＝新出一份、原件分毫不动」（用户 #622/#623 老实话点名要单独钉死的那条）：
        //     导出必须回一个**与原件不同**的新同源 URL（不是就地覆盖原件）；再去取原件那条 URL，拿回的字节
        //     必须与导出前**逐字节一致**——证明「另存为」只是新出一份，原来那份 PPT 一个字节都没被动。
        //     若日后有人把导出改成「就地覆盖 base / 复用 base 的 URL」当省事优化，这两条立刻变红拦住。
        if (producedB64) {
          ok(
            r.j.url !== producedUrl,
            `另存为回的是**新的一份**下载 URL、不与原件同址（绝不就地覆盖原件·新址 ${r.j.url}）`,
          );
          const again = await fetch(BASE + producedUrl, { headers: { Authorization: `Bearer ${TOKEN}` } });
          const ab = Buffer.from(await again.arrayBuffer());
          ok(
            again.status === 200 && ab.toString('base64') === producedB64,
            `另存为后原件那条 URL 仍取回**逐字节一致**的原文件（原件分毫不动·${ab.length} 字节）`,
          );
        }
      }
    }

    // ⑨ 「背景重绘」路由（用户 2026-07-09 亲踩「重绘第 6 页把同标题第 7 页也一起改了」）：真 dist 里这条路由要**已注册+有守卫**，
    //    且请求体里的新字段 regenIndices（要重绘的内容页**节序号**·数组）能被正确解析、按顺序命中各守卫——不 404、不 500。
    //    真正的「按节序号只重画这一页、同标题另一页绝不串页」由引擎单测（离线注入可辨识红/绿背景夹具 + cmd_ppt_edit 端到端）钉死；
    //    重绘背景＝必真生图，故离线（无生图模型）只能证到「路由活着·regenIndices 被解析·守卫齐全」这一层，之后如实止步（诚实边界）。
    {
      // ⑨a 无令牌 → 401（证路由已注册进 dist 且有鉴权守卫·非「旧 dist 没这条路由→404」）
      const r0 = await fetch(BASE + '/api/chat/ppt/redraw-bg', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: TITLE, markdown: MD, baseUrl: producedUrl, regenIndices: [0] }),
      });
      ok(r0.status === 401, `无令牌 POST /api/chat/ppt/redraw-bg → 401（路由已注册且守卫·非 404·实际 ${r0.status}）`);

      // ⑨b 带令牌但没 base（重绘须基于已生成的成品·缺 base 无从复用整套背景）→ 400
      const r1 = await api('POST', '/api/chat/ppt/redraw-bg', { title: TITLE, markdown: MD, regenIndices: [0] });
      ok(r1.status === 400, `/ppt/redraw-bg 无 base → 400（重绘须基于已生成的成品·实际 ${r1.status}）`);

      // ⑨c 带令牌 + 真实成品 base + 新字段 regenIndices:[0] → 400「还没配生图模型」：
      //    证请求体（含 regenIndices 数组）被正确解析、走到 imageGen 守卫而非 404/500；离线无生图模型故到此为止（如实止步）。
      if (producedUrl) {
        const r2 = await api('POST', '/api/chat/ppt/redraw-bg', {
          title: TITLE, markdown: MD, baseUrl: producedUrl, regenIndices: [0],
        });
        ok(
          r2.status === 400 && /生图模型/.test(r2.j?.error || ''),
          `/ppt/redraw-bg 带 base+regenIndices 无生图模型 → 400 且提示配生图模型（证 regenIndices 已解析、守卫齐全·实际 ${r2.status}/${r2.j?.error || ''}）`,
        );
      }
    }

    // ⑩ 「按框写回·外部/老 PPT 就地改字」路由（用户 2026-07-10：所有编辑都直接在预览上改·且与原件分毫不差）：真 dist 里这条
    //    路由要**已注册+有守卫**；带 base + 一批 {page,sid,text} 编辑 → 真 spawn 引擎 ppt-write 就地写回、真产新 .pptx 落媒体库、
    //    可同源下载；再**直读回来断言那一个框的字真变了、别的框没动、页数不变**（HTTP→引擎→媒体→下载→复核全链真生效）。
    //    用步②那份成品当底：它上面那些非大纲文字框（目录项/页码/编号）正带着 shape:N 句柄——这正是外部/老 PPT 每个字都能点着改的同一条路。
    {
      // ⑩a 无令牌 → 401（证路由已注册进 dist 且有鉴权守卫·非「旧 dist 没这条路由→404」）
      const r0 = await fetch(BASE + '/api/chat/ppt/write', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUrl: producedUrl, edits: [{ page: 0, sid: 2, text: 'x' }] }),
      });
      ok(r0.status === 401, `无令牌 POST /api/chat/ppt/write → 401（路由已注册且守卫·非 404·实际 ${r0.status}）`);

      // ⑩b 带令牌但没 base（就地改字须基于已打开的原件·缺 base 无从写回）→ 400（绝不凭空造一份）
      const r1 = await api('POST', '/api/chat/ppt/write', { edits: [{ page: 0, sid: 2, text: 'x' }] });
      ok(r1.status === 400, `/ppt/write 无 base → 400（就地改字须基于原件·绝不凭空造·实际 ${r1.status}）`);

      // ⑩c 带令牌 + 真实成品 base + 真实 {page,sid} 编辑 → 200 真产新 .pptx，且那框的字真变、别的没动、页数不变
      if (producedUrl) {
        const flat = (lay) => {
          const arr = [];
          (lay?.pages || []).forEach((pg, pi) => {
            (pg?.shapes || []).forEach((it) => {
              let t = '';
              for (const p of it.paras || []) for (const run of p.runs || []) t += run.t || '';
              arr.push({ pi, src: it.src, t });
            });
          });
          return arr;
        };
        // 先直读成品版面，挑一个带 shape:N 句柄、有文字的框（如目录项/编号/页码）——外部/老 PPT 每字可点的同款句柄
        const pre = await api('POST', '/api/chat/ppt/render', { baseUrl: producedUrl, pristine: true });
        const items = flat(pre.j?.layout);
        const isHandle = (x) => typeof x.src === 'string' && /^shape:\d+$/.test(x.src) && x.t.trim().length > 0;
        const target = items.find(isHandle);
        const untouched = items.find((x) => isHandle(x) && x !== target); // 另一个框·验它没被动
        ok(!!target, `成品里能找到带 shape:N 句柄的可编辑文字框（外部/老 PPT 每字可点的同款句柄·样本「${target?.t?.slice(0, 10) || ''}」）`);
        if (target) {
          const sid = Number(target.src.slice('shape:'.length));
          const MARK = '就地改字自检MARK_' + Math.random().toString(16).slice(2, 8);
          const wr = await api('POST', '/api/chat/ppt/write', {
            baseUrl: producedUrl,
            name: TITLE,
            edits: [{ page: target.pi, sid, text: MARK }, { page: target.pi, sid: 2147483647, text: '不存在的框' }],
          });
          ok(wr.status === 200 && wr.j?.ok === false && wr.j?.partial === true, `/ppt/write 混合命中 → 200 partial=true，不能冒充全成功（实际 ${wr.status}/${wr.j?.ok}）`);
          ok(wr.j?.applied?.length === 1 && wr.j?.failed?.length === 1 && wr.j.failed[0].code === 'shape_not_found', '逐项 applied/failed 准确，未命中项保留失败明细');
          ok(typeof wr.j?.url === 'string' && wr.j.url.startsWith('/api/media/'), `就地改字回同源下载 URL（实际 ${wr.j?.url}）`);
          ok(!!wr.j?.url && wr.j.url !== producedUrl, `就地改字＝新出一份、不与原件同址（绝不就地覆盖原件·新址 ${wr.j?.url}）`);
          if (wr.j?.url) {
            const dl = await fetch(BASE + wr.j.url, { headers: { Authorization: `Bearer ${TOKEN}` } });
            const b = Buffer.from(await dl.arrayBuffer());
            const isZip = b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04; // 'PK\x03\x04'
            ok(
              dl.status === 200 && isZip && b.toString('latin1').includes('ppt/presentation.xml'),
              `就地改字真下载得合法 .pptx（PK 头 + 主部件·${b.length} 字节）`,
            );
            // 直读新件：那框的字真变成 MARK、别的框没动、页数不变（HTTP 全链真生效·这是本条修复的决定性证据）
            const post = await api('POST', '/api/chat/ppt/render', { baseUrl: wr.j.url, pristine: true });
            const items2 = flat(post.j?.layout);
            const changed = items2.find((x) => x.pi === target.pi && x.src === target.src);
            ok(changed?.t?.includes(MARK), `直读新件：被点名那框的字**真变了**（含 MARK·就地改字 HTTP 全链真生效）`);
            ok(
              (post.j?.layout?.pages?.length || 0) === (pre.j?.layout?.pages?.length || -1),
              `页数不变（${post.j?.layout?.pages?.length}/${pre.j?.layout?.pages?.length}·只换字不动版式）`,
            );
            if (untouched) {
              const still = items2.find((x) => x.pi === untouched.pi && x.src === untouched.src);
              ok(
                !!still && still.t === untouched.t,
                `另一个框**没被动**（「${untouched.t.slice(0, 10)}」原样·只改被点名的那一个·§5d）`,
              );
            }
          }
        }
        const bad = await api('POST', '/api/chat/ppt/write', {
          baseUrl: producedUrl,
          name: '绝不该产出的全失败文件',
          edits: [{ page: 0, sid: 2147483647, text: '未知 shape' }],
        });
        ok(bad.status === 422 && !bad.j?.url, `/ppt/write 全部未命中 → 422 且无下载 URL（实际 ${bad.status}/${bad.j?.url}）`);
        ok(bad.j?.applied?.length === 0 && bad.j?.failed?.[0]?.code === 'shape_not_found', '全失败回准确失败明细，不发成功文件');
      }
    }

    console.log(`\n==== PPT 在线编辑·真服务E2E：${pass} 通过 / ${fail} 失败 ====`);
    teardown();
    if (fail) {
      console.log('失败项：\n - ' + fails.join('\n - '));
      process.exit(1);
    }
    process.exit(0);
  } catch (e) {
    console.error('PPT_EDIT_E2E_ERROR', e);
    teardown();
    process.exit(2);
  }
}

main();

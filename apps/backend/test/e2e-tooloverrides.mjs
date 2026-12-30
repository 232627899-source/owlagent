// 工具·出厂参数覆盖（#438 Part C「管理员编辑工具」）·真服务端到端自检（rule 7e「build→dist→隔离启动→真打接口」）。
//
// 为什么单独有这一支：regression.test.ts 里这块用 runRouteChain(mock res) 走全中间件链——它已把 adminOnly 的
//   403/200 鉴权语义、净化、扁平↔引擎负载形状钉死。但**路由是否真注册进 dist、401 守卫、GET 回 {specs,overrides}
//   的 JSON 形状、PUT 净化落盘后 GET 真回显、恢复出厂真清空、不可编辑工具真 404**——这些只有真 spawn dist 才验得到
//   （血泪：加了路由只跑 npm test 没 build→旧 dist 没路由→真机 404「检测请求没成功」）。
//   静态令牌＝内置管理员，故这里走的是 200（写）那一路；403（普通用户）那一路已由 regression runRouteChain 全链钉死。
// 本脚本：建临时数据根 + 写静态令牌 → spawn 真正的 dist/index.js → 轮询起活 → 用 fetch 真打接口断言 → 收摊清场。
//
// 跑法：先 `npm run build`，再 `node test/e2e-tooloverrides.mjs`（已封装成 `npm run e2e:tools`，内部会先 build）。
// 退出码：全过 0；有失败 1；起服务/环境异常 2。绝不污染用户真实数据根（全程隔离在系统临时目录）。
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
      const r = await fetch(base + '/api/tools/catalog');
      if (r.status === 401 || r.status === 200) return true;
    } catch { /* 还没起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-tools-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-tools-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  const fs = await import('node:fs');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(agentData, { recursive: true });
  // 写静态令牌（本地模式鉴权链认它·＝内置管理员）——必须在 spawn 之前落到 <appData>/.token
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');

  const child = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT),
      OWLAGENT_HOST: '127.0.0.1',
      OWLAGENT_PUBLIC_MODE: '', // 本地模式：静态令牌生效
    },
    stdio: 'ignore',
  });
  let childExited = false;
  child.on('exit', () => { childExited = true; });

  const teardown = () => {
    try { if (!childExited) child.kill(); } catch { /* ignore */ }
    try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  try {
    const ready = await waitReady(BASE);
    if (!ready) { console.error('SERVER_NOT_READY'); teardown(); process.exit(2); }

    const api = async (m, p, b) => {
      const r = await fetch(BASE + p, { method: m, headers: H, body: b ? JSON.stringify(b) : undefined });
      let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
      return { status: r.status, j };
    };

    // ===== 第一组：路由真注册进 dist + 401 守卫（破"旧 dist 没路由→404"陷阱）=====
    console.log('\n【一】路由注册 + 401 守卫');
    {
      const noTok = await fetch(BASE + '/api/tools/overrides');
      ok(noTok.status === 401, `(1) 无令牌 GET /overrides → 401（路由已注册且守卫·非 404·实际 ${noTok.status}）`);
      const putNoTok = await fetch(BASE + '/api/tools/overrides/make_document', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      ok(putNoTok.status === 401, `(2) 无令牌 PUT /overrides/make_document → 401（实际 ${putNoTok.status}）`);
      const resNoTok = await fetch(BASE + '/api/tools/overrides/make_document/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      ok(resNoTok.status === 401, `(3) 无令牌 POST /overrides/make_document/restore → 401（实际 ${resNoTok.status}）`);
    }

    // ===== 第二组：管理员 GET → 200 + 说明书(specs) 与 覆盖(overrides) 形状 =====
    console.log('\n【二】管理员 GET /overrides → 200 + 说明书/覆盖形状');
    {
      const g = await api('GET', '/api/tools/overrides');
      ok(g.status === 200 && g.j && g.j.specs && g.j.overrides, `(4) 管理员 GET → 200 且回 {specs,overrides}`);
      const specs = g.j.specs || {};
      const ids = Object.keys(specs);
      ok(ids.length >= 26, `(5) 说明书覆盖不少于 26 个能力单元（目录随能力增长·实际 ${ids.length}）`);
      ok(ids.every((id) => Array.isArray(specs[id].steps) && specs[id].steps.length > 0), `(6) 每个工具都有非空「运作过程」说明`);
      // 可编辑两件：有 engineTool + 非空 knobs；其余：无 knobs + 有 locked 诚实说明
      const editable = ids.filter((id) => specs[id].engineTool && (specs[id].knobs || []).length > 0);
      ok(editable.sort().join(',') === 'doc_make,media_image', `(7) 恰两件工具开放可调项：doc_make / media_image（实际 ${editable.join(',')}）`);
      const locked = ids.filter((id) => !specs[id].knobs || specs[id].knobs.length === 0);
      ok(locked.every((id) => typeof specs[id].locked === 'string' && specs[id].locked.length > 0), `(8) 其余工具诚实标注「已锁定」而非假装能改`);
      // 高危工具必锁定（安全先行·绝不把改删/操作电脑/命令类做成可调）
      ok(['file_write', 'operate_computer', 'run_command', 'browser'].every((id) => (specs[id].knobs || []).length === 0), `(9) 高危工具（写文件/操作电脑/运行命令/浏览器）一律锁定不开放改`);
      // doc_make 的 knob：字体 + Word 三级标题色
      const docKnobKeys = (specs.doc_make.knobs || []).map((k) => k.key).sort().join(',');
      ok(docKnobKeys === 'font,word_h1,word_h2,word_h3', `(10) 制作文档可调项＝字体+Word三级标题色（实际 ${docKnobKeys}）`);
      // media_image 的 knob：统一风格追加语（描述字数上限档位已随 2026-09-01 明令撤销（压缩闸整体删除）
      const imgKnobKeys = (specs.media_image.knobs || []).map((k) => k.key).sort().join(',');
      ok(imgKnobKeys === 'style_suffix', `(11) 生成图片可调项＝风格追加语（实际 ${imgKnobKeys}）`);
      // 覆盖基线：两件可编辑工具都空对象（没调过＝逐字节零回归）
      const ov = g.j.overrides || {};
      ok(ov.make_document && Object.keys(ov.make_document).length === 0 && ov.make_image && Object.keys(ov.make_image).length === 0, `(12) 覆盖基线为空（make_document/make_image 均 {}·未调＝全出厂）`);
    }

    // ===== 第三组：PUT 制作文档·净化落盘 → GET 真回显（脏值一律丢回出厂）=====
    console.log('\n【三】PUT 制作文档：净化落盘 + GET 真回显');
    {
      // 混入脏值：合法 hex（带 #、小写）应规整；越界/非法应被丢弃
      const put = await api('PUT', '/api/tools/overrides/make_document', {
        overrides: {
          font: '  思源黑体  ',        // 首尾空格→trim
          word_h1: '#7a1fa2',          // 带#小写→规整成 7A1FA2
          word_h2: 'ZZZZZZ',           // 非法 hex→丢弃（回出厂）
          word_h3: 'C8951A',           // 合法直存
          bogus_key: 'x',              // 未定义 knob→忽略
        },
      });
      ok(put.status === 200 && put.j.ok === true && put.j.tool === 'make_document', `(13) PUT make_document → 200`);
      const saved = put.j.overrides || {};
      ok(saved.font === '思源黑体', `(14) 字体首尾空格已 trim（=「${saved.font}」）`);
      ok(saved.word_h1 === '7A1FA2', `(15) 颜色带#小写→规整成 6 位大写十六进制（=${saved.word_h1}）`);
      ok(saved.word_h2 === undefined, `(16) 非法颜色 ZZZZZZ 被丢弃（不落盘·回出厂）`);
      ok(saved.word_h3 === 'C8951A', `(17) 合法颜色直存`);
      ok(saved.bogus_key === undefined, `(18) 未定义的键被忽略（防脏数据落盘）`);
      // GET 真回显（证净化结果真落盘·非只在响应里）
      const g2 = await api('GET', '/api/tools/overrides');
      const back = g2.j.overrides?.make_document || {};
      ok(back.font === '思源黑体' && back.word_h1 === '7A1FA2' && back.word_h3 === 'C8951A' && back.word_h2 === undefined, `(19) 重新 GET → 净化后的值确实落盘并回显`);
    }

    // ===== 第四组：PUT 生成图片·追加语净化 + 残留 weak_prompt_max 键被忽略 =====
    console.log('\n【四】PUT 生成图片：追加语净化（字数上限档位已撤销·残留键忽略）');
    {
      const put = await api('PUT', '/api/tools/overrides/make_image', {
        overrides: { style_suffix: '  统一走扁平插画风、留白干净  ', weak_prompt_max: 800 }, // 已撤销的档位：键被忽略（不炸·不落盘）
      });
      ok(put.status === 200 && put.j.overrides?.style_suffix === '统一走扁平插画风、留白干净', `(20) 风格追加语 trim 后落盘`);
      ok(put.j.overrides?.weak_prompt_max === undefined, `(21) 已撤销的 weak_prompt_max 键不落盘（压缩闸已删）`);
    }

    // ===== 第五组：恢复出厂真清空 → GET 回到空 =====
    console.log('\n【五】恢复出厂：真清空该工具覆盖');
    {
      const res = await api('POST', '/api/tools/overrides/make_document/restore');
      ok(res.status === 200 && res.j.ok === true, `(23) POST make_document/restore → 200`);
      const g3 = await api('GET', '/api/tools/overrides');
      ok(Object.keys(g3.j.overrides?.make_document || {}).length === 0, `(24) 恢复出厂后 make_document 覆盖归空`);
      // 只清 make_document·make_image 的覆盖不受影响（逐工具独立恢复出厂）
      ok(g3.j.overrides?.make_image?.style_suffix === '统一走扁平插画风、留白干净', `(25) ★逐工具独立恢复：make_image 覆盖不被误清（2026-09-04 改断 style_suffix——weak_prompt_max 是已撤销键、(21) 已断它不落盘，原断言自相矛盾）`);
    }

    // ===== 第六组：不可编辑 / 未知工具 → 404（不静默 200）=====
    console.log('\n【六】不可编辑 / 未知工具 → 404');
    {
      const putLocked = await api('PUT', '/api/tools/overrides/web_search', { overrides: { style_suffix: 'x' } });
      ok(putLocked.status === 404, `(26) PUT 已锁定工具(web_search) → 404（实际 ${putLocked.status}）`);
      const putUnknown = await api('PUT', '/api/tools/overrides/__no_such_tool__', { overrides: {} });
      ok(putUnknown.status === 404, `(27) PUT 未知工具 → 404（实际 ${putUnknown.status}）`);
      const resLocked = await api('POST', '/api/tools/overrides/file_write/restore');
      ok(resLocked.status === 404, `(28) POST 已锁定工具(file_write)/restore → 404（实际 ${resLocked.status}）`);
    }

    console.log(`\n==== 工具·出厂参数覆盖·真服务E2E：${pass} 通过 / ${fail} 失败 ====`);
    teardown();
    if (fail) { console.log('失败项：\n - ' + fails.join('\n - ')); process.exit(1); }
    process.exit(0);
  } catch (e) {
    console.error('HARNESS_ERROR', e);
    teardown();
    process.exit(2);
  }
}

main();

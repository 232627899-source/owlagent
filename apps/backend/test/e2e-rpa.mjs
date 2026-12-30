// RPA 插件·真服务端到端自检（rule 7e「build→dist→隔离启动→真打接口」）。
// 覆盖：流程 CRUD 路由 + 模板三件套（列表/详情/一键实例化）+ 带变量的 run（变量解析+循环展开全链）。
// 与 e2e-skills.mjs 同款骨架：临时数据根 + 静态令牌 → spawn dist/index.js → fetch 真打 → 清场。
// 跑法：先 `npm run build`，再 `node test/e2e-rpa.mjs`（已封装成 `npm run e2e:rpa`）。
// 退出码：全过 0；有失败 1；起服务/环境异常 2。绝不污染用户真实数据根。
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
      const r = await fetch(base + '/api/skills');
      if (r.status === 401 || r.status === 200) return true;
    } catch { /* 还没起 */ }
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function main() {
  const PORT = await freePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = 'e2e-rpa-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-rpa-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  const fs = await import('node:fs');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(agentData, { recursive: true });
  writeFileSync(path.join(appData, '.token'), TOKEN, 'utf8');

  const child = spawn(process.execPath, [DIST_ENTRY], {
    cwd: BACKEND_ROOT,
    env: {
      ...process.env,
      OWLAGENT_APP_DATA: appData,
      OWLAGENT_AGENT_DATA: agentData,
      OWLAGENT_PORT: String(PORT),
      OWLAGENT_HOST: '127.0.0.1',
      OWLAGENT_PUBLIC_MODE: '',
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

    // ===== 第一组：鉴权 + 流程 CRUD =====
    console.log('\n【一】鉴权 / 流程 CRUD 路由');
    {
      const r = await fetch(BASE + '/api/rpa/flows');
      ok(r.status === 401, `无令牌 → 401（实际 ${r.status}）`);
      const a = await api('GET', '/api/rpa/flows');
      ok(a.status === 200 && Array.isArray(a.j.flows), `带令牌 → 200 且有 flows 数组`);
      ok(a.j.flows.length === 0, `初始为空`);
    }
    const created = await api('POST', '/api/rpa/flows', {
      name: '端到端校验流程', risk_level: 'low',
      steps: [
        { id: 's1', kind: 'assert.text', risk: 'low',
          params: { expected: 'OK', actual: '${msg}' },
          success_check: { not_empty: true }, on_error: 'abort' },
      ],
    });
    ok(created.status === 200 && created.j.flow?.id, `建流程 → 200 拿到 id`);
    const flowId = created.j.flow?.id;

    // ===== 第二组：模板三件套 =====
    console.log('\n【二】模板：列表 / 详情 / 一键实例化');
    {
      const t = await api('GET', '/api/rpa/templates');
      ok(t.status === 200 && Array.isArray(t.j.templates), `模板列表 → 200`);
      // 按「名」断言（四个内置模板都在），不写死总数——新增模板是正常演进，计数断言会假红（8-18 加第 4 个时就烂到 8-22 才被发现）。
      const TPL_IDS = ['tpl_daily_report', 'tpl_competitor_check', 'tpl_customer_archive', 'tpl_customer_followup'];
      ok(TPL_IDS.every((id) => t.j.templates.some((x) => x.id === id)), `四个内置模板都在（实际 ${t.j.templates?.length} 个）`);
      ok(t.j.templates.every((x) => x.step_count > 0 && Array.isArray(x.variables)),
        `每条摘要带 step_count + variables`);

      const one = await api('GET', '/api/rpa/templates/tpl_daily_report');
      ok(one.status === 200 && one.j.template?.steps?.length === 4, `单模板详情 → 200 且 4 步全量（登录改人工审批后：开页+审批+等待+校验）`);
      // 安全收口（2026-08-17）：模板里绝不再有代输账号密码的步骤——登录交给本人（approval.request）
      const kinds = (one.j.template?.steps || []).map((s) => s.kind);
      ok(kinds.includes('approval.request') && !kinds.includes('browser.input'), '登录走人工审批·模板无代输凭据步骤');

      const miss = await api('GET', '/api/rpa/templates/tpl_no_such');
      ok(miss.status === 404, `不存在的模板 → 404（实际 ${miss.status}）`);
    }
    const inst = await api('POST', '/api/rpa/templates/tpl_competitor_check/instantiate', {
      variables: { competitor_urls: ['https://a.com', 'https://b.com'], output_path: 'D:/e2e/竞品.xlsx' },
      name_suffix: '（e2e）',
    });
    ok(inst.status === 200 && inst.j.flow?.id, `一键实例化 → 200 落库成草稿`);
    ok(inst.j.flow?.status === 'draft' && inst.j.flow?.version === 1, `实例化产物是 draft/v1`);
    const loopNode = (inst.j.flow?.steps || []).find((s) => s.kind === 'loop.forEach');
    ok(Array.isArray(loopNode?.params?.list) && loopNode.params.list.length === 2,
      `list 变量按原类型注入（真 list·2 项）`);

    const listed = await api('GET', '/api/rpa/flows');
    ok(listed.j.flows.some((f) => f.id === inst.j.flow?.id), `实例化流程出现在流程列表`);

    // ===== 第三组：带变量的执行（路由→引擎→runner 变量解析全链）=====
    console.log('\n【三】带 input 变量的 run（${msg} 解析全链）');
    {
      const bad = await api('POST', `/api/rpa/flows/${flowId}/run`, { msg: '这次的内容里没有期望词' });
      ok(bad.status === 200 && bad.j.run?.status === 'failed', `变量不含期望词 → assert 失败（status=${bad.j.run?.status}）`);
      const good = await api('POST', `/api/rpa/flows/${flowId}/run`, { msg: '处理完成 OK 已落库' });
      ok(good.status === 200 && good.j.run?.status === 'succeeded', `变量含期望词 → 校验通过（status=${good.j.run?.status}）`);
      // SSE 实时进度模式（第六轮）：Accept 带 text/event-stream → 逐步 step 事件 + 结尾 done
      const sse = await fetch(BASE + `/api/rpa/flows/${flowId}/run`, {
        method: 'POST', headers: { ...H, Accept: 'text/event-stream' },
        body: JSON.stringify({ msg: '处理完成 OK 已落库' }),
      });
      const sseText = await sse.text();
      ok(sseText.includes('"type":"step"') && sseText.includes('"type":"done"'),
        'SSE 模式：步骤落定即推 step、收尾推 done（实时进度全链）');
      ok(sseText.includes('"type":"step_start"'), 'SSE 模式：步骤开始即推 step_start（长步骤看得见「正在跑」）');
      ok(sseText.includes('"status":"succeeded"'), 'SSE 流里步骤状态实时可见');
      const hist = await api('GET', `/api/rpa/flows/${flowId}/runs?n=5`);
      ok(hist.status === 200 && Array.isArray(hist.j.runs), `运行历史 → 200 数组`);
      ok(hist.j.runs.length === 3, `三次运行的账都落了（含 SSE 那次·实际 ${hist.j.runs?.length}）`);
      ok(hist.j.runs.some((x) => x.status === 'failed') && hist.j.runs.some((x) => x.status === 'succeeded'),
        `历史里失败与成功都在（失败分析靠它）`);
    }

    // ===== 第四组：面板执行授权（用户 2026-08-16 真机「browser 未开启或未授权」根治钉子）=====
    // run 路由按当前用户权限把 allow_* 随负载下发引擎——静态令牌=管理员恒开：
    // file.read（要 allow_fs_read）必须真的能读到文件；没找到的文件必须如实失败（绝不 not_empty 假成功）。
    console.log('\n【四】面板执行授权（allow_* 下发全链）');
    let authFlowId = '';
    {
      const probeFile = path.join(dataRoot, 'probe.txt');
      writeFileSync(probeFile, '面板执行授权探针：文件内容 OK', 'utf8');
      const made = await api('POST', '/api/rpa/flows', {
        name: '读文件授权流程', risk_level: 'low',
        steps: [
          { id: 's1', kind: 'file.read', risk: 'low', params: { path: probeFile },
            success_check: { contains: '探针' }, on_error: 'retry' },
          { id: 's2', kind: 'file.read', risk: 'low', params: { path: path.join(dataRoot, '不存在的文件.txt') },
            success_check: { not_empty: true }, on_error: 'skip' },
        ],
      });
      ok(made.status === 200 && made.j.flow?.id, `建 file.read 流程 → 200`);
      authFlowId = made.j.flow?.id || '';
      const run = await api('POST', `/api/rpa/flows/${authFlowId}/run`, {});
      ok(run.status === 200 && run.j.run, `run → 200 有结果`);
      const steps = run.j.run?.steps || [];
      ok(steps[0]?.status === 'succeeded', `授权后 file.read 真读到文件（status=${steps[0]?.status}·绝不「未授权」）`);
      ok(String(steps[0]?.detail || '').includes('探针'), `读到的内容真带了文件正文`);
      ok(steps[1]?.status === 'failed', `读不存在的文件 → 如实 failed（error 信号·绝不 not_empty 假成功）`);
      ok(run.j.run?.status === 'failed' && /失败/.test(run.j.run?.error || ''),
        `整单诚实收口：有步骤失败整单绝不报成功（status=${run.j.run?.status}）`);
    }

    // ===== 第五组：流程名门禁（真机「◆◆◆◆◆◆◆◆」乱码名根治钉子）=====
    console.log('\n【五】流程名乱码门禁');
    {
      const tofu = await api('POST', '/api/rpa/flows', {
        name: '����', risk_level: 'low',
        steps: [{ id: 's1', kind: 'wait.timeout', risk: 'low', params: { seconds: 0.1 },
          success_check: { not_empty: true }, on_error: 'abort' }],
      });
      ok(tofu.status === 400 && /乱码|名称/.test(tofu.j?.error || ''),
        `乱码名当场拒并给中文指引（实际 ${tofu.status}：${tofu.j?.error || ''}）`);
      const empty = await api('POST', '/api/rpa/flows', { name: '   ', steps: [] });
      ok(empty.status === 400, `空名 → 400`);
    }

    // ===== 可视化编排组（用户 2026-08-16「全能力拖拽子模块·不允许调用失败」）=====
    console.log('\n' + '【七】可视化编排：模块目录 / 草稿校验 / 全能力执行 / 产物落盘');
    {
      const m = await api('GET', '/api/rpa/modules');
      ok(m.status === 200 && Array.isArray(m.j.groups), '模块目录 → 200 且分组数组');
      const cats = (m.j.groups || []).map((g) => g.category);
      ok(cats.includes('文档处理') && cats.includes('控制流') && cats.includes('媒体生成'),
        `分组覆盖文档/控制流/媒体（实际：${cats.join('、')}）`);
      const allMods = (m.j.groups || []).flatMap((g) => g.modules || []);
      const labels = allMods.map((x) => x.label).join('|');
      ok(labels.includes('制作文档') && labels.includes('生成图片') && labels.includes('循环（逐项）'),
        '能力模块（做文档/出图）+ 原语模块（循环）都在库里');
      const pc = allMods.find((x) => x.kind === 'plugin.call' && x.tool === 'make_document');
      ok(!!pc && pc.argsSchema && pc.argsSchema.properties, '能力模块带参数 schema（表单自动生成的凭据）');
      const prim = allMods.find((x) => x.kind === 'wait.timeout');
      ok(!!prim && Array.isArray(prim.fields) && prim.fields.length === 1, '原语模块带表单字段定义');
      const excl = (m.j.excluded || []).map((e) => e.label).join('|');
      ok(excl.includes('记忆与待办') && excl.includes('操作电脑'),
        '会话层/安全红线能力有诚实排除说明（含原因）');

      const v1 = await api('POST', '/api/rpa/validate-dsl', { flow: { name: '合法草稿', steps: [
        { id: 's1', kind: 'wait.timeout', risk: 'low', params: { seconds: 1 }, success_check: { not_empty: true } }] } });
      ok(v1.status === 200 && v1.j.valid === true, 'validate-dsl：合法草稿 → valid');
      const v2 = await api('POST', '/api/rpa/validate-dsl', { flow: { name: '缺东西', steps: [
        { id: 's1', kind: 'plugin.call', risk: 'low', params: {}, success_check: { not_empty: true } }] } });
      ok(v2.status === 200 && v2.j.valid === false && String(v2.j.errors || '').includes('params.tool'),
        'validate-dsl：缺 tool 红字（真过引擎严格校验）');

      // ★ 杀手级：plugin.call(make_document) 真出文档 + 产物落盘可下载（能力对等+产物交付的端到端铁证）
      const mk = await api('POST', '/api/rpa/flows', { name: '全能力验证流程', risk_level: 'low', steps: [
        { id: 's1', kind: 'plugin.call', risk: 'low',
          params: { tool: 'make_document', args: { title: 'RPA 全能力验证', content: '# 全能力验证\n\n这条 Word 是 RPA 流程经全能力网关真跑出来的。', format: 'docx' } },
          success_check: { not_empty: true }, on_error: 'abort' },
        { id: 's2', kind: 'plugin.call', risk: 'low',
          params: { tool: 'read_folder', args: { path: dataRoot } },
          success_check: { not_empty: true }, on_error: 'skip' } ] });
      ok(mk.status === 200 && mk.j.flow?.id, '建 plugin.call 流程 → 200');
      const fr = await api('POST', `/api/rpa/flows/${mk.j.flow.id}/run`, {});
      ok(fr.status === 200 && fr.j.run, 'run → 200');
      const fst = fr.j.run.steps || [];
      ok(fst[0]?.status === 'succeeded', 'make_document 经 plugin.call 真成功（能力对等铁证）');
      ok(Array.isArray(fr.j.run.files) && fr.j.run.files.length === 1, '产物落盘回填 run.files（1 个文件）');
      const furl = fr.j.run.files?.[0]?.url || '';
      const dl = await fetch(BASE + furl, { headers: H });
      ok(dl.status === 200, `产物可下载（GET ${furl.slice(0, 40)}… → ${dl.status}）`);
      const hist = await api('GET', `/api/rpa/flows/${mk.j.flow.id}/runs?n=2`);
      const lastRun = (hist.j.runs || [])[hist.j.runs.length - 1] || {};
      ok(Array.isArray(lastRun.files) && lastRun.files.length === 1, '运行历史里也补记了产物下载链接');
      ok(fst[1]?.status === 'succeeded', 'plugin.call(read_folder) 也真跑通（授权位到位）');
      await api('DELETE', `/api/rpa/flows/${mk.j.flow.id}`);
    }

    // ===== 第十组：步骤禁用 + 版本回滚（2026-08-17 第十二轮）=====
    console.log('\n【十】步骤禁用 / 版本历史回滚');
    {
      const made = await api('POST', '/api/rpa/flows', { name: '禁用回滚验收', risk_level: 'low', steps: [
        { id: 's1', kind: 'wait.timeout', risk: 'low', params: { seconds: 0.05 }, success_check: { not_empty: true } },
        { id: 's2', kind: 'assert.text', risk: 'low', params: { expected: '好', actual: '第二步很好' },
          success_check: { not_empty: true }, disabled: true } ] });
      const fid = made.j.flow.id;
      const r1 = await api('POST', `/api/rpa/flows/${fid}/run`, {});
      const st1 = (r1.j.run?.steps || []).find((s) => s.id === 's2');
      ok(st1?.status === 'skipped', '禁用步骤跳过且留痕 skipped（绝不执行）');
      ok(r1.j.run?.status === 'succeeded', '禁用不拖垮整单');

      // 版本：改一次（v2）→ versions 有 v1 → 回滚 v1 → 内容回到最初
      await api('PUT', `/api/rpa/flows/${fid}`, { name: '禁用回滚验收·改' });
      const vs = await api('GET', `/api/rpa/flows/${fid}/versions`);
      ok(vs.status === 200 && (vs.j.versions || []).length >= 2, `版本清单 ≥2（当前+快照·实际 ${(vs.j.versions || []).length}）`);
      const rb = await api('POST', `/api/rpa/flows/${fid}/rollback`, { version: 1 });
      ok(rb.status === 200 && rb.j.flow?.name === '禁用回滚验收', '回滚到 v1 内容（名字回到最初）');
      ok(rb.j.flow?.version === 3, '回滚本身也算新版本（v3·链路可追溯）');
      const vs2 = await api('GET', `/api/rpa/flows/${fid}/versions`);
      ok((vs2.j.versions || []).length >= 3, '回滚前自动留底（v2 也在库里·滚错了还能滚回来）');
      await api('DELETE', `/api/rpa/flows/${fid}`);
    }

    // 路径浏览端点（第十六轮）
    {
      const b = await api('GET', '/api/rpa/browse?path=' + encodeURIComponent(dataRoot));
      ok(b.status === 200 && Array.isArray(b.j.dirs) || Array.isArray(b.j.files), '路径浏览 → 目录/文件清单');
      ok((b.j.files || []).includes('probe.txt'), '浏览能看到真实文件（probe.txt）');
    }

    // ===== 第九组：单步试跑 + 执行可停止 + 防并发（2026-08-17 第九轮）=====
    console.log('\n【九】单步试跑 / 停止 / 防并发');
    {
      // 单步试跑：只跑这一步看回执
      const ts = await api('POST', '/api/rpa/try-step', { step: { id: 't1', kind: 'wait.timeout', risk: 'low',
        params: { seconds: 0.05 }, success_check: { not_empty: true } } });
      ok(ts.status === 200 && ts.j.result?.status === 'succeeded', '单步试跑（等待原语）→ succeeded');
      const ts2 = await api('POST', '/api/rpa/try-step', { step: { id: 't2', kind: 'assert.text', risk: 'low',
        params: { expected: '好', actual: '试跑很好' }, success_check: { not_empty: true } } });
      ok(ts2.j.result?.status === 'succeeded', '单步试跑（校验通过）');
      const ts3 = await api('POST', '/api/rpa/try-step', { step: { id: 't3', kind: 'plugin.call', risk: 'low',
        params: { tool: 'read_file', args: { path: 'Z:/没有这个文件.xyz' } }, success_check: { not_empty: true } } });
      ok(ts3.j.result?.status === 'failed', '单步试跑（读不存在的文件→如实 failed·不假成功）');

      // 停止：起一个 8 秒等待的流程执行，中途 stop
      const made = await api('POST', '/api/rpa/flows', { name: '停止验收流程', risk_level: 'low', steps: [
        { id: 's1', kind: 'wait.timeout', risk: 'low', params: { seconds: 8 }, success_check: { not_empty: true } } ] });
      const fid = made.j.flow.id;
      const runPromise = fetch(BASE + `/api/rpa/flows/${fid}/run`, { method: 'POST', headers: H, body: '{}' });
      await new Promise((r) => setTimeout(r, 1200)); // 让它真跑起来
      const st = await api('POST', `/api/rpa/flows/${fid}/stop`, {});
      ok(st.status === 200 && st.j.ok === true, '停止端点真杀子进程');
      const t0 = Date.now();
      await runPromise;
      ok(Date.now() - t0 < 6000, '停止后执行很快返回（不傻等 8 秒）');
      // 防并发：同一个流程在飞再点执行 → 409
      const runPromise2 = fetch(BASE + `/api/rpa/flows/${fid}/run`, { method: 'POST', headers: H, body: '{}' });
      await new Promise((r) => setTimeout(r, 1200));
      const again = await api('POST', `/api/rpa/flows/${fid}/run`, {});
      ok(again.status === 409, `在飞再执行 → 409（实际 ${again.status}）`);
      await api('POST', `/api/rpa/flows/${fid}/stop`, {});
      await runPromise2;
      await api('DELETE', `/api/rpa/flows/${fid}`);
    }

    // ===== 第八组：审批暂停→继续执行 + 上次运行徽章（2026-08-16 第五轮）=====
    console.log('\n【八】审批暂停续跑 + last_run 徽章');
    {
      const made = await api('POST', '/api/rpa/flows', { name: '审批续跑流程', risk_level: 'low', steps: [
        { id: 's1', kind: 'wait.timeout', risk: 'low', params: { seconds: 0.1 }, success_check: { not_empty: true }, on_error: 'abort' },
        { id: 's2', kind: 'approval.request', risk: 'low', params: {}, success_check: { not_empty: true }, on_error: 'abort' },
        { id: 's3', kind: 'assert.text', risk: 'low', params: { expected: '好', actual: '审批后接着跑，很好' },
          success_check: { not_empty: true }, on_error: 'abort' } ] });
      ok(made.status === 200 && made.j.flow?.id, '建审批流程 → 200');
      const fid = made.j.flow.id;
      const r1 = await api('POST', `/api/rpa/flows/${fid}/run`, {});
      ok(r1.j.run?.status === 'waiting', '跑到审批步暂停（waiting）');
      const r2 = await api('POST', `/api/rpa/flows/${fid}/run`, { resume: true });
      ok(r2.j.run?.status === 'succeeded' && r2.j.run?.resumed === true, '续跑把剩余步骤跑完（resumed 标记在）');
      ok(!(r2.j.run?.steps || []).some((s) => s.kind === 'approval.request'), '续跑不重复审批步');
      const lst = await api('GET', '/api/rpa/flows');
      const fitem = (lst.j.flows || []).find((f) => f.id === fid);
      ok(fitem?.last_run?.status === 'succeeded', '流程列表带 last_run 徽章（上次成功）');
      // 再跑一个新流程立刻 resume（没有暂停账）→ 如实拒绝
      const made2 = await api('POST', '/api/rpa/flows', { name: '无暂停账流程', risk_level: 'low', steps: [
        { id: 's1', kind: 'wait.timeout', risk: 'low', params: { seconds: 0.05 }, success_check: { not_empty: true } } ] });
      const r3 = await api('POST', `/api/rpa/flows/${made2.j.flow.id}/run`, { resume: true });
      ok(r3.status === 400 && /没有暂停/.test(r3.j?.error || ''), '没有暂停账时续跑如实拒绝（不瞎跑）');
      await api('DELETE', `/api/rpa/flows/${fid}`);
      await api('DELETE', `/api/rpa/flows/${made2.j.flow.id}`);
    }

    // ===== 第六组：校验路由 + 清理 =====
    console.log('\n【六】validate / delete');
    {
      const v = await api('POST', `/api/rpa/flows/${flowId}/validate`);
      ok(v.status === 200 && v.j.validation?.valid === true, `validate → 合法`);
      const d = await api('DELETE', `/api/rpa/flows/${flowId}`);
      ok(d.status === 200 && d.j.ok === true, `draft 可删除`);
      const after = await api('GET', `/api/rpa/flows/${flowId}`);
      ok(after.status === 404, `删除后 get → 404`);
      if (authFlowId) {
        const d2 = await api('DELETE', `/api/rpa/flows/${authFlowId}`);
        ok(d2.status === 200, `授权测试流程也清理掉`);
      }
    }
  } finally {
    teardown();
  }

  console.log(`\n通过 ${pass} · 失败 ${fail}`);
  if (fail > 0) { console.log('失败项：', fails.join(' | ')); process.exit(1); }
  process.exit(0);
}

main().catch((e) => { console.error('E2E_ABORT', e); process.exit(2); });

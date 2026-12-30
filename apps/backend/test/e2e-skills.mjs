// 技能功能·真服务端到端自检（rule 7e「build→dist→隔离启动→真打接口」）。
//
// 为什么单独有这一支：regression.test.ts 里的技能测试都是直调 store.xxx()，**绕过了 HTTP 路由层**——
// 鉴权中间件、请求体解析、/recall 把四通道(matches/nearMisses/mutedHits/disabledHits)装进同一个响应、
// JSON 序列化形状……这些只被「源码门禁(正则)」钉着、从没被真正跑起来执行过（tsx 单测＝绿，但≠真能用）。
// 本脚本：建临时数据根 + 写静态令牌 → spawn 真正的 dist/index.js → 轮询起活 → 用 fetch 真打接口断言 → 收摊清场。
//
// 跑法：先 `npm run build`，再 `node test/e2e-skills.mjs`（已封装成 `npm run e2e:skills`，内部会先 build）。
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
  const TOKEN = 'e2e-skills-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` };

  const dataRoot = mkdtempSync(path.join(tmpdir(), 'owl-e2e-skills-'));
  const appData = path.join(dataRoot, 'app');
  const agentData = path.join(dataRoot, 'agent');
  const fs = await import('node:fs');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(agentData, { recursive: true });
  // 写静态令牌（本地模式鉴权链认它）——必须在 spawn 之前落到 <appData>/.token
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
    const names = (arr) => (arr || []).map((m) => m.skill?.name || m.name).filter(Boolean);
    const skillById = async (id) => (await api('GET', '/api/skills')).j.skills.find((s) => s.id === id);

    // ===== 第一组：鉴权 + 四通道试触发 + 进化 + admin/peek 校验 =====
    console.log('\n【一】鉴权 / 试触发四通道 / 进化 / admin 预览校验');
    {
      const r = await fetch(BASE + '/api/skills');
      ok(r.status === 401, `无令牌访问 → 401（实际 ${r.status}）`);
      const a = await api('GET', '/api/skills');
      ok(a.status === 200 && Array.isArray(a.j.skills), `带令牌 → 200 且有 skills 数组`);
    }
    const A = await api('POST', '/api/skills', {
      name: '栏目第一通电话邀约智能体', category: '销售',
      triggers: '栏目邀约\n栏目邀约话术',
      prompt: '你是栏目邀约专员，按话术给客户打第一通电话邀约参加栏目。',
    });
    ok(A.status === 200 && A.j.skill?.id, `建技能A → 200`);
    const idA = A.j.skill?.id;
    const Q = '无锡示例科技股份有限公司，左总，栏目邀约话术';
    {
      const r = await api('POST', '/api/skills/recall', { text: Q });
      ok(names(r.j.matches).includes('栏目第一通电话邀约智能体'), `① 启用未静音：A 进 matches`);
      ok(!names(r.j.mutedHits).includes('栏目第一通电话邀约智能体') && !names(r.j.disabledHits).includes('栏目第一通电话邀约智能体'), `   A 不在 muted/disabled 通道`);
      ok(typeof r.j.threshold === 'number', `   回传 threshold（=${r.j.threshold}）`);
    }
    await api('POST', `/api/skills/${idA}/auto-mute`, { muted: true });
    {
      const r = await api('POST', '/api/skills/recall', { text: Q });
      ok(!names(r.j.matches).includes('栏目第一通电话邀约智能体'), `② 静音后：A 退出 matches`);
      ok(names(r.j.mutedHits).includes('栏目第一通电话邀约智能体'), `   ★ A 进 mutedHits（原始BUG修复·不凭空消失）`);
    }
    await api('POST', `/api/skills/${idA}/auto-mute`, { muted: false });
    await api('POST', `/api/skills/${idA}/enabled`, { enabled: false });
    {
      const r = await api('POST', '/api/skills/recall', { text: Q });
      ok(!names(r.j.matches).includes('栏目第一通电话邀约智能体'), `③ 停用后：A 退出 matches`);
      ok(names(r.j.disabledHits).includes('栏目第一通电话邀约智能体'), `   ★ A 进 disabledHits（盲区另一半）`);
    }
    await api('POST', `/api/skills/${idA}/enabled`, { enabled: true });
    // near-miss：触发词「报价方案」分词命中(+5)但非整条出现(无+10)，名字/正文不含 → 严格档=near-miss
    await api('POST', '/api/skills', { name: '客户跟进助手', category: '销售', triggers: '报价方案', prompt: '按客户需求整理要点。' });
    await api('POST', '/api/skills/recall/policy', { minScore: 6, method: 'keyword' }); // 关键词语义断言必须把方式钉成 keyword（默认 llm 在隔离实例会走向量回落·BUG-28 加严闸后弱命中不再进 near-miss）
    {
      const r = await api('POST', '/api/skills/recall', { text: '帮我做个报价' });
      ok(r.j.threshold === 6, `④ 严格档 threshold=6`);
      ok(!names(r.j.matches).includes('客户跟进助手') && names(r.j.nearMisses).includes('客户跟进助手'), `   ★ B 进 nearMisses（差一点·可解释）`);
    }
    await api('POST', '/api/skills/recall/policy', { minScore: 3 });
    {
      const r = await api('POST', '/api/skills/recall', { text: Q });
      const all = [...names(r.j.matches), ...names(r.j.nearMisses), ...names(r.j.mutedHits), ...names(r.j.disabledHits)];
      ok(all.length === new Set(all).size, `⑤ 四通道互斥（无技能跨通道重复）`);
    }
    const C = await api('POST', '/api/skills', { name: '合同审查', triggers: '合同, 合同, 审查', prompt: '审查合同条款。' });
    const idC = C.j.skill?.id;
    {
      const p = await api('GET', `/api/skills/${idC}/evolution`);
      ok(p.status === 200 && (p.j.proposal?.removals || []).some((x) => x.code === 'duplicate'), `⑥ 进化预览识别重复触发词`);
      const ap = await api('POST', `/api/skills/${idC}/evolution/apply`);
      ok(ap.j.applied === true && !/合同.*合同/.test(ap.j.skill?.triggers || ''), `   应用进化去重（现「${ap.j.skill?.triggers}」）`);
    }
    {
      const r = await api('GET', '/api/skills/admin/peek?user=__no_such_user__');
      ok(r.status === 400, `⑦ admin/peek 不存在用户 → 400`);
    }

    // ===== 第二组：导出/导入往返 + 冲突裁决 + 覆盖→备份→回滚 + 错例回归 =====
    console.log('\n【二】导出导入往返 / 冲突裁决 / 备份回滚 / 错例回归');
    const mk = await api('POST', '/api/skills', { name: '回执模板X', category: '运营', prompt: 'v1内容', triggers: '回执' });
    const idX = mk.j.skill?.id;
    ok(mk.status === 200 && idX, `建技能X(v1) → 200`);
    const exp = await api('GET', '/api/skills/export');
    ok(exp.status === 200 && exp.j.kind && Array.isArray(exp.j.items), `导出 → 技能包(kind+items)`);
    const pkg = exp.j;
    ok((pkg.items || []).find((i) => i.name === '回执模板X')?.prompt === 'v1内容', `   包里 X 指令完整(=v1)`);
    const pv1 = await api('POST', '/api/skills/import/preview', pkg);
    ok(pv1.status === 200 && pv1.j.counts?.identical >= 1, `⑧ 预扫描同包 → identical≥1`);
    const before = (await api('GET', '/api/skills')).j.skills.length;
    const imp1 = await api('POST', '/api/skills/import', pkg);
    ok(imp1.j.result?.identicalSkipped >= 1 && (await api('GET', '/api/skills')).j.skills.length === before, `⑨ 导入同包 → 去重不翻倍`);
    await api('PUT', `/api/skills/${idX}`, { prompt: 'v2内容' });
    ok((await skillById(idX))?.prompt === 'v2内容', `⑩ 编辑 X → v2`);
    const pv2 = await api('POST', '/api/skills/import/preview', pkg);
    ok(pv2.j.counts?.conflict >= 1, `⑪ 旧包(v1) vs 现版(v2) → conflict≥1`);
    const imp2 = await api('POST', '/api/skills/import', { ...pkg, resolution: { default: 'overwrite' } });
    ok(imp2.j.result?.overwritten >= 1 && (await skillById(idX))?.prompt === 'v1内容', `⑫ 覆盖导入 → X 回到 v1`);
    const ovBak = ((await api('GET', '/api/skills/backups')).j.backups || []).find((b) => b.skillId === idX && b.origin === 'import-overwrite' && b.prompt === 'v2内容');
    ok(!!ovBak, `   ★ 覆盖前 v2 已存进备份(可回滚)`);
    const cmp = await api('POST', '/api/skills/backups/compare', { a: `current:${idX}`, b: ovBak.id });
    ok(cmp.status === 200 && cmp.j, `⑬ 版本对比 → 200 有差异`);
    await api('POST', `/api/skills/backups/${ovBak.id}/rollback`);
    ok((await skillById(idX))?.prompt === 'v2内容', `⑭ 回滚 → X 回到 v2`);
    const imp3 = await api('POST', '/api/skills/import', { ...pkg, resolution: { default: 'skip' } });
    ok(imp3.j.result?.skipped >= 1 && (await skillById(idX))?.prompt === 'v2内容', `⑮ skip 裁决 → X 不动`);
    const cntBefore = (await api('GET', '/api/skills')).j.skills.filter((s) => s.name === '回执模板X').length;
    const imp4 = await api('POST', '/api/skills/import', { ...pkg, resolution: { default: 'keep' } });
    const cntAfter = (await api('GET', '/api/skills')).j.skills.filter((s) => s.name === '回执模板X').length;
    ok(imp4.j.result?.kept >= 1 && cntAfter === cntBefore + 1, `⑯ keep 裁决 → 同名副本+1`);
    const ec = await api('POST', '/api/skills/exam-cases', { text: '今天午饭吃什么比较好' });
    ok(ec.status === 200 && ec.j.case?.id, `⑰ 新增错例 → 200`);
    const run = await api('POST', '/api/skills/exam-cases/run');
    const total = (run.j.results || []).length;
    ok(run.status === 200 && run.j.passN + run.j.failN === total, `   回归自检 pass+fail=总数（${run.j.passN}+${run.j.failN}=${total}）`);
    ok((await api('DELETE', `/api/skills/exam-cases/${ec.j.case.id}`)).status === 200, `   删除错例 → 200`);
    const impBad = await api('POST', '/api/skills/import', { kind: pkg.kind, items: [{ name: '只有名字没指令' }] });
    ok(impBad.j.result?.invalid >= 1, `⑱ 缺指令条目 → invalid≥1（不静默吞）`);

    // ===== 第三组：其余每个端点都在真 HTTP 层走一遍（只读派生 / 简单读写 / 备份管理）=====
    console.log('\n【三】其余端点真打：只读派生 / 置顶·用量·回退 / 选择性导出 / 备份管理');
    // 只读派生（这些只在路由层有·store 直测覆盖不到 JSON 形状）
    {
      const m = await api('GET', `/api/skills/${idX}/manifest`);
      ok(m.status === 200 && m.j.manifest?.name === '回执模板X', `⑲ GET /:id/manifest → 200 自描述含技能名`);
      const rv = await api('GET', `/api/skills/${idX}/review`);
      ok(rv.status === 200 && typeof rv.j.review?.summary === 'string', `⑳ GET /:id/review → 200 有一句话结论`);
      const au = await api('GET', '/api/skills/audit');
      ok(au.status === 200 && Array.isArray(au.j.entries), `(21) GET /audit → 200 有 entries 数组`);
      const cap = await api('GET', '/api/skills/capabilities');
      ok(cap.status === 200 && Array.isArray(cap.j.capabilities) && cap.j.capabilities.length > 0, `(22) GET /capabilities → 200 能力目录非空`);
      const ks = await api('GET', '/api/skills/knowledge-sources');
      ok(ks.status === 200 && Array.isArray(ks.j.sources), `(23) GET /knowledge-sources → 200 有 sources 数组`);
      const pol = await api('GET', '/api/skills/recall/policy');
      ok(pol.status === 200 && typeof pol.j.policy?.minScore === 'number', `(24) GET /recall/policy → 200 有灵敏度阈值`);
      const ct = await api('GET', '/api/skills/copy-targets');
      ok(ct.status === 200 && Array.isArray(ct.j.targets), `(25) GET /copy-targets → 200 有 targets 数组`);
      const wf = await api('GET', '/api/skills/workflow/suggestions');
      ok(wf.status === 200 && Array.isArray(wf.j.suggestions), `(26) GET /workflow/suggestions → 200 有 suggestions 数组`);
      const m404 = await api('GET', '/api/skills/__no_such_id__/manifest');
      ok(m404.status === 404, `(27) 不存在技能的 manifest → 404（不静默 200）`);
    }
    // 简单读写：置顶 / 用量 / 回退旧版行为（往返各验一遍 skill 字段真变）
    {
      const p1 = await api('POST', `/api/skills/${idX}/pinned`, { pinned: true });
      ok(p1.j.skill?.pinned === true, `(28) 置顶 → skill.pinned=true`);
      await api('POST', `/api/skills/${idX}/pinned`, { pinned: false });
      const useBefore = (await skillById(idX))?.useCount || 0;
      const u1 = await api('POST', `/api/skills/${idX}/use`);
      ok((u1.j.skill?.useCount || 0) === useBefore + 1, `(29) 记一次使用 → useCount +1`);
      const l1 = await api('POST', `/api/skills/${idX}/legacy`, { legacy: true });
      ok(l1.j.skill?.legacy === true, `(30) 回退旧版行为 → skill.legacy=true`);
      await api('POST', `/api/skills/${idX}/legacy`, { legacy: false });
      ok(!(await skillById(idX))?.legacy, `   恢复新版 → legacy 清除`);
    }
    // 选择性导出：只导所选 id
    {
      const sel = await api('POST', '/api/skills/export-selected', { ids: [idX] });
      ok(sel.status === 200 && (sel.j.items || []).length === 1 && sel.j.items[0].name === '回执模板X', `(31) 选择性导出 → 只含所选 1 条`);
    }
    // 备份管理：收藏 / 改名 / 清理预览(dry-run) / 自动清理策略读写
    {
      const baks = (await api('GET', '/api/skills/backups')).j.backups || [];
      const bid = baks[0]?.id;
      ok(!!bid, `(32) 备份区有历史版本可管理（${baks.length} 条）`);
      const star = await api('POST', `/api/skills/backups/${bid}/star`, { starred: true });
      ok(star.j.backup?.starred === true, `(33) 收藏备份 → starred=true`);
      const label = await api('POST', `/api/skills/backups/${bid}/label`, { label: '基准稳定版' });
      ok(label.j.backup?.label === '基准稳定版', `(34) 备份改名 → label 生效`);
      const prev = await api('POST', '/api/skills/backups/cleanup/preview', { keepN: 1 });
      ok(prev.status === 200 && Array.isArray(prev.j.toDelete) && prev.j.total === baks.length, `(35) 一键清理预览 → 200 且 total 等于现有备份数（dry-run·不改库）`);
      const afterPrev = (await api('GET', '/api/skills/backups')).j.backups || [];
      ok(afterPrev.length === baks.length, `   清理预览确实没动备份（仍 ${baks.length} 条）`);
      const star404 = await api('POST', '/api/skills/backups/__no_such__/star', { starred: true });
      ok(star404.status === 404, `(36) 收藏不存在的备份 → 404`);
      const rget = await api('GET', '/api/skills/backups/retention');
      ok(rget.status === 200 && typeof rget.j.policy?.enabled === 'boolean', `(37) 读自动清理策略 → 200`);
      const rset = await api('POST', '/api/skills/backups/retention', { enabled: true, keepN: 5 });
      ok(rset.j.policy?.enabled === true && rset.j.policy?.keepN === 5, `(38) 设自动清理策略 → 回显已更新`);
      await api('POST', '/api/skills/backups/retention', { enabled: false }); // 还原默认关
    }

    // ===== 第四组：共享技能库 /shared（模块G·开发文档 §九）真打整条 HTTP 链 =====
    // 价值：regression「模块G·共享技能③」走 runRoute 只跑中间件链（覆盖 403/200 鉴权语义），但**路由是否真注册进 dist、
    //   401 守卫、各端点 JSON 形状、订阅开关持久、共享技能不漏进私有库**只有真 spawn dist 才验得到
    //   （血泪：加了路由只跑 npm test 没 build→旧 dist 没路由→真机 404「检测请求没成功」）。静态令牌＝内置管理员，
    //   这里测不出 403（无权限）那一路——已由 regression runRoute 全链钉死；本组专攻：注册+401+管理员CRUD+订阅+隔离+形状。
    console.log('\n【四】共享技能库 /shared（模块G）：注册+401+管理员CRUD+订阅开关+不漏进私有库');
    {
      const noTok = await fetch(BASE + '/api/skills/shared');
      ok(noTok.status === 401, `(39) 无令牌 GET /shared → 401（路由已注册且守卫·非 404·破"旧 dist 没路由"陷阱）`);
      const s0 = await api('GET', '/api/skills/shared');
      ok(s0.status === 200 && Array.isArray(s0.j.skills), `(40) 管理员 GET /shared → 200 且有 skills 数组`);
      ok(s0.j.subscribed === true, `(41) 订阅默认开（subscribed=true·与模块C 同口径）`);
      ok(s0.j.skills.length === 0, `(42) 共享库初始为空（零回归基线：不加键→所有用户走原路径）`);

      const cr = await api('POST', '/api/skills/shared', {
        name: '标准报价单生成', category: '销售', triggers: '报价单\n标准报价',
        prompt: '你是报价专员，按公司标准模板为客户生成正式报价单。',
      });
      ok(cr.status === 200 && cr.j.skill?.id, `(43) 管理员建共享技能 → 200`);
      const sid = cr.j.skill?.id;
      const s1 = await api('GET', '/api/skills/shared');
      ok(s1.j.skills.length === 1 && names(s1.j.skills).includes('标准报价单生成'), `(44) 建后 GET /shared 含该技能（计数=1）`);

      const priv = await api('GET', '/api/skills');
      ok(!names(priv.j.skills).includes('标准报价单生成'), `(45) ★共享技能绝不漏进私有库列表（保留键隔离）`);

      const sub0 = await api('GET', '/api/skills/shared/subscription');
      ok(sub0.status === 200 && sub0.j.subscribed === true, `(46) GET /shared/subscription → 200 默认开`);
      const subOff = await api('POST', '/api/skills/shared/subscription', { subscribed: false });
      ok(subOff.j.subscribed === false, `(47) 退订 → subscribed=false`);
      ok((await api('GET', '/api/skills/shared')).j.subscribed === false, `   退订持久（GET /shared 回显 false）`);
      const subOn = await api('POST', '/api/skills/shared/subscription', { subscribed: true });
      ok(subOn.j.subscribed === true, `(48) 重订 → subscribed=true`);

      const up = await api('PUT', `/api/skills/shared/${sid}`, { prompt: '升级版报价话术 v2' });
      ok(up.status === 200 && up.j.skill?.prompt === '升级版报价话术 v2', `(49) 管理员改共享技能 → 200 指令已更新`);
      const en = await api('POST', `/api/skills/shared/${sid}/enabled`, { enabled: false });
      ok(en.status === 200 && en.j.skill?.enabled === false, `(50) 停用共享技能 → 200 enabled=false`);
      await api('POST', `/api/skills/shared/${sid}/enabled`, { enabled: true });
      const pin = await api('POST', `/api/skills/shared/${sid}/pinned`, { pinned: true });
      ok(pin.status === 200 && pin.j.skill?.pinned === true, `(51) 置顶共享技能(常驻恒列) → 200 pinned=true`);

      const del = await api('DELETE', `/api/skills/shared/${sid}`);
      ok(del.status === 200 && del.j.ok === true, `(52) 管理员删共享技能 → 200`);
      ok((await api('GET', '/api/skills/shared')).j.skills.length === 0, `(53) 删后共享库计数归零`);
    }

    // ===== 第五组：岗位推荐技能目录 /recommend-catalog（用户 2026-06-30「仅管理员可改」）真打整条 HTTP 链 =====
    // 价值：与【四】同理——regression runRoute 已钉死 403/200 鉴权语义（含非管理员写 403 那一路），
    //   本组专攻只有真 spawn dist 才验得到的：路由真注册进 dist（破"旧 dist 没路由→404"陷阱）、401 守卫、
    //   GET 回 {skills,hidden} 形状、管理员增改删 + 隐藏名单持久、自定义条目绝不漏进私有库列表。
    //   静态令牌＝内置管理员，故这里走的是 200（写）那一路。
    console.log('\n【五】岗位推荐技能目录 /recommend-catalog（仅管理员可改）：注册+401+管理员增改删+隐藏名单+不漏进私有库');
    {
      const noTok = await fetch(BASE + '/api/skills/recommend-catalog');
      ok(noTok.status === 401, `(54) 无令牌 GET /recommend-catalog → 401（路由已注册且守卫·非 404）`);
      const r0 = await api('GET', '/api/skills/recommend-catalog');
      ok(r0.status === 200 && Array.isArray(r0.j.skills) && Array.isArray(r0.j.hidden), `(55) 管理员 GET → 200 且回 {skills[],hidden[]} 形状`);
      ok(r0.j.skills.length === 0 && r0.j.hidden.length === 0, `(56) 目录初始：无自定义条目、无隐藏（零回归基线）`);

      // 带「富层」(能力/编排/知识/模板)新增——用户 2026-06-30「岗位推荐编辑页要和在用技能一样」：
      //   新编辑器能填这四层，真打 HTTP 必须验证它们经 POST→落库→GET 原样回来（否则装齐只剩提示词空壳）。
      const cr = await api('POST', '/api/skills/recommend-catalog', {
        name: '客服·标准应答流程', category: '客服', triggers: '应答\n客服话术',
        prompt: '你是客服专员，按统一口径应答客户咨询。',
        knowledge: '退换货政策全文：7 天无理由……', templates: '【应答模板】您好，关于您的问题……',
        capabilities: ['make_document', 'web_search'], steps: ['先核对订单状态', '再按统一口径应答', '最后登记工单'],
      });
      ok(cr.status === 200 && cr.j.skill?.id, `(57) 管理员新增自定义推荐条目（带富层）→ 200`);
      const rid = cr.j.skill?.id;
      const r1 = await api('GET', '/api/skills/recommend-catalog');
      ok(r1.j.skills.length === 1 && names(r1.j.skills).includes('客服·标准应答流程'), `(58) 建后 GET 含该条目（计数=1）`);
      const got = r1.j.skills.find((s) => s.name === '客服·标准应答流程') || {};
      ok(got.knowledge === '退换货政策全文：7 天无理由……' && got.templates === '【应答模板】您好，关于您的问题……', `(58b) ★富层·知识/模板经 HTTP 原样回来`);
      ok(JSON.stringify(got.capabilities) === JSON.stringify(['make_document', 'web_search']) && JSON.stringify(got.steps) === JSON.stringify(['先核对订单状态', '再按统一口径应答', '最后登记工单']), `(58c) ★富层·能力/编排经 HTTP 原样回来`);

      const priv = await api('GET', '/api/skills');
      ok(!names(priv.j.skills).includes('客服·标准应答流程'), `(59) ★自定义推荐条目绝不漏进私有库列表（保留键隔离）`);

      const up = await api('PUT', `/api/skills/recommend-catalog/${rid}`, { description: '统一应答口径，含退换货话术。' });
      ok(up.status === 200 && up.j.skill?.description === '统一应答口径，含退换货话术。', `(60) 管理员改自定义条目 → 200 描述已更新`);
      ok(up.j.skill?.knowledge === '退换货政策全文：7 天无理由……' && JSON.stringify(up.j.skill?.capabilities) === JSON.stringify(['make_document', 'web_search']), `(60b) ★只改描述·富层不被误删（部分 patch 安全）`);

      const hid = await api('POST', '/api/skills/recommend-catalog/hidden', { hidden: ['客户接待·首席专家', '客户接待·首席专家', '  '] });
      ok(hid.status === 200 && Array.isArray(hid.j.hidden) && hid.j.hidden.length === 1 && hid.j.hidden[0] === '客户接待·首席专家', `(61) 设隐藏名单 → 200 去重去空后落库`);
      ok((await api('GET', '/api/skills/recommend-catalog')).j.hidden[0] === '客户接待·首席专家', `   隐藏名单持久（GET 回显）`);

      const del = await api('DELETE', `/api/skills/recommend-catalog/${rid}`);
      ok(del.status === 200 && del.j.ok === true, `(62) 管理员删自定义条目 → 200`);
      const rEnd = await api('GET', '/api/skills/recommend-catalog');
      ok(rEnd.j.skills.length === 0, `(63) 删后自定义条目计数归零`);
      ok(rEnd.j.hidden[0] === '客户接待·首席专家', `(64) 删自定义条目不影响隐藏名单（仍在）`);
    }

    // ===== 第六组：一键补齐 /autofill 真服务接线（路由注册 + 走到 autofillSkillFields + bootstrap 注入的 llmComplete 透传新超时签名）=====
    // 用户真机点「一键补齐」报「引擎调用超时(>20s)」——根因是补齐和"匹配判定"共用了一个 20s 超时。修复把补齐改走 180s 重活路径。
    //   超时值本身由 regression 的「超时分流」单元门禁逐字钉死（捕获传给 llmComplete 的 opts.timeoutMs===SKILL_AUTOFILL_TIMEOUT_MS）；
    //   这里在 dist 级真 HTTP 上证「这条路由真注册、真走到 autofillSkillFields、真穿过改了签名的 bootstrap 注入 llmComplete」不破。
    //   隔离 harness 没配任何对话模型 → 必然短路到「未配置可用对话模型」400（诚实错·绝不假装补齐成功），正好端到端验通整条接线。
    console.log('\n【六】一键补齐 /autofill：路由注册 + 鉴权 + 走到 autofillSkillFields（无模型→诚实 400）');
    {
      const r = await fetch(BASE + '/api/skills/autofill', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'x', prompt: 'y' }) });
      ok(r.status === 401, `(65) 无令牌 POST /autofill → 401（路由已注册且守卫·非 404·破"旧 dist 没路由"陷阱·实际 ${r.status}）`);
      const af = await api('POST', '/api/skills/autofill', { name: '招商话术', prompt: '写一段加盟招商说辞。' });
      ok(af.status === 400, `(66) 带令牌但本账号没配对话模型 → 400（真走到 autofillSkillFields·穿过改了签名的 bootstrap llmComplete·实际 ${af.status}）`);
      ok(/未配置|对话模型/.test(af.j?.error || ''), `(67) 400 的 error 诚实点名「未配置对话模型」（绝不假装补齐成功）`);
    }

    // ===== 第七组（T117）：⚡ 快捷菜单开一次 + 发送同一句 ＝ 判定只问模型 1 次（判定结果缓存·真服务真计数）=====
    // 卡面口径：「打开⚡菜单后发送同句，后端 llmComplete 调用 1 次」。
    // 为什么必须在**另起一个隔离实例**里跑：判定缓存与熔断器都是**进程级**状态，而上面【一】~【六】在「没配对话模型」
    //   的状态下反复打过 /recall——每次都是一次判定失败，滑窗两次即熔断 2 分钟（match-cache 的既有语义）。
    //   若沿用同一个进程，本组的判定会被熔断直接跳过，量到的就不是「缓存省了一次」而是「熔断压根没问」——假绿。
    //   故这里自起第二个隔离实例（独立临时数据根 + 空闲端口 + 桩模型），跑完就地收摊，绝不影响上面任何一组。
    // 为什么要真起一个桩模型：判定走的是 bootstrap 注入的 llmComplete → 引擎 → 服务商 /chat/completions，
    //   只有在**服务商那一端**数请求，数到的才是「llmComplete 到底真问了几次模型」，而不是读源码猜。
    // ★铁律 0 自检也一并钉住：缓存绝不是「把判定省掉」——换一句话必须照旧真问模型（见最后一条断言）。
    console.log('\n【七】T117 判定缓存：⚡ 菜单开一次 + 发送同句 → 模型判定只发生 1 次（另起隔离实例·桩模型真计数）');
    {
      const http = await import('node:http');
      const JUDGE_MARK = '你是技能匹配器'; // 判定提示词的首句（skills/store.ts computeLlmOverride 拼的那段）——桩据此把「判定请求」与「正常对话请求」分开数
      let judgeCalls = 0, mainCalls = 0;
      const sseChunk = (delta, finish) =>
        `data: ${JSON.stringify({ id: 'cmpl-stub', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      const mock = http.createServer((mreq, mres) => {
        if (mreq.method === 'GET' && mreq.url?.endsWith('/models')) { // 保存服务商时的连通性探测
          mres.writeHead(200, { 'Content-Type': 'application/json' });
          mres.end(JSON.stringify({ data: [{ id: 'judge-stub' }] }));
          return;
        }
        if (mreq.method !== 'POST' || !mreq.url?.includes('/chat/completions')) { mres.writeHead(404); mres.end(); return; }
        let mbody = '';
        mreq.on('data', (c) => (mbody += c));
        mreq.on('end', () => {
          const isJudge = mbody.includes(JUDGE_MARK);
          if (isJudge) judgeCalls++; else mainCalls++;
          // 判定那一路必须回**非空**判定（[{"i":0,"r":"高"}]）：空表会触发 store 的「向量复核」再走一遍嵌入，
          //   本组要量的是「问了几次模型」，不该把本机嵌入那条路也卷进来。
          mres.writeHead(200, { 'Content-Type': 'text/event-stream' });
          mres.write(sseChunk({ role: 'assistant', content: isJudge ? '[{"i":0,"r":"高"}]' : '好的。' }, null));
          mres.write(sseChunk({}, 'stop'));
          mres.write('data: [DONE]\n\n');
          mres.end();
        });
      });
      const mockPort = await freePort();
      await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));

      const PORT2 = await freePort();
      const BASE2 = `http://127.0.0.1:${PORT2}`;
      const TOKEN2 = 'e2e-skills-t117-' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
      const H2 = { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN2}` };
      const dataRoot2 = mkdtempSync(path.join(tmpdir(), 'owl-e2e-skills-t117-'));
      const appData2 = path.join(dataRoot2, 'app');
      const agentData2 = path.join(dataRoot2, 'agent');
      fs.mkdirSync(appData2, { recursive: true });
      fs.mkdirSync(agentData2, { recursive: true });
      writeFileSync(path.join(appData2, '.token'), TOKEN2, 'utf8');
      const child2 = spawn(process.execPath, [DIST_ENTRY], {
        cwd: BACKEND_ROOT,
        env: {
          ...process.env,
          OWLAGENT_APP_DATA: appData2,
          OWLAGENT_AGENT_DATA: agentData2,
          OWLAGENT_PORT: String(PORT2),
          OWLAGENT_HOST: '127.0.0.1',
          OWLAGENT_PUBLIC_MODE: '',
          OWLAGENT_AUTOSTART_MM: '0', // 本组只量判定次数，不必把本机语音/识图服务也拉起来
        },
        stdio: 'ignore',
      });
      let child2Exited = false;
      child2.on('exit', () => { child2Exited = true; });
      const teardown2 = () => {
        try { if (!child2Exited) child2.kill(); } catch { /* ignore */ }
        try { mock.close(); } catch { /* ignore */ }
        try { rmSync(dataRoot2, { recursive: true, force: true }); } catch { /* ignore */ }
      };
      try {
        const api2 = async (m, p, b) => {
          const r = await fetch(BASE2 + p, { method: m, headers: H2, body: b ? JSON.stringify(b) : undefined });
          let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
          return { status: r.status, j };
        };
        const ready2 = await waitReady(BASE2, 40000);
        ok(ready2, `(68) T117 专用隔离实例起活（端口 ${PORT2}·独立临时数据根）`);
        if (ready2) {
          const pr = await api2('POST', '/api/models/providers', {
            type: 'openai-compatible', name: '判定桩模型', baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'fake', models: ['judge-stub'],
          });
          const pid = pr.j?.provider?.id;
          await api2('POST', '/api/models/default', { providerId: pid, model: 'judge-stub' });
          await api2('POST', '/api/skills/recall/policy', { method: 'llm' }); // 出厂默认本就是 llm，这里显式钉一次，别让默认值变动把本组悄悄绕过
          const sk = await api2('POST', '/api/skills', {
            name: '栏目邀约话术官', category: '销售', triggers: '栏目邀约', prompt: '你是栏目邀约专员，按话术打磨邀约说辞。',
          });
          ok(!!pid && sk.status === 200, `(69) 桩模型已配为默认对话模型 + 建好一条待判定技能`);

          const Q7 = '帮我把栏目邀约话术再打磨一版';
          ok(judgeCalls === 0, `(70) 基线：还没问过模型（judgeCalls=${judgeCalls}）`);

          // ① ⚡ 快捷菜单：前端 SkillQuickMenu 打的就是 POST /api/skills/recall（草稿原文）
          const rc = await api2('POST', '/api/skills/recall', { text: Q7 });
          const hitNames = (rc.j?.matches || []).map((m) => m.skill?.name || m.name);
          ok(judgeCalls === 1, `(71) ⚡ 菜单开一次 → 真问模型 1 次（judgeCalls=${judgeCalls}）`);
          ok(hitNames.includes('栏目邀约话术官'), `(72) 判定结论真被采用（matches 含该技能：${hitNames.join('、') || '空'}）`);

          // ② 发送**同一句**：走真正的对话链路 POST /api/chat（autoInject 在这条路上带 5s 首响预算）。
          //    只读到作业起步那几个事件就够——autoInject 是在 spawn 作业**之前**就 await 完的，
          //    收到 job/skills 事件即证明这一轮的技能判定已经完整走过一遍。
          let sawJob = false, jobId = '', appliedReasons = [];
          const resp = await fetch(BASE2 + '/api/chat', {
            method: 'POST', headers: H2,
            body: JSON.stringify({ messages: [{ role: 'user', content: Q7 }], convId: 't117-same-sentence' }),
          });
          if (resp.status === 200 && resp.body) {
            const reader = resp.body.getReader();
            const dec = new TextDecoder();
            let buf = '';
            const deadline = Date.now() + 25000;
            try {
              while (Date.now() < deadline) {
                const { done, value } = await reader.read();
                if (done) break;
                buf += dec.decode(value, { stream: true });
                for (const line of buf.split('\n')) {
                  if (!line.startsWith('data:')) continue;
                  try {
                    const ev = JSON.parse(line.slice(5).trim());
                    if (ev.type === 'job') { sawJob = true; jobId = ev.jobId || ''; }
                    if (ev.type === 'skills') appliedReasons = (ev.applied || []).map((x) => x.reason || '');
                  } catch { /* 半行/非 JSON：下一片再拼 */ }
                }
                if (sawJob && appliedReasons.length) break;
              }
            } catch { /* 读流中断不影响下面的计数断言 */ }
            try { await reader.cancel(); } catch { /* ignore */ }
          }
          ok(sawJob, `(73) 发送同句真走到了对话链路（收到作业起始事件）`);
          ok(judgeCalls === 1, `★(74) T117 命门：⚡ 菜单 + 发送同句合计**只问模型 1 次**（judgeCalls=${judgeCalls}）`);
          ok(
            appliedReasons.some((s) => /对话模型判定相关/.test(s)),
            `(75) 这一轮注入的是**缓存里那份模型判定**、不是回落关键词/向量的结果（理由：${appliedReasons.join('｜') || '空'}）`,
          );
          if (jobId) await api2('POST', `/api/chat/jobs/${jobId}/cancel`, {}); // 只验判定次数，作业不必真跑完；就地收摊不留在飞进程

          // ③ 铁律 0 反证：缓存只是「同句不重复问」，绝不是把判定这条能力掐掉——换一句话必须照旧真问模型。
          await api2('POST', '/api/skills/recall', { text: '再帮我看看这个季度的回款计划怎么排' });
          ok(judgeCalls === 2, `(76) 换一句话照旧真问模型（judgeCalls=${judgeCalls}）——缓存只省重复、绝不少判一次`);
          console.log(`    [桩模型账] 判定请求 ${judgeCalls} 次 / 正常对话请求 ${mainCalls} 次`);
        }
      } finally {
        teardown2(); // 无论断言过不过，第二实例与桩服务都必须收干净（绝不把临时进程/临时目录留给下一支脚本）
      }
    }

    console.log(`\n==== 技能·真服务E2E：${pass} 通过 / ${fail} 失败 ====`);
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

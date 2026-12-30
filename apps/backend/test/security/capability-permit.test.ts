// RWR-S03 · 能力授予（后端）：构造器合同 + 目录能力声明完整性 + 接线源码闸。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPermit, buildUserScopedPermit, declaredCapabilities, type CapabilityPermit } from '../../src/runtime/capability-permit.js';
import { TOOL_CATALOG } from '../../src/tools/catalog.js';

test('构造器：默认各段未启用（零回归）、字段齐全、过期时间有界', () => {
  const p: CapabilityPermit = buildPermit();
  assert.strictEqual(p.fs.enabled, false);
  assert.strictEqual(p.net.enabled, false);
  assert.strictEqual(p.procs.enabled, false);
  assert.ok(p.expires_at > Date.now() && p.expires_at <= Date.now() + 24 * 3600_000);
  const q = buildPermit({ fs: { enabled: true, roots: ['D:/工作区'] }, net: { enabled: true, allow_domains: ['example.com'] } });
  assert.strictEqual(q.fs.enabled, true);
  assert.deepStrictEqual(q.fs.roots, ['D:/工作区']);
  assert.deepStrictEqual(q.net.allow_domains, ['example.com']);
});

test('目录能力声明：文件/联网/进程类单元都声明了 caps；取值只在 fs/net/proc', () => {
  const withCaps = TOOL_CATALOG.filter((u) => (u as { caps?: string[] }).caps?.length);
  assert.ok(withCaps.length >= 10, `至少 10 个单元声明能力，实际 ${withCaps.length}`);
  for (const u of withCaps) {
    for (const c of (u as { caps?: string[] }).caps || []) assert.ok(['fs', 'net', 'proc'].includes(c), `${u.id}:${c}`);
  }
  // 抽查：命令执行类必有 proc；联网搜索类必有 net；写文件类必有 fs
  const cmd = TOOL_CATALOG.find((u) => u.tools.includes('run_command')) as { caps?: string[] };
  assert.ok(cmd?.caps?.includes('proc'), 'run_command 单元须声明 proc');
  const web = TOOL_CATALOG.find((u) => u.tools.includes('web_search')) as { caps?: string[] };
  assert.ok(web?.caps?.includes('net'), 'web_search 单元须声明 net');
  const wr = TOOL_CATALOG.find((u) => u.tools.includes('write_file')) as { caps?: string[] };
  assert.ok(wr?.caps?.includes('fs'), 'write_file 单元须声明 fs');
  assert.deepStrictEqual(declaredCapabilities('no-such-unit'), []);
});

test('接线源码闸：payload 下发许可合同；cli 注入 policy；引擎三处收口（fsafety/net/procutil）', () => {
  const routes = fs.readFileSync(new URL('../../src/chat/routes.ts', import.meta.url), 'utf8');
  assert.ok(routes.includes('capabilityPermit: buildUserScopedPermit('), '对话 payload 下发许可合同（T102 公开模式按本人目录收口）');
  const cap = fs.readFileSync(new URL('../../src/runtime/capability-permit.ts', import.meta.url), 'utf8');
  assert.ok(
    cap.includes("if (!isPublicMode() || input.role === 'admin') return buildPermit("),
    '本地模式 / 管理员必须回缺省 permit（零回归第一行）',
  );
  const rpa = fs.readFileSync(new URL('../../src/rpa/routes.ts', import.meta.url), 'utf8');
  assert.ok(rpa.includes('capabilityPermit: buildUserScopedPermit('), 'RPA 能力负载同款下发许可合同');
  // 安装与清理由对话/RPA 共用的 capability_permit 承担；run_chat_payload 的包装仍须接入它。
  const cli = fs.readFileSync(new URL('../../../../engine/owlagent_engine/cli.py', import.meta.url), 'utf8') + '\n' +
    fs.readFileSync(new URL('../../../../engine/owlagent_engine/cli_chat.py', import.meta.url), 'utf8') + '\n' +
    fs.readFileSync(new URL('../../../../engine/owlagent_engine/capability_permit.py', import.meta.url), 'utf8');
  assert.ok(cli.includes('req.get("capabilityPermit")') && cli.includes('policy.set_permit(permit)'), 'cli 读 capabilityPermit 注入 policy');
  assert.ok(cli.includes('@_capability_permit_round') && cli.includes('apply_capability_permit(req)') && cli.includes('clear_capability_permit()'), '对话主体必须在文件处理前安装并在所有出口清理许可');
  const fsafety = fs.readFileSync(new URL('../../../../engine/owlagent_engine/fsafety.py', import.meta.url), 'utf8');
  assert.ok(fsafety.includes('_cp.check_path("write"'), 'fsafety 写路径收口过能力层');
  assert.ok(fsafety.includes('_cp.check_path("read"'), 'fsafety 读路径同样收口过能力层（T102）');
  const net = fs.readFileSync(new URL('../../../../engine/owlagent_engine/net.py', import.meta.url), 'utf8');
  assert.ok(net.includes('_cp.check_net(url)'), 'net.is_safe_url 叠加能力层（授予域）');
  const proc = fs.readFileSync(new URL('../../../../engine/owlagent_engine/procutil.py', import.meta.url), 'utf8');
  assert.ok(proc.includes('_policy_gate(cmd)'), 'procutil 子进程收口过能力层');
});

// T102 · 公开模式文件能力卡构造器：本地 / 管理员逐字节零回归；公开模式普通同事收进本人四个目录。
test('T102 能力卡：本地模式与管理员回缺省（fs 未启用）；公开模式普通用户四个授予根全在本人目录下', () => {
  const saved = process.env.OWLAGENT_PUBLIC_MODE;
  const savedAppData = process.env.OWLAGENT_APP_DATA;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-t102-permit-'));
  try {
    process.env.OWLAGENT_APP_DATA = tmp;
    const args = { role: 'user', profileDir: 'u-zhang-3f2a9c', username: 'zhang', convRoot: path.join(tmp, 'workspace', 'conv-1'), filesRoot: path.join(tmp, 'files') };

    // ① 本地桌面模式（没开公开模式）：普通用户也是缺省 permit —— 用户放权的「本机文件全权」一字不减
    delete process.env.OWLAGENT_PUBLIC_MODE;
    assert.strictEqual(buildUserScopedPermit(args).fs.enabled, false, '本地模式普通用户必须回缺省 permit');

    // ② 公开模式 + 管理员：同样缺省（管理员照旧全权）
    process.env.OWLAGENT_PUBLIC_MODE = '1';
    assert.strictEqual(buildUserScopedPermit({ ...args, role: 'admin' }).fs.enabled, false, '管理员必须回缺省 permit');

    // ③ 公开模式 + 普通同事：fs 段开、四个根、读写都在（写能力绝不被本卡收成只读）
    const p = buildUserScopedPermit(args);
    assert.strictEqual(p.fs.enabled, true);
    assert.strictEqual(p.fs.roots.length, 4, '四个授予根：会话工作区 / 交付夹 / 上传暂存 / 媒体库');
    assert.ok(p.fs.actions.includes('read') && p.fs.actions.includes('write'), '读写都要给（铁律 0：不因本卡把写收成只读）');
    const seg = (x: string): string => x.split('\\').join('/').toLowerCase();
    assert.ok(seg(p.fs.roots[0]).endsWith('/workspace/conv-1'), '第一个根＝本次会话工作区');
    assert.ok(p.fs.roots.slice(1).every((r) => seg(r).includes('zhang') || seg(r).includes('u-zhang-3f2a9c')), '其余三个根必须都带本人段');
    assert.ok(!p.fs.roots.some((r) => seg(r).includes('u-li-') || seg(r).includes('/deliveries/li')), '绝不能把别人的目录塞进授予根');

    // ④ 没有会话工作区（如 RPA 本地态传 null）：只给三个根，绝不塞空串
    const noConv = buildUserScopedPermit({ ...args, convRoot: null });
    assert.strictEqual(noConv.fs.roots.length, 3);
    assert.ok(noConv.fs.roots.every((r) => !!r));
  } finally {
    if (saved === undefined) delete process.env.OWLAGENT_PUBLIC_MODE; else process.env.OWLAGENT_PUBLIC_MODE = saved;
    if (savedAppData === undefined) delete process.env.OWLAGENT_APP_DATA; else process.env.OWLAGENT_APP_DATA = savedAppData;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

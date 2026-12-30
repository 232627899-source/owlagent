// P0 加固件门禁（T11/T14/T31/T33/T71/T42·2026-09-03《升级优化开发方案》）：
// 逐件钉住关键行为源码在位——删了或改坏即红。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (rel: string): string => fs.readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('T31 企微媒体秒级回执：附件一到位立刻应一声（不再让人对着无声通道干等）', () => {
  const src = read('../../src/channels/wecom-gateway.ts');
  assert.ok(src.includes('已收到您的图片/文件，正在处理'), '必须有秒级回执文案');
  assert.ok(/isAttachmentMsg[\s\S]{0,400}buildRespondText\('📎/.test(src), '回执必须挂在附件分支、收到即发');
});

test('T33 短窗同文重发合并：同人同文 5 分钟窗内只答一次（msgid 去重拦不住的新 id 重发）', () => {
  const src = read('../../src/channels/wecom-gateway.ts');
  assert.ok(src.includes('seenResend'), '必须有独立的重发合并 Map');
  assert.ok(src.includes('rtxt:'), '合并键必须是 同通道×同人×同文');
  assert.ok(src.includes('300_000'), '窗口 5 分钟（窗口外再发＝新指令，正常受理）');
});

test('T71 密钥健康巡检：6 小时一轮真发 /models，401/403 判密钥失效', async () => {
  const src = read('../../src/models/health.ts');
  assert.ok(src.includes('patrolKeys') && src.includes('keyHealthStatus'), '巡检与状态查询必须存在');
  assert.ok(src.includes('resp.status === 401 || resp.status === 403'), '401/403 必须判密钥失效');
  const routes = read('../../src/models/routes.ts');
  assert.ok(routes.includes("r.get('/key-health'"), '必须有 GET /key-health（管理员）');
  assert.ok(/startKeyHealthPatrol\(store, \(username\) => accounts\?\.findByUsername\(username\)\?\.role\)/.test(routes), '路由装配即按账号角色启动巡检，公开部署的非管理员不获得内网权限');
  const store = read('../../src/models/store.ts');
  assert.ok(store.includes('usernames(): string[]'), 'store 必须能枚举配置过模型的用户');

  // ★T108：主钥坏了会让 getApiKey 静默返回 undefined、整轮巡检把所有通道 continue 跳过（看着正常其实全瘫）——
  //   自检项必须在，且必须走告警总线亮给人看。
  assert.ok(src.includes('保险库可解') && src.includes("providerId: '__vault__'"), '巡检必须含「保险库可解」自检项');
  assert.ok(src.includes('selfTest()'), '自检必须真调 vault.selfTest（不是写死 ok）');
  assert.ok(src.includes("alerts.raise('vault:self-test'"), '自检失败必须进告警总线');
  const vaultSrc = read('../../src/core/vault.ts');
  assert.ok(/code === 'ENOENT'/.test(vaultSrc), '只有 ENOENT 才准生成新钥（EACCES/EBUSY 绝不覆盖一把还活着的主钥）');
  assert.ok(vaultSrc.includes('.corrupt-') && vaultSrc.includes('renameSync'), '主钥损坏必须原样保留原件为 .corrupt-*');
  assert.ok(vaultSrc.includes('.bak'), '必须写主密钥备份（主钥只此一份＝任何文件事故都让全部密文永久报废）');
  assert.ok(/KEY_HEX\s*=\s*\/\^\[0-9a-fA-F\]\{64\}\$\//.test(vaultSrc), '主钥必须校验十六进制字符集（只判长度会放过 64 个 z）');
  const boot = read('../../src/server/bootstrap.ts');
  assert.ok(boot.includes('setActiveVault(vault)'), '保险库必须注册成真源（代理/VPN 凭据要用同一把主钥）');
  assert.ok(boot.indexOf('new Vault(') < boot.indexOf('initProxyConfig('), '保险库必须先于代理/VPN 初始化，否则它们拿到的是 undefined');
  assert.equal(boot.split('new Vault(').length - 1, 1, '全进程只准 new 一个 Vault（第二次构造会把刚保留的 .corrupt-* 再处理一遍）');
});

test('T42 VPN 节点质量巡检：连接期间每 5 分钟探活，状态可查', () => {
  const src = read('../../src/net/vpn.ts');
  assert.ok(src.includes('startNodePatrol') && src.includes('probeNode'), '巡检函数必须在');
  assert.ok(src.includes('nodeProbe'), 'vpnStatus 必须透出探活结果');
  assert.ok(src.includes('节点可能已宕'), '探活失败必须主动告警换节点');
});

test('T14 启动页超时自救：45 秒还没就绪就给出三条出路，绝不让用户干等到怀疑死机', async () => {
  const src = read('../../src/server/bootstrap.ts');
  assert.ok(src.includes('启动比平时慢'), '必须有超时自救提示');
  const { platformHints } = await import('../../src/core/platform/hints.js');
  assert.equal(platformHints('win32').restart, '双击「停止 OwlAgent.cmd」，再双击「启动 OwlAgent.cmd」重启一次', '自救路径必须点名重启动作');
  assert.equal(platformHints('win32').restartScriptMissing, '没找到启动/停止脚本（停止.cmd / 启动.cmd）——这套环境不支持一键重启，请手动重启');
  for (const p of ['darwin', 'linux'] as const) {
    const h = platformHints(p);
    assert.ok(h.restart && !/\.cmd/.test(h.restart), `${p}：不许让人去双击 Windows 的脚本`);
    for (const dir of [h.backupDirExample, h.animationDirExample]) assert.match(dir, /^\//, `${p}：示例路径不许是盘符`);
    assert.doesNotMatch(h.restartScriptMissing + h.startByHand, /\.cmd|双击/, `${p}：不许让人去双击 Windows 的脚本`);
  }
});

test('T11 崩溃取证：监督器对异常退出码当场归档现场（日志尾部+网络快照）', () => {
  const src = read('../../../../scripts/supervisor.mjs').replace(/\r\n/g, '\n');
  assert.ok(src.includes('diagnostics'), '必须归档到 diagnostics/');
  // T97：判据搬进 scripts/supervisor-policy.mjs（纯函数·可单测），主循环只调它——判据本身一字未改
  assert.ok(src.includes('decideRespawn('), '归档/重启判据必须走 supervisor-policy.mjs 的纯函数（可单测）');
  const pol = read('../../../../scripts/supervisor-policy.mjs').replace(/\r\n/g, '\n');
  // T11（2026-09-05 改写）：原断言钉的是旧判据 `code !== 0 && code !== 1`。本任务把它收紧成 `code !== 0`——
  //   卡片验收要「14 天内每次 exit≠0 都有对应取证目录」，旧判据会把一键重启(71) 与来路不明的 1 整整漏掉。
  //   「重启一次别收一条告警」这条噪声顾虑改由新增的 notify 位承担（取证照留、告警不发），能力只增不减。
  assert.ok(pol.includes('const archive = code !== 0;'), '归档口径必须是「非干净退出就取证」');
  assert.ok(!pol.includes('code !== 0 && code !== 1'), '旧判据必须已被收紧（否则 71/1 两档永远没有取证目录）');
  assert.ok(pol.includes('notify'), '告警口径必须与归档口径分开（一键重启：留证不告警）');
  assert.ok(pol.includes("'restart'"), '一键重启必须单独成档');
  assert.ok(pol.includes('code === 78'), '配置错 78 必须有「不自动重启」分支');
  assert.ok(pol.includes('stall'), '事件循环卡死必须有专属分支（认旗不认码）');
  assert.ok(src.includes('3221226505'), 'fail-fast 码必须带解读（0xC0000409）');
});

test('T11 崩溃取证补全：退出码分档（70/71/78/86）+ 小转储 + 报告搬移 + 启动页静态记录', () => {
  const idx = read('../../src/index.ts');
  // ① 退出码分档：致命 70（启动失败与未捕获致命异常两条路径）、一键重启 71
  assert.ok(idx.includes('process.exit(70)'), '致命异常必须退 70（与一键重启 71、配置错 78 分档）');
  assert.ok(idx.includes('process.exitCode = 70'), '启动失败也是致命档 70');
  assert.ok(!/process\.exit\(1\)/.test(idx), '致命路径不许再退 1——1 与 Windows 强杀撞码，分不清是谁');
  assert.ok(idx.includes("reason === 'restart-backend' ? 71"), '一键重启必须走专属码 71');
  assert.ok(idx.includes("'loop-stall' ? 86"), '看门狗 86 一字不动');
  const sysr = read('../../src/chat/system-routes.ts');
  assert.ok(sysr.includes('process.exit(71)'), '一键重启的保底路径也走 71');
  assert.ok(!/process\.exit\(1\)/.test(sysr), '系统路由里不许再有裸 exit(1)');
  // ② 监督器取证层：小转储注册、报告搬移、启动页静态记录、告警只在 notify 档排
  const sup = read('../../../../scripts/supervisor.mjs').replace(/\r\n/g, '\n');
  for (const k of ['registerLocalDumps(', 'moveFatalReports(', 'collectFatalReports(', 'last-exit.js', 'decision.notify', 'archiveDirName(', 'sceneHeadline(']) {
    assert.ok(sup.includes(k), `supervisor.mjs 缺 T11 取证件：${k}`);
  }
  // ③ 取证层本体存在且带三道保命闸（HKCU 级 / 小转储 / 可整条关掉）
  const fx = read('../../../../scripts/supervisor-forensics.mjs').replace(/\r\n/g, '\n');
  for (const k of ['LocalDumps', 'DumpType', 'OWLAGENT_WER_DUMPS', 'HKCU']) {
    assert.ok(fx.includes(k), `supervisor-forensics.mjs 缺关键项：${k}`);
  }
  // ④ 转储与致命报告绝不出本机（可能含内存快照 / 整段环境变量），但现场说明照常进包
  const zip = read('../../src/core/zip.ts');
  assert.ok(zip.includes(".dmp") && zip.includes('diagnostics'), '备份排除表必须挡住 .dmp 与 diagnostics 里的 report.*.json');
});

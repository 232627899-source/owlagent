/* 离线回归测试：网关管理（模块18 / 权限 gateways）——锁定核心映射逻辑：
   外部通道 → 网关条目能力矩阵（库存状态 vs 真在线如实分层·OA-20260819-03）、按用户隔离、
   重启只认有常驻网关且可停可拉的通道、不可重启诚实不伪造。
   运行：cd apps/backend && npx tsx _gateways_routes_test.ts  （临时脚本，跑完即删，不进 dist） */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { ChannelsStore } from './src/channels/store.js';
import { Vault } from './src/core/vault.js';
import {
  mapChannelsToGateways,
  toGateway,
  RESTART_PLACEHOLDER_REASON,
  canRestartGateway,
  restartUnavailableReason,
  restartOneGateway,
  restartAllGatewayLoops,
  type GatewayRuntime,
} from './src/gateways/routes.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-gateways-'));
const vault = new Vault(dir);
const store = new ChannelsStore(dir, vault);

// mock 运行时（live/attempting 可控 + 记录调用顺序）
function mkRuntime(init: { live?: boolean; attempting?: boolean } = {}) {
  const calls: string[] = [];
  const rt: GatewayRuntime = {
    startLoop: (wk, id) => calls.push(`start:${wk}:${id}`),
    stopLoop: (wk, id) => calls.push(`stop:${wk}:${id}`),
    isLive: () => init.live === true,
    isAttempting: () => init.attempting === true,
  };
  return { rt, calls };
}

// 构造：alice 两个通道（telegram 凭据类、wechat 扫码类），bob 一个通道
const tg = store.create('alice', { platform: 'telegram', name: 'TG网关', credentials: { botToken: 'X' } })!;
const wx = store.create('alice', { platform: 'wechat', name: '我的微信' })!;
store.create('bob', { platform: 'telegram', name: 'bobTG', credentials: { botToken: 'Y' } });

// 1) 映射：alice 通道 → 网关条目数一致
const aGw = mapChannelsToGateways(store.list('alice').channels, {}, 'alice');
check('alice maps to 2 gateways', aGw.length === 2);

// 2) 条目字段：id/name/platform/platformLabel/enabled 正确
const gTg = aGw.find((g) => g.id === tg.id)!;
check('gateway has matching id', !!gTg);
check('gateway name passthrough', gTg.name === 'TG网关');
check('gateway platform passthrough', gTg.platform === 'telegram');
check('gateway platformLabel passthrough', gTg.platformLabel === 'Telegram');
check('gateway enabled passthrough', gTg.enabled === true);

// 3) ★ 库存状态透出 + 展示档如实分层：configured 通道 → status=configured / displayStatus=configured
check('status passthrough (configured)', gTg.status === 'configured');
check('displayStatus configured', gTg.displayStatus === 'configured');
const gWx = aGw.find((g) => g.id === wx.id)!;
check('wechat gateway status=unconfigured', gWx.status === 'unconfigured');
check('wechat displayStatus=unconfigured', gWx.displayStatus === 'unconfigured');

// 4) ★ 库存 connected 但无运行时/无循环 → 展示档「已配置待接入」绝不挂绿（OA-20260819-03 核心）
store.setStatus('alice', tg.id, 'connected');
store.setStatus('alice', wx.id, 'error', 'boom');
const aGw2 = mapChannelsToGateways(store.list('alice').channels, {}, 'alice');
const gTg2 = aGw2.find((g) => g.id === tg.id)!;
check('★ 库存 connected 原样透出（可溯源）', gTg2.status === 'connected');
check('★ 无运行时 → displayStatus 已配置待接入（不挂绿）', gTg2.displayStatus === 'configured');
check('★ 无常驻网关 → 无双能力', gTg2.supportsHealth === false && gTg2.supportsRestart === false);
const gWxErr = aGw2.find((g) => g.id === wx.id)!;
check('库存 error → displayStatus 已断开', gWxErr.displayStatus === 'disconnected');
check('lastError passthrough', gWxErr.lastError === 'boom');

// 5) ★ 按用户隔离：bob 只看到自己的 1 个网关、看不到 alice 的
const bGw = mapChannelsToGateways(store.list('bob').channels, {}, 'bob');
check('★ bob isolated (1 gateway)', bGw.length === 1);
check('★ bob cannot see alice gateway', !bGw.some((g) => g.id === tg.id || g.id === wx.id));
check('bob gateway name', bGw[0].name === 'bobTG');

// 6) toGateway 纯函数：单条映射不含明文凭据相关字段（只有约定字段）
const keys = Object.keys(toGateway(store.list('alice').channels[0], {}, 'alice')).sort().join(',');
check(
  'gateway shape (no credential fields)',
  keys ===
    'connectedAt,displayStatus,enabled,id,lastError,lastHeartbeat,live,name,platform,platformLabel,restartReason,runtime,status,supportsHealth,supportsRestart',
);

// 7) 空用户：无通道 → 空网关列表
check('empty user → 0 gateways', mapChannelsToGateways(store.list('nobody').channels, {}, 'nobody').length === 0);

// 8) ★ 无常驻网关平台重启诚实：reason 文案存在且明确"待引擎接入"，绝不伪造已重启
check('★ restart placeholder honest', RESTART_PLACEHOLDER_REASON.includes('引擎') && RESTART_PLACEHOLDER_REASON.includes('待'));
check('restart reason non-empty', RESTART_PLACEHOLDER_REASON.length > 10);

// 9) ★ 真重启·可否重启判定：有运行时 + 启用 + 有循环可停可拉（live/attempting/库存connected）
const cw = store.create('carol', { platform: 'wechat', name: 'carol微信' })!;
store.setStatus('carol', cw.id, 'connected');
const cwPub = () => store.list('carol').channels.find((c) => c.id === cw.id)!;
const liveSt = { live: true, attempting: false };
check('★ live wechat CAN restart', canRestartGateway(cwPub(), true, liveSt) === true);
check('库存 connected 无循环（可拉起复活）CAN restart', canRestartGateway(cwPub(), true, { live: false, attempting: false }) === true);

// 无运行时平台（telegram，库存 connected）不可重启（无循环可停可拉）
const tgPub = store.list('alice').channels.find((c) => c.id === tg.id)!;
check('★ no-runtime CANNOT restart (even if stored connected)', canRestartGateway(tgPub, false, undefined) === false);
check('no-runtime reason = engine placeholder', restartUnavailableReason(tgPub, false) === RESTART_PLACEHOLDER_REASON);

// 库存 error 且不在跑（alice wx）不可重启 + 诚实提示含"扫码"
const wxPub = store.list('alice').channels.find((c) => c.id === wx.id)!;
check('errored idle wechat CANNOT restart', canRestartGateway(wxPub, true, { live: false, attempting: false }) === false);
check('not-connected reason mentions 扫码', restartUnavailableReason(wxPub, true).includes('扫码'));

// 停用的微信不可重启 + 诚实提示含"停用"
store.setEnabled('carol', cw.id, false);
check('disabled wechat CANNOT restart', canRestartGateway(cwPub(), true, liveSt) === false);
check('disabled reason mentions 停用', restartUnavailableReason(cwPub(), true).includes('停用'));
store.setEnabled('carol', cw.id, true); // 复原 enabled（status 仍 connected）

// 10) ★ 真重启调用钩子：mock 记录调用顺序——必须 stop 在 start 之前（停旧→拉新）
const { rt, calls } = mkRuntime({ live: true });
const r1 = restartOneGateway({ wechat: rt }, 'carol', cwPub());
check('★ restartOne ok + restarted=1', r1.ok === true && r1.restarted === 1);
check('★ restartOne stop THEN start', calls.join(',') === `stop:carol:${cw.id},start:carol:${cw.id}`);

// 空 runtimes → 即便通道库存 connected 也回 ok:false + reason（诚实，不伪造）
const r1none = restartOneGateway({}, 'carol', cwPub());
check('restartOne without runtime → ok:false + reason', r1none.ok === false && !!r1none.reason);

// 不可重启通道（库存 error 且不在跑的 alice wx）→ restartOne 不调用钩子、回诚实 reason
const { rt: rtIdle, calls: idleCalls } = mkRuntime({ live: false, attempting: false });
const r1bad = restartOneGateway({ wechat: rtIdle }, 'alice', wxPub);
check('restartOne on errored-idle → ok:false, no hook calls', r1bad.ok === false && idleCalls.length === 0);

// 11) ★ 重启全部：carol 1 个可重启 → restarted=1、钩子各调一次
calls.length = 0;
const rAll = restartAllGatewayLoops({ wechat: rt }, 'carol', store.list('carol').channels);
check('★ restartAll carol restarted=1', rAll.ok === true && rAll.restarted === 1);
check('restartAll called hooks twice (stop+start)', calls.length === 2);

// alice 无可重启通道（tg 无运行时、wx 库存 error 不在跑）→ ok:false, restarted:0
const rAllAlice = restartAllGatewayLoops({ wechat: rtIdle }, 'alice', store.list('alice').channels);
check('★ restartAll alice none → ok:false, restarted:0', rAllAlice.ok === false && rAllAlice.restarted === 0);

// 清理临时目录
fs.rmSync(dir, { recursive: true, force: true });

console.log('ALL', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);

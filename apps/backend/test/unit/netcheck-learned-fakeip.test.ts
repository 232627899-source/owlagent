/* 认出各家代理软件自己的替身地址段（2026-09-25·本机实测）：这台电脑把钉钉、百度、谷歌、企微、飞书全解析成 198.20.0.x，
   不在标准的 198.18.0.0/15 里——网络自检与通道断线提醒都认不出是代理软件接管，只能说一句笼统的「没连上」。钉死：
   ① 至少三个域名、分属至少两家公司被解析进同一个 /16 → 认作替身地址段；只有同一家公司的几个域名挤在一起不算；
   ② 自检跑一趟就认出本机的段，结论说得清「替身地址」；换回正常解析后再跑一趟，认定随之撤掉；
   ③ 通道断线提醒先跑自检再查这个通道的域名（先认段、再判），不再漏认。只是诊断用，任何安全闸都不看它。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { isFakeIp, sharedFakePrefixes, runNetCheck, NET_TARGETS } from '../../src/core/netcheck.js';
import { GatewayOutageWatch, OUTAGE_ALERT_AFTER_MS } from '../../src/gateways/outage-watch.js';
import type { GatewayRuntime } from '../../src/gateways/routes.js';
import type { PublicChannel } from '../../src/channels/store.js';

const ALL_198_20 = (h: string): string[] => [`198.20.0.${(h.length * 7) % 250}`];

test('同一个 /16 挤进了几家互不相干的公司＝替身地址段；只有同一家公司的不算', () => {
  const probes = NET_TARGETS.map((t) => ({ host: t.host, ips: ALL_198_20(t.host) }));
  assert.deepEqual(sharedFakePrefixes(probes), ['198.20']);
  const tencentOnly = [
    { host: 'ilinkai.weixin.qq.com', ips: ['183.3.1.1'] },
    { host: 'openws.work.weixin.qq.com', ips: ['183.3.2.2'] },
    { host: 'www.qq.com', ips: ['183.3.3.3'] },
    { host: 'api.dingtalk.com', ips: ['47.94.1.1'] },
  ];
  assert.deepEqual(sharedFakePrefixes(tencentOnly), [], '腾讯自家几台挤在一个 /16 很正常');
  assert.deepEqual(sharedFakePrefixes([{ host: 'api.dingtalk.com', ips: ['9.9.1.1'] }, { host: 'open.feishu.cn', ips: ['9.9.2.2'] }]), [], '只有两个域名不够');
});

test('自检跑一趟就认出本机的段、结论说得清；换回正常解析再跑一趟，认定撤掉', async () => {
  const r = await runNetCheck({
    lookup: async (h) => ALL_198_20(h),
    handshake: async (h) => { if (h === 'api.dingtalk.com') throw new Error('timeout'); return 'ok'; },
  });
  assert.ok(r.probes.every((p) => p.fakeIp), '落在段里的目标都补标上');
  assert.match(r.conclusion, /198\.20\.0\.\d+ 这种替身地址/);
  assert.equal(isFakeIp('198.20.77.1'), true, '单个域名的判断也认得这个段');
  await runNetCheck({ lookup: async (h) => [`${10 + h.length}.${h.length}.1.1`], handshake: async () => 'ok' });
  assert.equal(isFakeIp('198.20.77.1'), false, '不再成立就撤掉');
  assert.equal(isFakeIp('198.18.0.1'), true, '标准段照旧认');
});

test('通道断线提醒：先跑自检、再查这个通道的域名', async () => {
  const order: string[] = [];
  let now = 1_000_000_000;
  const rt: GatewayRuntime = {
    startLoop: () => {}, stopLoop: () => {}, isLive: () => false, isAttempting: () => true, connectedAt: () => undefined, lastHeartbeat: () => undefined,
  };
  const chan = { id: 'ch-0001-abcdef', platform: 'dingtalk', platformLabel: '钉钉', authMethod: 'credentials', name: '销售群机器人', status: 'connected',
    enabled: true, hasCredentials: true, requireMention: false, createdAt: 1, updatedAt: 1 } as PublicChannel;
  const w = new GatewayOutageWatch({
    store: { list: () => ({ channels: [chan] }) },
    runtimes: { dingtalk: rt },
    keys: () => ['admin'],
    raise: () => {},
    clear: () => {},
    now: () => now,
    netCheck: async () => { order.push('自检'); return ''; },
    fakeIpOf: async () => { order.push('查域名'); return true; },
  });
  await w.check();
  now += OUTAGE_ALERT_AFTER_MS;
  await w.check();
  assert.deepEqual(order, ['自检', '查域名']);
});

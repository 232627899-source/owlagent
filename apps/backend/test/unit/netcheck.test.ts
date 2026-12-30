/* 网络自检（core/netcheck.ts）：把 2026-09-20 那次真机断案固化成可重跑的判断。
   命门只有两条——**别把话说满**（没有对照就不许说「不是断网」）和**永不抛**（自检失败绝不连累提醒）。
   全部真跑纯函数 + 注入的假 IO：不发一次真握手、不查一次真域名。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isFakeIp, classifyError, verdictText, probeHost, summarize, runNetCheck,
  cachedNetCheck, resetNetCheckCache, type HostProbe, type NetTarget,
} from '../../src/core/netcheck.js';

/** 造一条结果（只写关心的那几格）。 */
function pb(p: Partial<HostProbe> & { label: string }): HostProbe {
  return { host: `${p.label}.example`, control: false, ips: [], fakeIp: false, verdict: 'ok', detail: '', ms: 1, ...p };
}

test('替身地址：只认 198.18.0.0/15，边界一个不多一个不少', () => {
  for (const ip of ['198.18.0.1', '198.18.255.255', '198.19.0.1', '198.19.255.254']) assert.equal(isFakeIp(ip), true, ip);
  for (const ip of ['198.17.255.255', '198.20.0.1', '8.8.8.8', '127.0.0.1', '', 'x', '::1']) assert.equal(isFakeIp(ip), false, ip);
});

test('出错归类：真机那条「不是加密数据」要认得出，别的各归各位', () => {
  // 用户这台电脑上真实报出来的那一条（被中间软件接管却没接好）
  assert.equal(classifyError('write EPROTO 383D0000:error:0A0000C6:SSL routines:tls_get_more_records:packet length too long'), 'garbled');
  assert.equal(classifyError('140:error:1408F10B:SSL routines:wrong version number'), 'garbled');
  assert.equal(classifyError('connect ECONNREFUSED 127.0.0.1:443'), 'refused');
  assert.equal(classifyError('timeout'), 'timeout');
  assert.equal(classifyError('connect ETIMEDOUT 1.2.3.4:443'), 'timeout');
  assert.equal(classifyError('unable to verify the first certificate'), 'cert');
  assert.equal(classifyError('getaddrinfo ENOTFOUND nowhere.invalid'), 'dns-fail');
  assert.equal(classifyError('说不出来的毛病'), 'error');
  assert.equal(classifyError(''), 'error');
  // 每一类都得有一句人话（缺一句就是界面上出现空白）
  for (const v of ['ok', 'garbled', 'refused', 'timeout', 'cert', 'dns-fail', 'error'] as const) {
    assert.ok(verdictText(v).length > 0, v);
  }
});

test('测一个目标：查到的地址、替身标记、成败归类都对；域名查不到也照样握手给结论', async () => {
  const t: NetTarget = { host: 'openws.work.weixin.qq.com', label: '企业微信' };
  const good = await probeHost(t, { lookup: async () => ['101.91.22.57'], handshake: async () => 'weixin.qq.com' });
  assert.equal(good.verdict, 'ok');
  assert.equal(good.fakeIp, false);
  assert.deepEqual(good.ips, ['101.91.22.57']);

  const tun = await probeHost(t, {
    lookup: async () => ['198.18.0.36'],
    handshake: async () => { throw new Error('write EPROTO ... packet length too long'); },
  });
  assert.equal(tun.verdict, 'garbled');
  assert.equal(tun.fakeIp, true, '解析到替身地址就得标出来');

  // 查域名失败不算致命：握手那一步才是结论（查不到时握手通常也会失败，但绝不能因为查不到就不测）
  const noDns = await probeHost(t, {
    lookup: async () => { throw new Error('ENOTFOUND'); },
    handshake: async () => 'weixin.qq.com',
  });
  assert.equal(noDns.verdict, 'ok');
  assert.deepEqual(noDns.ips, []);

  // 握手抛的不是 Error 也不许炸
  const weird = await probeHost(t, { lookup: async () => [], handshake: async () => { throw 'unexpected'; } });
  assert.equal(typeof weird.verdict, 'string');
});

test('结论：有的通有的不通才敢说「不是断网」；全不通只说「多半断网」', () => {
  assert.match(summarize([]), /没测成/);

  const allOk = summarize([pb({ label: '微信' }), pb({ label: '钉钉' })]);
  assert.match(allOk, /都连得通/);
  assert.doesNotMatch(allOk, /代理|直连/, '都通的时候不许乱指代理软件');

  const allBad = summarize([
    pb({ label: '微信', verdict: 'timeout' }),
    pb({ label: '对照点', control: true, verdict: 'timeout' }),
  ]);
  assert.match(allBad, /全都连不上/);
  assert.doesNotMatch(allBad, /不是断网/, '全都不通时绝不许说「不是断网」——那是没有凭据的话');

  const mixed = summarize([
    pb({ label: '钉钉' }),
    pb({ label: '对照点', control: true }),
    pb({ label: '企业微信', verdict: 'garbled', ips: ['198.18.0.36'], fakeIp: true }),
    pb({ label: '飞书', verdict: 'garbled' }),
  ]);
  assert.match(mixed, /不是断网/, '有通有不通＝铁证');
  assert.match(mixed, /钉钉/);
  assert.match(mixed, /企业微信/);
  assert.match(mixed, /198\.18\.0\.36/, '把替身地址原样报出来（看的人能自己核对）');
  assert.match(mixed, /直连/, '要告诉人怎么办');

  // 真机那一幕：**连得通的那个也被解析成了替身地址**——这时绝不许说「它把不通的那几个解析成了替身地址」
  //   （听的人会以为「有替身地址＝坏」，照着改也改不好）。要说准：全都被接管，差别在被送上了哪条线路。
  const allFake = summarize([
    pb({ label: '钉钉', ips: ['198.18.0.65'], fakeIp: true }),
    pb({ label: '微信', verdict: 'garbled', ips: ['198.18.0.63'], fakeIp: true }),
    pb({ label: '企业微信', verdict: 'garbled', ips: ['198.18.0.64'], fakeIp: true }),
  ]);
  assert.match(allFake, /不是断网/);
  assert.match(allFake, /全都.*接管|连得通的那个也一样/, '必须点明「连得通的那个也被接管了」');
  assert.match(allFake, /哪条线路|坏线路/, '要把真正的差别说出来：被送上了哪条线路');
  assert.doesNotMatch(allFake, /它把微信、企业微信的域名解析成了/, '不许把「有替身地址」说成不通的原因');
  assert.match(allFake, /直连/);
  // 同一种毛病不许把同一句话抄好几遍
  assert.equal((allFake.match(/回来的不是正常加密数据/g) || []).length <= 1, true, '同一类毛病合成一句说');

  // 有通有不通、但毛病不是「被接管」那一类：不许硬扣到代理软件头上
  const mildMixed = summarize([pb({ label: '钉钉' }), pb({ label: '飞书', verdict: 'timeout' })]);
  assert.match(mildMixed, /不是断网/);
  assert.doesNotMatch(mildMixed, /虚拟网卡/, '超时这类毛病不许直接判成代理软件接管');
});

test('跑一遍：目标全测到、有结论、某个目标炸了也不连累整趟', async () => {
  const targets: NetTarget[] = [
    { host: 'a.example', label: '甲' },
    { host: 'b.example', label: '乙' },
    { host: 'c.example', label: '对照点', control: true },
  ];
  const r = await runNetCheck({
    targets,
    lookup: async (h) => (h === 'b.example' ? ['198.18.0.9'] : ['1.2.3.4']),
    handshake: async (h) => { if (h === 'b.example') throw new Error('SSL routines:packet length too long'); return 'ok.example'; },
  });
  assert.equal(r.probes.length, 3);
  assert.equal(r.probes.filter((p) => p.verdict === 'ok').length, 2);
  assert.ok(r.conclusion.includes('乙'), '结论里得点名不通的那个');
  assert.ok(r.at > 0);
});

test('缓存：5 分钟内共用同一份（别为每条提醒都去握一遍手），清掉之后才重测', async () => {
  resetNetCheckCache();
  let calls = 0;
  const targets: NetTarget[] = [{ host: 'a.example', label: '甲' }];
  const deps = { targets, lookup: async () => ['1.2.3.4'], handshake: async () => { calls += 1; return 'ok'; } };
  const first = await cachedNetCheck(deps);
  const second = await cachedNetCheck(deps);
  assert.equal(calls, 1, '第二次得用缓存，绝不再握一次手');
  assert.equal(second.at, first.at);
  resetNetCheckCache();
  await cachedNetCheck(deps);
  assert.equal(calls, 2, '清掉缓存之后「再测一次」必须是真的重测');
  resetNetCheckCache();
});

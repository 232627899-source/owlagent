// C25-E · channels/wechat-ilink.ts 补测（此前零测试）。
// 个人微信「扫码登录」的协议客户端。与企微那支同款两条命门：轮询抖动一律当等待、
// 凭据字段多形态兜底。另加一条本文件独有的：**必带请求头 iLink-App-ClientVersion: 1**——
// 少了它扫码后会一直不确认（源码注释里写明这是修复点），漏了没人会报错，只会「扫了没反应」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchWeixinQrcode, pollWeixinStatus } from '../../src/channels/wechat-ilink.js';

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response> | never) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const real = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? input);
    calls.push({ url, init });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { calls, restore: () => { (globalThis as unknown as { fetch: typeof fetch }).fetch = real; } };
}
const json = (o: unknown, status = 200): Response =>
  new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
const headerOf = (init: RequestInit | undefined, name: string): string | undefined =>
  (init?.headers as Record<string, string> | undefined)?.[name];

test('C25·微信取码①成功：ret=0 且两个字段都在 → 取回二维码标识与内容链接', async () => {
  const s = stubFetch(() => json({ ret: 0, qrcode: 'QR-1', qrcode_img_content: 'https://example.invalid/q/QR-1' }));
  try {
    const r = await fetchWeixinQrcode();
    assert.equal(r.qrcode, 'QR-1', '二维码标识（轮询用）');
    assert.equal(r.qrcodeUrl, 'https://example.invalid/q/QR-1', '二维码内容链接（前端渲染成码）');
    assert.equal(s.calls[0]!.init?.method, 'POST', '取码是 POST');
    assert.ok(s.calls[0]!.init?.signal, '带超时哨（防挂起连接堵死通道队列）');
    assert.equal(JSON.parse(String(s.calls[0]!.init?.body)).local_token_list.length, 0, '首次不带本地令牌');
  } finally { s.restore(); }
});

test('C25·微信取码②localTokens 参数原样带进请求体（换号/复用登录态那条路径）', async () => {
  const s = stubFetch(() => json({ ret: 0, qrcode: 'Q', qrcode_img_content: 'u' }));
  try {
    await fetchWeixinQrcode(['tok-a', 'tok-b']);
    assert.deepEqual(JSON.parse(String(s.calls[0]!.init?.body)).local_token_list, ['tok-a', 'tok-b'], '本地令牌一条不少地带上');
  } finally { s.restore(); }
});

test('C25·微信取码③失败分支：HTTP 非 200 / ret 非 0 / 缺字段 都抛人话错误，且不把响应正文抖出来', async () => {
  let s = stubFetch(() => json({}, 503));
  try {
    await assert.rejects(() => fetchWeixinQrcode(), /微信取码失败：HTTP 503/, 'HTTP 错误带状态码');
  } finally { s.restore(); }
  for (const body of [{ ret: 1, qrcode: 'Q', qrcode_img_content: 'u' }, { ret: 0, qrcode: 'Q' }, { ret: 0, qrcode_img_content: 'u' }]) {
    s = stubFetch(() => json(body));
    try {
      await assert.rejects(() => fetchWeixinQrcode(), /响应异常/, `${JSON.stringify(body)} 应判失败`);
    } finally { s.restore(); }
  }
});

test('C25·微信轮询①★必带 iLink-App-ClientVersion: 1（少了它扫码后一直不确认——源码里写明的修复点）', async () => {
  const s = stubFetch(() => json({ status: 'wait' }));
  try {
    await pollWeixinStatus('QR-1');
    assert.equal(headerOf(s.calls[0]!.init, 'iLink-App-ClientVersion'), '1', '★这个请求头删了，用户扫了码也永远等不到确认');
    assert.equal(s.calls[0]!.init?.method, 'GET', '轮询是 GET');
    assert.ok(s.calls[0]!.url.includes(encodeURIComponent('QR-1')), '二维码标识走 encodeURIComponent');
    assert.ok(s.calls[0]!.init?.signal, '带 30s 超时哨（略短于对方 35s 长轮询，到点返回 waiting 让前端继续轮）');
  } finally { s.restore(); }
});

test('C25·微信轮询②五态映射：wait→waiting、scaned→scanned、expired→expired、confirmed/带令牌→confirmed', async () => {
  const cases: Array<[unknown, string]> = [
    [{ status: 'wait' }, 'waiting'],
    [{ status: 'scaned' }, 'scanned'],
    [{ status: 'scanned' }, 'scanned'],
    [{ status: 'expired' }, 'expired'],
    [{ status: 'invalid' }, 'expired'],
    [{ status: 'timeout' }, 'expired'],
    [{ status: 'confirmed' }, 'confirmed'],
    [{}, 'waiting'],
  ];
  for (const [body, want] of cases) {
    const s = stubFetch(() => json(body));
    try {
      assert.equal((await pollWeixinStatus('Q')).phase, want, `${JSON.stringify(body)} → ${want}`);
    } finally { s.restore(); }
  }
});

test('C25·微信轮询③confirmed 带回登录令牌；昵称按 nickname → nick_name → ilink_user_id 逐级兜底', async () => {
  const cases: Array<[Record<string, unknown>, string | undefined]> = [
    [{ status: 'confirmed', bot_token: 'BT-1', nickname: '小王' }, '小王'],
    [{ status: 'confirmed', bot_token: 'BT-1', nick_name: '小李' }, '小李'],
    [{ status: 'confirmed', bot_token: 'BT-1', ilink_user_id: 'U-9' }, 'U-9'],
  ];
  for (const [body, nick] of cases) {
    const s = stubFetch(() => json(body));
    try {
      const r = await pollWeixinStatus('Q');
      assert.equal(r.phase, 'confirmed', 'confirmed');
      assert.equal(r.token, 'BT-1', '登录令牌带回');
      assert.equal(r.nickname, nick, `昵称兜底应取到 ${nick}`);
    } finally { s.restore(); }
  }
  // 状态字段还没变、但令牌已经下来了 → 也算确认（真机上这两件不总是同一拍到）
  const s = stubFetch(() => json({ status: 'wait', token: 'T-2' }));
  try {
    const r = await pollWeixinStatus('Q');
    assert.equal(r.phase, 'confirmed', '★只要拿到令牌就算登录成功，不等状态字段追上来');
    assert.equal(r.token, 'T-2', '顶层 token 别名也认');
  } finally { s.restore(); }
});

test('C25·微信轮询④抖动一律当等待：HTTP 500 / 坏 JSON / 网络抛错 / 超时 都返回 waiting 且不抛', async () => {
  const scenarios: Array<[string, () => Response | never]> = [
    ['HTTP 500', () => json({}, 500)],
    ['坏 JSON', () => new Response('not json', { status: 200 })],
    ['网络抛错', () => { throw new Error('ECONNRESET'); }],
    ['超时', () => { const e = new Error('aborted'); e.name = 'TimeoutError'; throw e; }],
  ];
  for (const [name, h] of scenarios) {
    const s = stubFetch(h);
    try {
      assert.equal((await pollWeixinStatus('Q')).phase, 'waiting', `★${name} 必须当「还在等」（长轮询超时是常态，不是错误）`);
    } finally { s.restore(); }
  }
});

test('C25·微信轮询⑤状态别名：state / qrcode_status 两种键名都要认（真机上见过的形态）', async () => {
  for (const body of [{ state: 'scaned' }, { qrcode_status: 'scaned' }]) {
    const s = stubFetch(() => json(body));
    try {
      assert.equal((await pollWeixinStatus('Q')).phase, 'scanned', `${JSON.stringify(body)} 应认出「已扫」`);
    } finally { s.restore(); }
  }
});

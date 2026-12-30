// C25-E · channels/wecom-qc.ts 补测（此前零测试）。
// 企业微信「扫码取码 → 轮询状态」的协议客户端。它的两条命门：
//  ① 轮询期间的任何抖动（超时、502、坏 JSON）都必须当「还在等」，绝不把用户的扫码流程打断成报错；
//  ② 凭据字段名是真机反推来的，多字段兜底一支都不能少——少一支就是某种真机形态下扫了码却拿不到凭据。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchWecomQrcode, pollWecomScan } from '../../src/channels/wecom-qc.js';

/** 假 fetch：按 URL 返回预置响应，并记下每次请求的 URL 与请求头。 */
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

test('C25·企微取码①成功：取回 scode 与二维码链接，且请求带超时哨（挂起的连接不许堵死登录流程）', async () => {
  const s = stubFetch(() => json({ data: { scode: 'SC-abc', auth_url: 'https://example.invalid/qc/c?s=SC-abc' } }));
  try {
    const r = await fetchWecomQrcode();
    assert.equal(r.scode, 'SC-abc', 'scode 原样带出（后续轮询靠它）');
    assert.equal(r.authUrl, 'https://example.invalid/qc/c?s=SC-abc', '二维码链接原样带出（前端渲染成码）');
    assert.equal(s.calls.length, 1, '只发一次请求');
    assert.ok(s.calls[0]!.url.includes('source=owlagent'), '默认 source＝owlagent');
    assert.ok(s.calls[0]!.init?.signal, '★带 AbortSignal 超时哨（2026-08-30 全链补齐的那道）');
  } finally { s.restore(); }
});

test('C25·企微取码②source 参数被正确转义（含中文/特殊字符也不会把 URL 拼坏）', async () => {
  const s = stubFetch(() => json({ data: { scode: 'x', auth_url: 'https://e.invalid/a' } }));
  try {
    await fetchWecomQrcode('我的 助手&x=1');
    assert.ok(!s.calls[0]!.url.includes('&x=1&'), 'URL 里不许出现未转义的 & 参数注入');
    assert.ok(s.calls[0]!.url.includes(encodeURIComponent('我的 助手&x=1')), 'source 走 encodeURIComponent');
  } finally { s.restore(); }
});

test('C25·企微取码③失败分支：HTTP 非 200 / 缺字段 都抛人话错误，且错误里不带任何响应正文（防凭据泄进日志）', async () => {
  let s = stubFetch(() => json({}, 502));
  try {
    await assert.rejects(() => fetchWecomQrcode(), /企微取码失败：HTTP 502/, 'HTTP 502 → 带状态码的人话');
  } finally { s.restore(); }
  s = stubFetch(() => json({ data: { scode: 'only-scode' } }));
  try {
    await assert.rejects(() => fetchWecomQrcode(), /缺少 scode\/auth_url/, '缺 auth_url → 明确指出缺什么');
  } finally { s.restore(); }
  s = stubFetch(() => json({ data: { auth_url: 'https://e.invalid/a' } }));
  try {
    await assert.rejects(() => fetchWecomQrcode(), /缺少 scode\/auth_url/, '缺 scode → 同样明确');
  } finally { s.restore(); }
});

test('C25·企微轮询①五态映射：init→waiting、scan→scanned、expire→expired、带凭据→confirmed', async () => {
  const cases: Array<[unknown, string]> = [
    [{ data: { status: 'init' } }, 'waiting'],
    [{ data: { status: 'scaned' } }, 'scanned'],
    [{ data: { status: 'confirm' } }, 'scanned'],
    [{ data: { status: 'success' } }, 'scanned'],
    [{ data: { status: 'expired' } }, 'expired'],
    [{ data: { status: 'invalid' } }, 'expired'],
    [{ data: { status: 'timeout' } }, 'expired'],
    [{ data: { status: 'fail' } }, 'expired'],
    [{ data: { status: 'error' } }, 'expired'],
    [{ data: {} }, 'waiting'],
    [{}, 'waiting'],
  ];
  for (const [body, want] of cases) {
    const s = stubFetch(() => json(body));
    try {
      const r = await pollWecomScan('SC-1');
      assert.equal(r.phase, want, `响应 ${JSON.stringify(body)} 应判 ${want}，实得 ${r.phase}`);
    } finally { s.restore(); }
  }
});

test('C25·企微轮询②真机校准形态：凭据嵌在 bot_info 下（小写 botid）也要取得到 —— 这是真机日志确认过的成功形态', async () => {
  const s = stubFetch(() => json({ data: { status: 'success', bot_info: { botid: 'BOT123456789', secret: 'SEC-xyz', nickname: '小助手' } } }));
  try {
    const r = await pollWecomScan('SC-1');
    assert.equal(r.phase, 'confirmed', '★取到凭据即 confirmed（这才是扫码真正成功）');
    assert.equal(r.botId, 'BOT123456789', 'botId 从 bot_info.botid 取到');
    assert.equal(r.secret, 'SEC-xyz', 'secret 取到');
    assert.equal(r.nickname, '小助手', '昵称取到');
  } finally { s.restore(); }
});

test('C25·企微轮询③★多字段兜底一支都不许少：顶层字段、驼峰、别名各形态都要认（协议一变就靠它们扛）', async () => {
  const forms: Array<Record<string, unknown>> = [
    { status: 'success', bot_id: 'B1', secret: 'S1' },
    { status: 'success', botid: 'B1', bot_secret: 'S1' },
    { status: 'success', botId: 'B1', botSecret: 'S1' },
    { status: 'success', ai_bot_id: 'B1', bot_token: 'S1' },
    { status: 'success', aibotid: 'B1', token: 'S1' },
    { status: 'success', bot_info: { bot_id: 'B1', secret: 'S1' } },
    { status: 'success', bot_info: { botId: 'B1', botSecret: 'S1' } },
  ];
  for (const d of forms) {
    const s = stubFetch(() => json({ data: d }));
    try {
      const r = await pollWecomScan('SC-1');
      assert.equal(r.phase, 'confirmed', `形态 ${JSON.stringify(d)} 应判 confirmed`);
      assert.equal(r.botId, 'B1', `形态 ${JSON.stringify(d)} 的 botId 应取到`);
      assert.equal(r.secret, 'S1', `形态 ${JSON.stringify(d)} 的 secret 应取到`);
    } finally { s.restore(); }
  }
});

test('C25·企微轮询④只有一半凭据 → 绝不当 confirmed（存空凭据比没存更糟：通道会一直连不上却显示已配好）', async () => {
  for (const d of [{ status: 'success', bot_id: 'B1' }, { status: 'success', secret: 'S1' }]) {
    const s = stubFetch(() => json({ data: d }));
    try {
      const r = await pollWecomScan('SC-1');
      assert.notEqual(r.phase, 'confirmed', `${JSON.stringify(d)} 凭据不全 → 不许 confirmed`);
      assert.equal(r.phase, 'scanned', '按「已扫待确认」处理，前端继续轮询');
    } finally { s.restore(); }
  }
});

test('C25·企微轮询⑤抖动一律当等待：HTTP 500 / 坏 JSON / 网络抛错 / 超时 都返回 waiting 且不抛', async () => {
  const scenarios: Array<[string, () => Response | never]> = [
    ['HTTP 500', () => json({}, 500)],
    ['坏 JSON', () => new Response('<html>网关错误</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })],
    ['网络抛错', () => { throw new Error('ECONNRESET'); }],
    ['超时', () => { const e = new Error('The operation was aborted'); e.name = 'TimeoutError'; throw e; }],
  ];
  for (const [name, h] of scenarios) {
    const s = stubFetch(h);
    try {
      const r = await pollWecomScan('SC-1');
      assert.equal(r.phase, 'waiting', `★${name} 必须当「还在等」，绝不把用户的扫码流程打断（实得 ${r.phase}）`);
    } finally { s.restore(); }
  }
});

test('C25·企微轮询⑥scode 走转义、请求带超时哨（参数名是 scode——用 s= 会被官方回参数错误）', async () => {
  const s = stubFetch(() => json({ data: { status: 'init' } }));
  try {
    await pollWecomScan('SC/需要+转义&x');
    const u = s.calls[0]!.url;
    assert.ok(u.includes('query_result?scode='), '★参数名必须是 scode');
    assert.ok(u.includes(encodeURIComponent('SC/需要+转义&x')), 'scode 走 encodeURIComponent');
    assert.ok(s.calls[0]!.init?.signal, '带超时哨');
  } finally { s.restore(); }
});

// 个人微信收消息循环·持续失败时的日志降噪真跑（2026-09-18·真机：本机代理软件把连接拦坏的一整夜，日志刷了 2700 行，
//   条条都是「累计1次」、从来没有「已恢复」——两个计数声明在循环里面、每一轮都被清零）。
//   真起收消息循环（只把「取一轮消息」和「等一会儿」换成假件），接住真实写出的日志逐行数：
//   连续失败 25 次只记第 1 次和第 20 次、带上真正的出错原因；恢复后记一条「已恢复」；日志里绝不出现登录令牌。
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { WechatGateway } from '../../src/channels/wechat-gateway.js';

test('连续失败 25 次：只记第 1、第 20 次（带真原因）；恢复后记一条「已恢复（此前累计失败 25 次后自愈）」', async () => {
  const store = { getSession: () => ({ token: 'tok-SECRET-123' }) };
  const gw = new WechatGateway(store as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  const tlsErr = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('54790000:error:0A0000C6:SSL routines:tls_get_more_records:packet length too long'), { code: 'ERR_SSL_PACKET_LENGTH_TOO_LONG' }),
  });
  let calls = 0;
  let finish: () => void = () => {};
  const done = new Promise<void>((resolve) => { finish = resolve; });
  Object.defineProperty(gw, 'sleep', { value: async () => {} }); // 退避不真等
  Object.defineProperty(gw, 'getUpdates', {
    value: async () => {
      calls += 1;
      if (calls <= 25) throw tlsErr;
      gw.stop(); // 第 26 轮成功：取到一轮空消息，然后收工
      finish();
      return { ret: 0, msgs: [], get_updates_buf: '' };
    },
  });
  const lines: string[] = [];
  // 接住日志的同时**原样转出去（连写完回调一起）**：测试框架汇报结果也走 stdout——
  //   吞掉或漏传回调，同一文件里别的用例会整条不见（2026-09-19 在 gateway-fail-log 那份上真踩到）。
  const realErr = process.stderr.write.bind(process.stderr);
  const realOut = process.stdout.write.bind(process.stdout);
  type WriteArgs = Parameters<typeof process.stdout.write>;
  const errMock = mock.method(process.stderr, 'write', (...args: WriteArgs) => { lines.push(String(args[0])); return realErr(...args); });
  const outMock = mock.method(process.stdout, 'write', (...args: WriteArgs) => { lines.push(String(args[0])); return realOut(...args); });
  try {
    gw.startLoop('admin', 'ch-wx-0001');
    await done;
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    errMock.mock.restore();
    outMock.mock.restore();
  }
  const warns = lines.filter((l) => l.includes('(wechat-gw) getUpdates 出错'));
  assert.equal(calls, 26, '失败 25 次、第 26 次成功');
  assert.equal(warns.length, 2, `只记第 1、第 20 次（实际 ${warns.length} 条）`);
  assert.match(warns[0], /累计1次/);
  assert.match(warns[1], /累计20次/);
  assert.match(warns[0], /ERR_SSL_PACKET_LENGTH_TOO_LONG/, '带上真原因，不再只有一句 fetch failed');
  assert.match(warns[1], /持续失败中/);
  assert.equal(lines.filter((l) => l.includes('getUpdates 已恢复（此前累计失败 25 次后自愈）')).length, 1, '恢复后记一条「已恢复」');
  assert.ok(!lines.join('').includes('tok-SECRET-123'), '日志里绝不出现登录令牌');
});

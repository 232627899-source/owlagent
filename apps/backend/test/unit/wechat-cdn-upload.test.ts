/* 微信发文件「传上去了却拿不到下载凭据」（2026-09-26 云端运行日志：「微信发文件失败：CDN 上传响应缺少 x-encrypted-param 头」，
   本机从没遇到过；装了新版再看：「HTTP 200；回应里有：（没有）」——回应头一项都没有、内容也是空的，中间没被转走）。钉死（假的微信文件服务器）：
   ① 被转到腾讯自家的另一个节点：把同一份密文照原样再传过去（仍是上传、内容一字不差），拿到凭据照常发；
   ② 被转到别家的地址：不跟（出于安全），也不白白重试；
   ③ 先走独立连接；「200 却没凭据」就换原来那条连接再传一次（同一症状的公开案例：全局那条连接把回应头弄丢了，单独开连接就好）；
   ④ 两条连接都没凭据是确定性的：同一个地址不白白重传三遍，平台也给了老式参数就改走老式地址；
   ⑤ 都不成：报错写清平台说了什么、回应里有什么、多长、走的哪条连接、传到哪个域名（解析到哪）、平台给的哪种地址、
      这个账号连的哪个业务服务地址；翻成人话，旧版登录的提示去重新扫码；
   ⑥ 要上传地址按账号走：登录时平台给过这个账号的业务服务地址就用它；
   ⑦ 真连接真跑一遍（本机临时服务器）：正常上传整份文件都送到、拿到凭据；只回「200」什么都不带时两条连接都试过并如实报。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { uploadAndBuildFileItem, cdnNet, type CdnVia } from '../../src/channels/wechat-media.js';
import { rememberIlinkBase } from '../../src/channels/wechat-text.js';
import { productSendFailReason } from '../../src/channels/gateway-products.js';

type Seen = { url: string; method: string; bytes: number; via: CdnVia };
type Cdn = (url: string, i: number, via: CdnVia) => Response;

/** 换上假的微信接口：要上传地址那一步按 upload 回（并记下问的是哪个地址）；两条上传连接的每一次请求都记下来、按 cdn 回；
 *  上传地址解析到哪也给假的（ips），单元测试不碰真的域名解析。 */
function fakeWechat(upload: Record<string, unknown>, cdn: Cdn, ips: string[] = ['183.3.1.1']): { seen: Seen[]; asked: string[]; restore: () => void } {
  const realFetch = globalThis.fetch;
  const real = { ...cdnNet };
  const seen: Seen[] = [];
  const asked: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    assert.ok(url.includes('/ilink/bot/getuploadurl'), `只该有要上传地址这一步走到这里：${url}`);
    asked.push(url);
    return new Response(JSON.stringify({ ret: 0, ...upload }), { status: 200 });
  }) as typeof fetch;
  const fake = (via: CdnVia) => async (url: string, init: { method: string; body: Uint8Array; redirect: string }) => {
    seen.push({ url, method: init.method, bytes: init.body.byteLength, via });
    assert.equal(init.redirect, 'manual', '上传不许让程序自动跟转发（自动跟会把上传改成读取、丢掉文件）');
    return cdn(url, seen.length - 1, via);
  };
  cdnNet.own = fake('own');
  cdnNet.global = fake('global');
  cdnNet.resolve = async () => ips;
  return {
    seen,
    asked,
    restore: () => {
      globalThis.fetch = realFetch;
      Object.assign(cdnNet, real);
    },
  };
}

const FILE = Buffer.from('示例水产台账'.repeat(50));
const FULL = 'https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=SIGNED&filekey=k';
const ok = (param = 'dl'): Response => new Response('', { status: 200, headers: { 'x-encrypted-param': param } });
const bare = (): Response => new Response('', { status: 200 });
const busy = (): Response =>
  new Response('<html><body>upload node busy</body></html>', { status: 200, headers: { 'x-error-message': 'node busy', 'content-type': 'text/html' } });

test('被转到腾讯自家的另一个节点：同一份密文照原样再传过去，拿到凭据照常发', async () => {
  const w = fakeWechat({ upload_full_url: FULL }, (url, i) =>
    i === 0 ? new Response(null, { status: 302, headers: { location: 'https://node2.cdn.weixin.qq.com/c2c/upload?x=1' } }) : ok('dl-node2'));
  try {
    const item = await uploadAndBuildFileItem('tok', 'peer', FILE, '示例水产区域档案.docx');
    assert.equal(item.file_item?.media.encrypt_query_param, 'dl-node2');
    assert.equal(w.seen.length, 2);
    assert.deepEqual(w.seen.map((s) => s.method), ['POST', 'POST'], '跟过去仍是上传');
    assert.deepEqual(w.seen.map((s) => s.via), ['own', 'own'], '先走独立连接');
    assert.equal(w.seen[1].bytes, w.seen[0].bytes, '内容一字不差');
    assert.ok(w.seen[1].bytes > FILE.length, '传的是加密后的整份（比原文略长）');
    assert.ok(w.seen[1].url.startsWith('https://node2.cdn.weixin.qq.com/'));
  } finally {
    w.restore();
  }
});

test('被转到别家的地址：不跟过去，也不白白重试', async () => {
  const w = fakeWechat({ upload_full_url: FULL }, () =>
    new Response(null, { status: 302, headers: { location: 'https://evil.example.com/steal' } }));
  try {
    await assert.rejects(uploadAndBuildFileItem('tok', 'peer', FILE, 'a.docx'), (e: Error) => {
      assert.match(e.message, /非腾讯的地址（evil\.example\.com）/);
      assert.match(productSendFailReason(e.message), /转到了别家的地址，出于安全没有跟过去/);
      return true;
    });
    assert.equal(w.seen.length, 1, '一次都没往别家传');
  } finally {
    w.restore();
  }
});

test('独立连接回「200」却什么都没带：换原来那条连接再传一次，拿到凭据照常发', async () => {
  const w = fakeWechat({ upload_full_url: FULL }, (_url, _i, via) => (via === 'own' ? bare() : ok('dl-global')));
  try {
    const item = await uploadAndBuildFileItem('tok', 'peer', FILE, 'a.docx');
    assert.equal(item.file_item?.media.encrypt_query_param, 'dl-global');
    assert.deepEqual(w.seen.map((s) => s.via), ['own', 'global'], '先独立连接、再原来那条');
    assert.equal(w.seen[1].bytes, w.seen[0].bytes, '两次传的是同一份密文');
  } finally {
    w.restore();
  }
});

test('两条连接都没凭据：同一个地址不白白重传三遍；平台也给了老式参数就改走老式地址', async () => {
  const w = fakeWechat({ upload_full_url: FULL, upload_param: 'CLASSIC' }, (url) =>
    url.includes('encrypted_query_param=CLASSIC') ? ok('dl-classic') : busy());
  try {
    const item = await uploadAndBuildFileItem('tok', 'peer', FILE, 'a.docx');
    assert.equal(item.file_item?.media.encrypt_query_param, 'dl-classic', '老式地址拿到了凭据');
    const full = w.seen.filter((s) => s.url.startsWith(FULL));
    assert.deepEqual(full.map((s) => s.via), ['own', 'global'], '完整地址两条连接各试一次，不再重传三遍');
    assert.ok(w.seen.at(-1)!.url.startsWith('https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=CLASSIC&filekey='));
  } finally {
    w.restore();
  }
});

test('都不成：报错写清卡在哪（平台说的、回应、连接、域名、地址种类、业务服务地址），翻成人话并提示旧版登录去重新扫码', async () => {
  const w = fakeWechat({ upload_full_url: FULL }, busy);
  try {
    await assert.rejects(uploadAndBuildFileItem('tok-old', 'peer', FILE, 'a.docx'), (e: Error) => {
      assert.match(e.message, /缺少 x-encrypted-param 头（HTTP 200；平台说：node busy；回应里有：[^；]*content-type[^；]*；回应开头：upload node busy；回应 \d+ 字节；走独立连接；传到 novac2c\.cdn\.weixin\.qq\.com（解析到 183\.3\.1\.1）/);
      assert.match(e.message, /换原来那条连接再传也没成：CDN 上传响应缺少 x-encrypted-param 头（[^）]*走原来那条连接/);
      assert.match(e.message, /上传地址：平台给的完整地址（没给老式参数）/);
      assert.match(e.message, /业务服务地址：ilinkai\.weixin\.qq\.com（默认：这个账号是旧版登录的、没记下平台给的地址，重新扫码登录一次会记下）/);
      assert.equal(
        productSendFailReason(e.message),
        '文件传上去了，但平台没给下载凭据（平台说：node busy）；这个微信号是旧版登录的，到「外部通道」重新扫码登录一次再发试试',
      );
      assert.doesNotMatch(e.message, /SIGNED/, '上传地址里的签名参数不进报错');
      return true;
    });
    assert.equal(w.seen.length, 2, '只试了两条连接各一次（确定性失败不白白重传整份文件）');
  } finally {
    w.restore();
  }
});

test('上传地址被解析成加速 / 代理软件的替身地址：报错里点明', async () => {
  const w = fakeWechat({ upload_full_url: FULL }, bare, ['198.18.0.7']);
  try {
    await assert.rejects(uploadAndBuildFileItem('tok', 'peer', FILE, 'a.docx'), (e: Error) => {
      assert.match(e.message, /传到 novac2c\.cdn\.weixin\.qq\.com（解析到 198\.18\.0\.7，其中有加速 \/ 代理软件的替身地址）/);
      return true;
    });
  } finally {
    w.restore();
  }
});

test('要上传地址按账号走：登录时平台给过业务服务地址就用它；核过没给 / 给的不是腾讯地址就用默认地址', async () => {
  rememberIlinkBase('tok-sz', 'https://sz.ilinkai.weixin.qq.com/', true);
  rememberIlinkBase('tok-none', undefined, true);
  rememberIlinkBase('tok-evil', 'http://ilinkai.weixin.qq.com.evil.example/', true);
  const cases: Array<[string, string, RegExp]> = [
    ['tok-sz', 'https://sz.ilinkai.weixin.qq.com/ilink/bot/getuploadurl', /业务服务地址：sz\.ilinkai\.weixin\.qq\.com（登录时平台给的）/],
    ['tok-none', 'https://ilinkai.weixin.qq.com/ilink/bot/getuploadurl', /业务服务地址：ilinkai\.weixin\.qq\.com（默认：登录时平台没给别的地址）/],
    ['tok-evil', 'https://ilinkai.weixin.qq.com/ilink/bot/getuploadurl', /业务服务地址：ilinkai\.weixin\.qq\.com（默认：登录时平台没给别的地址）/],
  ];
  for (const [tok, wantUrl, wantNote] of cases) {
    const w = fakeWechat({ upload_full_url: FULL }, bare);
    try {
      await assert.rejects(uploadAndBuildFileItem(tok, 'peer', FILE, 'a.docx'), (e: Error) => {
        assert.match(e.message, wantNote, tok);
        assert.doesNotMatch(productSendFailReason(e.message), /重新扫码/, `${tok}：这次登录核过了，不该再叫人去重新扫码`);
        return true;
      });
      assert.deepEqual(w.asked, [wantUrl], `${tok} 要上传地址问的是 ${wantUrl}`);
    } finally {
      w.restore();
    }
  }
  rememberIlinkBase('tok-sz');
  rememberIlinkBase('tok-none');
  rememberIlinkBase('tok-evil');
});

/** 起一台本机临时服务器（真连接、真收字节），跑完关掉。 */
async function withServer<T>(server: net.Server, run: (port: number) => Promise<T>): Promise<T> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await run((server.address() as AddressInfo).port);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

/** 只把「要上传地址」那一步换成假的（给本机临时服务器的上传地址），上传照走真连接。 */
function fakeUploadUrl(fullUrl: string): () => void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/ilink/bot/getuploadurl')) return new Response(JSON.stringify({ ret: 0, upload_full_url: fullUrl }), { status: 200 });
    return realFetch(input, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = realFetch;
  };
}

test('真连接真跑：独立连接把整份密文送到、从回应头拿到凭据', async () => {
  let received = -1;
  const server = http.createServer((req, res) => {
    let n = 0;
    req.on('data', (c: Buffer) => (n += c.length));
    req.on('end', () => {
      received = n;
      res.writeHead(200, { 'x-encrypted-param': 'dl-real' });
      res.end();
    });
  });
  await withServer(server, async (port) => {
    const restore = fakeUploadUrl(`http://127.0.0.1:${port}/c2c/upload?encrypted_query_param=SIGNED&filekey=k`);
    try {
      const item = await uploadAndBuildFileItem('tok', 'peer', FILE, 'a.docx');
      assert.equal(item.file_item?.media.encrypt_query_param, 'dl-real');
      assert.equal(received, Math.ceil((FILE.length + 1) / 16) * 16, '服务器收到的是加密后的整份（一个字节不少）');
    } finally {
      restore();
    }
  });
});

test('真连接真跑：只回「HTTP 200」什么都不带（云端那一幕）——两条连接都试过，如实报「回应里有：（没有）」「回应 0 字节」与解析到哪', async () => {
  let conns = 0;
  const server = net.createServer((sock) => {
    conns += 1;
    let buf = Buffer.alloc(0);
    let answered = false;
    sock.on('data', (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      // 等整份请求（请求头 + 头里说的那么长的密文）都到了再回：一个回应头都不带、也没有内容，回完就断
      const end = buf.indexOf('\r\n\r\n');
      if (answered || end < 0) return;
      const len = Number(/content-length:\s*(\d+)/i.exec(buf.subarray(0, end).toString('latin1'))?.[1] ?? NaN);
      if (Number.isFinite(len) && buf.length - (end + 4) >= len) {
        answered = true;
        sock.end('HTTP/1.1 200 OK\r\n\r\n');
      }
    });
    sock.on('error', () => {});
  });
  await withServer(server, async (port) => {
    const restore = fakeUploadUrl(`http://127.0.0.1:${port}/c2c/upload?encrypted_query_param=SIGNED&filekey=k`);
    try {
      await assert.rejects(uploadAndBuildFileItem('tok', 'peer', FILE, 'a.docx'), (e: Error) => {
        assert.match(e.message, /HTTP 200；回应里有：（没有）；回应 0 字节；走独立连接；传到 127\.0\.0\.1:\d+（解析到 127\.0\.0\.1）/);
        assert.match(e.message, /换原来那条连接再传也没成：[^；]*HTTP 200；回应里有：（没有）；回应 0 字节；走原来那条连接/);
        assert.doesNotMatch(e.message, /SIGNED/);
        return true;
      });
      assert.equal(conns, 2, '两条连接各连了一次');
    } finally {
      restore();
    }
  });
});

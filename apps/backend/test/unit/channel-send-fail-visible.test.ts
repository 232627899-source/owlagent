/* 文件生成了、却没发进聊天软件（2026-09-26 用户：云端「微信等外部通道收不到文件，只能网页端下载」）——
   过去卡在哪一步只写在后台日志里（飞书连一句提示都不给对面），谁也说不清为什么收不到。钉死：
   ① 卡在哪一步翻成人话（向平台要上传地址 / 上传到文件服务器 / 发送被拒 / 会话窗口已关 / 网络），网址只留域名；
   ② 微信：要上传地址这一步一时失败会自动再试（过去一次不成就整份放弃）；确定性的拒绝（4xx）不白等；
      没发出去时对面照旧收到「回我「重发」」那句，网页端那条记录下面挂着卡在哪一步（绝不发给对面）；
      连这句提示也没发出去时，网页端照样记下、写明对面什么都没收到；
   ③ 飞书：发文件 / 图片失败不再悄悄没了——告诉对面去网页端取，网页端记下原因；
   ④ 钉钉：没填应用的 AppKey / AppSecret 时说清「机器人只能回文字、发不了文件」，而不只是一句「去网页端下载」。
   全部真跑（替身存储 + 假的平台接口），不扫源码文本。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WechatGateway, productSendFailText } from '../../src/channels/wechat-gateway.js';
import { FeishuGateway } from '../../src/channels/feishu-gateway.js';
import { DingtalkGateway } from '../../src/channels/dingtalk-gateway.js';
import { productSendFailRaw, productSendFailReason } from '../../src/channels/gateway-products.js';
import { ITEM_TYPE_FILE, cdnNet } from '../../src/channels/wechat-media.js';

type Rec = { text?: string; kind?: string; envelope?: { statuses?: string[]; rawError?: string } };

function stores(): { dir: string; records: Rec[]; media: unknown; messages: unknown } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-send-fail-'));
  const records: Rec[] = [];
  const media = {
    directory: dir,
    saveFileB64(_ws: string, b64: string, ext: string): string {
      const rel = `f${records.length}.${ext}`;
      fs.writeFileSync(path.join(dir, rel), Buffer.from(b64, 'base64'));
      return `/api/media/${rel}`;
    },
    save(_ws: string, _b64: string): string {
      return '/api/media/img.png';
    },
  };
  const messages = { append: (_w: string, _c: string, m: Rec): void => void records.push(m), list: (): Rec[] => records };
  return { dir, records, media, messages };
}

/** 换上假的微信接口：getuploadurl 按脚本依次回（用完了就一直回最后一个），CDN 总是成功；sendmessage 按 onSend 决定成败。 */
function fakeWechat(upload: Array<number | 'ok'>, onSend: (isFile: boolean) => Record<string, unknown> = () => ({ ret: 0 })) {
  const real = globalThis.fetch;
  const realOwn = cdnNet.own;
  cdnNet.own = (url, init) => cdnNet.global(url, init); // 上传的独立连接也走下面这套假接口
  const calls = { upload: 0 };
  const sent: Array<{ isFile: boolean; text?: string; ok: boolean }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/ilink/bot/getuploadurl')) {
      const r = upload[Math.min(calls.upload++, upload.length - 1)];
      return r === 'ok'
        ? new Response(JSON.stringify({ ret: 0, upload_full_url: 'https://cdn.invalid/upload?encrypted_query_param=SECRET&filekey=k' }), { status: 200 })
        : new Response('busy', { status: r });
    }
    if (url.startsWith('https://cdn.invalid/')) return new Response('', { status: 200, headers: { 'x-encrypted-param': 'dl' } });
    if (url.includes('/ilink/bot/sendmessage')) {
      const item = (JSON.parse(String(init?.body ?? '{}')).msg?.item_list ?? [])[0] || {};
      const isFile = item.type === ITEM_TYPE_FILE;
      const resp = onSend(isFile);
      sent.push({ isFile, text: item.text_item?.text, ok: resp.ret === 0 });
      return new Response(JSON.stringify(resp), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { calls, sent, restore: () => { globalThis.fetch = real; cdnNet.own = realOwn; } };
}

const DOC = { name: '示例水产区域档案', ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', b64: Buffer.from('台账').toString('base64') };

test('卡在哪一步翻成人话；网址只留域名（上传地址里的签名参数不外露）', () => {
  assert.match(productSendFailReason('getuploadurl HTTP 502'), /要上传地址.*HTTP 502/);
  assert.match(productSendFailReason('getuploadurl ret=-1 errcode=-1 errmsg=system busy'), /要上传地址被拒了（ret=-1，errcode=-1，system busy）/);
  assert.match(productSendFailReason('CDN 上传服务端错误 HTTP 500'), /上传到平台的文件服务器失败（HTTP 500）/);
  assert.match(productSendFailReason('ret=-2 errcode=undefined errmsg='), /会话窗口已关/);
  assert.match(productSendFailReason('ret=-14 errcode=-14 errmsg=session timeout'), /发送时被平台拒了（ret=-14/);
  assert.match(productSendFailReason('The operation was aborted due to timeout'), /网络超时/);
  assert.match(productSendFailReason('fetch failed'), /连不上平台的服务器/);
  const withUrl = '上传失败 https://oapi.dingtalk.com/media/upload?access_token=SECRET123&type=file';
  assert.doesNotMatch(productSendFailReason(withUrl), /SECRET123/);
  assert.doesNotMatch(productSendFailRaw(withUrl), /SECRET123/);
  assert.match(productSendFailRaw(withUrl), /https:\/\/oapi\.dingtalk\.com/);
});

test('微信：要上传地址一时失败会自动再试，第二次成了就照常发出文件、不回退', async () => {
  const s = stores();
  const net = fakeWechat([502, 'ok']);
  try {
    const gw = new WechatGateway({} as never, {} as never, s.messages as never, s.media as never, {} as never, {} as never, {} as never);
    await gw['sendProducts']('u', 'ch1', 'tok', 'peer', 'ctx', [DOC], []);
    assert.equal(net.calls.upload, 2, '第一次 502、再试一次');
    assert.equal(net.sent.filter((x) => x.isFile && x.ok).length, 1, '文件真发出去了');
    assert.ok(!net.sent.some((x) => x.text === productSendFailText('file', '示例水产区域档案.docx')), '没有回退提示');
  } finally {
    net.restore();
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

test('微信：确定性的拒绝不白等；没发出去时网页端那条提示下面写着卡在哪一步（对面只收到人话）', async () => {
  const s = stores();
  const net = fakeWechat([403]);
  try {
    const gw = new WechatGateway({} as never, {} as never, s.messages as never, s.media as never, {} as never, {} as never, {} as never);
    await gw['sendProducts']('u', 'ch1', 'tok', 'peer', 'ctx', [DOC], []);
    assert.equal(net.calls.upload, 1, '403 不再试');
    const tip = productSendFailText('file', '示例水产区域档案.docx');
    assert.deepEqual(net.sent.map((x) => x.text), [tip], '对面只收到那句人话');
    const rec = s.records.find((r) => r.text === tip);
    assert.ok(rec, '网页端记下了这句提示');
    assert.match(rec!.envelope?.statuses?.[0] || '', /这份文件没发进微信：向平台要上传地址时，平台服务器回了 HTTP 403/);
    assert.equal(rec!.envelope?.rawError, 'getuploadurl HTTP 403');
  } finally {
    net.restore();
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

test('微信：发送被拒（会话窗口已关）——原因记到网页端；连提示也发不出去时照样记下、写明对面什么都没收到', async () => {
  const s = stores();
  const net = fakeWechat(['ok'], () => ({ ret: -2 }));
  try {
    const gw = new WechatGateway({} as never, {} as never, s.messages as never, s.media as never, {} as never, {} as never, {} as never);
    await gw['sendProducts']('u', 'ch1', 'tok', 'peer', 'ctx', [DOC], []);
    const rec = s.records.find((r) => r.text === productSendFailText('file', '示例水产区域档案.docx'));
    assert.ok(rec, '提示没发出去，网页端也照样记下');
    const st = rec!.envelope?.statuses || [];
    assert.match(st[0] || '', /会话窗口已关/);
    assert.match(st[st.length - 1] || '', /这句提示也没能发到微信——对面什么都没收到/);
  } finally {
    net.restore();
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

test('飞书：发文件失败不再悄悄没了——告诉对面去网页端取，网页端记下卡在哪一步', async () => {
  const s = stores();
  const texts: string[] = [];
  const client = {
    im: {
      file: { create: async (): Promise<never> => { throw new Error('Request failed with status code 400'); } },
      image: { create: async () => ({ data: {} }) }, // 上传图片后没给 image_key
      message: { create: async (req: { data: { msg_type: string; content: string } }) => { if (req.data.msg_type === 'text') texts.push(JSON.parse(req.data.content).text); return {}; } },
    },
  };
  try {
    const gw = new FeishuGateway({} as never, { messages: s.messages } as never, s.media as never);
    await gw['deliverProducts']({ client, stopped: false, workspaceKey: 'u', channelId: 'ch1' } as never, 'chat1',
      [{ b64: Buffer.from('png').toString('base64'), mime: 'image/png' }], [DOC]);
    assert.ok(texts.some((t) => t.includes('文件《示例水产区域档案.docx》已生成，但这次没能直接发到飞书')), `对面收到文件提示（${texts.join(' | ')}）`);
    assert.ok(texts.some((t) => t.includes('图片已生成，但这次没能直接发到飞书')), '图片没拿到编号也告诉对面');
    const fileRec = s.records.find((r) => (r.text || '').includes('示例水产区域档案.docx》已生成'));
    assert.match(fileRec?.envelope?.statuses?.[0] || '', /没发进飞书：Request failed with status code 400/);
    const imgRec = s.records.find((r) => (r.text || '').startsWith('图片已生成'));
    assert.match(imgRec?.envelope?.statuses?.[0] || '', /没发进飞书：上传图片后飞书没给 image_key/);
  } finally {
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

test('钉钉：机器人不直接收的文件类型装进同名压缩包再发（解开即原文件）；Word 这类照旧直接发', async () => {
  const s = stores();
  const real = globalThis.fetch;
  const uploads: Array<{ name: string; bytes: Buffer }> = [];
  const sends: Array<{ fileName?: string; fileType?: string }> = [];
  const hooks: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/oauth2/accessToken')) return new Response(JSON.stringify({ accessToken: 'at', expireIn: 7200 }), { status: 200 });
    if (url.includes('/media/upload')) {
      const f = (init?.body as FormData).get('media') as File;
      uploads.push({ name: f.name, bytes: Buffer.from(await f.arrayBuffer()) });
      return new Response(JSON.stringify({ errcode: 0, media_id: 'm' + uploads.length }), { status: 200 });
    }
    if (url.includes('/robot/')) {
      sends.push(JSON.parse(JSON.parse(String(init?.body)).msgParam));
      return new Response('{}', { status: 200 });
    }
    hooks.push(String(input));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try {
    const { readZipEntries, extractZipEntry } = await import('../../src/core/zip.js');
    const md = { name: '说明', ext: 'md', mime: 'text/markdown', b64: Buffer.from('# 标题\n正文一段').toString('base64') };
    const store = { getCredentials: () => ({ clientId: 'ck-zip-test', clientSecret: 'cs' }) };
    const gw = new DingtalkGateway(store as never, { messages: s.messages } as never, s.media as never);
    await gw['pushProducts']({ workspaceKey: 'u', channelId: 'ch1' } as never,
      { sessionWebhook: 'https://oapi.invalid/robot/send?session=x', conversationType: '1', senderStaffId: 'staff1' } as never, [], [md, DOC]);
    assert.deepEqual(uploads.map((u) => u.name), ['说明.md.zip', '示例水产区域档案.docx'], '不收的类型打包、Word 直接发');
    const zip = uploads[0].bytes;
    const [entry] = readZipEntries(zip);
    assert.equal(entry.name, '说明.md', '压缩包里是原文件名');
    assert.equal(extractZipEntry(zip, entry).toString('utf8'), '# 标题\n正文一段', '解开即原文件，一个字节不变');
    assert.deepEqual(sends.map((x) => x.fileType), ['zip', 'docx']);
    assert.ok(!hooks.some((h) => h.includes('oapi.invalid')), '都发出去了：不再回「去网页端下载」');
  } finally {
    globalThis.fetch = real;
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

test('钉钉：没填应用的 AppKey / AppSecret——提示照发，网页端写明是这个原因（机器人只能回文字）', async () => {
  const s = stores();
  const real = globalThis.fetch;
  const hooks: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    hooks.push(JSON.parse(String(init?.body ?? '{}')).text?.content || String(input));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try {
    const store = { getCredentials: () => undefined };
    const gw = new DingtalkGateway(store as never, { messages: s.messages } as never, s.media as never);
    await gw['pushProducts']({ workspaceKey: 'u', channelId: 'ch1' } as never, { sessionWebhook: 'https://oapi.invalid/robot/send?session=x' } as never, [], [DOC]);
    assert.ok(hooks.some((h) => h.includes('已存到网页端')), '对面照旧收到去网页端取的提示');
    const rec = s.records.find((r) => (r.text || '').includes('已存到网页端'));
    assert.match(rec?.envelope?.statuses?.[0] || '', /没填应用的 AppKey \/ AppSecret/);
  } finally {
    globalThis.fetch = real;
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

/* 产物没能发进微信（2026-09-26 云端真机截图：「文件「示例水产区域档案.docx」已生成，但通过微信发送失败了，您可以到网页端查看下载。」）：
   过去只能叫对方去网页端——在微信里没法接着办。钉死：
   ① 回的那句给出在微信里就能做的补救：回「重发」我再发一次；这两个字正好命中「重发上次产物」的口令；不带任何内部原因；
   ② 真走一遍（假的微信接口）：上传那一步失败 → 回的就是这句、不是没头没尾的报错；
      对方照着回「重发」→ 从对话记录找回那份文件、重新上传、以文件消息发过去，并补一句「已重新发给您」。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WechatGateway, RESEND_RE, productSendFailText } from '../../src/channels/wechat-gateway.js';
import { ITEM_TYPE_FILE, cdnNet } from '../../src/channels/wechat-media.js';

type Sent = { url: string; body: { msg?: { item_list?: Array<{ type: number; text_item?: { text: string }; file_item?: { file_name: string } }> } } };

function gateway(dir: string): { gw: WechatGateway; records: Array<Record<string, unknown>> } {
  const records: Array<Record<string, unknown>> = [];
  const media = {
    directory: dir,
    saveFileB64(_ws: string, b64: string, ext: string): string {
      const rel = `f${records.length}.${ext}`;
      fs.writeFileSync(path.join(dir, rel), Buffer.from(b64, 'base64'));
      return `/api/media/${rel}`;
    },
  };
  const messages = {
    append(_ws: string, _ch: string, m: Record<string, unknown>): void {
      records.push(m);
    },
    list(): Array<Record<string, unknown>> {
      return records;
    },
  };
  const none = {} as never;
  return { gw: new WechatGateway(none, none, messages as never, media as never, none, none, none), records };
}

/** 换上假的微信接口：upload＝上传地址那一步怎么回；其余（传文件、发消息）都成功，发出去的每条都记下来。 */
function fakeWechat(upload: 'fail' | 'ok'): { sent: Sent[]; restore: () => void } {
  const real = globalThis.fetch;
  const realOwn = cdnNet.own;
  cdnNet.own = (url, init) => cdnNet.global(url, init); // 上传的独立连接也走下面这套假接口
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/ilink/bot/getuploadurl')) {
      return upload === 'fail'
        ? new Response('busy', { status: 502 })
        : new Response(JSON.stringify({ ret: 0, upload_full_url: 'https://cdn.invalid/upload?x=1' }), { status: 200 });
    }
    if (url.startsWith('https://cdn.invalid/')) return new Response('', { status: 200, headers: { 'x-encrypted-param': 'dl' } });
    if (url.includes('/ilink/bot/sendmessage')) {
      sent.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
      return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { sent, restore: () => { globalThis.fetch = real; cdnNet.own = realOwn; } };
}

const textsOf = (sent: Sent[]): string[] =>
  sent.flatMap((s) => (s.body.msg?.item_list ?? []).map((it) => it.text_item?.text).filter((t): t is string => !!t));

test('没发出去时回的那句：人话、给出在微信里就能做的补救，且「重发」正是能认出的口令', () => {
  for (const s of [productSendFailText('file', '示例水产区域档案.docx'), productSendFailText('image')]) {
    const word = /回我「([^」]+)」/.exec(s)?.[1];
    assert.ok(word, `要告诉对方回什么：${s}`);
    assert.ok(RESEND_RE.test(word), `「${word}」必须能被「重发上次产物」认出来`);
    assert.doesNotMatch(s, /HTTP|ret=|errcode|失败原因|token/i, '对面可能是客户：不带任何内部原因');
  }
  assert.match(productSendFailText('file', '示例水产区域档案.docx'), /文件「示例水产区域档案\.docx」/);
});

test('真走一遍：上传失败 → 回这句；对方回「重发」→ 找回那份文件重新发过去', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-wx-resend-'));
  const { gw } = gateway(dir);
  const file = { name: '示例水产区域档案', ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', b64: Buffer.from('台账内容').toString('base64') };
  let net = fakeWechat('fail');
  try {
    await gw['sendProducts']('u', 'ch1', 'tok', 'peer', 'ctx', [file], []);
    assert.deepEqual(textsOf(net.sent), [productSendFailText('file', '示例水产区域档案.docx')], '回的就是那句（不是别的报错）');
  } finally {
    net.restore();
  }
  net = fakeWechat('ok');
  try {
    assert.equal(await gw['tryResendLastProduct']('u', 'ch1', 'tok', 'peer', 'ctx'), true);
    const files = net.sent.flatMap((s) => s.body.msg?.item_list ?? []).filter((it) => it.type === ITEM_TYPE_FILE);
    assert.equal(files.length, 1, '以文件消息重新发了一次');
    assert.equal(files[0].file_item?.file_name, '示例水产区域档案.docx');
    assert.ok(textsOf(net.sent).some((t) => t.includes('已把上次的文件「示例水产区域档案.docx」重新发给您')));
  } finally {
    net.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

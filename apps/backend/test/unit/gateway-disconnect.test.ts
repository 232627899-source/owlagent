// T147 · 断线不丢回复：真跑门禁（真 store、真磁盘、无 mock 存储）。
//
// 命门：**回复已经生成好了，只是发的时候连接断了**——此前企微那条分支是一句 `if (!ws || ctx.stopped) return;`，
// 那份回复就地蒸发：手机端没收到、网页记录里也没有、队列里更没有，用户永远不知道自己问过的那句有过答案。
// 现在收成 salvageUndeliveredReply：正文/产物落网页记录 + 排进补发队列（用户下次说话或本通道重连即补发）。
// 这里逐条钉死：落记录、入队、去重、三条「不刷屏」判据、以及重连补推只碰纯文本件（绝不伪造 req_id 发产物）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { createLogger } from '../../src/core/logger.js';
import { ChannelMessagesStore } from '../../src/channels/messages-store.js';
import { MediaStore } from '../../src/media/store.js';
import { PendingDeliveryStore, pendingItemId } from '../../src/jobs/pending-delivery.js';
import { salvageUndeliveredReply, type SalvageDeps } from '../../src/channels/gateway-common.js';
import { drainPendingDeliveries, composePendingItemWithHint } from '../../src/channels/gateway-drain.js';

const log = createLogger('t147-test');
const WS = 'wangls';
const CH = 'ch-t147';
/** 现造一张 40×40 噪点 PNG：媒体库有「空图防线」（<1KB 的图一律拒存），必须用真够大的一张才走得通存盘这一路。 */
function makePng(): string {
  const w = 40, h = 40;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const o = y * (w * 3 + 1);
    for (let x = 0; x < w * 3; x++) raw[o + 1 + x] = (x * 37 + y * 91 + ((x * y) % 251)) & 0xff; // 噪点：压不小，稳过 1KB 门槛
  }
  const tbl: number[] = [];
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; tbl[n] = c >>> 0; }
  const crc = (b: Buffer): number => { let c = 0xffffffff; for (const x of b) c = tbl[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t: string, d: Buffer): Buffer => {
    const len = Buffer.alloc(4); len.writeUInt32BE(d.length);
    const td = Buffer.concat([Buffer.from(t), d]);
    const cr = Buffer.alloc(4); cr.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, cr]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 0 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return png.toString('base64');
}
const PNG_B64 = makePng();
const DOCX_B64 = Buffer.from('PK fake docx bytes for T147 salvage test').toString('base64');

interface Ctx { root: string; deps: SalvageDeps; messages: ChannelMessagesStore; pending: PendingDeliveryStore; media: MediaStore }

const withCtx = (fn: (c: Ctx) => void | Promise<void>): (() => Promise<void>) => async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-t147-'));
  try {
    const messages = new ChannelMessagesStore(root);
    const media = new MediaStore(root);
    const pending = new PendingDeliveryStore(root);
    await fn({ root, messages, media, pending, deps: { messages, media, pending, log, label: '企微', platform: 'wecom' } });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

test('T147①：断线时有正文 → 网页 out 记录 1 条 + 补发队列 1 条（回复不再蒸发）', withCtx(({ deps, messages, pending }) => {
  const r = salvageUndeliveredReply(deps, WS, CH, { text: '这是断线时已经生成好的回复' }, { plainText: '这是断线时已经生成好的回复' });
  assert.equal(r.recorded, true);
  assert.equal(r.queued, true);
  const outs = messages.list(WS, CH).filter((m) => m.direction === 'out');
  assert.equal(outs.length, 1, '网页记录恰 1 条 out');
  assert.equal(outs[0].text, '这是断线时已经生成好的回复');
  assert.equal(pending.has(WS, 'wecom'), true, '队列里必须有这条待补发');
  assert.equal(pending.peek(WS, 'wecom').length, 1);
}));

test('T147②：同一段正文再兜底一次（重连又断）→ 队列仍 1 条（dedupKey 生效·记录照旧两条）', withCtx(({ deps, messages, pending }) => {
  const o = { plainText: '同一段回复' };
  salvageUndeliveredReply(deps, WS, CH, { text: '同一段回复' }, o);
  const second = salvageUndeliveredReply(deps, WS, CH, { text: '同一段回复' }, o);
  assert.equal(second.queued, false, '同一段正文不重复入队');
  assert.equal(second.reason, 'duplicate');
  assert.equal(pending.peek(WS, 'wecom').length, 1, '队列仍 1 条（绝不给用户发两遍）');
  assert.equal(messages.list(WS, CH).filter((m) => m.direction === 'out').length, 2, '网页记录本就该两条（记录不去重）');
}));

test('T147③：带产物 → 图/文件卡各 1 张落网页 + 队列件带 2 个同源 URL 引用（带 hash 供补发去重）', withCtx(({ deps, messages, pending }) => {
  const r = salvageUndeliveredReply(
    deps, WS, CH,
    { text: '给你做好了', images: [{ b64: PNG_B64, mime: 'image/png' }], files: [{ name: '方案.docx', ext: 'docx', b64: DOCX_B64 }] },
    { plainText: '给你做好了' },
  );
  assert.equal(r.queued, true);
  const outs = messages.list(WS, CH).filter((m) => m.direction === 'out');
  assert.equal(outs.filter((m) => m.kind === 'image').length, 1, '图片卡 1 张');
  assert.equal(outs.filter((m) => m.kind === 'file').length, 1, '文件卡 1 张');
  const item = pending.peek(WS, 'wecom')[0];
  assert.equal(item.files?.length, 2, '队列件带 2 个产物引用');
  for (const f of item.files || []) {
    assert.ok(f.url.startsWith('/api/media/'), `产物必须是同源 URL 引用（不塞 b64 进队列）：${f.url}`);
    assert.ok(f.hash && f.hash.length >= 16, '每个引用都要带内容哈希（48h 补发去重判据）');
  }
}));

test('T147④：用户主动停的 → 落记录但绝不排队（几小时后蹦一句陈年停止通知比丢了还糟）', withCtx(({ deps, messages, pending }) => {
  const r = salvageUndeliveredReply(deps, WS, CH, { text: '（后台已停止生成，再发一遍就继续）', aborted: true }, { plainText: '（后台已停止生成，再发一遍就继续）' });
  assert.equal(r.recorded, true);
  assert.equal(r.queued, false);
  assert.equal(r.reason, 'aborted');
  assert.equal(messages.list(WS, CH).filter((m) => m.direction === 'out').length, 1, '记录照旧要有');
  assert.equal(pending.has(WS, 'wecom'), false, '停止的绝不排队刷屏');
}));

test('T147⑤：纯错误无产出 → out 记录带 errorKind + rawError，但不入队', withCtx(({ deps, messages, pending }) => {
  const r = salvageUndeliveredReply(
    deps, WS, CH,
    { text: '', error: '引擎启动失败：spawn python ENOENT' },
    { plainText: '', errorText: '这条没能正常跑完（本机处理程序中途退出了）把刚才的要求再发一遍。', errorKind: 'engine-crash', rawError: '引擎启动失败：spawn python ENOENT' },
  );
  assert.equal(r.recorded, true);
  assert.equal(r.queued, false);
  assert.equal(r.reason, 'empty');
  const out = messages.list(WS, CH).filter((m) => m.direction === 'out')[0];
  assert.equal(out.envelope?.errorKind, 'engine-crash');
  assert.ok(out.envelope?.rawError?.includes('ENOENT'), '原文全文只在网页记录的「详情」里（IM 端永远看不到）');
  assert.equal(pending.has(WS, 'wecom'), false, '纯错误致歉不排队（免得几小时后无端道歉）');
}));

test('T147⑥：重连补推只碰纯文本件——带产物那条原位不动（绝不伪造 req_id 谎称已发）', withCtx(async ({ pending }) => {
  pending.enqueue(WS, 'wecom', { text: '断线期间攒下的纯文本回复', name: '断线未送达的回复', kind: 'text' });
  pending.enqueue(WS, 'wecom', { text: '带产物那条', name: '早前任务', kind: 'file', files: [{ kind: 'file', url: '/api/media/wangls/doc/x.docx', name: 'x.docx', hash: 'h1'.repeat(8) }] });
  assert.equal(pending.peek(WS, 'wecom').length, 2);
  const sent: string[] = [];
  const dr = await drainPendingDeliveries(pending, WS, 'wecom', '企业微信', log, {
    chunkMax: 6000,
    pick: (it) => !it.files?.length,
    compose: composePendingItemWithHint,
    sendChunk: (c) => { sent.push(c); },
    skipEmpty: true,
  });
  assert.equal(sent.length, 1, '只发出纯文本那一条');
  assert.ok(sent[0].includes('断线期间攒下的纯文本回复'));
  assert.equal(dr.keptCount, 1);
  const left = pending.peek(WS, 'wecom');
  assert.equal(left.length, 1, '带产物那条仍原位留着');
  assert.ok(left[0].files?.length, '留下的正是带产物那条');
  assert.ok(!left[0].attempts, 'pick 筛掉的件不算失败——attempts 不许被加');
}));

test('T147⑦：承⑥——用户下次说话（不带 pick 的 drain）把剩下那条连产物一起发全，队列归零无重复', withCtx(async ({ pending, media }) => {
  const product = Buffer.from('real product bytes for reconnect drain');
  const url = media.saveFileB64(WS, product.toString('base64'), 'docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'x');
  const hash = createHash('sha256').update(product).digest('hex').slice(0, 32);
  pending.enqueue(WS, 'wecom', { text: '纯文本件', kind: 'text' });
  pending.enqueue(WS, 'wecom', { text: '带产物件', kind: 'file', files: [{ kind: 'file', url, name: 'x.docx', hash }] });
  const sent1: string[] = [];
  await drainPendingDeliveries(pending, WS, 'wecom', '企业微信', log, {
    chunkMax: 6000, pick: (it) => !it.files?.length, compose: composePendingItemWithHint, sendChunk: (c) => { sent1.push(c); }, skipEmpty: true,
  });
  const sent2: string[] = [];
  let pushed = 0;
  const dr2 = await drainPendingDeliveries(pending, WS, 'wecom', '企业微信', log, {
    media, chunkMax: 6000, compose: composePendingItemWithHint, sendChunk: (c) => { sent2.push(c); }, skipEmpty: true,
    pushProducts: async (products) => { pushed += products.files.length; },
  });
  assert.equal(dr2.keptCount, 1, '第二轮发出剩下那条');
  assert.equal(pushed, 1, '真实产物必须经平台发送原语交付');
  assert.equal(pending.peek(WS, 'wecom').length, 0, '平台和产物均成功后队列归零');
  assert.equal(sent1.filter((s) => s.includes('带产物件')).length, 0, '第一轮绝不碰带产物那条');
  assert.equal(sent2.filter((s) => s.includes('纯文本件')).length, 0, '第二轮绝不重发第一轮已发的');
}));

test('T147⑧：48h 送达去重仍在——已 markDelivered 的产物不会被兜底二次排队', withCtx(({ deps, pending }) => {
  const hash = createHash('sha256').update(Buffer.from(PNG_B64, 'base64')).digest('hex').slice(0, 32);
  pending.markDelivered(hash, WS, 'wecom');
  salvageUndeliveredReply(deps, WS, CH, { text: '再来一次', images: [{ b64: PNG_B64, mime: 'image/png' }] }, { plainText: '再来一次' });
  const item = pending.peek(WS, 'wecom')[0];
  assert.ok(!item.files?.length, '48h 内已送达过的产物绝不再排队二次投递（enqueue 既有去重没被改坏）');
  assert.equal(item.text, '再来一次', '正文照旧排队（去重只针对产物）');
}));

test('T147⑨：pick 绝不影响过期归档与「未交代件」合并提示（绝不失声是红线）', withCtx(async ({ pending }) => {
  pending.enqueue(WS, 'wecom', { text: '早就过期的一份产出', name: '晨报', kind: 'brief', expiresAt: Date.now() - 1000 });
  pending.enqueue(WS, 'wecom', { text: '断线攒下的纯文本', kind: 'text' });
  const sent: string[] = [];
  const dr = await drainPendingDeliveries(pending, WS, 'wecom', '企业微信', log, {
    chunkMax: 6000, pick: (it) => !it.files?.length, compose: composePendingItemWithHint, sendChunk: (c) => { sent.push(c); }, skipEmpty: true,
  });
  assert.equal(dr.expiredCount, 1, '过期件照样归档（pick 不许拦它）');
  assert.ok(sent.some((s) => /归档|补发/.test(s)), '归档件必须有一句合并交代（用户绝不被蒙在鼓里）');
  assert.ok(sent.some((s) => s.includes('断线攒下的纯文本')), '纯文本件照样发出');
  const arch = pending.listArchived(WS, 'wecom');
  assert.ok(arch.some((a) => a.text.includes('早就过期的一份产出')), '归档里原文一个字不丢');
  assert.ok(pendingItemId(arch[0]).length > 0, '归档件有稳定 id（可回「补发」取回）');
}));

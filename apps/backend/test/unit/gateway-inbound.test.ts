// C25-E · channels/gateway-inbound.ts 补测（此前零测试）。
// 这是四条外部通道共用的「把收到的消息落进网页记录」基座（T54 抽出来的第一件）。
// 它坏了的症状是：对方在通道里发的东西，网页端「外部通道记录」里看不见——静默丢记录，没人会报错。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendInboundRecord, appendInboundImageCards } from '../../src/channels/gateway-inbound.js';
import type { ChannelMessagesStore, ChannelMessage } from '../../src/channels/messages-store.js';
import type { MediaStore } from '../../src/media/store.js';

/** 内存记录桩：只记 append 收到了什么（不落盘）。 */
function memMessages() {
  const rows: Array<{ ws: string; ch: string; msg: ChannelMessage }> = [];
  const store = { append: (ws: string, ch: string, msg: ChannelMessage) => void rows.push({ ws, ch, msg }) };
  return { store: store as unknown as ChannelMessagesStore, rows };
}

/** 内存媒体库桩：save 返回一个可预测的同源 URL；可指定第 n 次抛错，用来验「单张失败不连累其余」。 */
function memMedia(failAt: number[] = []) {
  let n = 0;
  const saved: Array<{ ws: string; b64: string; mime?: string }> = [];
  const media = {
    save: (ws: string, b64: string, mime?: string): string => {
      n++;
      if (failAt.includes(n)) throw new Error('模拟落盘失败');
      saved.push({ ws, b64, mime });
      return `/api/media/fake-${n}.png`;
    },
  };
  return { media: media as unknown as MediaStore, saved, count: () => n };
}

test('C25·入站记录①纯文本：落一条 in 记录，正文与发送者原样，且带 id 与时间戳', () => {
  const m = memMessages();
  const before = Date.now();
  appendInboundRecord(m.store, 'ws-alice', 'ch-1', { text: '你好，帮我查一下报价', fromName: '客户甲' });
  assert.equal(m.rows.length, 1, '恰好落一条');
  const r = m.rows[0]!;
  assert.equal(r.ws, 'ws-alice', '工作区隔离键原样传下去（串了就是把别人的消息记到你名下）');
  assert.equal(r.ch, 'ch-1', '通道 id 原样');
  assert.equal(r.msg.direction, 'in', '方向＝收到');
  assert.equal(r.msg.text, '你好，帮我查一下报价', '正文一字不改');
  assert.equal(r.msg.fromName, '客户甲', '发送者原样');
  assert.ok(r.msg.id && r.msg.id.length >= 32, '每条记录带唯一 id（前端按 id 去重/定位）');
  assert.ok(r.msg.ts >= before && r.msg.ts <= Date.now(), '时间戳是当下');
  assert.equal(r.msg.kind, undefined, '纯文本不带 kind（缺省即文本气泡）');
  assert.equal(r.msg.url, undefined, '纯文本不带 url');
});

test('C25·入站记录②带图：kind=image + url + mime 三件齐（少一件网页端就渲染不出那张图）', () => {
  const m = memMessages();
  appendInboundRecord(m.store, 'ws', 'ch', {
    text: '（我发来一张图片）', fromName: '客户乙',
    image: { url: '/api/media/a.png', mime: 'image/png' },
  });
  const msg = m.rows[0]!.msg;
  assert.equal(msg.kind, 'image', 'kind=image');
  assert.equal(msg.url, '/api/media/a.png', 'url 原样');
  assert.equal(msg.mime, 'image/png', 'mime 原样');
  assert.equal(msg.fileName, undefined, '图片记录不带文件名');
});

test('C25·入站记录③带文件：kind=file + url + fileName + mime 四件齐（fileName 是下载时的文件名）', () => {
  const m = memMessages();
  appendInboundRecord(m.store, 'ws', 'ch', {
    text: '（我发来一份文件「季度报表.xlsx」）', fromName: '客户丙',
    file: { url: '/api/media/b.xlsx', name: '季度报表.xlsx', mime: 'application/vnd.ms-excel' },
  });
  const msg = m.rows[0]!.msg;
  assert.equal(msg.kind, 'file', 'kind=file');
  assert.equal(msg.fileName, '季度报表.xlsx', '★中文原名一字不改（改了用户下载下来就不认识了）');
  assert.equal(msg.url, '/api/media/b.xlsx', 'url 原样');
});

test('C25·入站记录④图与文件同时给：以文件为准覆盖（后展开的对象胜出——把当前行为钉住，防无声漂移）', () => {
  const m = memMessages();
  appendInboundRecord(m.store, 'ws', 'ch', {
    text: 't', fromName: 'f',
    image: { url: '/img', mime: 'image/png' },
    file: { url: '/file', name: 'n.pdf', mime: 'application/pdf' },
  });
  const msg = m.rows[0]!.msg;
  assert.equal(msg.kind, 'file', '同时给时最终是 file');
  assert.equal(msg.url, '/file', 'url 取文件的');
});

test('C25·入站记录⑤多图卡：第 2 张起逐张落一卡，各自拿到自己的 url（一条记录一张图·网页端逐张可见）', () => {
  const m = memMessages();
  const md = memMedia();
  const extra = ['data:image/png;base64,AAAA', 'data:image/jpeg;base64,BBBB', 'data:image/png;base64,CCCC'];
  appendInboundImageCards(m.store, md.media, 'ws', 'ch', '客户丁', extra, (u) => (u.includes('jpeg') ? 'image/jpeg' : 'image/png'));
  assert.equal(m.rows.length, 3, '三张图落三条记录（绝不合成一条，那样网页端只看得见一张）');
  assert.deepEqual(m.rows.map((r) => r.msg.url), ['/api/media/fake-1.png', '/api/media/fake-2.png', '/api/media/fake-3.png'], '各自的 url 互不相同');
  assert.deepEqual(m.rows.map((r) => r.msg.mime), ['image/png', 'image/jpeg', 'image/png'], 'mime 按 mimeOf 判定（不是一律 png）');
  assert.deepEqual(md.saved.map((s) => s.b64), ['AAAA', 'BBBB', 'CCCC'], '落媒体库的是 dataUrl 逗号后的 base64 段');
  for (const r of m.rows) {
    assert.equal(r.msg.direction, 'in', '都是收到方向');
    assert.equal(r.msg.kind, 'image', '都是图片卡');
    assert.equal(r.msg.fromName, '客户丁', '发送者一致');
  }
  assert.equal(new Set(m.rows.map((r) => r.msg.id)).size, 3, '三条记录的 id 互不相同');
});

test('C25·入站记录⑥★单张落盘失败不连累其余（三张里中间那张挂了，另外两张照样进记录）', () => {
  const m = memMessages();
  const md = memMedia([2]); // 第 2 次 save 抛错
  appendInboundImageCards(m.store, md.media, 'ws', 'ch', 'f', ['data:image/png;base64,A', 'data:image/png;base64,B', 'data:image/png;base64,C']);
  assert.equal(m.rows.length, 2, '★挂掉的那张跳过，其余两张一张不少（绝不因一张坏图丢掉整条消息的所有图）');
  assert.deepEqual(m.rows.map((r) => r.msg.url), ['/api/media/fake-1.png', '/api/media/fake-3.png'], '落进记录的是成功的第 1、3 张');
});

test('C25·入站记录⑦空数组 / 没有媒体库：都不落记录、都不抛', () => {
  const m = memMessages();
  const md = memMedia();
  appendInboundImageCards(m.store, md.media, 'ws', 'ch', 'f', []);
  assert.equal(m.rows.length, 0, '空数组不落任何记录');
  assert.equal(md.count(), 0, '也不去碰媒体库');
  assert.doesNotThrow(() => appendInboundImageCards(m.store, undefined, 'ws', 'ch', 'f', ['data:image/png;base64,A']), '没有媒体库时不抛');
  assert.equal(m.rows.length, 0, '拿不到同源 url 就不落卡（绝不落一条点不开的空卡）');
});

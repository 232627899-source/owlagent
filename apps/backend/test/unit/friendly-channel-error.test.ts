// T147 · 通道错误话术单源翻译（friendlyChannelError）真跑门禁。
//
// 为什么非钉不可：同一个错误此前在企微/钉钉/飞书/网页记录四处各写一句「抱歉，这条没能生成回复（原文）」——
// 用户看到的是一坨机器串（`messages.content.type 参数非法` / `ETIMEDOUT` / `spawn ENOENT`），
// 既看不懂也不知道下一步该干什么。收成一处翻译之后，这里钉死三条：
//  ① 五类错误各归其类、每类都带「下一步」；
//  ② 给用户的那两句**绝不外泄内部字段**（原文只进日志与网页记录的「详情」）；
//  ③ **原文已经是中文人话就一个字不改地透出**（铁律 0）——引擎那边写好的准话（识图拒收刻意避开「额度」、
//     余额不足刻意写明「等它不会自己好」）绝不能被这里再翻一遍盖掉，那是能力倒退。
import test from 'node:test';
import assert from 'node:assert/strict';
import { friendlyChannelError, type ChannelErrorKind } from '../../src/channels/gateway-common.js';

/** 给用户看的完整一句（消费方就是这么拼的）。 */
const said = (raw: string | undefined, scene?: string): string => {
  const fe = friendlyChannelError(raw, scene ? { scene } : undefined);
  return `${fe.text}${fe.next}`;
};

test('T147①：五类错误各归其类（顺序即语义·命中即止）', () => {
  const cases: Array<[string, ChannelErrorKind]> = [
    ['该工作区未配置可用模型', 'no-model'],
    ['微信通道登录已失效，请重新扫码', 'relogin'],
    ["messages.content.type 参数非法，取值范围 ['text']", 'vision-reject'],
    ['Error: connect ETIMEDOUT 1.2.3.4:443', 'network'],
    ['引擎启动失败：spawn python ENOENT', 'engine-crash'],
    ['莫名其妙的一句', 'other'],
  ];
  for (const [raw, kind] of cases) {
    assert.equal(friendlyChannelError(raw).kind, kind, `「${raw}」应归为 ${kind}`);
  }
});

test('T147②：给用户的两句绝不外泄内部字段（原文只进日志与网页记录）', () => {
  const raws = [
    "messages.content.type 参数非法，取值范围 ['text']",
    'Error: connect ETIMEDOUT 1.2.3.4:443',
    '引擎启动失败：spawn python ENOENT',
    'Traceback (most recent call last):\n  at foo (bar.js:1:1)\nOSError: [WinError 87] 参数错误',
    'HTTPError 401: {"error":{"message":"invalid api key sk-abcd1234efgh"}}',
  ];
  const banned = ['messages.content.type', 'ETIMEDOUT', 'ENOENT', 'WinError', 'stack', 'Traceback', 'sk-'];
  for (const raw of raws) {
    const s = said(raw);
    for (const b of banned) assert.ok(!s.includes(b), `给用户的话里不得出现「${b}」：${s}`);
    assert.equal(friendlyChannelError(raw).raw, raw, '原文必须全文带回（进日志与 envelope.rawError）');
  }
});

test('T147③：每一类都必须给「下一步」（不许只报错不给路）', () => {
  const raws = ['该工作区未配置可用模型', '登录已失效', '不支持识图', '请求超时', '引擎启动失败', 'whatever'];
  for (const raw of raws) {
    const fe = friendlyChannelError(raw, { scene: '企业微信' });
    assert.ok(fe.next.trim().length > 0, '下一步不得为空');
    assert.ok(/再发一遍|换个说法|换一个|管理员/.test(fe.next), `下一步要给具体动作：${fe.next}`);
    assert.ok(fe.next.includes('错误类别'), '末尾必须带类别标签（IM 端排障线索不比改前少）');
  }
});

test('T147④（铁律 0）：原文已是中文人话就一个字不改地透出，绝不被翻译盖掉', () => {
  const engineSaid = '当前模型（或它走的这条中转通道）不支持识图：会话里夹了图片，发过去被直接拒收，这跟你的用量、套餐都没关系。';
  const fe = friendlyChannelError(engineSaid);
  assert.equal(fe.text, engineSaid, '引擎写好的准话必须原样透出（一个字不改）');
  assert.equal(fe.kind, 'vision-reject', '仍要正确归类（前端指引行靠它）');
});

test('T147⑤：余额不足那句「等它不会自己好」不许被压成「过会儿再试」', () => {
  const raw = '账户余额不足或未开通付费（需去服务商控制台充值或开通，等它不会自己好）（HTTP 402）';
  const fe = friendlyChannelError(raw);
  assert.ok(fe.text.includes('等它不会自己好'), '这句刻意写明「等它不会自己好」，压成网络类就正好说反了');
});

test('T147⑥：机器串必被翻成人话（含中文但夹内部字段的也算机器串）', () => {
  const fe = friendlyChannelError('HTTPError 400: {"error":{"message":"unknown variant `image_url`, expected `text`"}}');
  assert.equal(fe.kind, 'vision-reject');
  assert.ok(!fe.text.includes('image_url'), '机器串不得原样透给用户');
  const mixed = friendlyChannelError('识图失败：messages.content.type 参数非法');
  assert.ok(!said('识图失败：messages.content.type 参数非法').includes('messages.content.type'), '夹了内部字段的中文也算机器串，必须换成人话');
  assert.equal(mixed.kind, 'vision-reject');
});

test('T147⑦：空/undefined 不抛、归 other、仍有话说；raw 恒等于输入', () => {
  for (const x of [undefined, '', '   ']) {
    const fe = friendlyChannelError(x);
    assert.equal(fe.kind, 'other');
    assert.ok(fe.text.trim().length > 0 && fe.next.trim().length > 0);
    assert.equal(fe.raw, x ?? '');
  }
});

test('T147⑧：纯函数——同一输入两次调用结果完全相同', () => {
  const raw = '登录已过期，请重新扫码';
  assert.deepEqual(friendlyChannelError(raw, { scene: '飞书' }), friendlyChannelError(raw, { scene: '飞书' }));
});

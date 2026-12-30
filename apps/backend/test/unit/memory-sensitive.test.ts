/* 敏感记忆按需给（memory/sensitive.ts + store 接线·2026-09-25 自检 F-09）：报告里一轮「系统审查」把记忆中的银行账号、电话整段塞进了提示。
   命门四条——
   ① 认得出：银行卡号 / 账号、证件号、电话、带着值的密码；订单号、年份、「别把密码发给别人」这类不算；
   ② 这一轮话里提到相关的事（开发票、名片…），或提到这条记忆里的人 / 事（「约张总」），照常注入；否则先不进，交给「按需取」那一包——全文一个字不少；
   ③ 调用方不开闸（创作台等别的面）＝注入块逐字节不变；
   ④ 注入与来源标注同一把尺：先没展开的，来源清单里也没有（显示的＝真注入的）；两路共用同一个 scope 也只记一份。
   全部真跑：临时目录里的真 MemoryStore；不扫一行源码文本。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../../src/memory/store.js';
import { applyExtractedCandidates, boundedKnownTexts } from '../../src/chat/delivery.js';
import { sensitiveKinds, neededNow, withholdSensitive, ON_DEMAND_MEMORY_NAME } from '../../src/memory/sensitive.js';

const CARD = '我的银行卡号 6222 0212 3456 7890 123，开户行是城南支行';
const PHONE = '张总手机 13912345678，周末别打';
const STYLE = '写东西喜欢简洁、少用形容词';

function freshStore(): { store: MemoryStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-mem-sensitive-'));
  const store = new MemoryStore(dir);
  for (const t of [CARD, PHONE, STYLE]) store.add('u', 'fact', t);
  return { store, dir };
}
const gateScope = () => ({ sensitive: 'gate' as const, onDemand: [] as Array<{ name: string; text: string; note?: string }> });

test('认得出：卡号 / 账号 / 证件号 / 电话 / 带值的密码；订单号、年份、没带值的「密码」不算', () => {
  assert.deepEqual(sensitiveKinds(CARD), ['account']);
  assert.deepEqual(sensitiveKinds('对公账户 12345678901，户名某某有限公司'), ['account']);
  assert.deepEqual(sensitiveKinds('身份证 11010519491231002X'), ['id']);
  assert.deepEqual(sensitiveKinds(PHONE), ['phone']);
  assert.deepEqual(sensitiveKinds('公司电话 0510-88886666'), ['phone']);
  assert.deepEqual(sensitiveKinds('邮箱密码是 Abc12345'), ['secret']);
  for (const plain of ['订单号 202609250001 已发货', '公司 2008 年成立，注册资本 1000 万', '记住别把密码发给别人', STYLE]) {
    assert.deepEqual(sensitiveKinds(plain), [], plain);
  }
});

test('用不用得着：话里提到相关的事，或提到这条记忆里的人 / 事；常见字撞上不算', () => {
  assert.equal(neededNow('帮我给客户开一张发票', CARD, ['account']), true);
  assert.equal(neededNow('做一张我的名片', PHONE, ['phone']), true);
  assert.equal(neededNow('约张总下周见一面', PHONE, ['phone']), true, '提到这条记忆里的人');
  assert.equal(neededNow('帮我写一份年终总结', CARD, ['account']), false);
  assert.equal(neededNow('我的年终总结写好了吗', CARD, ['account']), false, '「我的」这种常见字撞上不算');
  assert.equal(neededNow('', CARD, ['account']), false);
});

test('这一轮用不着：先不进注入块，全文进「按需取」那一包（一个字不少）；用得着的照常注入', async () => {
  const { store, dir } = freshStore();
  try {
    const sc = gateScope();
    const block = await store.renderBlockAuto('u', '帮我写一份年终总结', sc);
    assert.match(block, /简洁/);
    assert.doesNotMatch(block, /6222|13912345678/, '卡号、电话这一轮不进提示');
    assert.equal(sc.onDemand.length, 1);
    assert.equal(sc.onDemand[0].name, ON_DEMAND_MEMORY_NAME);
    assert.ok(sc.onDemand[0].text.includes(CARD) && sc.onDemand[0].text.includes(PHONE), '全文一个字不少');
    assert.match(String(sc.onDemand[0].note), /^2 条·银行卡 \/ 账号、电话$/);
    const sc2 = gateScope();
    const invoice = await store.renderBlockAuto('u', '给客户开发票，把收款账户写上', sc2);
    assert.ok(invoice.includes('6222 0212 3456 7890 123'), '说到开发票：卡号照常注入');
    assert.doesNotMatch(invoice, /13912345678/, '电话这一轮还是用不着');
    assert.ok(sc2.onDemand[0].text.includes(PHONE) && !sc2.onDemand[0].text.includes(CARD));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('不开闸的面（创作台等）注入块逐字节不变；来源清单与注入同一把尺、共用 scope 也只记一份', async () => {
  const { store, dir } = freshStore();
  try {
    const plain = await store.renderBlockAuto('u', '帮我写一份年终总结');
    assert.ok(plain.includes('6222 0212 3456 7890 123') && plain.includes('13912345678'), '没开闸＝照旧全量');
    assert.equal(plain, store.renderBlock('u', '帮我写一份年终总结'), '与改前的同步路径逐字节一致');
    const sc = gateScope();
    const [block, prov] = await Promise.all([store.renderBlockAuto('u', '帮我写一份年终总结', sc), store.collectProvenanceAuto('u', '帮我写一份年终总结', sc)]);
    assert.doesNotMatch(block, /6222/);
    assert.ok(!prov.items.some((x) => /6222|13912345678/.test(x.ref)), '先没展开的，来源清单里也没有（显示的＝真注入的）');
    assert.ok(prov.items.some((x) => /简洁/.test(x.ref)));
    assert.equal(sc.onDemand.length, 1, '注入与来源两路共用一个 scope：只记一包');
    assert.equal(sc.onDemand[0].text.split('\n').length, 2, '同一条不重复记');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('纯函数：没开闸原样返回；开了闸没有敏感条目时收件盒一件不放', () => {
  const items = [{ text: CARD }, { text: STYLE }];
  assert.equal(withholdSensitive(items, {}), items, '没开闸：同一个数组原样返回');
  const sc = { sensitive: 'gate' as const, text: '写周报', onDemand: [] as Array<{ name: string; text: string }> };
  assert.deepEqual(withholdSensitive([{ text: STYLE }], sc), [{ text: STYLE }]);
  assert.equal(sc.onDemand.length, 0);
});

test('后台去重与自动记忆不携带敏感项或其他会话资料，个人资料按行筛选', async () => {
  const { store, dir } = freshStore();
  try {
    const secret='内部系统登录密码是 TEST-PLACEHOLDER';
    const external='另一个会话的报价备注';
    const mine='交接时核对出厂编号';
    store.add('u','fact',secret);
    store.add('u','fact',external,false,{validity:'situational',scopeId:'conv:else'});
    store.add('u','fact',mine,false,{validity:'situational',scopeId:'conv:mine'});
    store.setProfile('u','重视设备保养\n'+secret+'\n'+PHONE);
    for (const msg of ['你好','请介绍系统', 'keyboard 里的 key 是什么意思', '如何检查登录问题']) {
      const scope=gateScope();
      const rendered=await store.renderBlockAuto('u',msg,scope);
      assert.match(rendered,/重视设备保养/);
      assert.doesNotMatch(rendered,/TEST-PLACEHOLDER|13912345678|6222/);
      assert.doesNotMatch(JSON.stringify(scope.onDemand),/TEST-PLACEHOLDER/);
    }
    const personal=await store.renderBlockAuto('u','张总的电话是多少',gateScope());
    assert.match(personal,/13912345678/);
    assert.doesNotMatch(personal,/TEST-PLACEHOLDER/);
    const known=store.extractionItems('u','conv:mine').map(it=>it.text);
    assert.ok(known.includes(mine) && known.includes(STYLE));
    assert.ok([external,PHONE,CARD,secret].every(item=>!known.includes(item)));
    assert.deepEqual(boundedKnownTexts([PHONE,CARD,mine,secret]),[mine]);
    const added=await applyExtractedCandidates(store,'u',[
      {kind:'fact',text:'工厂密码是 DEMO-NOT-FOR-LOGIN'},
      {kind:'fact',text:'扩展备注',rationale:'password=exampleonly'},
      {kind:'preference',text:'每周三归档过磅单',validity:'durable'},
    ],'conv:mine');
    assert.equal(added,1);
    assert.equal(store.get('u').facts.some(it=>it.text===secret),true,'原始手动记忆仍留在本地');
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

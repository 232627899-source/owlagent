/* 记忆的「时效 / 情境」（memory/validity.ts + store 接线·2026-09-21）：用户「很多信息是及时性的，过了那个时间或者过了那件事就没用了，
   要具体问题具体分析，不能张冠李戴」。命门四条——
   ① 一事一议的记忆**只在它自己那次对话**里进，或用户在别的对话里**再提到那件事**才进；不管语义多像、标没标重要；
   ② 有时限的过期就不进（面板仍在、可恢复）；
   ③ 旧条目（没有时效字段）一切照旧——注入块逐字节不变（零回归）；
   ④ 语义召回不再「把名额填满」：不够像的不进。
   全部真跑：临时目录里的真 MemoryStore + 注入的桩向量；不扫一行源码文本。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../../src/memory/store.js';
import {
  parseValidUntil, admissible, topicMentioned, normalizeValidityFields, suggestValidity, validityLabel,
} from '../../src/memory/validity.js';

const DAY = 86_400_000;
/** 2026-09-21（周一）12:00 本机时区——相对日期全按它算，测试不随「今天」漂。 */
const NOW = new Date(2026, 8, 21, 12, 0, 0).getTime();
const dayOf = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function freshStore(): { store: MemoryStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-mem-validity-'));
  return { store: new MemoryStore(dir), dir };
}

test('到期解析：绝对日期 / 中文相对说法都按本机时区算到当天结束；认不出绝不编', () => {
  assert.equal(dayOf(parseValidUntil('2026-09-26', NOW)!), '2026-09-26');
  assert.equal(dayOf(parseValidUntil('2026/9/26', NOW)!), '2026-09-26');
  assert.equal(dayOf(parseValidUntil('2026年9月26日', NOW)!), '2026-09-26');
  assert.equal(dayOf(parseValidUntil('9月26日前', NOW)!), '2026-09-26', '没写年＝今年');
  assert.equal(dayOf(parseValidUntil('3月5日前', NOW)!), '2027-03-05', '没写年但已过去＝明年');
  assert.equal(dayOf(parseValidUntil('今天', NOW)!), '2026-09-21');
  assert.equal(dayOf(parseValidUntil('明天', NOW)!), '2026-09-22');
  assert.equal(dayOf(parseValidUntil('本周内', NOW)!), '2026-09-27', '周一说本周＝到周日');
  assert.equal(dayOf(parseValidUntil('下周', NOW)!), '2026-10-04');
  assert.equal(dayOf(parseValidUntil('月底前', NOW)!), '2026-09-30');
  assert.equal(dayOf(parseValidUntil('下个月', NOW)!), '2026-10-31');
  assert.equal(dayOf(parseValidUntil('三天内', NOW)!), '2026-09-24');
  assert.equal(dayOf(parseValidUntil('2周后', NOW)!), '2026-10-05');
  assert.equal(dayOf(parseValidUntil('周五前', NOW)!), '2026-09-25', '本周还没到的周五');
  assert.equal(dayOf(parseValidUntil('周一', NOW)!), '2026-09-21', '今天就是周一＝今天');
  assert.equal(dayOf(parseValidUntil('下周三', NOW)!), '2026-09-30');
  assert.equal(parseValidUntil(NOW + DAY, NOW), NOW + DAY, '时间戳原样认');
  const end = new Date(parseValidUntil('2026-09-26', NOW)!);
  assert.equal(end.getHours(), 23, '到期＝那天结束，白天说「周五前」周五当天还算数');
  for (const bad of ['', '随便什么时候', '永远', '2026-13-99', '2026-02-30', '2026年4月31日', '2月30日', 12345, null, undefined]) {
    assert.equal(parseValidUntil(bad, NOW), undefined, `认不出 ${JSON.stringify(bad)} 就不编`);
  }
});

test('写端归一：有时限没日期降为一事一议或长期；一事一议没情境没话题回长期；交付口径永远长期', () => {
  assert.deepEqual(normalizeValidityFields({ validity: 'temporal', validUntil: '本周内' }, NOW).validity, 'temporal');
  assert.deepEqual(normalizeValidityFields({ validity: 'temporal', validUntil: '说不清' , topic: '张总报价' }, NOW), { validity: 'situational', topic: '张总报价' });
  assert.deepEqual(normalizeValidityFields({ validity: 'temporal', validUntil: '说不清' }, NOW), {}, '没日期也没情境＝长期（什么都不落）');
  assert.deepEqual(normalizeValidityFields({ validity: 'situational' }, NOW), {}, '一事一议既没情境也没话题＝长期，否则永远进不了任何一轮');
  assert.deepEqual(normalizeValidityFields({ validity: 'situational', scopeId: 'conv:1' }, NOW), { validity: 'situational', scopeId: 'conv:1' });
  assert.deepEqual(normalizeValidityFields({ validity: 'durable', scopeId: 'conv:1', validUntil: '明天' }, NOW), { validity: 'durable', scopeId: 'conv:1' }, '明确说长期就带 durable（再记同一句时据此改回长期）、到期一律丢');
  assert.deepEqual(normalizeValidityFields({ validity: '乱写', topic: 'x' }, NOW), { validity: 'situational', topic: 'x' }, '脏枚举不落；给了话题没说清时效＝一事一议（保守）');
  assert.deepEqual(normalizeValidityFields({ topic: '张总' }, NOW), { validity: 'situational', topic: '张总' }, '只给话题＝绑定那件事');
  assert.deepEqual(normalizeValidityFields({ validity: 'durable', topic: '张总', validUntil: '明天' }, NOW), { validity: 'durable' }, '长期不带话题、不带到期（改回长期时旧话题不残留）');
  assert.deepEqual(normalizeValidityFields({ validity: 'temporal', validUntil: '明天', topic: '张总' }, NOW).topic, undefined, '有时限也不带话题');
});

test('门禁：一事一议只在自己那次对话、或再提到那件事时进；有时限过期不进；旧条目恒进', () => {
  const sit = { validity: 'situational' as const, scopeId: 'conv:A', topic: '张总报价单' };
  assert.equal(admissible(sit, { scopeId: 'conv:A', text: '继续', now: NOW }), 'ok', '同一次对话');
  assert.equal(admissible(sit, { scopeId: 'conv:B', text: '帮我写个方案', now: NOW }), 'out-of-scope', '别的对话、没提那件事');
  assert.equal(admissible(sit, { scopeId: 'conv:B', text: '张总报价单改一下', now: NOW }), 'ok', '别的对话但提到了那件事');
  assert.equal(admissible(sit, { text: '张总 报价单', now: NOW }), 'ok', '没给情境（通道/接口）也认「再提到」');
  assert.equal(admissible(sit, { now: NOW }), 'out-of-scope', '没情境也没话，不进');
  const tmp = { validity: 'temporal' as const, validUntil: NOW + DAY };
  assert.equal(admissible(tmp, { now: NOW }), 'ok');
  assert.equal(admissible(tmp, { now: NOW + 2 * DAY }), 'expired');
  assert.equal(admissible({ validity: 'temporal' }, { now: NOW }), 'ok', '有时限却没日期（不该出现）按能进');
  assert.equal(admissible({}, { scopeId: 'conv:Z', now: NOW }), 'ok', '旧条目没有字段＝长期');
  assert.equal(admissible({ scopeId: 'conv:A' }, { scopeId: 'conv:B', now: NOW }), 'ok', '长期条目带的 scopeId 只是备注，不参与门禁');
  // 再提到那件事：整条包含 / 多词话题按覆盖率
  assert.equal(topicMentioned('张总报价单', '张总的报价单再看看'), true, '中间插了字也认得出（分词覆盖）');
  assert.equal(topicMentioned('张总报价单', '报价单怎么写'), false, '只提报价单、没提张总：不算提到那件事');
  assert.equal(topicMentioned('张总报价单', '李总的合同再看看'), false);
  assert.equal(topicMentioned('世昌 饲料 报价', '世昌那边饲料报价怎么定'), true, '多词话题被覆盖到六成即算提到');
  assert.equal(topicMentioned('报', '报价'), false, '单字话题不算（防误命中）');
  assert.equal(topicMentioned(undefined, '什么都行'), false);
});

test('注入（关键词档）：一事一议的记忆只在自己那次对话里出现；换个对话就没了；提到那件事又回来；标了重要也一样', () => {
  const { store, dir } = freshStore();
  try {
    const ws = 'admin';
    store.add(ws, 'fact', '老板姓王');
    store.add(ws, 'fact', '张总这单要蓝色主色', true, { validity: 'situational', scopeId: 'conv:A', topic: '张总这单' });
    store.add(ws, 'preference', '汇报要 Word 不要 PPT');
    const inA = store.renderBlock(ws, '继续做', { scopeId: 'conv:A' });
    assert.ok(inA.includes('张总这单要蓝色主色'), '同一次对话里进');
    assert.ok(inA.includes('[' + dayOf(Date.now()) + '·一事一议·张总这单]'), '注入行写明哪天记的、为哪件事');
    assert.ok(inA.includes('带 [日期·情境] 标注的是过去某件事上记的备忘'), '块末有一句交代：只有相符才用、拿不准先问');
    const inB = store.renderBlock(ws, '帮我写个方案', { scopeId: 'conv:B' });
    assert.ok(!inB.includes('张总这单'), '别的对话：不管标没标重要，一律不进');
    assert.ok(inB.includes('老板姓王') && inB.includes('汇报要 Word'), '长期条目照旧');
    assert.ok(!inB.includes('带 [日期·情境] 标注'), '本轮没注入一事一议的，就不多那句交代（旧路零回归）');
    const back = store.renderBlock(ws, '张总这单的方案改一下', { scopeId: 'conv:B' });
    assert.ok(back.includes('张总这单要蓝色主色'), '别的对话里提到那件事 → 回来');
    // 来源标注与注入同一口径，且带时效小标签
    const provB = store.collectProvenance(ws, '帮我写个方案', { scopeId: 'conv:B' });
    assert.ok(!provB.items.some((i) => i.ref.includes('张总')), '来源清单也没有它（显示的==真注入的）');
    const provA = store.collectProvenance(ws, '继续做', { scopeId: 'conv:A' });
    const hit = provA.items.find((i) => i.ref.includes('张总'));
    assert.ok(hit && hit.note === '一事一议·张总这单', `来源条目带时效标签（实得 ${JSON.stringify(hit?.note)}）`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('注入：有时限的到期就不进、改成长期即恢复；面板改时效认不出日期就不改', () => {
  const { store, dir } = freshStore();
  try {
    const ws = 'admin';
    store.add(ws, 'fact', '本周促销价八折', false, { validity: 'temporal', validUntil: '2020-01-01' });
    store.add(ws, 'fact', '下月起报价上调', false, { validity: 'temporal', validUntil: '2099-12-31' });
    const block = store.renderBlock(ws, '报价怎么算');
    assert.ok(!block.includes('本周促销价八折'), '过期的不进');
    assert.ok(block.includes('[' + dayOf(Date.now()) + '·有效到 2099-12-31] 下月起报价上调'), '没过期的进，并写明有效到哪天');
    const list = store.list(ws);
    const expired = list.facts.find((f) => f.text.includes('促销'))!;
    assert.equal(validityLabel(expired).startsWith('已过期'), true, '面板上标「已过期」（条目还在，一条没删）');
    assert.equal(store.setValidity(ws, 'fact', expired.at, { validity: 'temporal', validUntil: '说不清' }, expired.text), false, '到期认不出 → 不改、不编');
    assert.equal(store.setValidity(ws, 'fact', expired.at, { validity: 'situational' }, expired.text), false, '一事一议没话题 → 不改');
    assert.equal(store.setValidity(ws, 'fact', expired.at, { validity: 'durable' }, expired.text), true, '改成长期＝恢复');
    assert.ok(store.renderBlock(ws, '报价怎么算').includes('本周促销价八折'), '恢复后又进了');
    assert.equal(store.setValidity(ws, 'fact', expired.at, { validity: 'situational', topic: '促销活动' }, expired.text), true);
    assert.ok(!store.renderBlock(ws, '报价怎么算', { scopeId: 'conv:X' }).includes('本周促销价八折'), '改成一事一议后别的对话不进');
    assert.ok(store.renderBlock(ws, '促销活动的价格', { scopeId: 'conv:X' }).includes('本周促销价八折'), '提到那件事就进');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('零回归：没有时效字段的旧记忆，注入块与来源清单逐字节等同于改动前的写法', () => {
  const { store, dir } = freshStore();
  try {
    const ws = 'admin';
    store.add(ws, 'fact', '老板姓王');
    store.add(ws, 'preference', '汇报要 Word 不要 PPT', true);
    store.setProfile(ws, '做变压器。');
    const expected = '【用户画像】\n做变压器。\n\n已知事实：\n- 老板姓王\n\n用户偏好：\n- 汇报要 Word 不要 PPT';
    assert.equal(store.renderBlock(ws, '汇报'), expected, '旧路一个字不变');
    assert.equal(store.renderBlock(ws, '汇报', { scopeId: 'conv:任意' }), expected, '带了情境也不变（长期条目不看情境）');
    const prov = store.collectProvenance(ws, '汇报');
    assert.ok(prov.items.every((i) => !('note' in i) || i.note === undefined), '长期条目的来源项不带时效标签');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('自动提炼与模型 remember 走 addAuto：时效字段照样落库；再记同一句带了新时效就按新的、没带就不动', async () => {
  const { store, dir } = freshStore();
  try {
    const ws = 'admin';
    assert.equal(await store.addAuto(ws, 'fact', '李经理这批货要加急', false, { validity: 'situational', scopeId: 'conv:A', topic: '李经理这批货' }), true);
    let it = store.list(ws).facts[0];
    assert.equal(it.validity, 'situational');
    assert.equal(it.topic, '李经理这批货');
    assert.equal(it.scopeId, 'conv:A');
    // 再记同一句、没带时效 → 不动（绝不把一事一议悄悄抹成长期）
    store.add(ws, 'fact', '李经理这批货要加急', true);
    it = store.list(ws).facts[0];
    assert.equal(it.validity, 'situational', '没带时效的再记不改时效');
    assert.equal(it.imp, true, '重要照标');
    // 再记同一句、明确说长期 → 按这次的
    store.add(ws, 'fact', '李经理这批货要加急', false, { validity: 'durable' });
    it = store.list(ws).facts[0];
    assert.equal(it.validity, undefined, '明确改长期');
    assert.ok(!Object.keys(it).includes('validity') && !Object.keys(it).includes('topic'), '长期的落盘形状＝没有这两个字段（与旧条目同形）');
    assert.equal(it.scopeId, 'conv:A', '在哪儿学到的备注保留');
    store.add(ws, 'fact', '公司在无锡', false, { validity: 'durable', scopeId: 'conv:A' });
    const wx = store.list(ws).facts.find((f) => f.text === '公司在无锡')!;
    assert.ok(!Object.keys(wx).includes('validity'), '新建时明确写长期也不落字段');
    // 交付口径永远长期
    store.add(ws, 'preference', '以后报告都自动出文件成 Word 存桌面', true, { category: 'delivery', validity: 'situational', topic: '这次' });
    const deliv = store.list(ws).preferences.find((p) => p.category === 'delivery')!;
    assert.equal(deliv.validity, undefined, '交付口径不许被标成一事一议');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('旧记忆确定性整理：带明确日期的标有时限（按记下那天算）、「这次/这单」口吻标一事一议、其余不动、只标不删、跑两遍结果一样', () => {
  const { store, dir } = freshStore();
  try {
    const ws = 'admin';
    store.add(ws, 'fact', '老板姓王');
    store.add(ws, 'fact', '本周五前把方案发给张总');
    store.add(ws, 'fact', '这单的报价按八折');
    // 交付口径故意带「这单」口吻：整理时若不放过交付口径，它就会被标成一事一议——守卫一拆这条就红（变异自检抓过：正文没口吻时守卫在不在都轮不到它）
    store.add(ws, 'preference', '这单起以后都用 Word 出报告', true, { category: 'delivery' });
    const before = store.list(ws);
    const changed = store.reclassify(ws);
    assert.equal(changed.length, 2, `只改带日期与一事一议口吻的两条（实得 ${changed.length}）`);
    const after = store.list(ws);
    assert.equal(after.facts.length + after.preferences.length, before.facts.length + before.preferences.length, '一条没删');
    const dated = after.facts.find((f) => f.text.includes('周五'))!;
    assert.equal(dated.validity, 'temporal');
    assert.equal(dayOf(dated.validUntil!), dayOf(parseValidUntil('周五前', dated.at)!), '按记下那天的周五算');
    const sit = after.facts.find((f) => f.text.includes('这单'))!;
    assert.equal(sit.validity, 'situational');
    assert.equal(sit.topic, '这单的报价按八折');
    assert.equal(after.facts.find((f) => f.text === '老板姓王')!.validity, undefined, '普通事实不动');
    assert.equal(after.preferences[0].category, 'delivery', '夹具前置：这条确实是交付口径');
    assert.equal(after.preferences[0].validity, undefined, '交付口径不动（哪怕正文带「这单」口吻）');
    assert.equal(store.reclassify(ws).length, 0, '再跑一遍：定过的不再动');
    assert.equal(suggestValidity('明天开会带上样品', NOW)?.validity, 'temporal');
    assert.equal(suggestValidity('公司在无锡', NOW), undefined);
    assert.equal(suggestValidity('每周一开例会', NOW), undefined, '长期安排不是到期');
    assert.equal(suggestValidity('周一到周五上班', NOW), undefined, '作息不是到期');
    assert.equal(dayOf(suggestValidity('本周五前把方案发给张总', NOW)!.validUntil!), '2026-09-25', '「本周五」认成周五、不是这周日');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('语义档不再「把名额填满」：不够像的不进；融合档关键词没命中的也要够像', async () => {
  const { store, dir } = freshStore();
  try {
    const ws = 'admin';
    // 30 条无关事实（> 注入封顶 24，才会走语义择优）+ 1 条相关
    for (let i = 0; i < 30; i++) store.add(ws, 'fact', `无关事实第${i}号 ${'甲乙丙丁戊己庚辛'[i % 8]}`);
    store.add(ws, 'fact', '公司报价单模板放在共享盘 Q 目录');
    // 桩向量：查询与「报价单模板」那条余弦 0.9，其余 0.2（明显不像）
    const vecOf = (t: string): Float32Array => (t.includes('报价单模板') || t === '报价单在哪' ? Float32Array.from([1, 0]) : Float32Array.from([0.2, Math.sqrt(1 - 0.04)]));
    const embed = async (texts: string[]) => texts.map(vecOf);
    const block = await store.renderBlockSmart(ws, '报价单在哪', { mode: 'semantic', embed, srcSig: 'stub' });
    const lines = block.split('\n').filter((l) => l.startsWith('- '));
    assert.equal(lines.length, 1, `只进真相关的那一条（实得 ${lines.length} 条）——不再拉满 24 条凑数`);
    assert.ok(lines[0].includes('报价单模板'));
    const hybrid = await store.renderBlockSmart(ws, '报价单在哪', { mode: 'hybrid', embed, srcSig: 'stub' });
    assert.equal(hybrid.split('\n').filter((l) => l.startsWith('- ')).length, 1, '融合档：关键词没命中又不够像的也不进');
    // 语义档同样过时效门禁：一事一议的在别的对话里不进
    store.add(ws, 'fact', '张总要的报价单模板用蓝色版', false, { validity: 'situational', scopeId: 'conv:A', topic: '张总' });
    const other = await store.renderBlockSmart(ws, '报价单在哪', { mode: 'semantic', embed, srcSig: 'stub', scopeId: 'conv:B' });
    assert.ok(!other.includes('蓝色版'), '语义再像也不跨事件');
    const same = await store.renderBlockSmart(ws, '报价单在哪', { mode: 'semantic', embed, srcSig: 'stub', scopeId: 'conv:A' });
    assert.ok(same.includes('蓝色版'), '自己那次对话里进');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('导出 / 导入：时效字段随记忆包走，一个不丢', () => {
  const a = freshStore();
  const b = freshStore();
  try {
    a.store.add('w', 'fact', '张总这单要蓝色', false, { validity: 'situational', scopeId: 'conv:A', topic: '张总这单' });
    a.store.add('w', 'fact', '月底前交付', false, { validity: 'temporal', validUntil: '2099-12-31' });
    const pkg = a.store.exportAll('w');
    const items = pkg.items.filter((i) => i.kind === 'fact');
    assert.equal(items.find((i) => i.text.includes('蓝色'))?.validity, 'situational');
    assert.equal(items.find((i) => i.text.includes('蓝色'))?.topic, '张总这单');
    assert.equal(typeof items.find((i) => i.text.includes('月底'))?.validUntil, 'number');
    b.store.importWithResolution('w2', pkg.items, { default: 'keep' });
    const got = b.store.list('w2').facts;
    assert.equal(got.find((f) => f.text.includes('蓝色'))?.validity, 'situational');
    assert.equal(got.find((f) => f.text.includes('蓝色'))?.topic, '张总这单');
    assert.equal(got.find((f) => f.text.includes('月底'))?.validity, 'temporal');
    assert.ok(!b.store.renderBlock('w2', '方案', { scopeId: 'conv:X' }).includes('蓝色'), '导入端同样守门');
  } finally {
    fs.rmSync(a.dir, { recursive: true, force: true });
    fs.rmSync(b.dir, { recursive: true, force: true });
  }
});

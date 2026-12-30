/* 知识库召回改法门禁（2026-09-21·优化清单第 2 条）：块级融合 / 配额随预算放开 / 词面重排 / 关键词路多簇片段 / 短句追问改写。
   全部真跑（临时目录里的真 KnowledgeStore + 假向量索引），不扫源码文本。真实知识库评测（scripts/kb-eval-real.mjs）改前后：
   融合路答案命中 38/64 → 68/72、纯关键词 45/64 → 55/72——这里钉的是让这些数字成立的那几条规则，每条都能单独让测试转红。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { pickKnowledgeForChat } from '../../src/knowledge/assemble.js';
import { TOC_LINE_SHARE, expandFollowUpQuery, isBareAttributeQuestion, lexicalCoverage, overlaps, perEntryQuota, prevUserTextOf, queryFacets, tocCoveredBy, tocHeading, tocLikeness } from '../../src/knowledge/fusion.js';

type Hit = { entryId: string; text: string; score: number };
/** 假向量索引：按条目给定「语义路会返回哪几块」；与生产 KnowledgeVectorIndex 只需这三个方法。 */
function fakeVec(hits: Hit[]) {
  return { hasVectors: async () => true, search: async (_u: string, _q: string, topK: number) => hits.slice(0, topK), indexedEntryIds: async () => new Set(hits.map((h) => h.entryId)) };
}
function fresh(): { kb: KnowledgeStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-kb-fusion-'));
  const kb = new KnowledgeStore(dir);
  kb.setVectorEnabled('u', true);
  return { kb, dir };
}
const BIG = 1_000_000; // 百万窗口：单库一轮 16 条

test('配额随注入预算放开：4 条时仍是 2（老口径），16 条时 8，24 条时 12', () => {
  assert.equal(perEntryQuota(4, 2), 2);
  assert.equal(perEntryQuota(6, 2), 3);
  assert.equal(perEntryQuota(16, 2), 8);
  assert.equal(perEntryQuota(24, 2), 12);
  assert.equal(perEntryQuota(0, 2), 2, '算不出预算 → 地板');
});

test('短句追问改写：短且像追问才带上上一问；长句 / 独立问题 / 没有上一问原样不动', () => {
  assert.equal(expandFollowUpQuery('那 PT 呢', '软翼型号里的 UR 是什么意思'), '软翼型号里的 UR 是什么意思 那 PT 呢');
  assert.equal(expandFollowUpQuery('自重呢', 'WST-UR-2000L 的本体尺寸是多少'), 'WST-UR-2000L 的本体尺寸是多少 自重呢');
  assert.equal(expandFollowUpQuery('详细说说', '云帆的灭火药剂怎么起作用'), '云帆的灭火药剂怎么起作用 详细说说');
  assert.equal(expandFollowUpQuery('第二点呢', '星槐有哪几个业务板块'), '星槐有哪几个业务板块 第二点呢');
  assert.equal(expandFollowUpQuery('杭州科宏哪一年成立', '软翼型号里的 UR 是什么意思'), '杭州科宏哪一年成立', '独立的新问题不带');
  assert.equal(expandFollowUpQuery('那我们的报价单模板放在共享盘哪个目录里面', '上一问'), '那我们的报价单模板放在共享盘哪个目录里面', '长句不带（自己说清楚了）');
  assert.equal(expandFollowUpQuery('自重呢', ''), '自重呢', '没有上一问就原样');
  assert.equal(expandFollowUpQuery('  ', '上一问'), '', '空话原样');
  const msgs = [{ role: 'user', content: '第一问' }, { role: 'assistant', content: '答' }, { role: 'user', content: [{ type: 'text', text: '第二问' }] }, { role: 'assistant', content: '答' }, { role: 'user', content: '那呢' }];
  assert.equal(prevUserTextOf(msgs), '第二问', '上一轮用户说的话＝当轮之前最后一条 user（多段内容取 text）');
  assert.equal(prevUserTextOf([{ role: 'user', content: '只有一问' }]), '', '第一轮没有上一问');
});

test('只问属性、不带主语的短问也算追问（「总部在哪」「地址和电话」）；自带主语的新问题、闲聊一律不算', () => {
  for (const s of ['总部在哪', '地址和电话', '多少钱', '价格贵', '主要业务有哪些', '公司地址', '什么时候成立的', '保修多久', '尺寸多大', '误差是多少', '创始人是谁', '官网是什么', '是什么意思', '怎么联系', '效果怎么样']) {
    assert.equal(isBareAttributeQuestion(s), true, `「${s}」问的还是上一轮那个东西`);
  }
  for (const s of ['云帆总部地址', '新华社报价多少', '天气怎么样', '媒体产品报价', '北京在哪', '开会时间', '今天几号', 'UR 代表哪种车', 'PT 的自重', '2000L 多重', '产品手册在哪', '有意思', '好的', '谢谢', '']) {
    assert.equal(isBareAttributeQuestion(s), false, `「${s}」自带主语 / 没在问属性，不算追问`);
  }
  assert.equal(expandFollowUpQuery('总部在哪', '星槐集团哪一年成立'), '星槐集团哪一年成立 总部在哪');
  assert.equal(expandFollowUpQuery('地址和电话', '杭州科宏哪一年成立'), '杭州科宏哪一年成立 地址和电话');
  assert.equal(expandFollowUpQuery('云帆总部地址', '星槐集团哪一年成立'), '云帆总部地址', '换了话题、自己说清了主语：原样');
  assert.equal(expandFollowUpQuery('天气怎么样', '星槐集团哪一年成立'), '天气怎么样', '跟上一句无关的新问题：原样');
});

test('上一句（通道口径·按当轮原话定位）：当轮后面跟着多图卡、两条话挨着进来都认得准；不给原话时与网页口径一字不差', () => {
  const u = (content: string) => ({ role: 'user', content });
  const a = (content: string) => ({ role: 'assistant', content });
  assert.equal(prevUserTextOf([u('星槐哪年成立'), a('1998'), u('总部在哪'), u('[图片]'), u('[图片]')], '总部在哪'), '星槐哪年成立', '当轮后面跟着多图卡');
  assert.equal(prevUserTextOf([u('问甲'), u('问乙'), a('答甲')], '问乙'), '问甲', '两条话挨着进来、第一条的回复排在后面');
  assert.equal(prevUserTextOf([u('星槐哪年成立'), u('[图片]'), a('答'), u('总部在哪')], '总部在哪'), '星槐哪年成立', '上一轮的多图卡、空话跳过');
  assert.equal(prevUserTextOf([u('星槐哪年成立'), a('答'), u('总部在哪\n（附件：图片）')], '总部在哪'), '星槐哪年成立', '记录里的当轮原话带了附件注：找不到就按末条算');
  assert.equal(prevUserTextOf([u('总部在哪')], '总部在哪'), '', '第一轮没有上一句');
  assert.equal(prevUserTextOf([u('星槐哪年成立'), a('答'), u('总部在哪'), u('[图片]')]), '总部在哪', '不给原话＝网页口径（倒数第二条 user）原样不动');
});

test('词面覆盖：型号 / 数字 / 缩写这类精确词面各算一票，块里有就算；问句噪声不计', () => {
  assert.deepEqual(queryFacets('WST-UR-2000L 的自重是多少').filter((f) => /[a-z0-9]/.test(f)), ['wst-ur-2000l']);
  assert.ok(queryFacets('报价单模板放在哪').includes('报价单'));
  assert.ok(!queryFacets('报价单模板放在哪').includes('放在哪'), '问句噪声三字 gram 不算实词面');
  assert.equal(lexicalCoverage('WST-UR-2000L 自重', 'WST-UR-2000L 是 2 吨级选手，自重 500kg'), 1);
  assert.ok(lexicalCoverage('WST-UR-2000L 自重', '手册第 1 块') < 0.5);
  assert.equal(lexicalCoverage('', '随便'), 0);
  assert.equal(overlaps('…云帆（示例）智能科技有限公司…', '云帆（示例）智能科技有限公司'), true, '一段包着另一段＝同一处');
  assert.equal(overlaps('手册第 1 块正文', '售后保修三年·免费上门'), false);
});

test('块级融合：关键词路找到的答案片段不再被同条目的语义块覆盖；两路命中同一处正文只留一块', async () => {
  const { kb, dir } = fresh();
  try {
    const manual = kb.create('u', { title: '产品手册', content: `第一章 概述。${'产品概述文字。'.repeat(40)}\n第二章 参数。WST-UR-2000L 的额定顶升负载 2000kg，本体尺寸 1500×1200×320mm，自重 500kg。${'其它参数说明。'.repeat(40)}` } as never)!;
    const vec = fakeVec([
      { entryId: manual.id, text: '第一章 概述。产品概述文字。产品概述文字。', score: 0.9 },
      { entryId: manual.id, text: '产品概述文字。产品概述文字。产品概述文字。', score: 0.85 },
    ]);
    const r = await pickKnowledgeForChat(kb, vec as never, 'u', 'WST-UR-2000L 自重多少', [], undefined, undefined, BIG);
    assert.ok(r.block.includes('自重 500kg'), '关键词路命中的「自重 500kg」那一段必须进注入块（改前被语义块覆盖掉）');
    const items = r.block.split(/\n(?=\d{1,2}\. )/).filter((p) => /^\d{1,2}\. /.test(p));
    assert.ok(items[0]?.includes('自重 500kg'), '问的词都在的那一段排第一（词面重排）');
    // 语义块与关键词片段是同一处正文 → 只留一块
    const vec2 = fakeVec([{ entryId: manual.id, text: '第二章 参数。WST-UR-2000L 的额定顶升负载 2000kg，本体尺寸 1500×1200×320mm，自重 500kg。', score: 0.9 }]);
    const r2 = await pickKnowledgeForChat(kb, vec2 as never, 'u', 'WST-UR-2000L 自重多少', [], undefined, undefined, BIG);
    assert.equal((r2.block.match(/自重 500kg/g) || []).length, 1, '同一处正文两路都中：合并成一块，不重复注入');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('配额跟着预算走：百万窗口一条目最多 8 块；默认窗口仍最多 2 块（老口径一字不变）', async () => {
  const { kb, dir } = fresh();
  try {
    const big = kb.create('u', { title: '超长手册', content: '手册正文' } as never)!;
    const other = kb.create('u', { title: '售后政策', content: '售后保修三年·免费上门' } as never)!;
    const hits: Hit[] = Array.from({ length: 12 }, (_, i) => ({ entryId: big.id, text: `手册第 ${i + 1} 块，内容各不相同 ${i}`, score: 0.95 - i * 0.01 }));
    hits.splice(3, 0, { entryId: other.id, text: '售后保修三年·免费上门', score: 0.9 }); // 别的条目排在第 4 位：小窗只取前 5 个命中也看得到它
    const vec = fakeVec(hits);
    const bigWin = await pickKnowledgeForChat(kb, vec as never, 'u', '手册内容', [], undefined, undefined, BIG);
    const nBig = (bigWin.block.match(/手册第 \d+ 块/g) || []).length; // 同一份资料的几块并成一条（2026-09-26）：按正文里的块数数
    assert.ok(nBig >= 6 && nBig <= 8, `百万窗口：长手册最多 8 块（实得 ${nBig}）——不再卡在 2 块`);
    assert.ok(bigWin.items.some((i) => i.ref === '售后政策'), '别的条目照样进');
    const small = await pickKnowledgeForChat(kb, vec as never, 'u', '手册内容', [], undefined);
    assert.ok((small.block.match(/手册第 \d+ 块/g) || []).length <= 2, '默认窗口仍最多 2 块（老口径）');
    assert.ok(small.items.some((i) => i.ref === '售后政策'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('同一份资料入选的几块并成一条：标题只出一次、依据来源只记一次；块按分数接好，资料之间按各自最好的那块排', async () => {
  const { kb, dir } = fresh();
  try {
    const manual = kb.create('u', { title: '产品手册', content: '手册正文' } as never)!;
    const policy = kb.create('u', { title: '售后政策', content: '售后正文' } as never)!;
    const vec = fakeVec([
      { entryId: manual.id, text: '手册甲段：顶升负载两吨', score: 0.95 },
      { entryId: policy.id, text: '政策段：整机保修三年', score: 0.9 },
      { entryId: manual.id, text: '手册乙段：本体自重半吨', score: 0.85 },
      { entryId: manual.id, text: '手册丙段：最高速度每秒两米', score: 0.8 },
    ]);
    const r = await pickKnowledgeForChat(kb, vec as never, 'u', '机器人参数', [], undefined, undefined, BIG);
    const items = r.block.split(/\n(?=\d{1,2}\. )/).filter((p) => /^\d{1,2}\. /.test(p));
    assert.equal(items.length, 2, '两份资料就是两条（原先一块一条：手册顶了三个标题、占三个名额）');
    assert.equal((r.block.match(/产品手册/g) || []).length, 1, '手册标题只出一次');
    assert.deepEqual(r.items.map((i) => i.ref), ['产品手册', '售后政策'], '依据来源一份资料只记一次，先后按各自最好的那块');
    const [a, b, c] = ['顶升负载两吨', '本体自重半吨', '最高速度每秒两米'].map((t) => items[0].indexOf(t));
    assert.ok(a >= 0 && a < b && b < c, '同一份资料里的几块按分数接好、一块不少');
    assert.ok(items[1].includes('整机保修三年'));
    // 资料之间按各自最好的那块排，不按先被找到的次序：只命中一页目录的资料（降权）让给正文命中的那份
    const tocOnly = kb.create('u', { title: '目录册', content: '目录册正文' } as never)!;
    const vec2 = fakeVec([
      { entryId: tocOnly.id, text: '目  录\n第一章 公司概况\t3\n第二章 售后服务政策\t5\n第三章 保修期限与范围\t6\n第四章 上门服务流程\t7', score: 0.95 },
      { entryId: policy.id, text: '政策段：整机保修三年', score: 0.9 },
    ]);
    const r2 = await pickKnowledgeForChat(kb, vec2 as never, 'u', '保修怎么算', [], undefined, undefined, BIG);
    assert.deepEqual(r2.items.map((i) => i.ref), ['售后政策', '目录册'], '先被找到的是目录那份，排在前面的是正文命中的那份');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('关键词路：命中位置取全部出现（第一次常在目录里）、长条目多带两个次密簇、短代号整词是强信号', () => {
  const { kb, dir } = fresh();
  try {
    const toc = '目录\n1.1 配方库简介\n1.2 配方库使用\n1.3 配方库维护\n';
    const filler = '这里是与配方无关的正文，讲的是别的事情。'.repeat(120);
    const answer = '49 水产料成品配方库（13个配方，编号SC-A801至SC-A813）。配方库按阶段分档。';
    kb.create('u', { title: '研发知识库', content: toc + filler + answer + filler } as never);
    const r = kb.retrieveForChat('u', '水产料成品配方库有几个配方', 4);
    assert.equal(r.results.length, 1);
    const texts = [r.results[0].snippet, ...(r.results[0].extra || [])];
    assert.ok(texts.some((t) => t.includes('SC-A801')), `答案簇必须在摘要或次密簇里（实得 ${texts.map((t) => t.slice(0, 30)).join(' | ')}）`);
    assert.ok((r.results[0].extra || []).length <= 2, '最多两个次密簇');
    kb.create('u', { title: '型号命名规则', content: 'WST-XX-XXXX-YY\nXX 产品类型码\nUR = Under-Ride 潜伏式AGV\nPT = Pallet Truck 自动地牛/托盘搬运AGV\nFL = Forklift 堆高式AGV叉车' } as never);
    const pt = kb.retrieveForChat('u', 'PT 型是什么产品', 4);
    assert.ok(pt.results.some((x) => x.title === '型号命名规则' && x.snippet.includes('Pallet Truck')), '两位代号 PT 整词命中＝强信号（切不出三字 gram 也够得着）');
    kb.create('u', { title: '专家介绍', content: '资深 expert 团队，擅长部署。' } as never);
    const noFalse = kb.retrieveForChat('u', 'pt', 4);
    assert.ok(!noFalse.results.some((x) => x.title === '专家介绍'), '"pt" 落在 "expert" 里不算整词命中');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 2026-09-25：没开语义检索时（默认就是这条路）只给每条最密那一段，检索已找到的次密段被丢掉——真实题库这条路没答到的 13 道里 11 道文档是找对了的。
test('关键词兜底（没开语义检索时默认走这条）：长资料里已找到的次密段也带给 AI，答案不在最密那段也够得着；带几段跟着预算走，入选哪些条目、排第几不变', async () => {
  const { kb, dir } = fresh();
  try {
    const gap = '这一段讲的是别的事情，与问题无关。'.repeat(30); // 每段隔开 500 多字，各成一簇
    const faq = '常见问题：水产料成品配方库有几个配方？怎么查？请看后面的正文。'; // 问题原话全在这里＝最密那段，却没有答案
    const answer = '水产料成品配方库共 13 个配方，编号 SC-A801 至 SC-A813。';
    const third = '配方库维护：由研发部负责（标记丙）。';
    kb.create('u', { title: '研发知识库', content: gap + faq + gap + answer + gap + third + gap });
    kb.create('u', { title: '配方库使用须知', content: '配方库使用须知：水产料成品配方库只读，改动走审批。' });
    const q = '水产料成品配方库有几个配方';
    const order = kb.retrieveForChat('u', q, 5).results.map((r) => r.title);
    const small = await pickKnowledgeForChat(kb, undefined, 'u', q); // 不传窗口＝老预算（一轮 4 条）
    const big = await pickKnowledgeForChat(kb, undefined, 'u', q, [], undefined, undefined, 1_000_000);
    for (const [label, b] of [['老预算', small], ['百万窗口', big]] as const) {
      assert.deepEqual(b.items.map((i) => i.ref), order, `${label}：入选哪些条目、排第几与检索结果一致（只是每条多带几段）`);
      assert.ok(b.block.includes('SC-A801'), `${label}：答案在第二密的那段，也进了资料块`);
    }
    assert.ok(!small.block.includes('标记丙'), '老预算每条最多 2 段（与融合路同一把尺）');
    assert.ok(big.block.includes('标记丙'), '百万窗口放开，第三段也带上');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 目录页降权（2026-09-23·自检方案 KB-01）：目录页满纸章节名，关键词密度高却没有答案——真实库里它常排在正文前面。
test('目录页判定：Word 目录（制表符页码）/ 点线 / 省略号算目录；正文、多格表格行、纯数字行、两行以内都不算', () => {
  const word = '目  录\n第一章 公司概况\t3\n1.1 公司简介\t3\n1.2 发展历程\t4\n第二章 售后服务\t6';
  assert.ok(tocLikeness(word) > TOC_LINE_SHARE, `Word 导出的目录（标题⇥页码）要判成目录页（实得 ${tocLikeness(word)}）`);
  const dots = '第一章 总则…………3\n第二章 报价流程..........7\n第三章 交付与验收······12';
  assert.ok(tocLikeness(dots) > TOC_LINE_SHARE, '点线 / 省略号 / 间隔号引出的页码同样算');
  const body = '报价后 48 小时内必须追问反馈。\n客户回复收到不代表结束，要继续问四个问题。\n成交后 30 天内做三件事：回访、培训、挖单。';
  assert.equal(tocLikeness(body), 0, '正文段落不算目录（句末的数字也不是页码）');
  const table = '型号\t额定载重\t1500\nWST-UR-0300L\t300kg\t1200\nWST-UR-0600L\t600kg\t1350';
  assert.equal(tocLikeness(table), 0, '多格表格行（最后一格恰好是数字）不是目录——这是给规格表 / 价目表留的护栏');
  const spaced = '型号     载重     1500\n甲型     300      1200\n乙型     600      1350';
  assert.equal(tocLikeness(spaced), 0, '按空格对齐的多列表格同样不算');
  assert.equal(tocLikeness('2024\t12\n2025\t18\n2026\t25'), 0, '页码前没有标题文字的纯数字行不算');
  assert.equal(tocLikeness('第一章 总则\t3\n第二章 报价\t7'), 0, '两行以内不判');
});

test('目录页降权：同一条资料里目录块排在答案正文后面，但照样入选（正文块里没有这个章节标题时·只调顺序、一块不少）', async () => {
  const { kb, dir } = fresh();
  try {
    const tocText = '目  录\n第一章 公司概况\t3\n第二章 售后服务政策\t5\n第三章 保修期限与范围\t6\n第四章 上门服务流程\t7\n第五章 常见问题\t9';
    // 正文块不带「第三章 保修期限与范围」这行标题：目录里那行标题的正文不在别的块里，目录块不算重复（重复的那种归 C7 管）
    const bodyText = '保修说明：整机保修三年，核心部件保修五年；保修期内免费上门维修，48 小时内到场。';
    const manual = kb.create('u', { title: '售后手册', content: `${tocText}\n${'公司概况的正文，与保修无关。'.repeat(60)}\n${bodyText}\n${'常见问题的正文，与保修无关。'.repeat(60)}` } as never)!;
    // 语义路把目录块排第一（真实库里正是这样：章节名全在目录里，向量也像）
    const vec = fakeVec([
      { entryId: manual.id, text: tocText, score: 0.92 },
      { entryId: manual.id, text: bodyText, score: 0.9 },
    ]);
    const r = await pickKnowledgeForChat(kb, vec as never, 'u', '保修期限与范围是什么', [], undefined, undefined, BIG);
    // 同一份资料的几块并成一条（2026-09-26）：先后看正文里的位置
    const iBody = r.block.indexOf('整机保修三年');
    const iToc = r.block.indexOf('第四章 上门服务流程');
    assert.ok(iBody >= 0, '答案正文必须进注入块');
    assert.ok(iToc >= 0, '目录块照样入选（降权不是剔除）');
    assert.ok(iBody < iToc, `答案正文排在目录块前面（正文在第 ${iBody} 字、目录在第 ${iToc} 字）`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('重复目录行判定（2026-09-23 自检 C7）：整块是目录行、标题都在同条目正文里才算重复；有一个标题正文里没有就不算', () => {
  assert.equal(tocHeading('10.6 功能太复杂了 ………… 52'), '10.6 功能太复杂了');
  assert.equal(tocHeading('型号\t载重\t1500'), '', '多格表格行不是目录行');
  assert.equal(tocHeading('客户嫌功能复杂时，先演示最常用的三个按钮。'), '');
  const body = '10.6 功能太复杂了\n客户嫌功能复杂时，先演示最常用的三个按钮，再说其余按需开启。';
  assert.equal(tocCoveredBy('10.6 功能太复杂了 ………… 52', [body]), true, '单行目录、正文里有这个标题 → 重复');
  assert.equal(tocCoveredBy('…10.6 功能太复杂了 ………… 52…', [body]), true, '关键词片段两头的省略号不影响判定');
  assert.equal(tocCoveredBy('10.6 功能太复杂了 ………… 52\n10.7 价格太贵了 ………… 53', [body]), false, '还有一个标题正文里没有 → 留着');
  assert.equal(tocCoveredBy('10.6 功能太复杂了 ………… 52\n客户常见异议', [body]), false, '夹着非目录行的块不算');
  assert.equal(tocCoveredBy('10.6 功能太复杂了 ………… 52', ['10.6 功能太复杂了 ………… 52', '10.5 太贵了 …… 51']), false, '别的块也只是目录，不算正文');
  // 带上问题：目录页里只看和问题对得上的那几行标题
  const page = '目录\n10.5 价格太贵了 ………… 51\n10.6 功能太复杂了 ………… 52\n10.7 交付太慢了 ………… 53';
  assert.equal(tocCoveredBy(page, [body], '客户说功能太复杂了怎么回应'), true, '对得上问题的那行标题有正文 → 整块目录是重复');
  assert.equal(tocCoveredBy(page, [body], '客户说交付太慢了怎么办'), false, '对得上问题的那行标题没有正文 → 留着');
  assert.equal(tocCoveredBy(page, [body], '有哪些章节'), false, '没有一行标题对得上问题、又不全是目录行 → 留着（问总览时目录就是答案）');
});

test('同条目重复目录：目录页不再和正文各进一次，位子让给别的正文', async () => {
  const { kb, dir } = fresh();
  try {
    const tocLine = '目录\n10.5 价格太贵了 ………… 51\n10.6 功能太复杂了 ………… 52\n10.7 交付太慢了 ………… 53\n10.8 售后没保障 ………… 54';
    const bodyText = '10.6 功能太复杂了\n客户嫌功能复杂时，先演示最常用的三个按钮，再说其余按需开启。';
    const more = '10.8 售后没保障\n整机保修三年，48 小时内上门。';
    const manual = kb.create('u', { title: '销售手册', content: `${tocLine}\n${'前言正文。'.repeat(600)}\n${bodyText}\n${'中间正文。'.repeat(600)}\n${more}` } as never)!;
    const vec = fakeVec([
      { entryId: manual.id, text: tocLine, score: 0.93 },
      { entryId: manual.id, text: bodyText, score: 0.9 },
      { entryId: manual.id, text: more, score: 0.5 },
    ]);
    const r = await pickKnowledgeForChat(kb, vec as never, 'u', '客户说功能太复杂了怎么回应', [], undefined, undefined, BIG);
    const items = r.block.split(/\n(?=\d{1,2}\. )/).filter((p) => /^\d{1,2}\. /.test(p));
    assert.ok(items.some((t) => t.includes('先演示最常用的三个按钮')), '答案正文必须在');
    assert.ok(!items.some((t) => t.includes('………… 52')), '只剩标题 + 页码的那行目录不再重复进来');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('追问定位从尾部短路，重复问题、分段文本和图片占位按原顺序处理', () => {
  const user = (content: unknown) => ({ role: 'user', content });
  const rows = [{ role: 'user', get content() { throw new Error('不应再遍历早期正文'); } },
    user('  桩号  '), { role: 'assistant', content: '1号' }, user([{ text: ' 如何' }, { text: '查' }])];
  assert.equal(prevUserTextOf(rows), '桩号');
  assert.equal(prevUserTextOf(rows, '如何 查'), '桩号');
  const history = ['交接', '继续', '检查', '[图片]', '', '继续', '新请求'].map(user);
  assert.equal(prevUserTextOf(history, '继续'), '检查');
  assert.equal(prevUserTextOf(history, '交接'), '');
  assert.equal(prevUserTextOf(history, '没发出去'), '继续');
  assert.equal(prevUserTextOf(history.slice(0, -1)), '');
});

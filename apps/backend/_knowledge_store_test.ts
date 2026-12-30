/* 离线回归测试：KnowledgeStore（知识库后端）——锁定按用户隔离、标签归一、CRUD、
   轻量检索(title>tag>content 加权 + 仅检索启用 + 隔离)、上限。
   运行：cd apps/backend && npx tsx _knowledge_store_test.ts  （临时脚本，跑完即删，不进 dist） */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { KnowledgeStore, MAX_CONTENT } from './src/knowledge/store.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-knowledge-'));
const store = new KnowledgeStore(dir);

// 1) 缺标题/正文 → 拒绝
check('reject empty title', store.create('alice', { title: '', content: 'x' }) === null);
check('reject empty content', store.create('alice', { title: 't', content: '' }) === null);

// 2) 创建 + 标签归一（去重去空限量）
const a = store.create('alice', {
  title: '微信接入指南',
  content: '如何把机器人接到微信，需要扫码登录后保存会话。',
  tags: ['微信', '教程', '微信', '  '],
  source: '产品手册',
});
check('create returns entry', !!a);
check('default enabled=true', a!.enabled === true);
check('tags normalized (dedup+trim)', JSON.stringify(a!.tags) === JSON.stringify(['微信', '教程']));
check('source kept', a!.source === '产品手册');

// 更多条目
const b = store.create('alice', { title: 'PPT 制作技巧', content: '专业 PPT 的配色与排版要点。', tags: ['ppt', '设计'] });
const c = store.create('alice', { title: '客服话术', content: '微信客服常用回复模板集合。', tags: ['客服'] });
const dd = store.create('alice', { title: '废弃-微信旧文档', content: '旧的微信资料，已过期。', tags: ['微信'], enabled: false });
check('alice has 4 entries', store.list('alice').entries.length === 4);

// 3) ★ 检索加权：'微信' → A(title+tag+content=6) 最高、C(content=1)，排除禁用 D
const r = store.search('alice', '微信');
check('search 微信 returns 2 (enabled only)', r.results.length === 2);
check('top result is A (highest score)', r.results[0].id === a!.id);
check('A score = 6', r.results[0].score === 6);
check('★ disabled D excluded', !r.results.some((x) => x.id === dd!.id));
check('C included with low score', r.results.some((x) => x.id === c!.id && x.score === 1));
check('snippet non-empty', r.results[0].snippet.length > 0);

// 4) 关键词只在标签：'设计' → 命中 B（tag）
const r2 = store.search('alice', '设计');
check('search by tag hits B', r2.results.length === 1 && r2.results[0].id === b!.id);

// 5) 空查询 → 空结果
check('empty query → no results', store.search('alice', '   ').results.length === 0);

// 6) 启停影响检索：禁用 A 后 '微信' 只剩 C
store.setEnabled('alice', a!.id, false);
check('disabled A drops from search', store.search('alice', '微信').results.length === 1);
store.setEnabled('alice', a!.id, true);

// 7) ★ 按用户隔离
store.create('bob', { title: 'bob 的微信笔记', content: '微信 bob only', tags: ['微信'] });
check('bob isolated (1 entry)', store.list('bob').entries.length === 1);
check('★ bob search cannot see alice', !store.search('bob', '微信').results.some((x) => x.id === a!.id));
check('cross-user update → null', store.update('bob', a!.id, { title: 'x' }) === null);

// 8) 更新正文/标签
const u = store.update('alice', b!.id, { content: '更新后的 PPT 内容', tags: ['ppt', 'keynote'] });
check('update content', u!.content === '更新后的 PPT 内容');
check('update tags', JSON.stringify(u!.tags) === JSON.stringify(['ppt', 'keynote']));

// 9) 删除 + 跨用户删除拒绝
check('remove ok', store.remove('alice', dd!.id) === true);
check('cross-user remove false', store.remove('bob', a!.id) === false);

// 10) 单条正文长度夹紧：期望值不写死，直接用生产常量 MAX_CONTENT（用户 2026-06-20 调到 200 万字
//     以容纳整本知识库；日后再调，这条断言自动跟上，不会像从前那样过期）。
const longContent = 'x'.repeat(MAX_CONTENT + 100000);
const big = store.create('carol', { title: '大文档', content: longContent });
check(`content clamped to MAX_CONTENT(${MAX_CONTENT})`, big!.content.length === MAX_CONTENT);
check('超长入库要打截断标记（绝不静默截短）', big!.truncated === true);

// 11) ★「条数一个不少」——这条断言的**极性是反的**，别照着老版本改回去。
//     老版本断的是 `cap at 500`（第 501 条被拒）。那个上限**已被用户明令取消**：
//       · apps/backend/src/knowledge/store.ts:172 逐字「不设条数上限：用户的资料有多少装多少
//         （用户 2026-06-25 明令『一个不少』）」
//     所以正确的归还不是把 500 改成一个更大的数（那还是在断一个不存在的上限，早晚又过期），
//     更不是把上限加回产品源码——那是直接违反铁律 0。正确做法是**反过来钉住「不设上限」这条能力本身**：
//     造得比任何历史上限都多，断一条不少全部建成。这样写的断言永不过期。
const capDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-knowledge-nocap-'));
const cap = new KnowledgeStore(capDir);
const WANT = 505; // 比历史上限 500 多 5 条：正好落在「老上限会拒、现行不该拒」的区间里
let created = 0;
for (let i = 0; i < WANT; i++) if (cap.create('z', { title: 't' + i, content: 'c' })) created++;
check(`★不设条数上限：建 ${WANT} 条就该有 ${WANT} 条（一个不少）`, created === WANT && cap.list('z').entries.length === WANT);

// 12) retrieveForChat（对话场 RAG·中文 n-gram 检索 + 防污染门槛 + 最密片段，知识库重点优化新逻辑）
const k1 = store.create('kim', { title: '变压器选型手册', content: '工业变压器的选型要点：先确定额定容量，再看电压等级与冷却方式。干式变压器适合室内。', tags: ['电力', '选型'] });
const k2 = store.create('kim', { title: 'PPT 配色技巧', content: '专业幻灯片的配色与排版，建议主色不超过三种。', tags: ['设计'] });
// 长文档：相关段埋在中间、两端无关填充——验"最密片段"取中段而非开头
const k3 = store.create('kim', { title: '产品总手册', content: '甲'.repeat(200) + '退换货政策：自签收起七天内无理由退换，需保持商品完好。' + '乙'.repeat(200), tags: [] });
const k4 = store.create('kim', { title: '废弃变压器稿', content: '旧的变压器选型资料，已过期。', tags: [], enabled: false }); // 禁用
const k5 = store.create('kim', { title: '杂项', content: '丙丁戊己庚', tags: [] }); // 仅可能共享垃圾二字 gram

// (a) 自然语句问题靠标签/标题/正文三字 gram 召回，排除无关与禁用条目
const ra = store.retrieveForChat('kim', '请问变压器怎么选型');
check('retrieveForChat 召回相关条目 K1', ra.results.some((x) => x.id === k1!.id));
check('retrieveForChat 排除无关条目 K2', !ra.results.some((x) => x.id === k2!.id));
check('retrieveForChat 排除禁用条目 K4', !ra.results.some((x) => x.id === k4!.id));
// (b) 完全无关问题 → 空结果（门槛拦截、绝不无脑注入）
check('retrieveForChat 无关问题 → 空', store.retrieveForChat('kim', '今天天气真好吗').results.length === 0);
// (c) 防污染核心：仅共享垃圾二字 gram（无三字 gram/标签命中）→ 不召回 K5
check('retrieveForChat 垃圾二字 gram 不破门槛(排除 K5)', !store.retrieveForChat('kim', '甲乙丙丁').results.some((x) => x.id === k5!.id));
// (d) 最密片段：长文档相关段在中间，摘要含"退换货"（落到中段而非开头填充）
const rc = store.retrieveForChat('kim', '退换货政策是什么');
check('retrieveForChat 召回长文档 K3', rc.results.some((x) => x.id === k3!.id));
check('最密片段取中段相关内容(摘要含"退换货")', (rc.results.find((x) => x.id === k3!.id)?.snippet || '').includes('退换货'));
// (e) 按用户隔离：kim 无微信条目 → 检索不到 bob 的微信条目
check('★ retrieveForChat 用户隔离(kim 看不到 bob)', store.retrieveForChat('kim', '微信接入怎么弄').results.length === 0);
// (f) renderChatBlock：有命中带【知识库资料】表头+命中标题；无命中空串
const blk = store.renderChatBlock('kim', '请问变压器怎么选型');
check('renderChatBlock 含【知识库资料】表头', blk.includes('【知识库资料】'));
check('renderChatBlock 含命中标题', blk.includes('变压器选型手册'));
check('renderChatBlock 无命中 → 空串', store.renderChatBlock('kim', '今天天气真好吗') === '');

fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(capDir, { recursive: true, force: true });

console.log('ALL', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);

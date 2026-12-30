/* 离线回归测试：utils/conversation.ts（2026-08-22 从 ChatHome.vue 拆出的类型面+纯函数）独立可测性门禁——
   方案 4.10 验收口径「等价提取必须可独立测试」：拆出去的模块要有自己的专属测试，不是只在主文件里被间接覆盖。
   钉死：serializeConv 的字段保真（含极简角标/方案卡向导形态/依据来源——这三样都是「类型注释写了持久化却漏存」的真血泪修复点）
   + normalizePlans 归一（多步/单步/时限随步数）+ migratePlansShape 老数据迁移（老卡无 steps 绝不崩）
   + cloneMessages 深拷贝切断引用别名（2026-08-24 随迁：图片/文件/工具数组与 plans 迁移闸口——改副本绝不动原消息）。 */
import { serializeConv, serializeConvMeta, normalizePlans, migratePlansShape, cloneMessages, type Conversation } from '../src/utils/conversation';

let ok = true;
function check(name: string, cond: boolean): void {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

// ── serializeConv：关键字段全保真 ──
const conv: Conversation = {
  id: 'c1',
  title: '测试对话',
  renamed: true,
  pinned: false,
  updatedAt: 1724400000000,
  messages: [
    {
      role: 'user',
      content: '做个海报',
      images: ['/api/media/u/a.png'],
      files: [{ name: '口播.mp3', mime: 'audio/mpeg', text: '转写文字', mediaUrl: '/api/media/u/a.mp3' }],
      at: 1724400000001,
    },
    {
      role: 'assistant',
      content: '做好了',
      minimal: true, // 极简角标必须持久化（刷新后仍在）
      skills: [{ name: '出稿前自检', reason: '匹配触发词', confidence: 'high' }],
      coding: { signal: '强编程模型' },
      codingPlan: [{ text: '做图', status: 'done', note: '' }],
      codingPlanEndedAt: 1724400060,
      codingPlanStartedAt: 1724400000,
      sources: [{ source: 'kb-own', ref: '品牌手册', score: 0.9, title: '品牌手册' }],
      sourceStats: { mem: 1, kb: 1, skill: 1, memTruncated: false, kbTruncated: false, empty: false },
      plans: {
        question: '选方向', items: [{ title: 'A', detail: '甲' }], recommended: 0, chosen: 'A', auto: false, at: 1,
        steps: [{ question: '选方向', items: [{ title: 'A', detail: '甲' }], recommended: 0, answer: 'A' }],
        current: 0, done: 'A', timeoutMs: 30000, deadline: 999,
      },
      filesChanged: [{ path: 'D:/x/a.ts', op: 'edit', backup: 'D:/x/.备份', backup2: 'D:/x/.备份2' }],
      shellRuns: [{ cmd: 'npm test', code: 0, cwd: 'D:/x', out: 'ok', err: '', saved: 'D:/x/out.txt' }],
      error: true,
      errorDetail: '引擎退出码 1',
      jobId: 'J-9527',
      stoppedByUser: true, // T115：作业 id 要落盘（服务端权威落库与本地 PUT 靠它认同一条）
    },
    // T116：中途补充（生成中发给正在跑的作业的那句话）——「补充」小标靠 steer 落盘
    { role: 'user', content: '再补一句：表头要加合计行', at: 1724400000002, steer: true },
  ],
};
const s = serializeConv(conv);
check('顶层字段保真（id/title/renamed/pinned/updatedAt）',
  s.id === 'c1' && s.title === '测试对话' && s.renamed === true && s.pinned === false && s.updatedAt === 1724400000000);
const m0 = s.messages[0];
check('用户消息：图片小 URL 保留', JSON.stringify(m0.images) === '["/api/media/u/a.png"]');
check('用户消息：附件只留小字段（名/转写文字/mediaUrl·不含 dataUrl）',
  m0.files?.[0].text === '转写文字' && m0.files?.[0].mediaUrl === '/api/media/u/a.mp3' && !('dataUrl' in (m0.files[0] as object)));
const m1 = s.messages[1];
check('极简角标持久化（minimal=true）', m1.minimal === true);
check('技能命中（名+理由+置信度）持久化', m1.skills?.[0].name === '出稿前自检' && m1.skills[0].confidence === 'high');
check('编程模式标记持久化', m1.coding?.signal === '强编程模型');
check('计划卡+冻结时刻持久化', m1.codingPlan?.[0].status === 'done' && m1.codingPlanEndedAt === 1724400060 && m1.codingPlanStartedAt === 1724400000);
check('依据来源+统计持久化', m1.sources?.[0].ref === '品牌手册' && m1.sourceStats?.kb === 1);
check('方案卡向导形态全字段落盘（steps+done+deadline·2026-08-17 崩根因那道）',
  m1.plans?.steps?.[0]?.answer === 'A' && m1.plans.done === 'A' && m1.plans.deadline === 999);
check('文件改动三代备份链持久化', m1.filesChanged?.[0].backup2 === 'D:/x/.备份2');
check('命令卡持久化', m1.shellRuns?.[0].cmd === 'npm test' && m1.shellRuns[0].code === 0);
check('错误标记+详情持久化（刷新重连守卫靠它）', m1.error === true && m1.errorDetail === '引擎退出码 1');
check('T115 作业 id 落盘（服务端权威落库与本地 PUT 靠它认同一条·不出第二条）', m1.jobId === 'J-9527');
check('T116 中途补充标记落盘（steer=true·刷新后仍是「补充」气泡）', s.messages[2].steer === true);
check('T116 普通用户消息不凭空冒出 steer', m0.steer === undefined);
check('T115 没有作业 id 时不凭空造空串', m0.jobId === undefined);
check('落盘产物是纯数据（JSON 往返不丢字段）', JSON.parse(JSON.stringify(s)).messages[1].minimal === true);

// ── normalizePlans：多步/单步/时限 ──
const w2 = normalizePlans({ steps: [
  { question: 'q1', items: [{ title: 'a', detail: '' }], recommended: 0 },
  { question: 'q2', items: [{ title: 'b', detail: '' }], recommended: 0 },
] });
check('多步归一：两步都在、当前步 0、未完成', w2.steps.length === 2 && w2.current === 0 && !w2.done);
check('时限随步数走（2 步=45s）', w2.timeoutMs === 45_000);
const w1 = normalizePlans({ question: 'q', items: [{ title: 'x', detail: '' }], recommended: 0 });
check('单步老形态归一成一步向导（30s）', w1.steps.length === 1 && w1.timeoutMs === 30_000);

// ── migratePlansShape：老数据不崩 ──
const legacy = migratePlansShape({ question: '老卡', items: [{ title: 'A', detail: 'd' }], recommended: 0, chosen: 'A', auto: true });
check('老卡（无 steps）迁移成向导不崩', !!legacy && Array.isArray((legacy as { steps?: unknown[] }).steps));
check('老卡的 chosen 迁进 done、auto 照带', (legacy as { done?: string }).done === 'A' && (legacy as { auto?: boolean }).auto === true);
const wiz = normalizePlans({ question: 'q', items: [{ title: 'a', detail: '' }] });
const round = migratePlansShape(wiz as unknown as NonNullable<NonNullable<Conversation['messages']>[number]['plans']>);
check('已是向导形态→原样带过（steps 不丢）', (round as { steps?: unknown[] }).steps?.length === 1);

// ── cloneMessages：深拷贝切断引用别名 + 字段保真 ──
const srcMsg: NonNullable<Conversation['messages']>[number] = {
  role: 'assistant',
  content: '带图回答',
  images: ['/api/media/u/x.png'],
  docs: [{ url: '/api/media/u/a.docx', name: '报告', ext: 'docx' }],
  tools: [{ name: 'make_image', done: true }],
  sources: [{ source: 'web', ref: 'r', title: 't' }],
  minimal: true,
  // error 的现行类型是 boolean（「本轮失败（可重试）」的标志位，不是错误文案；文案在 errorDetail）。
  // 原先写的空串在运行期恰好也是假值，所以一直没被发现——测试目录进类型检查后当场露出来。
  error: false,
  // 反馈的现行形状是 { rating, reason?, at }（src/utils/conversation.ts:24 MsgFeedback）。
  // 这里原先写的是早已不存在的 { score: 1 }——测试目录进类型检查后当场暴露，按现行合同刷新。
  feedback: { rating: 'up', at: 1_700_000_000_000 },
  jobId: 'J-9527',
      stoppedByUser: true,
  steer: true,
  plans: { question: 'q', items: [{ title: 'A', detail: '' }], recommended: 0 } as unknown as NonNullable<Conversation['messages']>[number]['plans'],
};
const cloned = cloneMessages([srcMsg])[0];
check('克隆内容/极简角标/反馈照带', cloned.content === '带图回答' && cloned.minimal === true && cloned.feedback?.rating === 'up' && cloned.feedback?.at === 1_700_000_000_000);
check('图片数组是新引用（改副本绝不动原消息）', cloned.images !== srcMsg.images && cloned.images?.[0] === '/api/media/u/x.png');
cloned.images!.push('/api/media/u/y.png');
check('改副本图片后原消息不变（别名真切断）', srcMsg.images!.length === 1);
check('docs/files/tools 逐对象浅拷（改字段不串）', cloned.docs !== srcMsg.docs && cloned.docs![0] !== srcMsg.docs![0]);
check('sources 逐对象浅拷不丢（刷新后依据来源不丢的真血泪防线）', cloned.sources![0] !== srcMsg.sources![0] && cloned.sources![0].title === 't');
check('plans 过 migratePlansShape 迁移闸口（老卡无 steps 不崩）', Array.isArray((cloned.plans as unknown as { steps?: unknown[] })?.steps));
check('T116 克隆带上 steer（切走切回不丢「补充」小标）', cloned.steer === true);
check('T115 克隆带上 jobId（切走切回/刷新后仍认得出是哪一轮产出的）', cloned.jobId === 'J-9527');
check('停止标记经序列化、克隆和 JSON 往返都保留', m1.stoppedByUser === true && cloned.stoppedByUser === true && JSON.parse(JSON.stringify(s)).messages[1].stoppedByUser === true);
const emptyClone = cloneMessages([{ role: 'user', content: '纯文字' }])[0];
check('无可选字段→全 undefined（不凭空造空数组）', emptyClone.images === undefined && emptyClone.tools === undefined && emptyClone.plans === undefined);
check('T116/T115 无标记的消息克隆后仍是 undefined', emptyClone.steer === undefined && emptyClone.jobId === undefined);

// ── serializeConvMeta：没打开过的会话只发元数据（缺 messages＝服务端保留原消息；空数组＝有意清空，绝不能给）──
const unloaded: Conversation = { id: 'c-meta', title: '没打开过', renamed: true, pinned: true, updatedAt: 1724400000000 };
const meta = serializeConvMeta(unloaded);
check('元数据序列化不带 messages 字段（不是空数组——空数组会被服务端当成「有意清空」）', !Object.prototype.hasOwnProperty.call(meta, 'messages'));
check('元数据字段照带（id / 标题 / 改名标记 / 置顶 / 更新时间）', meta.id === 'c-meta' && meta.title === '没打开过' && meta.renamed === true && meta.pinned === true && meta.updatedAt === 1724400000000);
const full = serializeConv({ ...unloaded, messages: [{ role: 'user', content: '有体的会话' }] });
check('已加载的会话照旧全量序列化（带消息）', Array.isArray(full.messages) && full.messages.length === 1 && full.messages[0].content === '有体的会话');

console.log(ok ? '\n全部通过' : '\n有失败项');
process.exit(ok ? 0 : 1);

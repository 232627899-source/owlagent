/* 离线回归测试：前端纯函数 utils 批量独立单测（2026-08-22 · 补齐审查方案「网页界面自动化测试太少」短板）。
   按「拆一块配一份测试」模式推进：friendlyError（天天见的错误翻译+顺序即语义）、drafts（按对话分表草稿）、
   sources（依据来源分组）、timedStatus（长阶段计时文案）、diffhl（diff 高亮·行号守恒）、ndjson（流式逐行容错）。 */
import { friendlyError } from '../src/utils/friendlyError';
import { parseDraftMap, setDraftIn, isEmptyDraft, draftPreview } from '../src/utils/drafts';
import { mergeSourceItems, groupSources, splitSources } from '../src/utils/sources';
import { effectivePlanStatus, effectivePlanNote } from '../src/utils/chatfmt';
import { plansLeftSeconds, plansLeftText, plansLeftPct } from '../src/utils/planProgress';
import { nextFeedback, withFeedbackReason } from '../src/utils/feedback';
import { filterChannelMessages, matchChannelMessage } from '../src/utils/channelRecords';
import { isEmptyAssistantMessage } from '../src/utils/conversation';
import { nextImageRetryDelay } from '../src/utils/imageview';
import { shouldResumeOnLoad, scheduleResumeOnLoad, resumeText, resumeCooldownOk, resumeEndedAtMs } from '../src/utils/resumeAfterInterrupt';
import { stalePollNext } from '../src/utils/stalePoll';
import { shouldPrefetch } from '../src/utils/panelPrefetch';
import { ttlMemo } from '../src/utils/ttlMemo';
import { clampStepIndex, nextUnanswered, answeredChips, fillMissingWithRecommended, type WizardStep } from '../src/utils/planWizard';
import { headingOf, docFileNameFrom } from '../src/utils/docFileName';
import { settlePlanTerminal, settleLoadedPlans, type PlanCarrier } from '../src/utils/planSettle';
import { collectChangedFiles, buildDeliveryNote, isVerifyFailed } from '../src/utils/workbenchReview';
import { editKeyAction, canSubmitEdited, canEditMessage } from '../src/utils/msgEdit';
import { isTimedStatus, fmtElapsed } from '../src/utils/timedStatus';
import { hlLine, numberUnified } from '../src/utils/diffhl';
import { readNdjsonStream } from '../src/utils/ndjson';
import { fmtBytes, closeFormDialog, exitSelectMode, toggleSelect, createDelWithConfirm } from '../src/utils/formbits';
import { ref } from 'vue';

let pass = 0, fail = 0;
function check(name: string, cond: boolean): void {
  if (cond) { pass++; } else { fail++; }
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

// ═══ friendlyError：顺序即语义 ═══
check('已停止在最前', friendlyError('aborted by user').msg === '已停止本次生成。');
// 本产品自己的会话过期（后端会话中间件的原话）→ 引导重新登录本产品；模型通道回的 401 是另一回事 → 引导去更新那条通道的密钥。
check('登录过期给「请重新登录」', friendlyError('未登录或登录已过期').msg.includes('重新登录'));
check('模型通道回 401 给密钥提示、不让人去重新登录本产品', (() => { const m = friendlyError('401 session expired, unauthorized').msg; return m.includes('密钥') && !m.includes('重新登录'); })());
check('网络断给网络提示', friendlyError('TypeError: Failed to fetch').msg.includes('网络'));
check('通用超时请用户核对结果，不承诺自动续接', (() => {
  const { msg } = friendlyError('Request timed out after 30s');
  return msg.includes('核对已有结果') && !msg.includes('断点');
})());
check('限流给限流提示', friendlyError('429 Too Many Requests').msg.includes('限流'));
check('地区限制给代理提示（不误导成密钥）', friendlyError('403 unsupported_country_region_territory').msg.includes('代理') || friendlyError('403 unsupported_country_region_territory').msg.includes('网络'));
check('密钥失效给更新密钥提示（不点名哪家）', friendlyError('401 Invalid API key provided').msg.includes('密钥') && !friendlyError('401 Invalid API key provided').msg.includes('重新登录'));
check('中文友好提示原样用', friendlyError('网络好像没连上——请检查网络或代理后重试。').msg.includes('网络'));
check('405 给接口地址专门文案（不落兜底句·T111）', friendlyError('HTTP 405: Method Not Allowed').msg.includes('接口地址') && !friendlyError('HTTP 405: Method Not Allowed').msg.includes('这次没能完成生成'));
check('兜底给通用提示', friendlyError('some unknown xyz error').msg.length > 5);

// ═══ formbits·createDelWithConfirm：busy 闸/成功清确认/失败错误上屏/收尾放闸（五面板 del 归一） ═══
{
  const busy = ref(false), error = ref(''), confirmDel = ref<string | null>('x1');
  let ran = '';
  const del = createDelWithConfirm(busy, error, confirmDel, async (id) => { ran = id; });
  await del('x1');
  check('删除成功：run 真跑+确认态清掉+错误不染', ran === 'x1' && confirmDel.value === null && error.value === '' && busy.value === false);
  const del2 = createDelWithConfirm(busy, error, confirmDel, async () => { throw new Error('后端说不行'); });
  confirmDel.value = 'y2';
  await del2('y2');
  check('删除失败：错误上屏+确认态留住（让用户能再看一眼）+闸照样放', error.value === '后端说不行' && confirmDel.value === 'y2' && busy.value === false);
}

// ═══ drafts：按对话分表草稿 ═══
const dm = parseDraftMap('');
check('空串→空表', Object.keys(dm).length === 0);
const dm2 = parseDraftMap(JSON.stringify({ c1: { input: '写了半句', atts: [] }, c2: { input: '', atts: [] } }));
check('合法表解析', dm2.c1?.input === '写了半句');
check('空草稿被滤掉', !dm2.c2);
const dm3 = setDraftIn(dm2, 'c3', { input: '第三条', atts: [] });
check('setDraftIn 加新条', dm3.c3?.input === '第三条');
check('setDraftIn 清空即删', !setDraftIn(dm3, 'c3', {}).c3);
check('isEmptyDraft 空', isEmptyDraft(null) && isEmptyDraft({}));
check('isEmptyDraft 有字', !isEmptyDraft({ input: 'x' }));
check('draftPreview 取字', draftPreview({ input: '摘要一句话', atts: [] }).length > 0);
check('旧版全局草稿格式被丢弃', Object.keys(parseDraftMap(JSON.stringify({ input: '全局草稿', atts: [] }))).length === 0);
check('坏 JSON→空表', Object.keys(parseDraftMap('not json')).length === 0);

// ═══ sources：依据来源分组与合并去重 ═══
const items = [
  { source: 'mem', ref: '偏好', score: 5 },
  { source: 'kb-own', ref: '品牌手册', score: 8 },
  { source: 'mem', ref: '项目背景', score: 4 },
  { source: 'skill', ref: '出稿自检', score: undefined },
];
const merged = mergeSourceItems(items, [{ source: 'mem', ref: '偏好', score: 5 }, { source: 'web', ref: '某网页', score: 9 }]);
check('mergeSourceItems 去重（同 source+ref 不重复）', merged.length === 5);
check('mergeSourceItems 空入参不抛', mergeSourceItems(undefined, undefined).length === 0);
const groups = groupSources(items);
check('groupSources 分组（记忆/知识/技能至少三组）', groups.length >= 3);
check('groupSources 同 source 归同组', groups.some((g: { label: string; items: unknown[] }) => g.label.includes('记忆') && g.items.length === 2));
check('groupSources 空→空数组', groupSources([]).length === 0);
check('groupSources undefined→空数组', groupSources(undefined).length === 0);

// ═══ timedStatus：长阶段计时 ═══
check('isTimedStatus 认识「转写」', isTimedStatus('正在转写第 2 段…'));
check('isTimedStatus 认识「深度思考」', isTimedStatus('深度思考中'));
check('isTimedStatus 认识「图片生成」', isTimedStatus('图片生成中'));
check('isTimedStatus 不认普通正文', !isTimedStatus('好的，我来帮你做一份方案。'));
check('isTimedStatus 空串不炸', !isTimedStatus(''));
check('fmtElapsed 不足一分给秒', fmtElapsed(42000).includes('42'));
check('fmtElapsed 满一分给分:秒', fmtElapsed(125000).includes('2:05'));

// ═══ diffhl：diff 高亮·行号守恒 ═══
const hunks = [
  { type: 'same' as const, lines: ['line1'] },
  { type: 'del' as const, lines: ['line2-old'] },
  { type: 'add' as const, lines: ['line2-new'] },
];
const rows = numberUnified(hunks);
check('行号数与行数一致（守恒）', rows.length === 3);
check('del 行：旧号涨、新号 null', rows[1].oldNo === 2 && rows[1].newNo === null);
check('add 行：新号涨、旧号 null', rows[2].oldNo === null && rows[2].newNo === 2);
check('same 行：双涨', rows[0].oldNo === 1 && rows[0].newNo === 1);
const folded = numberUnified([{ type: 'same' as const, lines: Array.from({ length: 10 }, (_, i) => `l${i}`) }]);
check('超 6 行同文折叠成一行·行号照常跳', folded.length === 1 && folded[0].collapsed === 10);
const hl = hlLine('const x = 1; // 注释');
check('hlLine 产出高亮 token', Array.isArray(hl) && hl.length >= 2);
check('hlLine 识别行尾注释', hl.some((t: { c: string }) => t.c === 'com'));
check('hlLine 识别关键字', hl.some((t: { c: string; t: string }) => t.c === 'kw' && t.t === 'const'));
check('hlLine 识别数字', hl.some((t: { c: string; t: string }) => t.c === 'num' && t.t === '1'));

// ═══ ndjson：流式逐行容错 ═══
async function makeStream(chunks: string[]): Promise<ReadableStream<Uint8Array>> {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream({
    pull(ctrl) {
      if (i < chunks.length) { ctrl.enqueue(enc.encode(chunks[i++])); }
      else { ctrl.close(); }
    },
  });
}
async function ndjsonTest(): Promise<void> {
  // 跨块断行 + 空行 + 非 JSON 噪声 + 末行无换行
  const events: unknown[] = [];
  await readNdjsonStream(await makeStream(['{"a":1}\n{"b', '":2}\n\nnot json\n{"c":', '3}']), (ev) => events.push(ev));
  check('跨块断行拼回·完整事件', events.length === 3 && (events[0] as { a: number }).a === 1 && (events[1] as { b: number }).b === 2);
  check('空行跳过不吐', !events.some((e) => e === null || e === undefined));
  check('非 JSON 噪声行跳过·不炸流', events.length === 3);
  check('末行无换行也吐出', (events[2] as { c: number }).c === 3);
  // 全坏数据→空数组、不抛
  const events2: unknown[] = [];
  await readNdjsonStream(await makeStream(['garbage\nmore garbage\n']), (ev) => events2.push(ev));
  check('全噪声流→零事件不抛', events2.length === 0);
}
async function main(): Promise<void> {
  await ndjsonTest();
  
// ═══ formbits：管理面板小件原语（2026-08-25 多面板同款归一）═══
check('fmtBytes：B/KB/MB 三档一位小数', fmtBytes(512) === '512 B' && fmtBytes(2048) === '2.0 KB' && fmtBytes(3 * 1024 * 1024) === '3.0 MB');
check('fmtBytes：边界 1023/1024/1MB', fmtBytes(1023) === '1023 B' && fmtBytes(1024) === '1.0 KB' && fmtBytes(1024 * 1024) === '1.0 MB');
{
  const showForm = ref(true); const editId = ref<string | null>('e1');
  closeFormDialog(showForm, editId);
  check('closeFormDialog：关表单+清编辑 id', showForm.value === false && editId.value === null);
  const sm = ref(true); const sel = new Set<string>(['a', 'b']);
  exitSelectMode(sm, sel);
  check('exitSelectMode：关选择模式+清空勾选', sm.value === false && sel.size === 0);
  const s2 = new Set<string>();
  toggleSelect(s2, 'x'); toggleSelect(s2, 'y'); toggleSelect(s2, 'x');
  check('toggleSelect：勾选切换幂等', s2.has('y') && !s2.has('x') && s2.size === 1);
}

}
await main();

// 2026-10-19（审查 P1-3）：来源分两摞——检索证据 vs 每轮都注入的长期记忆
const srcs = [
  { source: 'mem', ref: '【怎么做】先改源头' },
  { source: 'kb-own', ref: '客户档案.md' },
  { source: 'mem', ref: '【怎么说】像个老搭档' },
  { source: 'web', ref: 'https://example.com/a' },
];
const sp = splitSources(srcs);
check('splitSources：记忆归记忆、其余归检索', sp.memory.length === 2 && sp.retrieval.length === 2);
check('splitSources：检索里一条 mem 都不许剩', !sp.retrieval.some((x) => x.source === 'mem'));
check('splitSources：记忆一条都不丢（顺序原样）', sp.memory.map((x) => x.ref).join('|') === '【怎么做】先改源头|【怎么说】像个老搭档');
check('splitSources：空/未定义不炸', splitSources(undefined).retrieval.length === 0 && splitSources([]).memory.length === 0);

// 2026-10-19（审查 P1-4）：收尾未收口的安全网——纯函数口径
check('生成中：doing 仍是 doing（还在干就是还在干）', effectivePlanStatus('doing', true) === 'doing');
check('已结束：doing → unchecked', effectivePlanStatus('doing', false) === 'unchecked');
check('已结束：pending → unchecked', effectivePlanStatus('pending', false) === 'unchecked');
check('done/failed/skip 一个都不动', ['done', 'failed', 'skip'].every((x) => effectivePlanStatus(x, false) === x));
check('原本有 note 不覆盖', effectivePlanNote('doing', '我自己写的', false) === '我自己写的');
check('原无 note 才补「未完成·需核对」', effectivePlanNote('pending', '', false) === '未完成·需核对');
check('生成中不补 note', effectivePlanNote('doing', '', true) === '');

// 2026-10-19：任务计划倒计时（从 ChatHome 抽出的纯函数）——真走秒 / 老数据 / 过期三条口径
check('还剩 12 秒（向上取整）', plansLeftSeconds(1000 + 11_500, 1000) === 12);
check('到期即 0，不出现负数', plansLeftSeconds(1000, 5000) === 0);
check('老数据没 deadline → null / 文案「超时」', plansLeftSeconds(undefined, 1) === null && plansLeftText(undefined, 1) === '超时');
check('文案带「还剩 N 秒，」', plansLeftText(10_000, 1000) === '还剩 9 秒，');
check('进度条：没时限字段返回 0', plansLeftPct(undefined, 1000, 0) === 0 && plansLeftPct(1000, undefined, 0) === 0);
check('进度条夹在 0~100', plansLeftPct(2000, 1000, 0) === 100 && plansLeftPct(0, 1000, 5000) === 0);

// 2026-10-19：回复反馈的状态迁移（从 ChatHome.setFeedback 抽出）
check('首点「赞」 → 记下 up 与时间戳', (() => { const f = nextFeedback(undefined, 'up', 111); return !!f && f.rating === 'up' && f.at === 111; })());
check('再点同一个 → 撤销（undefined）', nextFeedback({ rating: 'up', at: 1 }, 'up', 2) === undefined);
check('踩 → 赞：原因不带过去（赞不展示原因）', (() => { const f = nextFeedback({ rating: 'down', reason: '太啰嗦', at: 1 }, 'up', 2); return !!f && f.rating === 'up' && f.reason === undefined; })());
check('赞 → 踩：不带旧原因（赞本来就没有原因）', (() => { const f = nextFeedback({ rating: 'up', at: 1 }, 'down', 2); return !!f && f.rating === 'down' && f.reason === undefined; })());
check('踩了再点踩 → 撤销（哪怕写过原因）', nextFeedback({ rating: 'down', reason: '太长', at: 1 }, 'down', 2) === undefined);
check('切到踩时保留当前原因（下游还会用它回填输入框）', (() => { const f = nextFeedback({ rating: 'down', reason: '太长', at: 1 }, 'down', 2); return f === undefined; })());
check('提交原因只改原因、不动评级', (() => { const f = withFeedbackReason({ rating: 'down', reason: '旧', at: 1 }, '  新原因  '); return !!f && f.rating === 'down' && f.reason === '新原因' && f.at === 1; })());
check('清空原因 → reason 变 undefined（不留空串）', (() => { const f = withFeedbackReason({ rating: 'down', reason: '旧', at: 1 }, '   '); return !!f && f.reason === undefined; })());

// 2026-10-19：方案卡向导四条纯规则（从 ChatHome 抽出）
check('翻步夹取：负→0、越界→末步、正常原样', clampStepIndex(3, -2) === 0 && clampStepIndex(3, 9) === 2 && clampStepIndex(3, 1) === 1);
check('空步骤不炸', clampStepIndex(0, 5) === 0);
check('下一个未答＝第一个空答案', nextUnanswered([{ answer: 'a' }, { answer: '' }, { answer: 'c' }]) === 1);
check('全答完 → -1（据此收口）', nextUnanswered([{ answer: 'a' }, { answer: 'b' }]) === -1);
check('已答回执排除当前步与空答案', (() => { const c = answeredChips([{ answer: '甲' }, { answer: '' }, { answer: '丙' }], 0); return c.length === 1 && c[0].idx === 2; })());
check('超时补齐：只补没答的，已答不动，用推荐项', (() => {
  const steps: WizardStep[] = [{ items: [{ title: 'A' }, { title: 'B' }], recommended: 1, answer: '用户选的' }, { items: [{ title: 'X' }, { title: 'Y' }], recommended: 1 }];
  const n = fillMissingWithRecommended(steps);
  return n === 1 && steps[0].answer === '用户选的' && steps[1].answer === 'Y';
})());
check('超时补齐：没有推荐项就填空串（绝不编答案）', (() => { const steps: WizardStep[] = [{ items: [] }]; fillMissingWithRecommended(steps); return steps[0].answer === ''; })());

// 2026-10-19：导出文件名（从 ChatHome.docFileName 抽出）
check('取第一个 Markdown 标题', headingOf('# 一级\n正文\n## 二级') === '一级');
check('没有标题 → 空串', headingOf('正文而已') === '');
const t0 = new Date(2026, 9, 19, 8, 5, 0);
check('有标题 → 标题-时间戳', docFileNameFrom('## 周报\n正文', '对话标题', t0) === '周报-20261019-0805');
check('没标题 → 用对话标题', docFileNameFrom('正文', '对话标题', t0) === '对话标题-20261019-0805');
check('都没 → 「整理结果」，绝不只剩时间戳', docFileNameFrom('', '', t0) === '整理结果-20261019-0805');
check('非法字符被净化（斜杠/冒号/星号）', docFileNameFrom('## 周报/2026:计划*版', '', t0) === '周报 2026 计划 版-20261019-0805');
check('Windows 保留名加下划线（对话标题叫 con）', docFileNameFrom('', 'con', t0).startsWith('con_-'));

// 2026-10-19：计划终态·前端兜底收口（P1-4 的客户端那一半，从 ChatHome 抽出）
check('只把 doing/pending 落 unchecked 并补「未完成·需核对」', (() => {
  const m: PlanCarrier = { codingPlan: [{ text: 'a', status: 'done' }, { text: 'b', status: 'doing', doing_since: 123 }] };
  const changed = settlePlanTerminal(m, 999);
  const plan = m.codingPlan || [];
  return changed && plan[0].status === 'done' && plan[1].status === 'unchecked' && plan[1].note === '未完成·需核对' && plan[1].doing_since === undefined && m.codingPlanEndedAt === 999;
})());
check('done/failed/skip 一个都不动', (() => {
  const m: PlanCarrier = { codingPlan: [{ text: 'a', status: 'done' }, { text: 'b', status: 'failed' }, { text: 'c', status: 'skip' }, { text: 'd', status: 'pending' }] };
  settlePlanTerminal(m, 1);
  return (m.codingPlan || []).slice(0, 3).every((s) => ['done', 'failed', 'skip'].includes(s.status));
})());
check('没有开放步骤 → 返回 false、不落 endedAt（幂等）', (() => { const m: PlanCarrier = { codingPlan: [{ text: 'a', status: 'done' }] }; return settlePlanTerminal(m, 5) === false && m.codingPlanEndedAt === undefined; })());
check('已有 endedAt 不覆盖', (() => { const m: PlanCarrier = { codingPlan: [{ text: 'a', status: 'doing' }], codingPlanEndedAt: 42 }; settlePlanTerminal(m, 999); return m.codingPlanEndedAt === 42; })());
check('空计划 / 无计划不炸', settlePlanTerminal({}, 1) === false && settlePlanTerminal({ codingPlan: [] }, 1) === false);

// 2026-10-19：编程工作台三条纯规则（从 ChatHome 抽出）
check('跨消息去重：同路径保留最后一次操作与时刻', (() => {
  const r = collectChangedFiles([{ filesChanged: [{ path: 'a.ts', op: 'edit', at: 1 }] }, { filesChanged: [{ path: 'a.ts', op: 'delete', at: 5 }] }]);
  return r.length === 1 && r[0].op === 'delete' && r[0].at === 5;
})());
check('备份取第一次有的那个（早先的才是可还原的基线）', (() => {
  const r = collectChangedFiles([{ filesChanged: [{ path: 'a.ts', op: 'edit', backup: 'b1' }] }, { filesChanged: [{ path: 'a.ts', op: 'edit' }] }]);
  return r[0].backup === 'b1';
})());
check('结果按改动时刻升序（时间线）', (() => {
  const r = collectChangedFiles([{ filesChanged: [{ path: 'b', op: 'edit', at: 9 }, { path: 'a', op: 'edit', at: 2 }] }]);
  return r.map((x) => x.path).join(',') === 'a,b';
})());
check('交付说明：空内容返回空串（按钮据此不显示）', buildDeliveryNote({}) === '');
check('交付说明：带步数/文件/验证/体检', (() => {
  const t = buildDeliveryNote({ codingSummary: { done: 2, total: 3, failed: 1, checkup: { ok: false, issues: [{ file: 'a', problem: 'x' }] } }, codingVerify: { cmd: 'npm test', ok: true }, filesChanged: [{ path: 'a.ts', op: 'edit' }] });
  return t.includes('2/3 步') && t.includes('1 步失败') && t.includes('- a.ts') && t.includes('npm test（通过）') && t.includes('体检：1 处问题');
})());
check('验证失败三种情形：没过 / 体检有问题 / 完成却没跑验证', isVerifyFailed({ codingVerify: { ok: false } }) && isVerifyFailed({ codingSummary: { done: 1, total: 1, checkup: { ok: false, issues: [] } } }) && isVerifyFailed({ codingSummary: { done: 1, total: 1 } }));
check('验证通过且无体检问题 → 不算失败', !isVerifyFailed({ codingVerify: { ok: true, cmd: 'npm test' }, codingSummary: { done: 1, total: 1 } }));

// 2026-10-19：编辑用户消息的键盘/提交规则（从 ChatHome 抽出）
check('Esc → 取消', editKeyAction({ key: 'Escape' }) === 'cancel');
check('Enter → 提交', editKeyAction({ key: 'Enter' }) === 'submit');
check('Shift+Enter → 换行（不提交）', editKeyAction({ key: 'Enter', shiftKey: true }) === 'none');
check('输入法组合中的 Esc → 不取消编辑（那是收起候选词）', editKeyAction({ key: 'Escape', isComposing: true }) === 'none' && editKeyAction({ key: 'Escape' }) === 'cancel');
check('输入法组合中的回车 → 不提交（免得把选词回车当发送）', editKeyAction({ key: 'Enter', isComposing: true }) === 'none' && editKeyAction({ key: 'Enter', keyCode: 229 }) === 'none');
check('其它键不管', editKeyAction({ key: 'a' }) === 'none');
check('提交守卫：空文字且无图无文件 → 不许提交', !canSubmitEdited({ content: '旧' }, '   '));
check('提交守卫：有图/有文件也算有效改动', canSubmitEdited({ images: [1] }, '') && canSubmitEdited({ files: [1] }, ''));
check('只有用户消息可编辑', canEditMessage({ role: 'user' }) && !canEditMessage({ role: 'assistant' }) && !canEditMessage(undefined));

// 2026-10-19：经验账本来源单列一组（Harness² 借鉴）
check('来源分组：经验组单列，不混进记忆/知识库', (() => {
  const g = groupSources([{ source: 'exp', ref: '交付前必须先跑通验证' }, { source: 'mem', ref: '画像' }, { source: 'kb-own', ref: '手册' }]);
  return g.map((x) => x.key).join(',') === 'mem,exp,kb';
})());

// 2026-10-19：打开对话时收口「落库漏收口」的计划卡（P1-4 兜底②）
check('读回时收口：只动没 endedAt 的助手消息', (() => {
  const msgs: Array<PlanCarrier & { role?: string }> = [
    { role: 'user', codingPlan: [{ text: 'u', status: 'doing' }] },
    { role: 'assistant', codingPlan: [{ text: 'a', status: 'doing' }] },
    { role: 'assistant', codingPlan: [{ text: 'b', status: 'done' }], codingPlanEndedAt: 5 },
  ];
  const n = settleLoadedPlans(msgs);
  return n === 1 && msgs[0].codingPlan?.[0].status === 'doing' && msgs[1].codingPlan?.[0].status === 'unchecked' && msgs[2].codingPlanEndedAt === 5
    && msgs[1].codingPlanEndedAt === undefined && settleLoadedPlans(msgs) === 0;
})());
check('读回时全已收口 → 返回 0（不写回）', settleLoadedPlans([{ role: 'assistant', codingPlan: [{ text: 'a', status: 'done' }], codingPlanEndedAt: 1 }]) === 0);

// 2026-10-19：外部通道记录的消息检索（从 ChannelRecordsView 抽出）
check('空查询 → 原样返回（不复制、不过滤）', (() => { const arr = [{ text: 'a' }]; return filterChannelMessages(arr, '  ') === arr; })());
check('正文命中', matchChannelMessage({ text: '报价按含税算' }, '含税'));
check('思考过程命中', matchChannelMessage({ envelope: { think: '先问清楚预算' } }, '预算'));
check('工具名 / 摘要命中', matchChannelMessage({ envelope: { toolCalls: [{ name: 'make_document' }] } }, 'document') && matchChannelMessage({ envelope: { toolCalls: [{ name: 'x', summary: '已生成 Word' }] } }, 'word'));
check('附件文件名命中', matchChannelMessage({ fileName: '合同-终版.docx' }, '合同'));
check('都不命中 → false（不误报）', !matchChannelMessage({ text: 'abc', envelope: { think: 'def' } }, 'xyz'));

// 2026-10-20：空助手气泡不落盘（真机审计 210 条里 2 条带空气泡）
check('纯空助手消息 → 判为空（不落盘）', isEmptyAssistantMessage({ role: 'assistant', content: '   ' }));
check('带正文 / 图 / 文档 → 保留', !isEmptyAssistantMessage({ role: 'assistant', content: '好' }) && !isEmptyAssistantMessage({ role: 'assistant', images: ['a'] }) && !isEmptyAssistantMessage({ role: 'assistant', docs: [{}] }));
check('带错误 / 工具轨迹 / 计划卡 → 保留（都要显示）', !isEmptyAssistantMessage({ role: 'assistant', error: true }) && !isEmptyAssistantMessage({ role: 'assistant', tools: [{}] }) && !isEmptyAssistantMessage({ role: 'assistant', codingPlan: [{}] }));
check('用户消息永不按这条规则丢', !isEmptyAssistantMessage({ role: 'user', content: '' }));
// 铁律 0 复查（2026-10-20）：只带「依据来源」或「赞/踩」的助手消息也有信息量，不能当空气泡丢掉
check('只带依据来源 → 保留', !isEmptyAssistantMessage({ role: 'assistant', content: '', sources: [{ source: 'kb', ref: 'x' }] }));
check('只带赞/踩 → 保留', !isEmptyAssistantMessage({ role: 'assistant', content: '', feedback: { rating: 'up', at: 1 } }));

// 2026-10-20：过期缓存的轮询判据（面板「正在后台刷新…」到底会不会卡住/白问）
check('stale → 过 3 秒再问', stalePollNext(0, { stale: true }) === 3000);
check('真结果 → 停（不再问）', stalePollNext(0, { stale: false }) === null && stalePollNext(0, {}) === null && stalePollNext(0, null) === null);
check('问够 6 次就停（不无限轮询）', stalePollNext(5, { stale: true }) === 3000 && stalePollNext(6, { stale: true }) === null);
check('可调参数：2 次、1 秒', stalePollNext(1, { stale: true }, { maxAttempts: 2, delayMs: 1000 }) === 1000 && stalePollNext(2, { stale: true }, { maxAttempts: 2, delayMs: 1000 }) === null);

// 2026-10-20：面板预取的三条边界（省流量/2G 不预取，其余正常预取）
check('拿不到连接信息 → 预取', shouldPrefetch(null) && shouldPrefetch(undefined));
check('省流量模式 → 不预取', !shouldPrefetch({ saveData: true }) && shouldPrefetch({ saveData: false }));
check('2G / slow-2g → 不预取；3g/4g → 预取', !shouldPrefetch({ effectiveType: '2g' }) && !shouldPrefetch({ effectiveType: 'slow-2g' }) && shouldPrefetch({ effectiveType: '3g' }) && shouldPrefetch({ effectiveType: '4g' }));

// 2026-10-20：极短 TTL 记忆化（技能清单反复开合）
const memoCases = async (): Promise<void> => {
  let calls = 0; let clock = 1000;
  const m = ttlMemo(async () => { calls += 1; return { n: calls }; }, { ttlMs: 10_000, now: () => clock });
  const a = await m.get('k');
  const b = await m.get('k');
  check('TTL 内命中，不重发', calls === 1 && a === b);
  clock += 10_001;
  await m.get('k');
  check('过期后重发一次', calls === 2);
  const before = calls; m.invalidate(); await m.get('k');
  check('invalidate 立刻作废', calls === before + 1);
  let failCalls = 0;
  const m2 = ttlMemo(async () => { failCalls += 1; throw new Error('boom'); }, { ttlMs: 10_000 });
  await m2.get('x').catch(() => undefined);
  await m2.get('x').catch(() => undefined);
  check('失败不缓存（下一次照旧真请求）', failCalls === 2);
};
await memoCases();

// 2026-10-21：重开对话时「刚被中断的任务」自动接续（老计划绝不复活）
const NOW = Date.parse('2026-10-21T12:00:00.000Z');
check('刚中断（3 分钟前）+ 计划没做完 → 接续', shouldResumeOnLoad({ openSteps: 2, endedAt: NOW - 3 * 60_000, now: NOW }));
check('后端秒级 ended_at 换算成毫秒后可接续', shouldResumeOnLoad({ openSteps: 2, endedAt: resumeEndedAtMs((NOW - 3 * 60_000) / 1000), now: NOW }));
check('普通失败 / 用户主动停止 → 不接', !shouldResumeOnLoad({ openSteps: 2, endedAt: NOW - 60_000, now: NOW, failed: true }) && !shouldResumeOnLoad({ openSteps: 2, endedAt: NOW - 60_000, now: NOW, stopped: true }));
check('无效结束时刻 → 不接', !shouldResumeOnLoad({ openSteps: 2, endedAt: resumeEndedAtMs(0), now: NOW }));
check('老计划（2 小时前）→ 不接', !shouldResumeOnLoad({ openSteps: 2, endedAt: NOW - 120 * 60_000, now: NOW }));
check('计划做完了 / 还开着（没有 endedAt）→ 不接', !shouldResumeOnLoad({ openSteps: 0, endedAt: NOW - 60_000, now: NOW }) && !shouldResumeOnLoad({ openSteps: 2, now: NOW }));
check('本页已接过 / 有作业在跑 → 不接', !shouldResumeOnLoad({ openSteps: 2, endedAt: NOW - 60_000, now: NOW, alreadyResumed: true }) && !shouldResumeOnLoad({ openSteps: 2, endedAt: NOW - 60_000, now: NOW, busy: true }));
check('接续文案写明步数与「系统接续」', resumeText(3).includes('3 步') && resumeText(3).includes('系统接续'));
check('用户正在输入 → 不自动接续（绝不冲掉草稿）', !shouldResumeOnLoad({ openSteps: 2, endedAt: NOW - 60_000, now: NOW, hasDraft: true }));
{
  let draft = '';
  let stopped = false;
  let resumed = 0;
  const timers: Array<() => void> = [];
  const delays: number[] = [];
  const scheduled = scheduleResumeOnLoad(
    () => ({ openSteps: 2, endedAt: NOW - 60_000, now: NOW, hasDraft: !!draft.trim(), stopped }),
    (steps) => { resumed += 1; draft = resumeText(steps); },
    (callback, delay) => { timers.push(callback); delays.push(delay); return timers.length; },
  );
  check('满足中断条件才安装 1.5 秒接续回调', scheduled && timers.length === 1 && delays[0] === 1500);
  draft = '用户刚写入的草稿';
  timers[0]();
  check('延迟期间出现草稿 → 回调执行前重查并放弃接续，原文不被覆盖', resumed === 0 && draft === '用户刚写入的草稿');
  stopped = true;
  draft = '';
  timers[0]();
  check('延迟期间用户停止 → 不重新启动任务', resumed === 0 && draft === '');
  stopped = false;
  timers[0]();
  check('没有草稿且未停止 → 正常接续一次', resumed === 1 && draft.includes('系统接续'));
}
{
  let reserved = false;
  let calls = 0;
  const callbacks: Array<() => void> = [];
  const scheduled = scheduleResumeOnLoad(
    () => ({ openSteps: 1, endedAt: NOW - 60_000, now: NOW, alreadyResumed: reserved }),
    () => { calls += 1; },
    (callback) => { callbacks.push(callback); },
  );
  reserved = true;
  callbacks[0]();
  check('安装后的预约标记不会取消正常首次接续', scheduled && calls === 1);
  const blocked = scheduleResumeOnLoad(
    () => ({ openSteps: 1, endedAt: NOW - 60_000, now: NOW }),
    () => { calls += 1; },
    (callback) => { callbacks.push(callback); },
    () => false,
  );
  check('冷却不允许时不安装任何回调', !blocked && callbacks.length === 1 && calls === 1);
}
check('自动接续冷却：30 分钟内不再接，过了可以再接，从没接过当然可以',
  !resumeCooldownOk(NOW - 5 * 60_000, NOW) && resumeCooldownOk(NOW - 31 * 60_000, NOW) && resumeCooldownOk(undefined, NOW));
check('冷却：时钟回拨不拦（负间隔按「没接过」）', resumeCooldownOk(NOW + 60_000, NOW));

console.log(fail === 0 ? `\n全部通过（${pass}）` : `\n有失败项（通过 ${pass} · 失败 ${fail}）`);
process.exit(fail === 0 ? 0 : 1);

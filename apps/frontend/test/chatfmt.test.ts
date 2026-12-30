// chatfmt 展示格式化族（ChatHome 拆出）行为测试：工具名/图标/状态文案、置信度、链接判定、步骤图标和说法。
import { test } from 'node:test';
import assert from 'node:assert';
import { toolStatus, toolLabel, toolIcon, skillConfLabel, isHttpUrl, stepIcon, stepLabel, fmtCount, hasMarkdownTableText } from '../src/utils/chatfmt';
import { ICONS } from '../src/utils/icons';

test('toolLabel/toolIcon：已知工具查表、未知回退（名/扳手）', () => {
  assert.equal(toolLabel('web_search'), '联网搜索');
  assert.equal(toolLabel('make_document'), '生成文档');
  assert.equal(toolLabel('edit_document'), '编辑文档');
  assert.equal(toolLabel('nonexistent_tool'), 'nonexistent_tool', '未知工具回退原名');
  assert.equal(toolIcon('web_search'), ICONS.browser);
  assert.equal(toolIcon('make_image'), ICONS.palette);
  assert.equal(toolIcon('nonexistent_tool'), ICONS.wrench, '未知工具回退扳手');
});

test('toolIcon：外接工具按名字猜大类；图标要用 v-html 放进页面，返回的只能是写死的图形，工具名一个字都不许混进去', () => {
  assert.equal(toolIcon('mcp__github__search_issues'), ICONS.search);
  assert.equal(toolIcon('mcp__notes__read_document'), ICONS.files);
  assert.equal(toolIcon('Remote_Shell'), ICONS.terminal, '大小写不影响');
  const drawn = new Set(Object.values(ICONS));
  for (const name of ['make_3d', 'run_command', 'mcp__x__web', '', 'constructor', '__proto__', '<img src=x onerror=alert(1)>', '"><script>search</script>']) {
    assert.ok(drawn.has(toolIcon(name)), `工具名「${name}」拿到的不是图标库里的图形`);
  }
});

test('图标库：每一枚都是同一画法（24 视图框、颜色跟文字走、不带脚本和外链）', () => {
  for (const [name, svg] of Object.entries(ICONS)) {
    assert.match(svg, /^<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="(1\.[6-9]|2)"[^>]*>(<(path|circle|rect)\b[^<>]*\/>)+<\/svg>$/, name);
    assert.doesNotMatch(svg, /undefined|\son\w+=|href|#[0-9a-f]{3}/i, name);
  }
});

test('toolStatus：长任务立预期（含「请稍候」）、短任务空串', () => {
  assert.ok(toolStatus('make_video').includes('请稍候'), '视频生成给明确等待预期');
  assert.ok(toolStatus('consult_models').includes('会诊'), '会诊有状态');
  assert.ok(toolStatus('organize_chat_records').includes('整理'), '聊天记录整理有状态');
  assert.equal(toolStatus('read_file'), '', '快工具不给状态（零打扰）');
  assert.equal(toolStatus('unknown'), '', '未知工具空串');
});

test('skillConfLabel：置信度人话标签、空/未知不显示', () => {
  assert.equal(skillConfLabel('high'), '高度相关');
  assert.equal(skillConfLabel('medium'), '相关');
  assert.equal(skillConfLabel('pinned'), '常驻');
  assert.equal(skillConfLabel('low'), '弱相关');
  assert.equal(skillConfLabel(undefined), '');
  assert.equal(skillConfLabel('bogus'), '');
});

test('isHttpUrl / stepIcon / stepLabel 各归各', () => {
  assert.ok(isHttpUrl('https://example.com/x'));
  assert.ok(isHttpUrl(' http://a.b '));
  assert.ok(!isHttpUrl('ftp://x'));
  assert.ok(!isHttpUrl(''));
  assert.equal(stepIcon('done'), ICONS.check);
  assert.equal(stepIcon('doing'), ICONS.convert);
  assert.equal(stepIcon('failed'), ICONS.close);
  assert.equal(stepIcon('skip'), ICONS.skip);
  assert.equal(stepIcon('unchecked'), ICONS.warn);
  assert.equal(stepIcon('pending'), ICONS.clock);
  const states = ['done', 'doing', 'failed', 'skip', 'unchecked', 'pending'];
  assert.equal(new Set(states.map(stepIcon)).size, states.length, '图标不带颜色，六种状态的图形不许重样');
  assert.deepEqual(states.map(stepLabel), ['完成', '进行中', '失败', '跳过', '待核对', '等待执行'], '读屏和悬停要说得出是哪种状态');
  for (const odd of ['', 'constructor', '<b>']) {
    assert.equal(stepIcon(odd), ICONS.clock, '认不出的状态按等待执行显示，不许把原文当图形放进页面');
    assert.equal(stepLabel(odd), '等待执行');
  }
});

// —— 2026-08-24 第二批随迁行为测试：任务分类/素材计数/失败置顶/同名去重/工作台聚合/耗时文案 ——
import { classifyTask, mediaKindText, failedFirst, displayDocs, documentName, needsReview, shouldShowEmptyNote, hasWorkbench, workbenchTitle, workbenchMeta, delegateTotalElapsed, planFrozenElapsed } from '../src/utils/chatfmt';

test('文件名自带扩展名时不重复添加，正文与右栏只显示最新修订', () => {
  const old = { name: '交接清单', ext: 'docx', url: '/draft' };
  const revised = { ...old, name: '交接清单.docx', url: '/revised' };
  assert.equal(documentName(revised), '交接清单.docx');
  assert.equal(documentName({ name: '记录.PDF', ext: 'pdf' }), '记录.PDF');
  assert.deepEqual(displayDocs({ role: 'assistant', content: '', docs: [old, revised] }), [revised]);
});

test('单独的验证失败和子任务失败仍须显示工作台，成功时无需警示', () => {
  const message = { role: 'assistant' as const, content: '' };
  const verify = { ...message, codingVerify: { cmd: 'test', ok: false } };
  assert.ok(hasWorkbench(verify) && needsReview(verify));
  assert.equal(needsReview({ ...message, codingVerify: { cmd: 'test', ok: true } }), false);
  const delegated = { ...message, delegateProgress: [{ title: '核对清单', status: 'failed' as const }] };
  assert.ok(hasWorkbench(delegated) && needsReview(delegated));
});

test('空回复提示：有正文或交付物绝不误报；真正的空结果仍可重试', () => {
  assert.equal(shouldShowEmptyNote({ role: 'assistant', content: '' }, false), true);
  assert.equal(shouldShowEmptyNote({ role: 'assistant', content: '<think>推理</think>已完成，下载在上方。' }, false), false);
  assert.equal(shouldShowEmptyNote({ role: 'assistant', content: '', docs: [{ url: '/api/media/u/a.pptx', name: '培训', ext: 'pptx' }] }, false), false);
  assert.equal(shouldShowEmptyNote({ role: 'assistant', content: '', videos: ['/api/media/u/a.mp4'] }, false), false);
  assert.equal(shouldShowEmptyNote({ role: 'assistant', content: '', filesChanged: [{ path: '草稿.md', op: 'write' }] }, false), false);
  assert.equal(shouldShowEmptyNote({ role: 'assistant', content: '' }, true), false, '生成中交给运行状态展示');
});

test('classifyTask：按用户原话分类（PPT/表格/文档/音视频/线索/图片/其它）', () => {
  assert.equal(classifyTask('帮我做个ppt介绍产品'), '做 PPT');
  assert.equal(classifyTask('整理一份 excel 报表'), '做表格');
  assert.equal(classifyTask('把会议记录整理成纪要'), '整理文档');
  assert.equal(classifyTask('把这段录音转写加字幕'), '音视频');
  assert.equal(classifyTask('帮我查一下无锡的饲料厂'), '查线索');
  assert.equal(classifyTask('画一张海报配图'), '生成图片');
  assert.equal(classifyTask('今天天气怎么样'), '其它');
});

test('mediaKindText：分类计数人话（空账退总数·未知类原名）', () => {
  assert.equal(mediaKindText({ image: 3, audio: 1, video: 2 }, 6), '素材 图 3 · 音 1 · 视频 2');
  assert.equal(mediaKindText(undefined, 5), '生成素材 5 个');
  assert.equal(mediaKindText({}, 2), '生成素材 2 个');
});

test('failedFirst：非零退出码排最前·原相对顺序不动（稳定排序）', () => {
  const runs = [{ code: 0, cmd: 'a' }, { code: 2, cmd: 'b' }, { code: 0, cmd: 'c' }, { code: 1, cmd: 'd' }];
  assert.deepEqual(failedFirst(runs).map((r) => r.cmd), ['b', 'd', 'a', 'c']);
});

test('displayDocs：同名留最后一次生成（自我质检重出修正版不摆两张卡）·不同名原序不动', () => {
  const m = { docs: [
    { name: '纪要', ext: 'docx', url: '/v1' },
    { name: '报表', ext: 'xlsx', url: '/r1' },
    { name: '纪要', ext: 'docx', url: '/v2' },
  ] } as never;
  const out = displayDocs(m as never);
  assert.equal(out.length, 2, '同名两张卡只留一张');
  assert.equal(out.find((d: { name: string }) => d.name === '纪要')?.url, '/v2', '留的是最后生成的修正版');
  assert.equal(out[0].name, '报表', '原相对顺序不动');
});

test('工作台聚合：hasWorkbench 三卡有一即聚合·workbenchTitle 按编程意图 signal 定名', () => {
  assert.equal(hasWorkbench({} as never), false);
  assert.equal(hasWorkbench({ filesChanged: [{ path: 'a' }] } as never), true);
  assert.equal(workbenchTitle({ coding: { signal: 'coding' } } as never), '编程工作台');
  assert.equal(workbenchTitle({} as never), '任务工作台');
});

test('workbenchMeta：计划进度+需核对亮出（绝不凑满）+改动数+失败命令数', () => {
  const m = {
    codingPlan: [{ status: 'done' }, { status: 'done' }, { status: 'unchecked' }],
    filesChanged: [{ path: 'a' }, { path: 'b' }],
    shellRuns: [{ code: 0 }, { code: 1 }],
  } as never;
  const s = workbenchMeta(m as never);
  assert.ok(s.includes('计划 2/3 步（1 步需核对）'), s);
  assert.ok(s.includes('改动 2 个文件') && s.includes('命令 2 条（1 条失败）'), s);
});

test('耗时文案：子代理全部落定才出总耗时（取最慢那条）·计划冻结耗时读终态不重新计时', () => {
  assert.equal(delegateTotalElapsed({ delegateProgress: [{ status: 'doing', elapsed: 3 }] } as never), '', '还在跑不出总耗时');
  assert.ok(delegateTotalElapsed({ delegateProgress: [{ status: 'done', elapsed: 3 }, { status: 'done', elapsed: 61 }] } as never).length > 0, '全部落定了出总耗时');
  assert.equal(planFrozenElapsed({} as never), '', '无终态时刻不出');
  assert.ok(planFrozenElapsed({ codingPlanStartedAt: 100, codingPlanEndedAt: 160 } as never).length > 0, '有终态出冻结耗时');
});

test('fmtCount：对话和通道记录使用连续数字显示中文正文的字数', () => {
  for (const n of [0, 7, 42, 999, 1000, 1019, 1543, 12345, 100000, 1234567, 98765432]) {
    assert.equal(fmtCount(n), n.toLocaleString('zh-CN', { useGrouping: false }), String(n));
    assert.match(fmtCount(n), /^\d+$/);
  }
  assert.equal(fmtCount(1543), '1543');
});

test('hasMarkdownTableText：多列表格认得出（此前只认单列、「导出 Excel」几乎从不出现）；口径与引擎导出 Excel 认表格一致', () => {
  const L = (...ls: string[]) => ls.join('\n');
  const yes: Array<[string, string]> = [
    [L('说明', '', '| 项目 | 数量 |', '| --- | ---: |', '| 甲 | 1 |'), '最常见的两列表格（此前认不出）'],
    [L('|项目|数量|说明|', '|---|---|---|', '|甲|1|无|'), '紧凑写法的三列表格'],
    [L('项目 | 数量', '--- | ---', '甲 | 1'), '不写外侧竖线的表格'],
    [L('| 项目 |', '| --- |', '| 甲 |'), '单列表格（此前唯一认得出的形态，照旧认）'],
    [L('| 列一 | 列二 |', '|:---|:---:|', '| x | y |'), '带对齐冒号的分隔行'],
    ['| a | b |\r\n| --- | --- |\r\n| 1 | 2 |', 'Windows 换行'],
    [L('```md', '| a | b |', '| --- | --- |'), '落单的代码围栏不算进代码块（与引擎一致：不成对就不吞内容）'],
  ];
  const no: Array<[string, string]> = [
    [L('| 只是竖线开头 |', '下一行不是分隔线'), '没有分隔行'],
    [L('| a |', '| :: |'), '分隔行里一个横线都没有'],
    [L('```', '| a | b |', '| --- | --- |', '```'), '成对代码围栏里的是示例代码，不是回复里的表格'],
    [L('## a | b', '--- | ---'), '标题行不当表头'],
    [L('a | b', '-------'), '无边框表头配没有竖线的横线（那是分割线）'],
    ['普通回复，没有表格', '普通文字'],
    ['', '空'],
  ];
  for (const [md, why] of yes) assert.equal(hasMarkdownTableText(md), true, why);
  for (const [md, why] of no) assert.equal(hasMarkdownTableText(md), false, why);
});

test('hasMarkdownTableText：同一段正文反复问结论不变；记忆被挤满后重算结论也不变', () => {
  const table = ['说明', '', '| 项目 | 数量 |', '| --- | ---: |', '| 甲 | 1 |', ''].join('\n');
  const pipeOnly = ['| 这不是表格 |', '只是竖线开头的一行'].join('\n');
  assert.equal(hasMarkdownTableText(table), true);
  assert.equal(hasMarkdownTableText(table), true, '第二次（走记忆）同样为是');
  assert.equal(hasMarkdownTableText(pipeOnly), false);
  assert.equal(hasMarkdownTableText(pipeOnly), false, '第二次（走记忆）同样为否');
  for (let k = 0; k < 1000; k++) hasMarkdownTableText('第 ' + k + ' 段普通回复');
  assert.equal(hasMarkdownTableText(table), true, '被挤出记忆后重算，结论不变');
  assert.equal(hasMarkdownTableText(pipeOnly), false, '被挤出记忆后重算，结论不变');
});

test('读回未收尾计划按待核对统计，运行中的同一计划仍按实际进度显示', () => {
  const m = { codingPlan: [{ status: 'done' }, { status: 'doing' }, { status: 'pending' }] } as never;
  assert.equal(needsReview(m, true), false);
  assert.equal(workbenchMeta(m, true), '计划 1/3 步');
  assert.equal(needsReview(m), true);
  assert.equal(workbenchMeta(m), '计划 1/3 步（2 步需核对）');
  assert.equal(planFrozenElapsed({ codingPlanStartedAt: 1, codingPlanEndedAt: 90061 } as never), '1天1小时1分');
  assert.equal(planFrozenElapsed({ codingPlanStartedAt: 2, codingPlanEndedAt: Infinity } as never), '');
});

// 会话日志「模型调用」「工具耗时」两种条目的可读写法（2026-09-25 自检 F-22）：纯函数，行为级钉死。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modelCallText, durText, toolTimesText } from '../src/utils/journalfmt';

test('durText：不到 1 秒写毫秒，10 秒内留一位小数，再长取整', () => {
  assert.equal(durText(320), '320 毫秒');
  assert.equal(durText(3240), '3.2 秒');
  assert.equal(durText(41_500), '42 秒');
});

test('modelCallText：模型 / 首字 / 共多久 / token / 固定说明 / 工具各花多久、没成的标出、最慢的点名', () => {
  const s = modelCallText({
    model: 'deepseek-chat', ttftMs: 820, totalMs: 4200, inTok: 12000, outTok: 350, cachedTok: 9000, sysChars: 18000, toolChars: 22000,
    tools: [{ name: 'web_fetch', ms: 3200, ok: true }, { name: 'make_image', ms: 41_500, ok: true }, { name: 'read_file', ms: 90, ok: false }],
  });
  for (const want of ['deepseek-chat', '首字 820 毫秒', '共 4.2 秒', '输入 12000 · 输出 350 token（缓存命中 9000）', '固定说明 18000 字 + 工具说明 22000 字',
    'web_fetch 3.2 秒', 'make_image 42 秒', 'read_file 90 毫秒（没成）', '最慢的是 make_image']) {
    assert.ok(s.includes(want), `应含「${want}」：${s}`);
  }
});

test('modelCallText：没拿到 token 如实写口径；没跑工具不提工具；认不出的工具条目不收', () => {
  const s = modelCallText({ model: 'm', totalMs: 1500, tokenNote: '本次上游未返回 token，按字符数口径记账', tools: [{ name: 'x' }, null] });
  assert.ok(s.includes('本次上游未返回 token'));
  assert.ok(!s.includes('这之前跑的工具'));
  assert.ok(!modelCallText({ model: 'm', tools: [{ name: 'web_search', ms: 800, ok: true }] }).includes('最慢'), '只有一个工具不用点名最慢');
});

test('toolTimesText：这一轮最后跑的工具（之后没再调模型）同一种写法；认不出就如实说', () => {
  const s = toolTimesText({ tools: [{ name: 'make_video', ms: 95_000, ok: true }, { name: 'clarify', ms: 5, ok: true }] });
  assert.equal(s, '这一轮最后跑的工具：make_video 95 秒、clarify 5 毫秒——最慢的是 make_video');
  assert.equal(toolTimesText({ tools: [{ name: 'x' }] }), '这一轮最后跑的工具：（没有可读的记录）');
});

test('长任务日志使用与计数一致的来源，兼容旧记录缺少来源和任意自定义来源', async () => {
  const { setUiLocale } = await import('../src/i18n/ui');
  const { journalSource, journalSourceLabel, taskStatusLabel, taskErrorLabel } = await import('../src/utils/journalfmt');
  try {
    await setUiLocale('zh-TW', false);
    assert.equal(journalSource({ source: '任务计划', kind: 'step' }), '任务计划');
    assert.equal(journalSource({ source: '', kind: 'step' }), 'step');
    assert.equal(journalSource({}), '其它');
    assert.equal(journalSourceLabel('任务计划'), '任務計畫');
    assert.equal(journalSourceLabel('设置'), '设置');
    assert.equal(taskStatusLabel('任务已排队，正在等待空闲资源…'), '任務已排入佇列，正在等候可用資源…');
    assert.equal(taskStatusLabel('计划还有 12 步没做完，自动接着做（第 2/3 轮）…'), '計畫還有 12 步，正在繼續執行（第 2/3 輪）…');
    assert.equal(taskStatusLabel('计划还有 12 步没做完 X12.2'), '计划还有 12 步没做完 X12.2');
    assert.equal(taskErrorLabel('这条任务约 10 秒没有进展，已停止等待。请先核对已有结果，再决定是否继续。'),
      '任務已約 10 秒沒有進度，已停止等候。請先核對現有結果，再決定是否繼續。');
    assert.match(taskErrorLabel('这条任务约 35 分钟没有进展，已停止等待。请先核对已有结果，再决定是否继续。'), /35 分鐘沒有進度/);
    assert.match(taskErrorLabel('长时间未收到模型的新内容，已停止等待。为避免重复执行，未自动重发。请先核对已有结果。'), /未自動重送/);
    assert.equal(taskErrorLabel('供应商返回 500 未响应'), '供应商返回 500 未响应');
    assert.equal(taskStatusLabel('引擎原文：「D:/资料/支架图.pdf」'), '引擎原文：「D:/资料/支架图.pdf」');
  } finally {
    await setUiLocale('zh-CN', false);
  }
});

test('中断通知保留模型等待超时或任务停滞原因，不被手动停止提示覆盖', async () => {
  const { setUiLocale } = await import('../src/i18n/ui');
  const { taskErrorLabel } = await import('../src/utils/journalfmt');
  const { friendlyError } = await import('../src/utils/friendlyError');
  const { withStreamErrorRecovery } = await import('../src/utils/chatStreamRecovery');
  try {
    for (const locale of ['zh-CN', 'zh-TW', 'en'] as const) {
      await setUiLocale(locale, false);
      for (const raw of [
        '长时间未收到模型的新内容，已停止等待。为避免重复执行，未自动重发。请先核对已有结果。',
        '这条任务约 35 分钟没有进展，已停止等待。请先核对已有结果，再决定是否继续。',
      ]) {
        const message = { content: '已完成 3 项' };
        const handlers = withStreamErrorRecovery(message, {
          onDelta: () => {}, onDone: () => {},
          onError: (error, _retry, notice) => { message.content += friendlyError(error, notice).msg; },
        }, { flush: () => {} });
        const title = taskErrorLabel(raw);
        handlers.onError(title, false, true);
        handlers.onDone();
        assert.equal(message.content, '已完成 3 项' + title);
        assert.notEqual(title, friendlyError('aborted by user').msg);
      }
    }
  } finally {
    await setUiLocale('zh-CN', false);
  }
});

test('错误后收到缓存尾字，只撤销普通瞬时错误，保留明确的任务中断通知', async () => {
  const { withStreamErrorRecovery } = await import('../src/utils/chatStreamRecovery');
  for (const taskNotice of [true, false]) {
    const message = { content: '正文', error: false };
    const handlers = withStreamErrorRecovery(message, {
      onDelta: (text) => { message.content += text; },
      onError: (error) => { message.content += error; message.error = true; },
      onDone: () => {},
    }, { flush: () => {} });
    handlers.onError('⚠️ 提示', false, taskNotice);
    handlers.onDelta('尾字');
    handlers.onDone();
    assert.equal(message.content, taskNotice ? '正文⚠️ 提示尾字' : '正文尾字');
    assert.equal(message.error, taskNotice);
  }
});

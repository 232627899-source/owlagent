// kbcompileops 汇编任务操作组合式（FolderKbBody/MaterialsBody 双头归一）行为测试：
// 路径清洗（引号/空白剥净）、知识库名推断（剥「知识库/手册」尾缀·空回销售）、耗时文案档位、状态文案、
// elapsed 读终态/running 读注入的 now（绝不自己计时）——两面板共用口径钉死。
import { test } from 'node:test';
import assert from 'node:assert';
import { ref } from 'vue';
import type { KbCompileTask } from '../src/api/kbcompile';
import { useKbCompileOps, fmtDur, kbTargetWords, createKbTaskFeed } from '../src/utils/kbcompileops';

function mk(nowMs = 0) {
  return useKbCompileOps({
    error: ref(''),
    picking: ref(false),
    dest: ref(''),
    kbBusy: ref(false),
    kbConfirmDel: ref(''),
    kbHighlightId: ref<string | null>(null),
    now: ref(nowMs),
    load: () => {},
    choose: async () => '',
  });
}

test('cleanPath：首尾空白与成对引号剥净（中文弯引号也认）', () => {
  const { cleanPath } = mk();
  assert.equal(cleanPath('  D:\\资料\\手册  '), 'D:\\资料\\手册');
  assert.equal(cleanPath('"D:\\资料"'), 'D:\\资料');
  assert.equal(cleanPath('“D:\\资料”'), 'D:\\资料');
  assert.equal(cleanPath(''), '');
});

test('deriveKbType：剥「知识库/手册/大全/宝典/word/文档/资料」尾缀·空名回「销售」', () => {
  const { deriveKbType } = mk();
  assert.equal(deriveKbType(''), '销售', '空名回销售');
  assert.equal(deriveKbType('水产养殖知识库'), '水产养殖');
  assert.equal(deriveKbType('销售话术手册'), '销售话术');
  assert.equal(deriveKbType('产品资料'), '产品');
  assert.equal(deriveKbType('知识库'), '销售', '剥完全空也回销售（绝不给空名）');
});

test('fmtDur：秒/分秒/小时分三档·负数夹 0', () => {
  assert.equal(fmtDur(5000), '5秒');
  assert.equal(fmtDur(65000), '1分5秒');
  assert.equal(fmtDur(3661000), '1小时1分');
  assert.equal(fmtDur(-100), '0秒');
});

test('kbStatusText：四态人话·未知原样', () => {
  const { kbStatusText } = mk();
  assert.equal(kbStatusText('running'), '整理中');
  assert.equal(kbStatusText('done'), '已生成');
  assert.equal(kbStatusText('error'), '出错');
  assert.equal(kbStatusText('cancelled'), '已中止');
});

test('elapsed：读终态时刻·running 读注入的 now（计时跟着 tick 走·绝不自己另起钟）', () => {
  const { elapsed } = mk(100_000);
  assert.equal(elapsed({ updatedAt: 0, status: 'done' }), '', '没 startedAt 不出');
  assert.equal(elapsed({ startedAt: 40_000, finishedAt: 70_000, updatedAt: 0, status: 'done' }), '30秒', '完成读终态');
  assert.equal(elapsed({ startedAt: 40_000, updatedAt: 90_000, status: 'running' }), '1分0秒', '在跑读注入的 now');
  assert.equal(elapsed({ startedAt: 40_000, updatedAt: 90_000, status: 'error' }), '50秒', '非在跑读 updatedAt（计时冻结）');
});

test('字数以万字换算，留空用默认值，拒绝越界和非数值', () => {
  assert.equal(kbTargetWords(''), 100000);
  assert.equal(kbTargetWords(1.5), 15000);
  assert.equal(kbTargetWords(200), 2000000);
  for (const v of [NaN, Infinity, 0, -1, 0.99, 200.01]) assert.equal(kbTargetWords(v), null);
});

const record: KbCompileTask = {
  id: 'a', workspaceKey: 'u', dir: 'out', kbType: '产品', targetWords: 10000, status: 'done',
  checkpointSeq: 0, progressCompleted: 1, progressTotal: 1, liveCompleted: 1, files: [],
  filesCount: 0, kbImported: false, entriesCreated: 0, createdAt: 1, updatedAt: 2,
};

test('刷新先后颠倒时只应用新结果，旧任务按来源分流', async () => {
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  let updates = 0;
  const feed = createKbTaskFeed('folder-kb', () => { updates++; }, async () => {
    if (++calls === 1) {
      await slow;
      return { tasks: [{ ...record, origin: 'folder-kb', status: 'running' }] };
    }
    return { tasks: [record, { ...record, id: 'b', sourceDir: 'docs' }, { ...record, id: 'c', origin: 'materials', sourceDir: 'docs' }] };
  });
  const early = feed.load();
  await feed.load();
  release();
  await early;
  assert.deepEqual(feed.kbTasks.value.map(t => t.id), ['b']);
  assert.equal(updates, 1);
  feed.dispose();
});

test('关闭后返回的请求不再更新列表，也不重启轮询', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const feed = createKbTaskFeed('materials', undefined, async () => {
    calls++;
    return { tasks: [{ ...record, status: 'running' }] };
  });
  const request = feed.load(true);
  feed.dispose();
  await request;
  t.mock.timers.tick(6000);
  await feed.load();
  assert.equal(calls, 1);
  assert.equal(feed.kbTasks.value.length, 0);
});

test('繁体知识库后缀与任务状态跟随界面，保留自定义标题中的原字', async () => {
  const { setUiLocale } = await import('../src/i18n/ui');
  const { deriveKbType, kbStatusText } = mk();
  try {
    await setUiLocale('zh-TW', false);
    assert.equal(deriveKbType('客戶服務知識庫'), '客戶服務');
    assert.equal(deriveKbType('業務 · 知識手冊'), '業務');
    assert.equal(deriveKbType('生产資料'), '生产');
    assert.equal(deriveKbType('知識庫'), '銷售');
    assert.equal(deriveKbType(''), '銷售');
    assert.equal(kbStatusText('error'), '出錯');
  } finally {
    await setUiLocale('zh-CN', false);
  }
});

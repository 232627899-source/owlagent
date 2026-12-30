/* 技能同名重复（2026-09-26 云端自检：同一技能被对话存了两三遍，每轮重复注入数千字、内容还开始分叉）——全部行为级：
   ① AI 经对话再存同名技能：更新那一份、不多存；旧版本进版本时间线（标「经对话更新前的版本」）、能退回；
   ② 名字去空白不分大小写；类别任一方没写当同类、两边都写了且不同就各是各的；
   ③ 停用的、被一键否决的同名技能不去动（照旧新建——用户的停用 / 否决不被悄悄推翻）；没写做法照旧不存；
   ④ 自动注入同名只放一份（同分取最近更新、置顶优先、否决过的不会把正常那份挤掉），「本轮用了哪些技能」同一口径；
      技能库里一条不删、全量浏览照样两份都在、手动点选旧那份照样注入；
   ⑤ 网页对话那条真链路（作业收到引擎的 skill 事件）与外部通道的落库都走这个口子。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillsStore } from '../../src/skills/store.js';
import { saveSkillFromChat } from '../../src/skills/chatsave.js';
import { ChatJobManager, type ChatJob } from '../../src/chat/jobs.js';
import { MemoryStore } from '../../src/memory/store.js';
import { saveSkillWrites } from '../../src/channels/gateway-reply.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function withStore(fn: (store: SkillsStore) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-sk-same-'));
    try {
      await fn(new SkillsStore(dir));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('再存同名：更新那一份、不多存；旧版进时间线标「经对话更新前的版本」、能退回', withStore((store) => {
  const a = saveSkillFromChat(store, 'ws', { name: '周报', prompt: '旧做法：按三段写', category: '文档' });
  assert.equal(a?.updated, false, '第一次是新建');
  const b = saveSkillFromChat(store, 'ws', { name: ' 周报 ', prompt: '新做法：先列数字再写结论' });
  assert.equal(b?.updated, true, '第二次是更新已有的');
  assert.equal(b?.skill.id, a?.skill.id, '更新的就是原来那一份');
  const all = store.list('ws').skills;
  assert.equal(all.length, 1, '技能库里只有一份');
  assert.equal(all[0].prompt, '新做法：先列数字再写结论');
  assert.equal(all[0].category, '文档', '这次没写类别就不动原类别');
  saveSkillFromChat(store, 'ws', { name: '周报', prompt: '新做法：先列数字再写结论', category: '', description: '' });
  assert.equal(store.list('ws').skills[0].category, '文档', '类别传空串也不清掉原类别');
  const bk = store.listBackups('ws').backups;
  assert.equal(bk.length, 1);
  assert.equal(bk[0].origin, 'chat-update');
  assert.equal(bk[0].reason, '经对话更新前的版本');
  assert.equal(bk[0].prompt, '旧做法：按三段写', '旧做法原样留在版本记录里');
  const back = store.rollbackToBackup('ws', bk[0].id);
  assert.equal(back?.skill.prompt, '旧做法：按三段写', '随时能退回');
}));

test('库里已经存重了好几份：对话再存时更新最近改过的那份（用得多的旧份排在前面也不挑它）', withStore(async (store) => {
  const old = store.create('ws', { name: '周报', prompt: '旧份' })!;
  store.recordUse('ws', old.id);
  store.recordUse('ws', old.id); // 旧份用得多 → 技能库列表里排在前面
  await sleep(5);
  const newer = store.create('ws', { name: '周报', prompt: '新份' })!;
  assert.equal(store.list('ws').skills[0].id, old.id, '前提：旧份在列表里排前面');
  const r = saveSkillFromChat(store, 'ws', { name: '周报', prompt: '第三版' });
  assert.equal(r?.skill.id, newer.id, '更新的是最近改过的那份');
  assert.equal(store.get('ws', old.id)?.prompt, '旧份', '旧份原样不动');
}));

test('名字不分大小写；类别一边没写当同类、两边都写了且不同就各是各的', withStore((store) => {
  saveSkillFromChat(store, 'ws', { name: 'Weekly Report', prompt: 'v1' });
  assert.equal(saveSkillFromChat(store, 'ws', { name: 'weekly report', prompt: 'v2', category: '文档' })?.updated, true, '原来没写类别＝同类');
  assert.equal(store.list('ws').skills[0].category, '文档', '这次写了类别就补上');
  assert.equal(saveSkillFromChat(store, 'ws', { name: 'Weekly Report', prompt: 'v3', category: '销售' })?.updated, false, '类别不同＝另一个技能');
  assert.equal(store.list('ws').skills.length, 2);
}));

test('停用的、被否决的同名技能不去动（照旧新建）；没写做法照旧不存', withStore((store) => {
  const off = saveSkillFromChat(store, 'ws', { name: '报价', prompt: '停用那份' })!.skill;
  store.setEnabled('ws', off.id, false);
  assert.equal(saveSkillFromChat(store, 'ws', { name: '报价', prompt: '新的' })?.updated, false);
  assert.equal(store.get('ws', off.id)?.prompt, '停用那份', '停用的原样不动');
  assert.equal(store.get('ws', off.id)?.enabled, false, '也不被悄悄重新启用');

  const muted = saveSkillFromChat(store, 'ws', { name: '催款', prompt: '否决那份' })!.skill;
  store.setSkillMuted('ws', muted.id, true);
  assert.equal(saveSkillFromChat(store, 'ws', { name: '催款', prompt: '新的' })?.updated, false);
  assert.equal(store.get('ws', muted.id)?.prompt, '否决那份', '否决的原样不动');

  const before = store.list('ws').skills.length;
  assert.equal(saveSkillFromChat(store, 'ws', { name: '报价', prompt: '   ' }), null, '没写做法＝不存');
  assert.equal(saveSkillFromChat(store, 'ws', { name: '', prompt: 'x' }), null);
  assert.equal(store.list('ws').skills.length, before);
  assert.equal(store.list('ws').skills.find((s) => s.name === '报价' && s.enabled)?.prompt, '新的', '空做法绝不冲掉已有的');
}));

test('自动注入同名只放一份（同分取最近更新的）；库里两份都在、全量浏览照样两份、手动点选旧那份照样注入', withStore(async (store) => {
  // 模拟旧数据里已经存下的两份（修复前 AI 每次都新建）
  const old = store.create('ws', { name: '周报', prompt: '旧做法ZZOLD' })!;
  await sleep(5);
  store.create('ws', { name: '周报', prompt: '新做法ZZNEW' });
  const block = store.renderBlock('ws', '帮我写周报');
  assert.ok(block.includes('ZZNEW'), '注入最近更新的那份');
  assert.ok(!block.includes('ZZOLD'), '同名的另一份不再重复注入');
  const applied = store.recall('ws', '帮我写周报', { onlyMatched: true });
  assert.equal(applied.filter((m) => m.name === '周报').length, 1, '「本轮用了哪些技能」与注入同一口径');
  assert.equal(store.list('ws').skills.length, 2, '技能库里一条不删');
  assert.equal(store.recall('ws', '帮我写周报').filter((m) => m.name === '周报').length, 2, '全量浏览照样两份都在');
  assert.ok(store.renderSelected('ws', [old.id]).block.includes('ZZOLD'), '手动点选旧那份照样注入');
  // 用户后来在面板里改了排在后面的那份 → 它成了最近更新的，注入跟着换成它（用户最新的意思）
  await sleep(5);
  store.update('ws', old.id, { prompt: '改过的旧做法ZZEDIT' });
  const after = store.renderBlock('ws', '帮我写周报');
  assert.ok(after.includes('ZZEDIT') && !after.includes('ZZNEW'), '同分取最近更新的那份');
}));

test('同名注入：置顶的优先；被否决的那份绝不把正常那份挤掉', withStore(async (store) => {
  const pinned = store.create('ws', { name: '合同', prompt: '置顶那份PP1' })!;
  store.setPinned('ws', pinned.id, true);
  await sleep(5);
  store.create('ws', { name: '合同', prompt: '较新那份NN1' });
  const b1 = store.renderBlock('ws', '合同');
  assert.ok(b1.includes('PP1') && !b1.includes('NN1'), '置顶的优先');

  const normal = store.create('ws', { name: '发票', prompt: '正常那份OK1' })!;
  await sleep(5);
  const vetoed = store.create('ws', { name: '发票', prompt: '否决那份NO1' })!;
  store.setSkillMuted('ws', vetoed.id, true);
  const b2 = store.renderBlock('ws', '开发票');
  assert.ok(b2.includes('OK1'), `否决过的那份更新却不许挤掉正常那份（${normal.id}）`);
  assert.ok(!b2.includes('NO1'));
}));

test('外部通道：一轮里存了两次同名技能 → 技能库只有一份（与网页对话同一个口子）；没写做法的不存', withStore((store) => {
  saveSkillWrites(store, 'ws', [{ name: '日报', prompt: '通道第一版' }, { name: '日报', prompt: '通道第二版' }, { name: '空的' }]);
  const list = store.list('ws').skills;
  assert.equal(list.length, 1);
  assert.equal(list[0].prompt, '通道第二版');
  assert.equal(store.listBackups('ws').backups[0]?.origin, 'chat-update');
  saveSkillWrites(undefined, 'ws', [{ name: 'x', prompt: 'y' }]); // 没接技能库＝什么都不做、不抛
}));

test('真链路：网页对话作业收到引擎的 skill 事件两次（同名）→ 技能库只有一份、旧版进版本记录', withStore((store) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-sk-job-'));
  const prevRoot = process.env.OWLAGENT_APP_DATA;
  process.env.OWLAGENT_APP_DATA = tmp; // 作业持久化目录落临时根（绝不碰真实数据根）
  try {
    const mgr = new ChatJobManager(new MemoryStore(tmp), undefined, undefined, undefined, undefined, undefined, undefined, store);
    const job = { id: 'j1', username: 'u', workspaceKey: 'ws', convId: 'c1', lines: [], done: false } as Partial<ChatJob> as ChatJob;
    mgr['handleLine'](job, JSON.stringify({ type: 'skill', name: '日报', prompt: '第一版' }));
    mgr['handleLine'](job, JSON.stringify({ type: 'skill', name: '日报', prompt: '第二版' }));
    const list = store.list('ws').skills;
    assert.equal(list.length, 1, '同名第二次是更新、不是再存一份');
    assert.equal(list[0].prompt, '第二版');
    assert.equal(store.listBackups('ws').backups[0]?.prompt, '第一版');
  } finally {
    if (prevRoot === undefined) delete process.env.OWLAGENT_APP_DATA;
    else process.env.OWLAGENT_APP_DATA = prevRoot;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}));

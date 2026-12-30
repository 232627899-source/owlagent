/**
 * 工作组 store 离线自验（npx tsx _groupchat_store_test.ts）：
 * 不连后端、不起 HTTP，直接对 GroupChatStore 跑断言——房间 CRUD、AI/人类成员增删、压缩配置、
 * 邀请码唯一、**按用户隔离（alice/bob 互不可见/不可改）**、各类上限。落盘到临时目录，跑完即删。
 */
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { GroupChatStore } from './src/groupchat/store.js';

let pass = 0;
let fail = 0;
function ok(cond: boolean, msg: string): void {
  if (cond) {
    pass++;
  } else {
    fail++;
    console.error(`  ✗ FAIL: ${msg}`);
  }
}
function eq(a: unknown, b: unknown, msg: string): void {
  ok(a === b, `${msg} (期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)})`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'groupchat-test-'));
try {
  const store = new GroupChatStore(tmp);

  // —— 1. 建房 + 默认值 ——
  const r1 = store.create('alice', { name: '科宏测温项目组' });
  ok(!!r1, '建房应成功');
  eq(r1!.name, '科宏测温项目组', '房名应正确');
  eq(r1!.aiMembers.length, 0, '新房 AI 成员为空');
  eq(r1!.humanMembers.length, 0, '新房人类成员为空');
  eq(r1!.compress.enabled, true, '压缩默认开启');
  ok(r1!.compress.triggerTokens > 0, '默认触发阈值 > 0');
  ok(r1!.compress.maxHistoryTokens > 0, '默认最大保留 > 0');
  eq(r1!.inviteCode.length, 6, '邀请码 6 位');
  ok(/^[A-Z0-9]{6}$/.test(r1!.inviteCode), '邀请码仅含大写字母数字');
  ok(!/[01OIL]/.test(r1!.inviteCode), '邀请码不含易混字符 0/1/O/I/L');

  // 空名拒绝。
  ok(store.create('alice', { name: '   ' }) === null, '空房名应被拒绝');
  ok(store.create('', { name: 'x' }) === null, '空用户名应被拒绝');

  // —— 2. list / get ——
  store.create('alice', { name: '销售作战室' });
  eq(store.list('alice').rooms.length, 2, 'alice 应有 2 个房间');
  ok(!!store.get('alice', r1!.id), 'get 已存在房间应命中');
  ok(store.get('alice', 'nope') === undefined, 'get 不存在房间应 undefined');

  // —— 3. 改名 ——
  const renamed = store.update('alice', r1!.id, { name: '测温项目组（改）' });
  eq(renamed!.name, '测温项目组（改）', '改名应生效');
  ok(store.update('alice', 'nope', { name: 'x' }) === null, '改不存在的房应返回 null');

  // —— 4. AI 成员增删 ——
  const a1 = store.addAiMember('alice', r1!.id, { profileId: 'p_sales', name: '销售顾问', description: '负责报价' });
  eq(a1!.aiMembers.length, 1, '加 1 个 AI 成员');
  eq(a1!.aiMembers[0].profileId, 'p_sales', 'AI 成员 profileId 正确');
  eq(a1!.aiMembers[0].name, '销售顾问', 'AI 成员名字正确');
  eq(a1!.aiMembers[0].description, '负责报价', 'AI 成员描述正确');

  // 同一 persona 不可重复进房。
  ok(store.addAiMember('alice', r1!.id, { profileId: 'p_sales', name: '又是他' }) === null, '同一角色不可重复进房');
  // 缺 profileId / name 拒绝。
  ok(store.addAiMember('alice', r1!.id, { name: '没id' }) === null, '缺 profileId 应拒绝');
  ok(store.addAiMember('alice', r1!.id, { profileId: 'p_x' }) === null, '缺 name 应拒绝');

  store.addAiMember('alice', r1!.id, { profileId: 'p_tech', name: '技术专家' });
  eq(store.get('alice', r1!.id)!.aiMembers.length, 2, '现在 2 个 AI 成员');
  const afterRmAi = store.removeAiMember('alice', r1!.id, 'p_sales');
  eq(afterRmAi!.aiMembers.length, 1, '移除后剩 1 个 AI 成员');
  eq(afterRmAi!.aiMembers[0].profileId, 'p_tech', '剩下的是技术专家');
  ok(store.removeAiMember('alice', r1!.id, 'p_sales') === null, '重复移除应返回 null');

  // —— 5. 人类成员增删 ——
  const h1 = store.addHumanMember('alice', r1!.id, { name: '用户' });
  eq(h1!.humanMembers.length, 1, '加 1 个人类成员');
  eq(h1!.humanMembers[0].name, '用户', '人类成员名字正确');
  ok(store.addHumanMember('alice', r1!.id, { name: '用户' }) === null, '同名人类成员不可重复');
  ok(store.addHumanMember('alice', r1!.id, { name: '  ' }) === null, '空名字应拒绝');
  store.addHumanMember('alice', r1!.id, { name: '李工' });
  eq(store.get('alice', r1!.id)!.humanMembers.length, 2, '现在 2 个人类成员');
  const afterRmH = store.removeHumanMember('alice', r1!.id, '用户');
  eq(afterRmH!.humanMembers.length, 1, '移除后剩 1 个人类成员');
  eq(afterRmH!.humanMembers[0].name, '李工', '剩下的是李工');
  ok(store.removeHumanMember('alice', r1!.id, '不存在') === null, '移除不存在的人应返回 null');

  // —— 6. 压缩配置 ——
  const c1 = store.setCompress('alice', r1!.id, { enabled: false, triggerTokens: 12000, maxHistoryTokens: 6000, keepRecent: 10 });
  eq(c1!.compress.enabled, false, '压缩可关闭');
  eq(c1!.compress.triggerTokens, 12000, '触发阈值可改');
  eq(c1!.compress.maxHistoryTokens, 6000, '最大保留可改');
  eq(c1!.compress.keepRecent, 10, '保留条数可改');
  // 越界钳制：超大/超小值被钳到边界，绝不原样落库。
  const c2 = store.setCompress('alice', r1!.id, { triggerTokens: 99_999_999, maxHistoryTokens: 1, keepRecent: 9999 });
  ok(c2!.compress.triggerTokens <= 1_000_000, '触发阈值上限被钳制');
  ok(c2!.compress.maxHistoryTokens >= 200, '最大保留下限被钳制');
  ok(c2!.compress.keepRecent <= 100, '保留条数上限被钳制');
  // 非数字回落默认（不崩、不变 NaN）。
  const c3 = store.setCompress('alice', r1!.id, { triggerTokens: 'abc' as unknown as number });
  ok(Number.isFinite(c3!.compress.triggerTokens), '非数字输入不应产生 NaN');
  // 部分更新：只传 enabled 不动其它。
  const beforeKeep = store.get('alice', r1!.id)!.compress.keepRecent;
  const c4 = store.setCompress('alice', r1!.id, { enabled: true });
  eq(c4!.compress.enabled, true, '部分更新 enabled 生效');
  eq(c4!.compress.keepRecent, beforeKeep, '部分更新不影响其它字段');
  ok(store.setCompress('alice', 'nope', { enabled: true }) === null, '改不存在房的压缩应返回 null');

  // —— 7. 邀请码唯一 + 重新生成 ——
  const codes = new Set<string>();
  for (let i = 0; i < 30; i++) {
    const r = store.create('codeuser', { name: `房${i}` });
    ok(!!r, `批量建房 #${i} 成功`);
    ok(!codes.has(r!.inviteCode), `邀请码 #${i} 唯一（未与既有撞）`);
    codes.add(r!.inviteCode);
  }
  eq(codes.size, 30, '30 个房邀请码全不重复');
  const oldCode = r1!.inviteCode;
  const regen = store.regenInviteCode('alice', r1!.id);
  ok(!!regen, '重新生成邀请码应成功');
  ok(regen!.inviteCode !== oldCode, '新邀请码应与旧码不同');
  eq(regen!.inviteCode.length, 6, '新邀请码仍 6 位');
  ok(store.regenInviteCode('alice', 'nope') === null, '重新生成不存在房的码应返回 null');

  // —— 8. 按用户隔离（alice / bob 互不可见、互不可改）——
  const bobRoom = store.create('bob', { name: 'bob 的房' });
  ok(!!bobRoom, 'bob 建房成功');
  // bob 看不到 alice 的房。
  ok(store.list('bob').rooms.every((r) => r.id !== r1!.id), 'bob 列表里没有 alice 的房');
  ok(store.get('bob', r1!.id) === undefined, 'bob 不能 get alice 的房');
  // bob 改/删/加成员 alice 的房全部失败。
  ok(store.update('bob', r1!.id, { name: '黑客改名' }) === null, 'bob 不能改 alice 的房名');
  ok(store.addAiMember('bob', r1!.id, { profileId: 'evil', name: '坏人' }) === null, 'bob 不能往 alice 房加 AI 成员');
  ok(store.addHumanMember('bob', r1!.id, { name: '坏人' }) === null, 'bob 不能往 alice 房加人类成员');
  ok(store.removeAiMember('bob', r1!.id, 'p_tech') === null, 'bob 不能移除 alice 房的 AI 成员');
  ok(store.setCompress('bob', r1!.id, { enabled: false }) === null, 'bob 不能改 alice 房的压缩配置');
  ok(store.regenInviteCode('bob', r1!.id) === null, 'bob 不能重置 alice 房的邀请码');
  eq(store.remove('bob', r1!.id), false, 'bob 不能删 alice 的房');
  // alice 的房安然无恙。
  ok(!!store.get('alice', r1!.id), '隔离攻击后 alice 的房仍在');
  eq(store.get('alice', r1!.id)!.name, '测温项目组（改）', '隔离攻击后 alice 房名未被篡改');

  // —— 9. 上限 ——
  // AI 成员上限（连加直到被拒）。
  const limitRoom = store.create('limit', { name: '上限测试' })!;
  let aiAdded = 0;
  for (let i = 0; i < 30; i++) {
    if (store.addAiMember('limit', limitRoom.id, { profileId: `p${i}`, name: `角色${i}` })) aiAdded++;
  }
  ok(aiAdded < 30, 'AI 成员数有上限（未能全部加入）');
  ok(store.get('limit', limitRoom.id)!.aiMembers.length === aiAdded, 'AI 成员上限计数一致');
  // 人类成员上限。
  let humanAdded = 0;
  for (let i = 0; i < 60; i++) {
    if (store.addHumanMember('limit', limitRoom.id, { name: `人${i}` })) humanAdded++;
  }
  ok(humanAdded < 60, '人类成员数有上限');
  // 房间数上限。
  let roomAdded = 0;
  for (let i = 0; i < 130; i++) {
    if (store.create('manyrooms', { name: `房${i}` })) roomAdded++;
  }
  ok(roomAdded < 130, '房间数有上限');

  // —— 10. 删除房间 ——
  const delTarget = store.create('alice', { name: '待删房' })!;
  const before = store.list('alice').rooms.length;
  eq(store.remove('alice', delTarget.id), true, '删房应成功');
  eq(store.list('alice').rooms.length, before - 1, '删后房间数 -1');
  eq(store.remove('alice', delTarget.id), false, '重复删除应返回 false');

  // —— 11. 持久化：新实例读同一目录应看到数据 ——
  const store2 = new GroupChatStore(tmp);
  ok(!!store2.get('alice', r1!.id), '新实例从盘上能读回 alice 的房（持久化生效）');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n工作组 store 自验：${pass} 通过，${fail} 失败`);
if (fail > 0) {
  console.error('存在失败断言，请修复。');
  process.exit(1);
} else {
  console.log('ALL PASS ✅');
}

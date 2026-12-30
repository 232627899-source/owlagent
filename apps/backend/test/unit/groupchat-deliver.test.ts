// 群聊真交付产物 + 房间私有工作区 + 外部通道「别整理了」真去停（2026-09-18·用户「你决定」「外部通道也都是用户自己链接的」之后）。钉死：
//   ① 成员回复的文档 / 图片落进房主媒体库变成挂在回复上的附件（空图不交、存不下如实说一句），拉好的本地模型登记进房主工作区；
//   ② 群聊记录只认本服务的媒体地址当附件（外链不进记录），只交了文件没说话的回复照收，清理的引用护栏读得到这些地址；
//   ③ 成员回复把产物交给 deliverProducts、附件与说明落到那条回复上（只交了文件的成员也发言）；
//   ④ 每个账号的每个房间各一份私有工作区（成员回复不再走全机共用的常驻工位）；
//   ⑤ 「别整理了」只停这些账号名下在跑 / 暂停中的整理任务（网页对话与外部通道同一处）；
//   ⑥ 成员卡住被停掉：群里说一句，后面的成员照常回复；写到一半卡住的摘要不当成完整的用。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deliverGroupProducts, attachmentFileName } from '../../src/groupchat/deliver.js';
import { GroupMessagesStore } from '../../src/groupchat/messages-store.js';
import { PersonaStore } from '../../src/personas/store.js';
import { generateGroupReplies } from '../../src/groupchat/run.js';
import type { GroupRoom } from '../../src/groupchat/store.js';
import { groupchatWorkspaceRoot, type TextRunProducts } from '../../src/core/engine-run.js';
import { cancelActiveKbTasks } from '../../src/kbtask/cancel-active.js';

const tmpRoot = (tag: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `owl-gc-deliver-${tag}-`)));
const b64Of = (n: number): string => Buffer.alloc(n, 7).toString('base64');
const products = (p: Partial<TextRunProducts>): TextRunProducts => ({ files: [], images: [], localModels: [], ...p });

/** 记下每次存盘调用的最小媒体库替身（返回同源地址）。 */
function fakeMedia(opts: { failFiles?: boolean } = {}) {
  const calls: Array<{ kind: 'file' | 'image'; profileDir: string; name?: string; ext?: string; mime?: string }> = [];
  let n = 0;
  return {
    calls,
    media: {
      save: (profileDir: string, _b64: string, mime?: string): string => {
        calls.push({ kind: 'image', profileDir, mime });
        return `/api/media/${profileDir}/images/img-${++n}.png`;
      },
      saveFileB64: (profileDir: string, _b64: string, ext: string, mime?: string, name?: string): string => {
        if (opts.failFiles) throw new Error('磁盘满');
        calls.push({ kind: 'file', profileDir, name, ext, mime });
        return `/api/media/${profileDir}/files/doc-${++n}.${ext}`;
      },
    },
  };
}

test('群聊交付①：文档 / 图片落进房主媒体库成附件、空图不交、存不下如实说；拉好的本地模型登记进房主工作区', () => {
  const fm = fakeMedia();
  const registered: Array<[string, string]> = [];
  const models = { ensureLocalOllama: (wk: string, m: string) => { registered.push([wk, m]); return { providerId: 'ollama-local', added: true }; } };
  const out = deliverGroupProducts(products({
    files: [{ name: '讨论纪要', ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', b64: b64Of(4000) }],
    images: [{ b64: b64Of(10), mime: 'image/png' }, { b64: b64Of(5000), mime: 'image/png' }],
    localModels: ['qwen2.5:7b'],
  }), { media: fm.media, profileDir: 'u-wang-1a2b3c4d', models, workspaceKey: 'r:abc' });
  assert.deepEqual(out.attachments.map((a) => [a.kind, a.name]), [['file', '讨论纪要.docx'], ['image', undefined]], '文档一份 + 图一张（空图不交）');
  assert.ok(out.attachments.every((a) => a.url.startsWith('/api/media/u-wang-1a2b3c4d/')), '都落在房主的媒体目录');
  assert.equal(fm.calls.length, 2, '只存了两份（10 字节的空图没进盘）');
  assert.deepEqual(registered, [['r:abc', 'qwen2.5:7b']], '本地模型登记进房主当前工作区');
  assert.equal(out.note, '', '都办妥了不多说一句');

  const broken = deliverGroupProducts(products({ files: [{ name: 'a', ext: 'docx', b64: b64Of(100) }] }), { media: fakeMedia({ failFiles: true }).media, profileDir: 'p', workspaceKey: 'w' });
  assert.equal(broken.attachments.length, 0);
  assert.match(broken.note, /1 份产出没能存下来/, '存不下的如实说一句（绝不让「已生成」那句话独自留着）');
  const noMedia = deliverGroupProducts(products({ files: [{ name: 'a', ext: 'pdf', b64: b64Of(100) }] }), { profileDir: 'p', workspaceKey: 'w' });
  assert.match(noMedia.note, /没能存下来/, '媒体库没接上也如实说');
  const noModels = deliverGroupProducts(products({ localModels: ['llama3.1:8b'] }), { profileDir: 'p', workspaceKey: 'w' });
  assert.match(noModels.note, /llama3\.1:8b[\s\S]*没能自动登记/, '模型库没接上：如实说明怎么手动补');

  assert.equal(attachmentFileName('方案', 'pptx'), '方案.pptx', '没带扩展名就补上');
  assert.equal(attachmentFileName('方案.PPTX', 'pptx'), '方案.PPTX', '已带就不重复');
  assert.equal(attachmentFileName('', 'pdf'), '文件.pdf', '没名字给个默认名');
});

test('群聊交付②：记录只认本服务的媒体地址当附件、只交了文件的回复照收、清理的引用护栏读得到这些地址', () => {
  const root = tmpRoot('store');
  try {
    const store = new GroupMessagesStore(root);
    const many = Array.from({ length: 20 }, (_, i) => ({ kind: 'file' as const, url: `/api/media/p/files/${i}.docx`, name: 'x'.repeat(300) }));
    const m1 = store.append('u', 'r1', {
      id: 'a1', sender: { kind: 'ai', name: '顾问甲', profileId: 'p1' }, text: '', ts: 1,
      attachments: [
        { kind: 'file', url: 'https://evil.example/x.exe', name: '外链' },
        { kind: 'image', url: '/api/media/p/images/1.png', mime: 'image/png' },
        ...many,
      ],
    });
    assert.ok(m1, '只交了文件、没说话的回复照收（附件本身就是内容）');
    assert.equal(m1!.attachments?.[0]?.url, '/api/media/p/images/1.png', '外链不进记录');
    assert.equal(m1!.attachments?.length, 12, '单条最多挂 12 份');
    assert.equal(m1!.attachments?.[1]?.name?.length, 200, '文件名截到 200 字');
    assert.equal(store.append('u', 'r1', { id: 'a2', sender: { kind: 'ai', name: '顾问乙' }, text: '  ', ts: 2 }), null, '既没说话也没产物的不收');
    const plain = store.append('u', 'r1', { id: 'a3', sender: { kind: 'human', name: '我' }, text: '好的', ts: 3 });
    assert.ok(plain && !('attachments' in plain), '没附件的消息不带这个字段（老记录形状不变）');
    const urls = store.allMediaUrls();
    assert.equal(urls.length, 12);
    assert.ok(urls.includes('/api/media/p/images/1.png'), '引用护栏读得到群聊附件地址（清理时默认不删）');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('群聊交付③：成员回复的产物交给 deliverProducts、附件与说明落到那条回复上，只交了文件的成员也发言', async () => {
  const root = tmpRoot('run');
  try {
    const messages = new GroupMessagesStore(root);
    const personas = new PersonaStore(root);
    messages.append('u', 'r1', { id: 'm0', sender: { kind: 'human', name: '我' }, text: '整理成一份纪要', ts: 1 });
    const room: GroupRoom = {
      id: 'r1', name: '讨论组', inviteCode: 'x', humanMembers: [], createdAt: 1, updatedAt: 1,
      aiMembers: [{ profileId: 'p1', name: '顾问甲' }, { profileId: 'p2', name: '顾问乙' }],
      compress: { enabled: false, triggerTokens: 8000, maxHistoryTokens: 4000, keepRecent: 6 },
    };
    const seen: TextRunProducts[] = [];
    let call = 0;
    const replies = await generateGroupReplies({
      username: 'u', room, messages, personas, providers: [], triggerText: '整理成一份纪要',
      engineRun: async () => {
        call += 1;
        return call === 1
          ? { text: '纪要做好了', products: products({ files: [{ name: '纪要', ext: 'docx', b64: b64Of(2000) }] }) }
          : { text: '', products: products({ files: [{ name: '补充', ext: 'pdf', b64: b64Of(2000) }] }) };
      },
      deliverProducts: (pr) => {
        seen.push(pr);
        const f = pr.files[0];
        return { attachments: [{ kind: 'file', url: `/api/media/p/files/${f.name}.${f.ext}`, name: `${f.name}.${f.ext}` }], note: f.name === '补充' ? '（另有一份没存下来）' : '' };
      },
    });
    assert.equal(seen.length, 2, '两位成员的产物都交给了 deliverProducts');
    assert.equal(replies.length, 2, '两位都发言了（第二位只交了文件）');
    assert.equal(replies[0].text, '纪要做好了');
    assert.deepEqual(replies[0].attachments?.map((a) => a.name), ['纪要.docx'], '附件挂到这条回复上');
    assert.equal(replies[1].text, '（另有一份没存下来）', '没说话时如实说明就是这条回复的正文');
    assert.deepEqual(messages.list('u', 'r1').map((m) => m.attachments?.length || 0), [0, 1, 1], '落盘的记录也带着附件');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('群聊交付④：每个账号的每个房间各一份私有工作区（成员回复不再走全机共用的常驻工位）', () => {
  const env = { OWLAGENT_APP_DATA: path.join(os.tmpdir(), 'owl-app') } as NodeJS.ProcessEnv;
  const a1 = groupchatWorkspaceRoot(env, 'wang', 'room-1');
  const a2 = groupchatWorkspaceRoot(env, 'wang', 'room-2');
  const b1 = groupchatWorkspaceRoot(env, 'li', 'room-1');
  assert.ok(a1 && a2 && b1);
  assert.equal(new Set([a1, a2, b1]).size, 3, '换人、换房间都是另一份');
  assert.ok(a1!.startsWith(path.join(path.resolve(env.OWLAGENT_APP_DATA!), 'workspace') + path.sep), '落在数据根的 workspace 下');
  assert.equal(groupchatWorkspaceRoot(env, 'wang', 'room-1'), a1, '同一房间下一轮回到同一份');
  assert.equal(groupchatWorkspaceRoot(env, '', 'room-1'), null, '缺账号不给');
  assert.equal(groupchatWorkspaceRoot(env, 'wang', ''), null, '缺房间不给');
  assert.notEqual(groupchatWorkspaceRoot(env, 'a/b', 'r'), groupchatWorkspaceRoot(env, 'a_b', 'r'), '名字里的特殊字符不会撞到别人的目录');
});

test('群聊交付⑤：「别整理了」只停这些账号名下在跑 / 暂停中的整理任务（已完成 / 已停的不动·别人的不碰）', () => {
  const tasks: Record<string, Array<{ id: string; status: string }>> = {
    wang: [{ id: 't1', status: 'running' }, { id: 't2', status: 'paused' }, { id: 't3', status: 'done' }, { id: 't4', status: 'cancelled' }],
    'r:abc': [{ id: 't5', status: 'running' }],
    li: [{ id: 't6', status: 'running' }],
  };
  const cancelled: string[] = [];
  const kb = {
    list: (u: string) => tasks[u] || [],
    cancel: (u: string, id: string) => {
      const t = (tasks[u] || []).find((x) => x.id === id);
      if (!t) return null;
      t.status = 'cancelled';
      cancelled.push(id);
      return t;
    },
  };
  assert.equal(cancelActiveKbTasks(kb, ['wang', 'r:abc', 'wang', '']), 3, '停了三个（重复的账号只算一次、空的忽略）');
  assert.deepEqual(cancelled.sort(), ['t1', 't2', 't5']);
  assert.equal(tasks.li[0].status, 'running', '别人的任务一个不碰');
  assert.equal(cancelActiveKbTasks(kb, ['wang']), 0, '再说一次：没有在跑的了');
});

test('群聊里有人卡住被停掉：没说话的说明没有回复，说到一半的留着半截并注明；后面的成员照常，记账不算没说话的', async (t) => {
  const root = tmpRoot('stall');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const messages = new GroupMessagesStore(root);
  for (const text of ['第一句', '第二句', '第三句']) messages.append('u', 'r1', { id: text, sender: { kind: 'human', name: '我' }, text, ts: 1 });
  const room: GroupRoom = {
    id: 'r1', name: '讨论组', inviteCode: 'x', humanMembers: [], createdAt: 1, updatedAt: 1,
    aiMembers: ['甲', '乙', '丙'].map((name) => ({ profileId: name, name })),
    compress: { enabled: true, triggerTokens: 1, maxHistoryTokens: 4000, keepRecent: 1 },
  };
  const asked: string[] = [];
  const answers = [{ text: '写到一半的摘要', stalled: true }, { text: '', error: '没有输出', stalled: true }, { text: '先说一半', stalled: true }, { text: '我说完了' }];
  const replies = await generateGroupReplies({
    username: 'u', room, messages, personas: new PersonaStore(root), providers: [],
    engineRun: async (p) => { asked.push(p.messages[0].content); return answers[asked.length - 1]; },
  });
  const said = messages.list('u', 'r1').slice(3).map((m) => [m.sender.name, m.text]);
  assert.deepEqual(said.map(([name]) => name), ['甲', '乙', '丙']);
  assert.match(said[0][1], /这次没有回复.*没有任何动静.*再问一次/);
  assert.match(said[1][1], /^先说一半\n\n（说到一半.*后面的没收到）$/);
  assert.equal(said[2][1], '我说完了');
  assert.deepEqual(replies.map((m) => m.sender.name), ['乙', '丙'], '一个字没说的不记账');
  assert.ok(!asked[1].includes('写到一半的摘要') && asked[1].includes('第一句'), '半截摘要不能用，退回原文');
  assert.ok(!asked[3].includes('这次没有回复') && asked[3].includes('先说一半'), '群里那句说明不是甲说的话，不喂给后面的成员');
});

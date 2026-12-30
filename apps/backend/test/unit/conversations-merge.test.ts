// T115（2026-09-05）·会话库合并口径：作业收尾「权威落库」与前端 PUT 会为同一轮各写一次——
// 两条路必须落在**同一条**助手消息上，且合并时只增不减（绝不丢字、绝不把服务端已落库的正文冲成空、
// 也绝不把用户已删掉的消息复活）。这份门禁把三条边界一次钉死。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConversationStore, type StoredConversation } from '../../src/chat/conversations.js';

function withStore(fn: (store: ConversationStore) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-convmerge-'));
  try {
    fn(new ConversationStore(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const msgsOf = (store: ConversationStore, id: string) => store.getOne('u', id)?.messages || [];

test('appendMessage 同 jobId：就地合并升级（取更长正文 + 产物取并集），绝不产生第二条', () => {
  withStore((store) => {
    store.appendMessage('u', 'c1', { role: 'assistant', content: '甲乙', jobId: 'J1', at: 9 }, { createTitle: '对话' });
    store.appendMessage('u', 'c1', {
      role: 'assistant', content: '甲乙丙丁', images: ['/m/a.png'],
      docs: [{ url: '/m/a.docx', name: '方案' }], jobId: 'J1', at: 9,
    });
    const msgs = msgsOf(store, 'c1');
    assert.equal(msgs.length, 1, '同一轮作业的两次写入必须合成一条（前端 PUT + 权威落库各来一次）');
    assert.equal(msgs[0].content, '甲乙丙丁', '合并取更长的那份正文');
    assert.deepEqual(msgs[0].images, ['/m/a.png'], '产物取并集');
    assert.equal(msgs[0].docs?.[0].url, '/m/a.docx');
  });
});

test('appendMessage 同 jobId：后到的是半截正文也绝不把已存的长正文缩水（绝不丢字）', () => {
  withStore((store) => {
    store.appendMessage('u', 'c1', { role: 'assistant', content: '完整正文一二三四五', jobId: 'J2', at: 7 }, { createTitle: '对话' });
    store.appendMessage('u', 'c1', { role: 'assistant', content: '', jobId: 'J2', at: 7 });
    const msgs = msgsOf(store, 'c1');
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].content, '完整正文一二三四五', '后到的空/半截正文绝不覆盖已落库的完整正文');
  });
});

test('appendMessage 老口径零回归：不带 jobId 时仍按「末条同角色同时刻」去重', () => {
  withStore((store) => {
    store.appendMessage('u', 'c2', { role: 'assistant', content: '产出', at: 5 }, { createTitle: '定时任务' });
    store.appendMessage('u', 'c2', { role: 'assistant', content: '产出', at: 5 });
    assert.equal(msgsOf(store, 'c2').length, 1, '收件箱实时注入与刷新拉权威库两路各写一次，仍只留一条');
    store.appendMessage('u', 'c2', { role: 'assistant', content: '另一轮', at: 6 });
    assert.equal(msgsOf(store, 'c2').length, 2, '不同时刻的照常是新的一条（去重绝不误伤）');
  });
});

test('upsert：前端 PUT 的空正文绝不把服务端已权威落库的那条冲成空（按 jobId 认人）', () => {
  withStore((store) => {
    store.appendMessage('u', 'c3', { role: 'assistant', content: '服务端完整正文', images: ['/m/x.png'], jobId: 'J3', at: 3 }, { createTitle: '对话' });
    const put: StoredConversation = {
      id: 'c3', title: '对话', updatedAt: Date.now(),
      messages: [{ role: 'user', content: '帮我整理', at: 2 }, { role: 'assistant', content: '', jobId: 'J3', at: 3 }],
    };
    store.upsert('u', put);
    const msgs = msgsOf(store, 'c3');
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1].content, '服务端完整正文', '关页前只落了个空壳的那条，必须被服务端正文补齐');
    assert.deepEqual(msgs[1].images, ['/m/x.png'], '产物同样补齐');
  });
});

test('upsert：本地已删掉的助手消息绝不从服务端复活（用户点「重新生成」删掉的就该消失）', () => {
  withStore((store) => {
    store.appendMessage('u', 'c4', { role: 'assistant', content: '失败那条', jobId: 'J4', at: 4 }, { createTitle: '对话' });
    store.upsert('u', {
      id: 'c4', title: '对话', updatedAt: Date.now(),
      messages: [{ role: 'user', content: '再来一次', at: 5 }],
    });
    const msgs = msgsOf(store, 'c4');
    assert.equal(msgs.length, 1, '前端删掉的消息绝不被服务端版本复活（删除权在用户手上）');
    assert.equal(msgs[0].role, 'user');
  });
});

test('upsert 老保护零回归：带空数组＝有意清空；不带 messages 字段＝元数据更新绝不抹消息体', () => {
  withStore((store) => {
    store.appendMessage('u', 'c5', { role: 'assistant', content: '正文', jobId: 'J5', at: 1 }, { createTitle: '对话' });
    store.upsert('u', { id: 'c5', title: '改个名', updatedAt: Date.now() } as unknown as StoredConversation);
    assert.equal(msgsOf(store, 'c5').length, 1, '元数据级更新（改名/置顶）绝不抹掉已存消息体');
    assert.equal(store.getOne('u', 'c5')?.title, '改个名');
    store.upsert('u', { id: 'c5', title: '改个名', updatedAt: Date.now(), messages: [] });
    assert.equal(msgsOf(store, 'c5').length, 0, '带空数组＝有意清空，照旧生效');
  });
});

test('StoredMessage 认得 jobId / steer / docs.savedPath 三个字段（前端一直在发，落库必须原样存住）', () => {
  withStore((store) => {
    store.appendMessage('u', 'c6', { role: 'user', content: '补一句：表头加合计行', at: 1, steer: true }, { createTitle: '对话' });
    store.appendMessage('u', 'c6', {
      role: 'assistant', content: '好', at: 2, jobId: 'J6',
      docs: [{ url: '/m/b.docx', name: '纪要', savedPath: 'C:/Users/x/Desktop/纪要.docx' }],
    });
    const msgs = msgsOf(store, 'c6');
    assert.equal(msgs[0].steer, true, '中途补充标记必须原样持久化（刷新后仍是「补充」气泡）');
    assert.equal(msgs[1].jobId, 'J6');
    assert.equal(msgs[1].docs?.[0].savedPath, 'C:/Users/x/Desktop/纪要.docx', '「已保存到桌面」的路径也要落库');
  });
});

test('浏览器先存占位，再按作业写入真实模型。同一时刻的不同作业不共用答案或来源', () => {
  withStore((store) => {
    const replyModel = { provider: '甲', model: 'same-name', fallback: true };
    store.appendMessage('u', 'a', { role: 'assistant', content: '', at: 3, jobId: 'job1' });
    store.appendMessage('u', 'a', { role: 'assistant', content: '甲的较长结果', at: 3, jobId: 'job1', replyModel });
    assert.deepEqual(msgsOf(store, 'a')[0].replyModel, replyModel);
    store.upsert('u', {
      id: 'a', updatedAt: 5, title: '测试',
      messages: [
        { role: 'assistant', content: '甲', jobId: 'job1', at: 3 },
        { role: 'assistant', content: '乙', jobId: 'job2', at: 3 },
      ],
    });
    const list = msgsOf(store, 'a');
    assert.deepEqual(list[0].replyModel, replyModel);
    assert.equal(list[1].content, '乙');
    assert.equal(list[1].replyModel, undefined);
  });
});

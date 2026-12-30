// 整批同步（PUT /api/chat/conversations）不再整批覆盖（2026-09-18·丢数据同一类毛病的余孽）：
//   此前整批覆盖＝请求里没列进来的对话直接没了、只带标题没带消息体的对话被清空、还绕开单条保存的两道防丢保护。
//   前端 9/17 起已不调用它，但升级前就开着的旧页面 / 旧客户端误调一次就能整批抹掉——现在逐条合并。钉死：
//   ① 没列进来的对话原样保留；② 只带标题（没带消息体）的只改标题、消息一条不少；③ 新对话照加、顺序照请求先后；
//   ④ 服务端已落库的助手正文不被空壳冲掉（与单条保存同一套保护）；⑤ 显式带空列表＝有意清空，与单条保存同口径照旧生效；
//   ⑥ 带内联图的整批同步照样先转存进媒体库（库里只留同源地址，95MB 老病不回潮）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConversationStore, type StoredConversation } from '../../src/chat/conversations.js';
import { MediaStore } from '../../src/media/store.js';

function withStore(fn: (store: ConversationStore) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-conv-bulk-'));
  try {
    fn(new ConversationStore(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const conv = (id: string, title: string, messages?: StoredConversation['messages']): StoredConversation =>
  ({ id, title, createdAt: 1, updatedAt: 2, ...(messages ? { messages } : {}) }) as StoredConversation;

test('整批同步①②③：没列进来的保留、只带标题的只改标题、新对话照加且顺序照请求先后', () => {
  withStore((store) => {
    store.upsert('u', conv('c1', '第一条', [{ role: 'user', content: '你好', at: 1 }, { role: 'assistant', content: '你好呀', at: 2 }]));
    store.upsert('u', conv('c2', '第二条', [{ role: 'user', content: '在吗', at: 3 }, { role: 'assistant', content: '在的', at: 4 }]));

    store.replaceAll('u', [conv('c2', '第二条·改名'), conv('c3', '新的一条', [{ role: 'user', content: '新问题', at: 5 }])]);

    const ids = store.list('u').map((c) => c.id);
    assert.deepEqual(ids.slice(0, 2), ['c2', 'c3'], '请求里的顺序排在最前');
    assert.ok(ids.includes('c1'), '没列进来的对话原样保留（此前整批覆盖会把它直接抹掉）');
    assert.equal(store.getOne('u', 'c1')?.messages?.length, 2, '没列进来的那条消息一条不少');
    assert.equal(store.getOne('u', 'c2')?.title, '第二条·改名', '只带标题的照改标题');
    assert.equal(store.getOne('u', 'c2')?.messages?.length, 2, '只带标题没带消息体＝只改元数据，消息一条不少（此前整批覆盖会清空）');
    assert.equal(store.getOne('u', 'c3')?.messages?.[0]?.content, '新问题', '新对话照加');
  });
});

test('整批同步④⑤：已落库的助手正文不被空壳冲掉；显式带空列表＝有意清空（与单条保存同口径）', () => {
  withStore((store) => {
    store.upsert('u', conv('c1', '对话', [{ role: 'user', content: '写个方案', at: 1 }]));
    store.appendMessage('u', 'c1', { role: 'assistant', content: '完整的方案正文一二三', jobId: 'J1', at: 2 });

    store.replaceAll('u', [conv('c1', '对话', [{ role: 'user', content: '写个方案', at: 1 }, { role: 'assistant', content: '', jobId: 'J1', at: 2 }])]);
    const msgs = store.getOne('u', 'c1')?.messages || [];
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1].content, '完整的方案正文一二三', '服务端已落库的助手正文不被整批同步里的空壳冲成空');

    store.replaceAll('u', [conv('c1', '对话', [])]);
    assert.equal(store.getOne('u', 'c1')?.messages?.length, 0, '显式带空列表＝有意清空，照旧生效');
    assert.ok(store.getOne('u', 'c1'), '清空的是内容，对话本身还在');
  });
});

test('整批同步⑥：带内联图的对话照样先转存进媒体库——盘上不留内联串，图换成同源地址', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-conv-bulk-img-'));
  try {
    const store = new ConversationStore(dir, new MediaStore(dir));
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    store.replaceAll('u', [conv('c1', '有图的对话', [{ role: 'assistant', content: '图来了', images: ['data:image/png;base64,' + PNG], at: 1 }])]);
    store.flushNow();
    const img = store.getOne('u', 'c1')?.messages?.[0]?.images?.[0] || '';
    assert.ok(img.startsWith('/api/media/u/'), `内联图换成同源地址（实际：${img.slice(0, 40)}）`);
    const onDisk: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(d, e.name));
        else if (e.name.endsWith('.json')) onDisk.push(fs.readFileSync(path.join(d, e.name), 'utf8'));
      }
    };
    walk(path.join(dir, 'conversations'));
    assert.ok(onDisk.length > 0, '对话真落了盘');
    assert.ok(onDisk.every((s) => !s.includes('data:image/png;base64')), '盘上的对话库里不留内联图串');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

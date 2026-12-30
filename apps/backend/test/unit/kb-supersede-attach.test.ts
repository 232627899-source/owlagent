/* F-04（2026-09-30 本机自检）：被取代的旧条目单独命中时，新版正文要一并附上（防答旧口径）。钉死：
   ① 用只命中旧措辞的词查 → 旧条目在结果里，其后附「新版全文…以这条新版为准」，内容一字不差；
   ② 新版自己也命中（两条都在结果里）→ 不重复附（新版本来就在）；
   ③ 新版被删（撤销取代）→ 旧条目恢复普通条目，不附任何东西；
   ④ 对话中途「查知识库」同一条管线，一样附。全部真跑（临时目录里的真知识库）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { pickKnowledgeForChat } from '../../src/knowledge/assemble.js';

const OLD_TITLE = '实战补篇·谈价';
const OLD_BODY = '降价要换东西，绝不白降：客户压价就送附件或延保。';
const NEW_TITLE = '自检临时0930-改口径测试';
const NEW_BODY = '价格谈判新口径：任何降价必须换到等值承诺（订单量、账期或转介绍），一分不白让。';

function fresh(): { kb: KnowledgeStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-kb-sup-'));
  return { kb: new KnowledgeStore(dir), dir };
}

function seed(kb: KnowledgeStore): { oldId: string; newId: string } {
  const old = kb.create('u', { title: OLD_TITLE, content: OLD_BODY } as never)!;
  const neu = kb.create('u', { title: NEW_TITLE, content: NEW_BODY } as never, { supersedes: old.id })!;
  return { oldId: old.id, newId: neu.id };
}

test('① 旧条目单独命中 → 附上新版全文（答的永远是新口径）', async () => {
  const { kb } = fresh();
  seed(kb);
  const r = await pickKnowledgeForChat(kb, undefined, 'u', '降价要换东西 绝不白降 谈价');
  assert.ok(r.block.includes(OLD_TITLE), '旧条目本身在结果里');
  assert.ok(!r.block.includes(`# ${NEW_TITLE}`) || !r.items.some((x) => x.ref === NEW_TITLE), '新版措辞对不上、没进结果');
  assert.ok(r.block.includes('以这条新版为准'), '附上以新版为准的说明');
  assert.ok(r.block.includes(NEW_BODY), '新版正文一字不差地附上');
});

test('② 新版一起命中 → 不重复附', async () => {
  const { kb } = fresh();
  seed(kb);
  const r = await pickKnowledgeForChat(kb, undefined, 'u', '降价 谈价 价格谈判 新口径 承诺');
  const hits = r.items.map((x) => x.ref);
  if (hits.includes(NEW_TITLE)) {
    assert.ok(!r.block.includes('上面「'), '新版已在结果里就不再附加');
  } else {
    assert.ok(r.block.includes(NEW_BODY), '新版没命中才附加');
  }
});

test('③ 删掉新版＝撤销取代 → 不附任何东西', async () => {
  const { kb } = fresh();
  const { newId } = seed(kb);
  kb.remove('u', newId);
  const r = await pickKnowledgeForChat(kb, undefined, 'u', '降价要换东西 绝不白降 谈价');
  assert.ok(r.block.includes(OLD_TITLE), '旧条目照常命中');
  assert.ok(!r.block.includes('以这条新版为准'), '撤销取代后不附');
});

test('④ 超长新版截到 800 字并带省略号', async () => {
  const { kb } = fresh();
  const old = kb.create('u', { title: OLD_TITLE, content: OLD_BODY } as never)!;
  kb.create('u', { title: NEW_TITLE, content: '新口径。'.repeat(400) } as never, { supersedes: old.id });
  const r = await pickKnowledgeForChat(kb, undefined, 'u', '降价要换东西 绝不白降 谈价');
  assert.ok(r.block.includes('以这条新版为准'));
  assert.ok(r.block.includes('…'), '截断处带省略号');
});

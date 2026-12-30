// 「整理成知识库 Word」和「微信资料整理」：成果存不下、资料没拷全时要如实说。引擎是假的，磁盘写满也是假的。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { KbCompileTaskManager } from '../../src/kbcompile/executor.js';
import { KbCompileTaskStore, type KbCompileTask } from '../../src/kbcompile/store.js';
import { MaterialsTaskManager } from '../../src/materials/executor.js';
import { MaterialsTaskStore, type MaterialsTask } from '../../src/materials/store.js';
import { MediaStore } from '../../src/media/store.js';
import { fakeKbEngines, waitFor } from './fixtures/fake-kb-engine.js';
import { fillDisk } from './fixtures/full-disk.js';

const WORD = { type: 'file', name: '销售知识库', ext: 'docx', b64: Buffer.from('假的 Word').toString('base64'), text: '正文' };

function compiling(t: TestContext) {
  const { root, engines, models } = fakeKbEngines(t);
  const mgr = new KbCompileTaskManager(new KbCompileTaskStore(root), new MediaStore(root), models, undefined as never, undefined as never, root);
  const { id } = mgr.start('u', 'u', 'u', { dir: path.join(root, '资料') })!;
  /** 引擎说完这几句，等任务收尾。 */
  const ends = async (...events: Array<Record<string, unknown>>): Promise<KbCompileTask> => {
    for (const ev of events) engines.at(-1)!.say(ev);
    await waitFor('收尾', () => mgr.runningCount() === 0);
    return mgr.get('u', id)!;
  };
  return { mgr, id, ends };
}

test('汇编好了、存 Word 时磁盘写满 → 说清楚是空间不够；腾出空间后点「继续整理」能拿到成品', async (t) => {
  const { mgr, id, ends } = compiling(t);
  const freeUp = fillDisk(t, /[\\/]files[\\/]/);
  const failed = await ends(WORD, { type: 'done' });
  assert.equal(failed.status, 'error');
  assert.match(String(failed.error), /^成品 Word 没能存下，处理好后点「继续整理」：附件存储空间不足/);
  freeUp();
  mgr.resume('u', id, true);
  const done = await ends(WORD, { type: 'done' });
  assert.deepEqual([done.status, done.files.length], ['done', 1]);
});

test('引擎自己报磁盘满：换成看得懂的话，不把英文原话和路径甩给用户', async (t) => {
  const { ends } = compiling(t);
  const failed = await ends({ type: 'error', error: "汇编知识库出错：[Errno 28] No space left on device: '/data/kbcompile-out/x/manifest.json'" });
  assert.equal(failed.error, '磁盘满了，没能汇编完。腾出空间后点「继续整理」');
});

test('资料没拷全也能成书：完成那句话要说少了几份；归集和识图分两条报，后一条不盖掉前一条；重来一次拷全了就不再提', async (t) => {
  const { mgr, id, ends } = compiling(t);
  const done = await ends(
    { type: 'materials_stats', copy_failed: 700, dat_recovered: 3, dat_undecodable: 0 },
    { type: 'materials_stats', img_described: 2, scanpdf_recognized: 0 },
    WORD, { type: 'done' },
  );
  assert.equal(done.status, 'done');
  assert.match(String(done.message), /还原了 3 张图片.*2 张图片也已识图.*另有 700 份资料没拷过来.*磁盘满了/);
  mgr.resume('u', id, true);
  assert.doesNotMatch(String((await ends(WORD, { type: 'done' })).message), /没拷过来/);
});

test('资料整理：没拷成的份数写进完成那句话；一份都没拷成就算出错，不说「整理完成」', async (t) => {
  const { root, engines } = fakeKbEngines(t);
  const mgr = new MaterialsTaskManager(new MaterialsTaskStore(root));
  const run = async (...events: Array<Record<string, unknown>>): Promise<MaterialsTask> => {
    const { id } = mgr.start('u', 'u', { dest: path.join(root, '资料') })!;
    for (const ev of events) engines.at(-1)!.say(ev);
    await waitFor('收尾', () => mgr.runningCount() === 0);
    return mgr.get('u', id)!;
  };
  const some = await run({ type: 'materials_stats', collected: 300, copy_failed: 700 }, { type: 'done' });
  assert.equal(some.status, 'done');
  assert.match(String(some.message), /归集 300 份.*另有 700 份没拷成，多半是磁盘满了/);
  const none = await run({ type: 'materials_stats', collected: 0, copy_failed: 1000 }, { type: 'done' });
  assert.equal(none.status, 'error');
  assert.match(String(none.error), /^1000 份资料一份都没拷成，多半是磁盘满了/);
  const again = await run({ type: 'progress', phase: 'harvest', collected: 300 }, { type: 'materials_stats', collected: 300 }, { type: 'done' });
  assert.doesNotMatch(String(again.message), /没拷成/);
});

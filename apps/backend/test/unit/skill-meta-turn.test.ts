// 检查 / 测试系统本身的一轮（2026-09-27 第三份本机自检 F-04：一整份自检清单里顺嘴提到「用户 / 复盘 / 画面」，三个业务技能的全文
//   各几千字被塞了进来）。钉死：
//   ① 判句与引擎同一把尺：同一份语料（engine/tests/fixtures/meta_turn_corpus.json）两边结论一致；
//   ② 这一轮置顶的照给全文，其余一律只列名字（全文随返回值带走，AI 要用时 load_rules 取得到、一个字不少）；
//   ③ 平常的一句话一个字不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SkillsStore } from '../../src/skills/store.js';
import { SYSTEM_CHECK_RE, splitOnDemand, withOnDemand } from '../../src/skills/match-core.js';
import { readJsonSafe } from '../../src/core/safe-store.js';

const CORPUS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../engine/tests/fixtures/meta_turn_corpus.json');

test('判句与引擎同一把尺：同一份语料，是的都认、不是的都不认', () => {
  const c = readJsonSafe<{ yes: string[]; no: string[] }>(CORPUS, { yes: [], no: [] });
  assert.ok(c.yes.length >= 5 && c.no.length >= 5, '语料在（两边共用这一份）');
  for (const s of c.yes) assert.ok(SYSTEM_CHECK_RE.test(s), `该认：${s}`);
  for (const s of c.no) assert.ok(!SYSTEM_CHECK_RE.test(s), `不该认：${s}`);
});

function withDir(body: (store: SkillsStore) => void): () => void {
  return () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-skill-meta-'));
    try {
      body(new SkillsStore(dir));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('检查系统本身的一轮：置顶照给全文，其余只列名字；全文随返回值带走', withDir((store) => {
  const sk = (name: string, pinned = false) => {
    const s = store.create('ws', { name, description: name, prompt: name + '的全文' })!;
    return pinned ? store.setPinned('ws', s.id, true)! : s;
  };
  const ranked = [
    { s: sk('置顶的'), score: 0, reason: '置顶' },
    { s: sk('求助王升鑫'), score: 12, reason: '对话模型判定相关（高）' },
    { s: sk('运营复盘'), score: 11, reason: '对话模型判定相关（高）' },
  ];
  ranked[0].s = store.setPinned('ws', ranked[0].s.id, true)!;
  const split = splitOnDemand(ranked, 3, true);
  assert.deepEqual(split.full.map((e) => e.s.name), ['置顶的']);
  assert.deepEqual(split.onDemand.map((e) => e.s.name), ['求助王升鑫', '运营复盘']);
  const applied = ranked.map((e) => ({ name: e.s.name, reason: e.reason }));
  const pack = (ss: Array<{ name: string }>) => ({ lines: ss.map((x) => `【${x.name}】全文`), note: '' });
  const render = (s: { name: string }) => ({ lines: [`${s.name}的全文`] });
  const r = withOnDemand(ranked, 3, '原块', applied, pack as never, render as never, '你是跑在 OwlAgent 里的大模型，请自检并写优化方案');
  assert.ok(r.block.includes('【置顶的】全文'));
  assert.ok(!r.block.includes('【求助王升鑫】全文'), '业务技能不带全文');
  assert.match(r.block, /技能「求助王升鑫」.*本轮只列了名字/);
  assert.deepEqual(r.onDemand?.map((x) => x.name), ['求助王升鑫', '运营复盘'], '全文随返回值带走（load_rules 取得到）');
  assert.ok(r.applied.find((a) => a.name === '运营复盘')?.nameOnly);
  const plain = withOnDemand(ranked, 3, '原块', applied, pack as never, render as never, '帮我做一份运营复盘');
  assert.equal(plain.block, '原块', '平常的一句话：一个字不变（都是高分命中、照旧全量）');
}));

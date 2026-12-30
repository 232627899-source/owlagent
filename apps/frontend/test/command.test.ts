/* 离线回归测试：command.ts 命令面板「最近使用」纯逻辑（02 篇范式二）——
   锁定 recentCommands(仍存在、按 recentKeys 序、去重) + orderByRecent(最近在前、其余原序、每条只一次，供键盘导航扁平序)
   + loadRecentKeys/pushRecentKey(置前去重、封顶 6、坏数据回空)。
   RWR-B00 迁入 test/：由 scripts/run-frontend-tests.mjs 统一接线运行（保留原断言） */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { recentCommands, orderByRecent, loadRecentKeys, pushRecentKey, rankCommands, commandScore, searchCommands, type Command } from '../src/components/command';

let ok = true;
function check(name: string, cond: boolean): void {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
  assert.ok(cond, name);
}

test('command.ts 最近使用、读写容错与排序真实执行', () => {
  const cmd = (key: string): Command => ({ key, label: key, group: 'g' });
  const cmds: Command[] = [cmd('a'), cmd('b'), cmd('c'), cmd('d')];

  const rc = recentCommands(cmds, ['c', 'a', 'zzz', 'c']);
  check('recentCommands 按序取存在项 c,a', rc.map((x) => x.key).join(',') === 'c,a');
  check('recentCommands 跳过不存在的 key', !rc.some((x) => x.key === 'zzz'));
  check('recentCommands 去重(c 只一次)', rc.filter((x) => x.key === 'c').length === 1);
  check('recentCommands 空 keys → 空', recentCommands(cmds, []).length === 0);

  const ob = orderByRecent(cmds, ['c', 'a']);
  check('orderByRecent 最近在前其余原序 c,a,b,d', ob.map((x) => x.key).join(',') === 'c,a,b,d');
  check('orderByRecent 每条只一次(长度=原集)', ob.length === cmds.length);
  check('orderByRecent 无最近 → 原序', orderByRecent(cmds, []).map((x) => x.key).join(',') === 'a,b,c,d');
  check('orderByRecent 忽略不存在的最近 key', orderByRecent(cmds, ['zzz']).map((x) => x.key).join(',') === 'a,b,c,d');

  const mem: Record<string, string> = {};
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => (k in mem ? mem[k] : null),
    setItem: (k: string, v: string) => {
      mem[k] = v;
    },
    removeItem: (k: string) => {
      delete mem[k];
    },
    clear: () => {
      for (const k of Object.keys(mem)) delete mem[k];
    },
    key: () => null,
    length: 0,
  };
  check('loadRecentKeys 初始空', loadRecentKeys().length === 0);
  pushRecentKey('jobs', 'alice');
  pushRecentKey('files', 'bob');
  check('最近使用按账号隔离', loadRecentKeys('alice').join() === 'jobs' && loadRecentKeys('bob').join() === 'files');
  check('跨组的精确匹配优先', searchCommands('对话', [
    { key: 'new', label: '新建对话', group: '快捷' }, { key: 'conversation', label: '对话', group: '对话与创作' },
  ])[0]?.key === 'conversation');
  check('拼音缩写与空格', searchCommands('M X', [{ key: 'models', label: '模型配置', keywords: 'moxing', group: '一级菜单' }]).length === 1);
  pushRecentKey('x');
  pushRecentKey('y');
  const after = pushRecentKey('x');
  check('pushRecentKey 置前去重 + 顺序 x,y', after.join(',') === 'x,y' && after.filter((k) => k === 'x').length === 1);
  for (let i = 0; i < 10; i++) pushRecentKey('k' + i);
  check('pushRecentKey 封顶 6', loadRecentKeys().length === 6);
  mem['owlagent.cmd.recent'] = '{bad json';
  check('loadRecentKeys 坏数据回空', loadRecentKeys().length === 0);

  const guide: Command = { key: 'setup', label: '新手引导', hint: '五步向导：模型 → 通道 → 记忆 → 知识库 → 技能', keywords: 'setup 引导 onboarding', group: 'g' };
  const kb: Command = { key: 'knowledge', label: '知识库', hint: '存资料供 AI 检索', keywords: 'knowledge 资料 ziliao', group: 'g' };
  const memoryCmd: Command = { key: 'memory', label: '我的记忆', hint: '查看 / 编辑 AI 记住的关于你的信息', keywords: 'memory 记忆', group: 'g' };
  const models: Command = { key: 'models', label: '模型配置', hint: '配置 / 切换大模型', keywords: 'model 模型 moxing', group: 'g' };
  const cmds2: Command[] = [guide, kb, memoryCmd, models];
  check('输「知识库」→ 知识库排第一', rankCommands('知识库', cmds2)[0].key === 'knowledge');
  check('输「记忆」→ 我的记忆排第一', rankCommands('记忆', cmds2)[0].key === 'memory');
  check('输「模型」→ 模型配置排第一', rankCommands('模型', cmds2)[0].key === 'models');
  check('输「新手」→ 新手引导排第一', rankCommands('新手', cmds2)[0].key === 'setup');
  check('标题完全一致 > 标题开头', commandScore('知识库', kb) > commandScore('知识库配置', kb));
  check('标题命中 > 关键词命中 > 说明命中', commandScore('知识库', kb) > commandScore('knowledge', kb) && commandScore('knowledge', kb) > commandScore('知识库', guide));
  check('排序稳定：同分保持原序', rankCommands('无关词', cmds2).map((c) => c.key).join(',') === 'setup,knowledge,memory,models');
  check('空查询原样返回（最近使用另算）', rankCommands('', cmds2).map((c) => c.key).join(',') === 'setup,knowledge,memory,models');
  check('子序列仍能命中：mx → 模型配置', rankCommands('mx', cmds2).filter((c) => commandScore('mx', c) > 50)[0]?.key === 'models');

  console.log('ALL', ok ? 'PASS' : 'FAIL');
  assert.equal(ok, true);
});

test('P1-24 临时副本的真实断言失败必须让统一运行器非零，原文件不变', () => {
  const current = fileURLToPath(import.meta.url);
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const runner = path.join(root, 'scripts', 'run-frontend-tests.mjs');
  const tmp = fs.mkdtempSync(path.join(path.dirname(current), '.command-mutation-'));
  try {
    const original = fs.readFileSync(current, 'utf8');
    const mutant = path.join(tmp, 'command-mutant.test.ts');
    const marker = "console.log('ALL', ok ? 'PASS' : 'FAIL');";
    const commandModule = pathToFileURL(path.join(root, 'apps', 'frontend', 'src', 'components', 'command.ts')).href;
    const fixture = original.replace(/\ntest\('P1-24 [\s\S]*$/, '').replace("from '../src/components/command'", `from ${JSON.stringify(commandModule)}`);
    assert.notEqual(fixture, original);
    const mutantSource = fixture.replace(marker, "check('P1-24 故意失败的真实断言', false);\n  " + marker);
    assert.notEqual(mutantSource, fixture);
    fs.writeFileSync(mutant, mutantSource, 'utf8');
    const result = spawnSync(process.execPath, [runner, mutant], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, OWL_COUNTS_OUT: path.join(tmp, 'counts.json') },
    });
    assert.ifError(result.error);
    assert.notEqual(result.status, 0, (result.stdout || '') + (result.stderr || ''));
    assert.match(result.stdout || '', /FAIL P1-24 故意失败的真实断言/);
    assert.equal(fs.readFileSync(current, 'utf8'), original);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

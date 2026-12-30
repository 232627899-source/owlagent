/** 能力目录里写到的快捷键：同一份文字 Windows、Linux 和苹果电脑上都会看到，只写 Ctrl 的话，苹果电脑上照着按没有反应。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSystemModules } from '../../src/plugins/capability-catalog.js';

test('能力目录：写了 Ctrl 组合键的地方，同时写明苹果电脑怎么按', () => {
  const texts = buildSystemModules({}).flatMap((c) => [c.desc, ...c.modules.flatMap((m) => [m.desc, m.replace])]);
  const keyed = texts.filter((s) => /Ctrl|⌘/.test(s));
  assert.ok(keyed.some((s) => s.includes('Ctrl+K')), '前提：控制面板的快捷键还写在目录里');
  for (const s of keyed) for (const [, key] of s.matchAll(/Ctrl[ +](\w)/g)) assert.ok(s.includes(`⌘${key}`), s);
});

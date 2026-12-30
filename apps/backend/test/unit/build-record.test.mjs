// 安装包旁边的构建记录（scripts/build-record.mjs）：程序里的「检查更新」靠它判断有没有新版。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../../../scripts/build-record.mjs', import.meta.url));

test('构建记录写在安装包旁边：提交号和构建时间取包里那份，摘要就是安装包的', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-record-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pack = path.join(dir, 'OwlAgent 升级包.zip');
  const info = path.join(dir, 'build-info.json');
  fs.writeFileSync(pack, '安装包内容');
  fs.writeFileSync(info, JSON.stringify({ commit: 'abc1234', builtAt: '2026-12-23T01:02:03.000Z', notes: [] }));
  const ok = spawnSync(process.execPath, [SCRIPT, pack, info], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const read = JSON.parse(fs.readFileSync(`${pack}.build.json`, 'utf8'));
  assert.deepEqual(read, { commit: 'abc1234', builtAt: '2026-12-23T01:02:03.000Z', sha256: crypto.createHash('sha256').update('安装包内容').digest('hex') });

  fs.rmSync(`${pack}.build.json`);
  fs.writeFileSync(info, JSON.stringify({ commit: 'abc1234' }));
  const bad = spawnSync(process.execPath, [SCRIPT, pack, info], { encoding: 'utf8' });
  assert.equal(bad.status, 1, '没有构建时间的记录会让程序判断出错，宁可停下来');
  assert.equal(fs.existsSync(`${pack}.build.json`), false);
});

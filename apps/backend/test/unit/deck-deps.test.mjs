// 打包前核对课件生成程序的依赖版本（scripts/check-deck-deps.mjs）：锁升了、打包机没重装，必须停下来。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { staleDeps } = await import(new URL('../../../../scripts/check-deck-deps.mjs', import.meta.url).href);

test('直接依赖逐个比：版本不对、没装、锁里没有都算不一致；间接依赖不管', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-deck-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (rel, value) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), JSON.stringify(value)); };
  assert.equal(staleDeps(dir).length, 1, '目录不对不能当成一致');
  put('package.json', { dependencies: { react: '19.3.1', '@napi/x': '1.0.0' } });
  put('package-lock.json', { packages: { '': {}, 'node_modules/react': { version: '19.3.1' }, 'node_modules/@napi/x': { version: '1.0.0' }, 'node_modules/scheduler': { version: '9.9.9' } } });
  put('node_modules/react/package.json', { version: '19.3.1' });
  put('node_modules/@napi/x/package.json', { version: '1.0.0' });
  assert.deepEqual(staleDeps(dir), []);
  put('node_modules/react/package.json', { version: '19.2.0' });
  assert.deepEqual(staleDeps(dir), ['react：锁里是 19.3.1，装着的是 19.2.0']);
  put('package.json', { dependencies: { react: '19.3.1', pptxgenjs: '4.0.1' } });
  put('node_modules/react/package.json', { version: '19.3.1' });
  assert.deepEqual(staleDeps(dir), ['pptxgenjs：锁里是 （没有），装着的是 （没装）']);
});

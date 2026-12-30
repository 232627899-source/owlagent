/**
 * 2026-09-27 引擎自己不读「用户目录」里给同版本 Python 装的第三方库：随包精简版 Python 默认会先读 %APPDATA%\Python\Python3XX 里的库、
 * 还执行那里的启动代码——同事电脑上另装过同版本 Python 并往用户目录装过库，就可能把引擎自己的库顶掉。
 * 后端统一拉起配置（engineSpawnConfig·各路拉起引擎都走它）加开关 + 标记；引擎把环境交给命令 / 第三方插件时认标记摘掉（见引擎 procutil.public_env），
 * 它们照旧读得到用户自己装的库。用户自己设过这个开关的：原样、不加标记（命令里也照原样保留）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { PROGRAM_ROOT } from '../../src/config/paths.js';
import { engineDirectory, engineSpawnConfig } from '../../src/core/engine-run.js';

test('健康探测与实际启动共用程序根下的引擎目录，查目录时不解析 Python、不复制子进程环境', () => {
  const home = path.resolve('临时安装 (测试)', 'OwlAgent.app', 'Contents', 'Resources', 'app');
  const saved = process.env;
  try {
    process.env = new Proxy(saved, {
      get(target, key) {
        if (key === 'OWLAGENT_PYTHON' || key === 'HTTPS_PROXY') assert.fail('只查引擎目录时不应探测解释器或代理');
        return Reflect.get(target, key);
      },
      ownKeys() { return assert.fail('只查引擎目录时不应复制环境'); },
    });
    assert.equal(engineDirectory(), path.join(PROGRAM_ROOT, 'engine'));
    assert.equal(engineDirectory(home), path.join(home, 'engine'));
  } finally {
    process.env = saved;
  }
  assert.equal(engineSpawnConfig().engineDir, engineDirectory());
});

test('拉起引擎的环境带上「不读用户目录里的库」与标记；用户自己设过的不动', () => {
  const keep = { a: process.env.PYTHONNOUSERSITE, b: process.env.OWLAGENT_ENGINE_NOUSERSITE };
  try {
    delete process.env.PYTHONNOUSERSITE;
    delete process.env.OWLAGENT_ENGINE_NOUSERSITE;
    const env = engineSpawnConfig().childEnv;
    assert.equal(env.PYTHONNOUSERSITE, '1');
    assert.equal(env.OWLAGENT_ENGINE_NOUSERSITE, '1', '带标记：引擎交给命令 / 插件时据此摘掉');
    process.env.PYTHONNOUSERSITE = '1';
    const own = engineSpawnConfig().childEnv;
    assert.equal(own.PYTHONNOUSERSITE, '1');
    assert.equal(own.OWLAGENT_ENGINE_NOUSERSITE, undefined, '用户自己设的：不加标记，命令里照原样保留');
  } finally {
    if (keep.a === undefined) delete process.env.PYTHONNOUSERSITE;
    else process.env.PYTHONNOUSERSITE = keep.a;
    if (keep.b === undefined) delete process.env.OWLAGENT_ENGINE_NOUSERSITE;
    else process.env.OWLAGENT_ENGINE_NOUSERSITE = keep.b;
  }
});

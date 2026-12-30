/**
 * 开机时后端比代理软件先起来（2026-09-27 第三份本机自检 F-13）：第一下直连海外被拒（HTTP 403），
 * 系统代理后来才出现时又没有任何东西补做——要干等到下一个 6 小时周期。钉死：
 *  ① 系统代理「查过、原先没有，现在有了」→ 代理变更钩子当场触发一次（带着新代理）；原样再读不再触发；
 *  ② waitForSystemProxy：代理出现就返回；一直没有就等到上限照常往下走；云端（不认系统代理）立刻返回。
 * 读系统代理的那一步用环境变量代（真机读注册表；测试绝不碰本机真实代理设置），数据根指到临时目录。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ENV_KEYS = ['OWLAGENT_APP_DATA', 'OWLAGENT_PUBLIC_MODE', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'] as const;

async function fresh() {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-proxyfound-'));
  process.env.OWLAGENT_APP_DATA = dataRoot;
  for (const k of ENV_KEYS.slice(2)) delete process.env[k];
  const mod = await import(`../../src/core/proxy.js?found=${Math.random()}`);
  return {
    mod,
    cleanup: () => {
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
      }
      fs.rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}

test('系统代理「原先没有、现在有了」→ 钩子当场触发一次；原样再读不再触发', async () => {
  const { mod, cleanup } = await fresh();
  try {
    process.env.OWLAGENT_PUBLIC_MODE = '1'; // 让「没设环境变量」时读出来确定是「没有」（云端不读注册表）
    const calls: Array<string | null> = [];
    mod.setProxyChangedHook((p: string | null) => { calls.push(p); });
    assert.equal(mod.rereadSystemProxy(), null, '前提：先查过一次、没有代理');
    process.env.HTTPS_PROXY = 'http://127.0.0.1:17897';
    assert.equal(mod.rereadSystemProxy(), 'http://127.0.0.1:17897');
    assert.deepEqual(calls, ['http://127.0.0.1:17897'], '代理后来才出现：当场触发一次（把该补做的补上）');
    mod.rereadSystemProxy();
    assert.equal(calls.length, 1, '没变就不再触发');
  } finally {
    cleanup();
  }
});

test('开机等代理：出现就返回；一直没有就等到上限照常往下走；云端立刻返回', async () => {
  const { mod, cleanup } = await fresh();
  try {
    {
      const seq: Array<string | null> = [null, null, 'http://127.0.0.1:17897'];
      let n = 0;
      const t0 = Date.now();
      const got = await mod.waitForSystemProxy(5000, 30, () => seq[Math.min(n++, seq.length - 1)]);
      assert.equal(got, 'http://127.0.0.1:17897', '代理一出现就返回');
      assert.equal(n, 3);
      assert.ok(Date.now() - t0 < 2000, '出现就走，不等满上限');
      const t1 = Date.now();
      assert.equal(await mod.waitForSystemProxy(200, 30, () => null), null, '一直没有：等到上限照常往下走');
      assert.ok(Date.now() - t1 >= 190, '确实等过');
    }
    process.env.OWLAGENT_PUBLIC_MODE = '1';
    let reads = 0;
    const t2 = Date.now();
    assert.equal(await mod.waitForSystemProxy(5000, 30, () => { reads += 1; return null; }), null);
    assert.equal(reads, 1, '云端不认系统代理：读一次就走');
    assert.ok(Date.now() - t2 < 500);
  } finally {
    cleanup();
  }
});

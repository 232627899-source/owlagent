// 假装磁盘写满、文件被别的程序占着：不真的占空间、不真的锁文件，只让产品代码收到和真的一样的错误。
import type { TestContext } from 'node:test';
import fs from 'node:fs';

/** 从第一次写到名字匹配 from 的文件起，后面什么都写不进；不给 from 就是现在就满。返回的函数用来腾出空间。 */
export function fillDisk(t: TestContext, from = /./): () => void {
  const real = fs.openSync;
  let full = false;
  const spy = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    const writing = /[wa]/.test(String(args[1]));
    if (writing && from.test(String(args[0]))) full = true;
    if (writing && full) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    return real(...args);
  });
  return () => spy.mock.restore();
}

/** 名字匹配 file 的文件被占着：能读，换不掉（Windows 上杀毒、同步盘、备份软件常这样）。返回的函数用来放开。 */
export function holdFile(t: TestContext, file: RegExp): () => void {
  const spies = (['renameSync', 'copyFileSync'] as const).map((name) => {
    const real = fs[name];
    return t.mock.method(fs, name, (from: fs.PathLike, to: fs.PathLike) => {
      if (file.test(String(to))) throw Object.assign(new Error(`EBUSY: resource busy or locked, '${String(from)}' -> '${String(to)}'`), { code: 'EBUSY' });
      return real(from, to);
    });
  });
  return () => { for (const spy of spies) spy.mock.restore(); };
}

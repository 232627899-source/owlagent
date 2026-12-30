// 冒烟脚本统一收尾（2026-09-05；2026-09-13 扩面到 e2e 族·抽 waitKill 单源）——五支客户交接冒烟（e2e-customers-t8*.mjs·T146 前叫 _smoke_t8*.mjs）原来各写一份，写法都一样错：
//   在 process.on('exit') 里调 child.kill()。那是在 libuv 已经开始拆台的时刻去动 ChildProcess 句柄，
//   Windows 上会撞 uv 断言（Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), src\win\async.c:76），
//   于是**断言全过、进程却以 0xC0000409 崩掉、退出码非 0**。这些脚本此前从不被人看退出码，所以一直没露头；
//   2026-09-05 把它们挂进必跑门禁后当场红。已核实：回退到开工前的源码重建，同样 3 跑 3 崩＝既有缺陷。
// 正解两条：
//   ① 正常收尾走 finishSmoke——先 kill 再**等子进程真的收尾**，然后删目录，最后才 exit（此刻 libuv 还健康）；
//   ② 兜底钩子只用 process.kill(pid) 按 pid 发信号，**绝不碰 ChildProcess 句柄**，碰了就撞上面那条断言。
import { rmSync } from 'node:fs';

const arr = (x) => (Array.isArray(x) ? x : [x]).filter(Boolean);

/** 杀掉并**等真退出**（最多 3 秒·卡住也不许把收尾拖死）。单源：finishSmoke 与零散的双实例收尾都走它。 */
export function waitKill(c, ms = 3000) {
  if (!c || c.exitCode !== null || c.signalCode) return Promise.resolve(); // 已经收尾了
  return new Promise((res) => {
    let done = false;
    const fin = () => { if (!done) { done = true; res(); } };
    c.once('exit', fin);
    const t = setTimeout(fin, ms);
    if (typeof t.unref === 'function') t.unref();
    try { c.kill(); } catch { fin(); }
  });
}

/** 先登记已有子进程。稍后才启动的子进程交给返回的函数登记，例如 track(spawn(...))。 */
export function registerSmokeCleanup(children, roots) {
  // 退出钩只保存普通记录。子进程退出就撤销 PID，避免再向已经复用的进程号发信号。
  const activeChildren = [];
  function track(child) {
    const pid = child?.pid;
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || child.exitCode !== null || child.signalCode) return;
    if (activeChildren.some(record => record.pid === pid)) return;
    const record = { pid };
    const forget = () => {
      const index = activeChildren.indexOf(record);
      if (index >= 0) activeChildren.splice(index, 1);
    };
    // 先于调用方的退出回调撤销登记。启动失败时可能只有 close，不能用 error 干扰原错误处理。
    child.prependOnceListener('exit', forget);
    child.prependOnceListener('close', forget);
    activeChildren.push(record);
  }
  for (const child of arr(children)) track(child);
  process.on('exit', () => {
    for (const c of arr(activeChildren)) { try { if (c.pid) process.kill(c.pid); } catch { /* 已经没了 */ } }
    for (const r of arr(roots)) { try { rmSync(r, { recursive: true, force: true }); } catch { /* 占用中就留着 */ } }
  });
  return track;
}

/** 正常收尾：等每个子进程真退出（各自最多 3 秒）→ 删临时目录 → 按码退出。 */
export async function finishSmoke(code, children, roots) {
  for (const c of arr(children)) await waitKill(c);
  for (const r of arr(roots)) { try { rmSync(r, { recursive: true, force: true }); } catch { /* 占用中就留着 */ } }
  process.exit(code);
}

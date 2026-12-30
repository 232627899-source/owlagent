/* 离线回归测试：utils/unloadGuard.ts（T172·2026-09-05 从 StudioPanel 收口的浏览器级关闭守卫登记处）——
   钉死铁律 0 那条：window.onbeforeunload 只有一个槽，录制守卫绝不许被剪辑器那只顶掉/摘掉。 */
type W = { onbeforeunload: unknown };
const g = globalThis as unknown as { window?: W };
g.window = { onbeforeunload: null }; // node 环境没有 window，先立个最小桩（必须在 import 之前立好）

const { acquireUnloadGuard, releaseUnloadGuard, unloadGuardHolders } = await import('../src/utils/unloadGuard');
const w = (): W => g.window as W;

let pass = 0, fail = 0;
function check(name: string, cond: boolean): void {
  if (cond) { pass++; } else { fail++; }
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

// —— 单个理由：登记即挂、注销即摘 ——
acquireUnloadGuard('studio-recording');
check('登记一条理由：onbeforeunload 挂上了', typeof w().onbeforeunload === 'function');
check('登记一条理由：账上就它一个', unloadGuardHolders().join(',') === 'studio-recording');
releaseUnloadGuard('studio-recording');
check('唯一理由注销：归 null', w().onbeforeunload === null && unloadGuardHolders().length === 0);

// —— 铁律 0 核心：两家共用一槽，谁也摘不掉谁 ——
acquireUnloadGuard('studio-recording');
const mountedOne = w().onbeforeunload;
acquireUnloadGuard('studio-editor-dirty');
check('第二家登记：不新挂第二只，还是同一只守卫（单槽不打架）', w().onbeforeunload === mountedOne);
releaseUnloadGuard('studio-editor-dirty');
check('剪辑器保存完注销：录制那只**仍在**（绝不被顶掉/摘没）', typeof w().onbeforeunload === 'function');
check('剪辑器保存完注销：账上只剩录制那条', unloadGuardHolders().join(',') === 'studio-recording');
releaseUnloadGuard('studio-recording');
check('最后一个注销才归 null', w().onbeforeunload === null);

// —— 同 key 重复登记幂等（watch 抖一下不会记两笔） ——
acquireUnloadGuard('studio-recording');
acquireUnloadGuard('studio-recording');
check('同 key 重复登记幂等：账上只一条', unloadGuardHolders().length === 1);
releaseUnloadGuard('studio-recording');
check('同 key 一次注销即净：归 null', w().onbeforeunload === null);

// —— 绝不霸占别人的槽：外人挂了别的，注销时原样让给它 ——
const other = (): string => '';
w().onbeforeunload = other;
acquireUnloadGuard('studio-editor-dirty'); // 登记处发现 mounted 为空 → 会把自己那只挂上（覆盖 other，这是既有语义）
w().onbeforeunload = other;                // 模拟第三方在守卫挂上之后又抢了槽
releaseUnloadGuard('studio-editor-dirty');
check('注销时只摘自己挂的那只：第三方的守卫原样还在', w().onbeforeunload === other);

// —— 注销一个没登记过的 key：不炸、也不误摘别人 ——
releaseUnloadGuard('never-acquired');
check('注销没登记过的 key：既不抛错也不误摘第三方那只', w().onbeforeunload === other);

console.log(fail === 0 ? `\n全部通过（${pass}）` : `\n有失败项（通过 ${pass} · 失败 ${fail}）`);
process.exit(fail === 0 ? 0 : 1);

// 顶层 await 要求本文件是模块；这里只有 import()、没有静态 import/export，加一行空导出把它标成模块。
export {};

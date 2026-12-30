/**
 * T94 · 在途重活计数器（进程级一份·零依赖）。
 *
 * 关停时要回答一个问题：「现在还有没有活在跑？」——网页对话作业由 ChatJobManager 自己数；
 * 不经 ChatJobManager 的四条重活链（外部通道回复 / 定时任务 / 接口服务 / RPA 流程）在这里登记。
 * 有了它，「优雅关停」才能真的等在跑的活到检查点，而不是把用户正在生成的东西半路砍掉。
 *
 * 铁律：
 *  · 只计数、绝不干预任何执行（登记与注销都是纯加减，失败也不影响主流程）；
 *  · 注销幂等（重复调用不再减，计数永不为负）；
 *  · 任何异常绝不外抛，绝不挡关停。
 */
export type InflightKind = 'channel' | 'scheduled' | 'apiservice' | 'rpa';

const counts: Record<InflightKind, number> = { channel: 0, scheduled: 0, apiservice: 0, rpa: 0 };
const idleWaiters = new Set<() => void>();

function notifyIdle(): void {
  if (inflightCount() !== 0) return;
  for (const cb of [...idleWaiters]) {
    idleWaiters.delete(cb);
    try {
      cb();
    } catch {
      /* 归零回调异常不连累其余回调，更不挡关停 */
    }
  }
}

/** 登记一件在途重活；返回「注销」函数（幂等，放在 finally 里调）。 */
export function enterInflight(kind: InflightKind): () => void {
  counts[kind] += 1;
  let left = false;
  return () => {
    if (left) return;
    left = true;
    counts[kind] = Math.max(0, counts[kind] - 1);
    notifyIdle();
  };
}

/** 不经 ChatJobManager 的在途重活总数。 */
export function inflightCount(): number {
  return counts.channel + counts.scheduled + counts.apiservice + counts.rpa;
}

/** 按类别看在途明细（诊断/回执用）。 */
export function inflightBreakdown(): Readonly<Record<InflightKind, number>> {
  return { ...counts };
}

let background = 0;
/**
 * 登记一件「关停不等、但中途重启就白做」的活，返回注销函数（幂等，放在 finally 里调）。只进 /api/health 的 background，不进上面的在途数。
 * 回完请求还在后台接着做的、浏览器断开也会做完的，都按活本身做没做完来记，不看连接。
 */
export function enterBackground(): () => void {
  background += 1;
  let left = false;
  return () => {
    if (left) return;
    left = true;
    background -= 1;
  };
}

/** 登记着的后台活数。同一件活可能记了两次（创作台收片到保存记一次，其中跑引擎又记一次），只能拿来判断是不是 0。 */
export function backgroundWorkCount(): number {
  return background;
}

/** 在途归零时回调一次（已归零则立刻回调）。 */
export function onInflightIdle(cb: () => void): void {
  if (inflightCount() === 0) {
    cb();
    return;
  }
  idleWaiters.add(cb);
}

/**
 * 全后端「现在有多少活在跑」的唯一入口：ChatJobManager 把自己的在飞作业数经探针灌进来（bootstrap 装配时登记）。
 * 刻意**不用** sharedEngineGate().activeCount 当真源——它把网页对话作业的名额也算在内，
 * 与 ChatJobManager 自有作业重复计数，回执会谎报出比真实多一倍的「N 个作业在跑」（违反诚实收口）。
 */
let jobsProbe: (() => number) | null = null;

/** 登记作业面探针（后登记覆盖前一个；测试可重复登记）。传 null 撤销。 */
export function registerJobsProbe(fn: (() => number) | null): void {
  jobsProbe = fn;
}

/** 现在有多少活在跑＝网页对话在飞作业 + 四类在途重活。探针异常按 0 计，绝不挡关停。 */
export function activeWorkCount(): number {
  let n = inflightCount();
  try {
    n += jobsProbe ? jobsProbe() : 0;
  } catch {
    /* 探针异常按 0 计 */
  }
  return n;
}

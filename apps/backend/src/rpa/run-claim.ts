/** 已经答应要跑、引擎还没起来的流程（正在查流程、算授权的那一小段）。 */
const startingRuns = new Set<string>();

/**
 * 占住一条流程的执行名额。查和占是同一步，中间没有等待：两个请求前后脚到，也只有一个能拿到。
 * 已经在跑（由调用方用 isRunning 告诉这里）、或别人刚占了，返回 null；拿到了就返回放开用的函数。
 * 引擎一起来，isRunning 就接着管，这时要马上放开；没跑起来、中途出错也必须放开，不然这条流程会一直报「正在执行中」。
 * 重复放开没关系：只放自己占的那一次，不会误放后来的人。
 */
export function claimRun(flowId: string, isRunning: (flowId: string) => boolean): (() => void) | null {
  if (isRunning(flowId) || startingRuns.has(flowId)) return null;
  startingRuns.add(flowId);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    startingRuns.delete(flowId);
  };
}

/**
 * 一趟执行：用户点一次「执行」，连同它成功后自动接着跑的流程，到全部结束为止。
 * 停止要停的是这一趟，不只是某个引擎进程：引擎还没起来、上一个跑完下一个还没起的时候没有进程可停，只能先记下「要停」。
 * now＝正在准备或正在跑的流程，引擎退出后是空串。
 */
export interface RunTrip { readonly root: string; now: string; stopped: boolean }
const trips = new Set<RunTrip>();

export async function withTrip<T>(flowId: string, work: (trip: RunTrip) => Promise<T>): Promise<T> {
  const trip: RunTrip = { root: flowId, now: flowId, stopped: false };
  trips.add(trip);
  try {
    return await work(trip);
  } finally {
    trips.delete(trip);
  }
}

/** 引擎停下来了、后端正在把结果记进运行历史的流程。这时查到的「上次执行」还是更早那次的。 */
const saving = new Set<string>();
export async function whileSaving<T>(flowId: string, work: () => Promise<T>): Promise<T> {
  saving.add(flowId);
  try {
    return await work();
  } finally {
    saving.delete(flowId);
  }
}

const tripsOf = (flowId: string): RunTrip[] => [...trips].filter((t) => t.root === flowId || t.now === flowId);

/** running＝还在往下走的流程，起头的和正跑到的都算。叫停过、引擎却没能结束的也算：它还在动鼠标键盘，界面上得留着「停止」。
 *  finishing＝停下来了，结果还没记完。 */
export function busyFlows(isRunning: (flowId: string) => boolean): { running: Set<string>; finishing: Set<string> } {
  const going = [...trips].filter((t) => !t.stopped || isRunning(t.now));
  return { running: new Set(going.flatMap((t) => [t.root, t.now])), finishing: new Set(saving) };
}

/** 从这条流程起头的、或正跑到它的每一趟都记下「要停」，之后不再起新引擎。返回它们眼下跑到的流程；没有这样的一趟返回 null。 */
export function stopTrips(flowId: string): string[] | null {
  const hit = tripsOf(flowId);
  for (const t of hit) t.stopped = true;
  return hit.length ? hit.map((t) => t.now).filter(Boolean) : null;
}

/** 起引擎的唯一入口：这一趟已经被叫停就不起，返回 null。看标记和 launch 之间没有等待，停止不会从中间漏过去。 */
export async function launchInTrip<T>(trip: RunTrip, launch: () => Promise<T>, release: () => void): Promise<T | null> {
  const launched = trip.stopped ? null : launch();
  release(); // 引擎已起，由 isRunning 接着管；没起就让给下一次
  try {
    return await launched;
  } finally {
    trip.now = '';
  }
}

/** 自动接着跑的一个流程，结果怎么样。没跑、没跑成的，reason 说明原因。 */
export interface ChainStep { flow_id: string; flow_name: string; status: string; reason?: string }

// 「协同旁观·让普通用户实时看到 AI 干活过程」(用户 2026-07-05) 的一小段纯逻辑——从对话主视图(ChatHome.vue)抽出：
//   · selectWatchableJobs：从「当前用户名下、后台正跑着的生成作业」里，挑出**该由本端自动接上、实时旁观**的那几路。
//
// 背景：管理员免密代登某普通用户后，是以「该普通用户」的身份在后台干活（作业按用户名登记）；定时任务到点也以该用户身份跑。
//   于是这个普通用户**自己**的网页端，只要隔几秒问一下后台「我名下这几条对话现在有没有 AI 在跑」，一发现有就自动接上那一路，
//   把实时过程（正文/工具轨迹/图文…）原样播到眼前——既能看又不打断、两边都还能继续打字。这一步就是「挑哪几路该接」。
//
// 三条**极易被「顺手优化」改坏、却无人察觉**的隐形约定，单独钉死：
//   ① **只接「还在跑」的作业**：done 的作业没有「过程」可看（结果走正常对话同步 / 定时到点收件箱补齐即可），接一个已结束的只会空转。
//   ② **绝不碰本端自己正在驱动 / 已接上的对话**（busy）：本端此刻正在生成、或已接上同一路的对话一律跳过——
//      否则两端争抢同一条消息、进度互相打架乱跳，甚至把本端自己刚发那轮的正文覆盖掉。
//   ③ **尊重「用户已停止」**：用户在某条对话点过「停止」，就别再自动接回去、又把它卡在「继续生成中」。
//   另：**一条对话只接一路**——同一对话即便后台有多个作业也只取其一，免同条对话开多路实时流互相打架乱跳。
// 纯计算、无副作用、与任何界面 / 网络 / 状态无关（本仓约定「纯逻辑归 utils、并真跑校验」；后端回归门禁 tsx 直接 import 它跑）。

/** 后台一条在飞 / 刚完成的生成作业：作业 id + 所属对话 id + 是否已结束 + 种类（与 api/chat.ts 的 JobInfo 同形，只取旁观真正用到的字段）。 */
export interface WatchableJob {
  jobId: string;
  convId: string;
  done: boolean;
  /** 'chat'＝普通对话作业（代登管理员在本账号里干活也归此类，走 selectWatchableJobs 重连旁观）；
   *  'scheduled'＝定时任务到点的**镜像**作业（走 selectScheduledPreviews 瞬态浮层，绝不重连、不碰会话数组）。缺省按 'chat'。 */
  kind?: 'chat' | 'scheduled';
}

/**
 * 从「后台正跑着的作业」里挑出**该由本端自动接上旁观**的那几路：
 *   · 只留还在跑的（done 的略过）；
 *   · 跳过本端已在驱动 / 已接上的对话（busyConvIds）；
 *   · 跳过用户主动停过的对话（stoppedConvIds）；
 *   · 同一对话只接一路（按先后取第一路）。
 * 纯函数：返回全新数组，入参 running / busyConvIds / stoppedConvIds 原样不动。busyConvIds / stoppedConvIds 传 Set 或任意可迭代都行。
 */
export function selectWatchableJobs(
  running: WatchableJob[] | undefined,
  busyConvIds: Iterable<string>,
  stoppedConvIds: Iterable<string>,
): WatchableJob[] {
  const busy = busyConvIds instanceof Set ? busyConvIds : new Set(busyConvIds);
  const stopped = stoppedConvIds instanceof Set ? stoppedConvIds : new Set(stoppedConvIds);
  const pickedConv = new Set<string>();
  const out: WatchableJob[] = [];
  for (const j of running || []) {
    if (!j || !j.jobId || !j.convId) continue; // 脏数据（缺 id）跳过，绝不据它去接
    if (j.kind === 'scheduled') continue; // 定时任务镜像另走 selectScheduledPreviews 瞬态浮层：这里只管普通对话作业，绝不把镜像喂给重连（会盖掉这条对话已有的真答案）
    if (j.done) continue; // ① 只接还在跑的：已结束的没有「过程」可看，接了只空转
    if (busy.has(j.convId)) continue; // ② 本端已在驱动 / 已接上的对话不碰：防两端争同一条消息、进度打架、覆盖本端自己那轮
    if (stopped.has(j.convId)) continue; // ③ 用户停过的对话不接：别又把它卡在「继续生成中」
    if (pickedConv.has(j.convId)) continue; // 一条对话只接一路：防同条对话多路实时流互相打架
    pickedConv.add(j.convId);
    out.push(j);
  }
  return out;
}

/**
 * 从「后台正跑着的作业」里挑出**定时任务镜像**、该由本端起一条瞬态旁观浮层的那几路：
 *   · 只挑 kind==='scheduled'（普通对话作业走 selectWatchableJobs 那条，两路各管各、绝不混）；
 *   · 只留还在跑的（done 的略过：结果走权威收件箱补齐，镜像结束即无「过程」可看）；
 *   · 已在旁观的这一路（watchingJobIds 里有它的 jobId）不重复接——镜像每次到点是新 id，按 jobId 认最稳；
 *   · 同一对话本轮只起一路预览（按先后取第一路），防同条对话叠多个「AI 正在处理…」浮层。
 * 与 selectWatchableJobs 的关键差异：**不看 busy、不看 stopped**——定时任务是「另一端在本账号里替用户干活」，
 *   哪怕这条对话本端正开着看、甚至用户正打字，也照样在顶上淡淡飘一句「AI 正在处理…」＋实时过程预览（瞬态、绝不碰会话数组）。
 * 纯函数：返回全新数组，入参原样不动。watchingJobIds 传 Set 或任意可迭代都行。
 */
export function selectScheduledPreviews(
  running: WatchableJob[] | undefined,
  watchingJobIds: Iterable<string>,
): WatchableJob[] {
  const watching = watchingJobIds instanceof Set ? watchingJobIds : new Set(watchingJobIds);
  const pickedConv = new Set<string>();
  const out: WatchableJob[] = [];
  for (const j of running || []) {
    if (!j || !j.jobId || !j.convId) continue; // 脏数据（缺 id）跳过
    if (j.kind !== 'scheduled') continue; // 只挑定时任务镜像
    if (j.done) continue; // 只旁观还在跑的：done 的结果走权威收件箱，镜像没「过程」可看
    if (watching.has(j.jobId)) continue; // 已在旁观这一路 → 不重复接（按 jobId 认，镜像每次新 id）
    if (pickedConv.has(j.convId)) continue; // 一条对话本轮只起一路预览
    pickedConv.add(j.convId);
    out.push(j);
  }
  return out;
}

import type { Response } from 'express';

/**
 * 首响观测族（T117·2026-09-05 从 chat/routes.ts 拆出）：
 *  ① 「首事件」的**唯一口径**——只有引擎真产出的可见正文才算数；
 *  ② 分段计时器（装配 / 起作业 / 首事件），只记毫秒、**绝不记内容**；
 *  ③ 技能判定超预算后「晚到结论」的小收集器（jobId 还没生成时先缓着，生成后回放）。
 *
 * ★为什么要立这条口径：原先按「第 2 笔 res.write」算首事件，可作业一起就先发了 skills/sources
 *   两条**瞬时壳事件**，于是日志里的「首事件」中位数恒 ≈0ms——量的根本不是首响。
 *   这里把口径钉死在引擎产出上，同一个函数同时供 res.write 钩子与 jobs.emit 打点用（同一逻辑只留一处）。
 */

/**
 * 引擎真产出的可见正文事件类型只有三种：delta＝正文增量、text＝整段正文（不流式的模型走这条）、thinking＝思考外显。
 * job / skills / sources / coding / status 等都是后端在作业起始或运行中发的壳事件，计进来等于把首响量成 0ms。
 * ★text 与 thinking 一并认，是为了「不流式的模型」和「先出思考再出正文的模型」也量得到首响——
 *   只认 delta 会让这两类模型的首事件永远缺席（观测能力反而变弱）。
 *
 * 这一行事件算不算「引擎首个可见事件」。
 * 入参既可是裸事件 JSON（jobs.emit 的 line），也可是 SSE 行（`data: {...}\n\n`）——两处共用同一把尺。
 * 解析不出 → false（绝不把坏行当首事件）。
 */
export function isEngineFirstEvent(line: string): boolean {
  let s = (line || '').trim();
  if (!s) return false;
  if (s.startsWith('data:')) s = s.slice(5).trim();
  if (!s.startsWith('{')) return false;
  let type = '';
  try {
    type = String((JSON.parse(s) as { type?: string }).type || '');
  } catch {
    return false;
  }
  // tool＝模型开始调工具（界面上工具卡片已经出来了）——先调工具再出字的那一轮，过去要等到第一个字才算，首事件被记成好几分钟
  //   （2026-09-27 本机自检 F-12：用户分析里的首响 p95 因此被放大几十倍）。
  return type === 'delta' || type === 'text' || type === 'thinking' || type === 'tool';
}

/** 装配里四路的叫法（日志里写中文）。 */
const LANE_NAME: Record<string, string> = { skills: '技能判定', mem: '记忆', memSrc: '记忆来源', kb: '知识库' };

/** 本轮首响三段（毫秒）：装配四路 / 起作业（payload+spawn 递交）/ 引擎首个可见事件。 */
export interface TurnTiming {
  assembleMs: number;
  jobMs: number;
  firstEventMs: number;
}

/**
 * 分段计时器：装到 res.write 上，命中 isEngineFirstEvent 才记一次并打一行日志。
 * 只记毫秒数，绝不碰事件内容（写钩子里除了取 type 什么都不看）。
 *
 * · timing＝交给作业的那张「三段小卡」（**同一个对象**）：装配一段建时就知道，起作业一段要等
 *   jobs.start 返回后才量得到，故由 markJobStarted() 落定；作业收尾读到的就是填好的值。
 * · 前两段量不到就保持 0 也无妨——真正决定「落不落这几列」的是首事件那一段（见 job-usage.ts）。
 */
export function makeFirstResponseTimer(o: {
  t0: number;
  tAssemble: number;
  fastLane: boolean;
  log: { info(s: string): void };
  /** 装配里各路的耗时（毫秒·键见 LANE_NAME）——日志里分开写，看得出慢在哪一路（2026-09-27 云端自检 F-02）。 */
  lanes?: Record<string, number>;
  /** 这一轮下发的首选模型（日志里写明是谁慢·2026-09-27 云端自检 F-03）。 */
  model?: string;
  /** 这一轮提示词规模（字符数·2026-10-21 云端首响 30~100 秒：把「预填充多重」量化出来，别再靠猜）。 */
  promptChars?: number;
}): {
  timing: { assembleMs: number; jobMs: number };
  markJobStarted(): void;
  wrap(res: Pick<Response, 'write'>): void;
  snapshot(): TurnTiming | null;
} {
  const timing = { assembleMs: Math.max(0, o.tAssemble - o.t0), jobMs: 0 };
  let tJob = o.tAssemble;
  let firstEventMs = -1;
  return {
    timing,
    markJobStarted(): void {
      tJob = Date.now();
      timing.jobMs = Math.max(0, tJob - o.tAssemble);
    },
    wrap(res: Pick<Response, 'write'>): void {
      const rawWrite = res.write.bind(res);
      res.write = ((chunk: unknown, ...rest: unknown[]) => {
        if (firstEventMs < 0 && typeof chunk === 'string' && isEngineFirstEvent(chunk)) {
          firstEventMs = Date.now() - tJob;
          const parts = Object.entries(o.lanes || {}).sort((x, y) => y[1] - x[1]).map(([k, ms]) => `${LANE_NAME[k] || k} ${ms}ms`);
          o.log.info(
            `首响计时${o.fastLane ? '（快通道）' : '（完整通道）'}：装配 ${timing.assembleMs}ms · 起作业 ${timing.jobMs}ms · 首事件 ${firstEventMs}ms（spawn+模型连接+预填充）· 合计 ${Date.now() - o.t0}ms` +
              (parts.length ? ` · 装配里：${parts.join(' / ')}` : '') + (o.model ? ` · 模型 ${o.model}` : '') +
              (typeof o.promptChars === 'number' ? ` · 提示词 ${o.promptChars} 字` : ''),
          );
        }
        return rawWrite(chunk as never, ...(rest as never[]));
      }) as typeof res.write;
    },
    snapshot(): TurnTiming | null {
      if (firstEventMs < 0) return null;
      return { assembleMs: timing.assembleMs, jobMs: timing.jobMs, firstEventMs };
    },
  };
}

/** 一次技能自动注入的产出（与 SkillsStore.autoInject 返回同形；这里只用结构类型，免得反向依赖 skills 族）。 */
export interface LateSkillsResult {
  block: string;
  applied: Array<{ name: string; reason: string; confidence: string }>;
}

/**
 * T117：晚到补注后，「本轮自动应用了哪些技能」的可见标识＝**两批的并集**（按技能名去重，初轮那批在前）。
 * ★为什么不是直接换成晚到那批：初轮按关键词/向量注入的块**已经真喂给模型了**，晚到的块是经 steer **追加**进去的——
 *   两批都在上下文里。只显示晚到那批＝少报了真被注入的几条，同样破「显示 == 真注入」这条命门。
 */
export function mergeAppliedSkills<T extends { name: string }>(base: T[], late: T[]): T[] {
  const out = [...(base || [])];
  for (const s of late || []) if (!out.some((m) => m.name === s.name)) out.push(s);
  return out;
}

/**
 * 从一段技能块里去掉已经整段注入过的技能（按「- 技能「名」」切段：那一行 + 下面缩进的「↳」分层行；整块的说明行照留）；
 * 一条技能都没剩 → 空串（2026-09-27 云端自检 F-07：同一技能在一轮里出现两份——初轮那份 + 晚到补注又整段补一遍、
 * 手动点选那份 + 自动注入又带一遍）。只列了名字的那种不算「整段注入过」，调用方别传进 names。
 */
export function dropInjectedSkills(block: string | undefined, names: Iterable<string>): string {
  if (!block) return '';
  const seen = new Set(names);
  if (!seen.size) return block;
  const out: string[] = [];
  let skipping = false;
  let kept = 0;
  for (const ln of block.split('\n')) {
    const m = /^- 技能「([^」]+)」/.exec(ln);
    if (m) {
      skipping = seen.has(m[1]);
      if (!skipping) kept += 1;
    } else if (!/^\s/.test(ln)) {
      skipping = false;
    }
    if (!skipping) out.push(ln);
  }
  return kept ? out.join('\n') : '';
}

/**
 * 晚到的技能结论里去掉初轮已整段注入过的（含手动点选的）；只列了名字的那几条拿到全文照补（F-07）。
 * 去完还剩内容才交给 send（一条不剩就不补）。
 */
export function steerLateSkills(block: string | undefined, applied: Array<{ name: string; nameOnly?: boolean }>, send: (add: string) => void): void {
  const add = dropInjectedSkills(block, applied.filter((x) => !x.nameOnly).map((x) => x.name));
  if (add) send(add);
}

/**
 * 装配四路各自的耗时（2026-09-27 云端自检 F-02：日志只有一个总数，看不出 5 秒卡在哪一路）。
 * 用法：那一路的 promise 后面挂 `.finally(clock.stop(键))`——落定时记下「从开始到它」的毫秒，结果原样往下传；lanes 交给 makeFirstResponseTimer。
 */
export function laneClock(now: () => number = Date.now): { lanes: Record<string, number>; stop(key: string): () => void } {
  const t0 = now();
  const lanes: Record<string, number> = {};
  return {
    lanes,
    stop: (key) => () => { lanes[key] = now() - t0; },
  };
}

/**
 * 技能判定「晚到结论」的收集器（T117）：
 *  autoInject 的 onLate 可能在 jobId 生成**之前**就回来（判定比 spawn 还快的极端情形），
 *  故先缓着、等 onArrive 注册后立刻回放；注册在前就直接转交。至多送达一次。
 */
export function makeLateSkills(): {
  capture(r: LateSkillsResult): void;
  onArrive(cb: (r: LateSkillsResult) => void): void;
} {
  let pending: LateSkillsResult | null = null;
  let sink: ((r: LateSkillsResult) => void) | null = null;
  let delivered = false;
  const deliver = (r: LateSkillsResult): void => {
    if (delivered || !sink) return;
    delivered = true;
    try {
      sink(r);
    } catch {
      /* 补注失败绝不连累正在跑的这一轮 */
    }
  };
  return {
    capture(r: LateSkillsResult): void {
      if (delivered) return;
      if (sink) deliver(r);
      else pending = r;
    },
    onArrive(cb: (r: LateSkillsResult) => void): void {
      sink = cb;
      if (pending) deliver(pending);
    },
  };
}

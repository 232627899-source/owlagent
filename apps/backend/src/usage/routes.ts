import { Router } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { aggregateTokens, type UsageStore, type UsageEvent, type TokenAgg } from './store.js'; // T146：token 合计走 store 里那一把尺
import type { AccountStore } from '../auth/accounts.js';
import type { CustomerStore } from '../customers/store.js';
import { report as persistTimingReport } from '../core/persist-timing.js';
import { usernameForWorkspaceKey } from '../core/workspace-key.js';

/** 用量查询：返回当前用户的用量汇总（总计 / 按模型 / 最近 14 天）。 */
export function createUsageRouter(
  usage: UsageStore,
  accounts?: AccountStore,
  customers?: CustomerStore,
  /** T131：按工作区键反查拥有者账号——T131 之前通道的账落在 r:<id> 键上，读侧据此**折算**回客户行（不过滤·不丢账）。 */
  personas?: { ownerOfWorkspaceKey(k: string): string },
): Router {
  const r = Router();
  // T131 折算器：三个读口共用一把尺。反查不到拥有者（角色已删）→ 原样保留成独立一组，诚实露出、可人工核。
  const resolveOwner = (k: string): string => usernameForWorkspaceKey(k, { personas });
  const keysOf = (owner: string): string[] => usage.keysByAccount(resolveOwner).get(owner) ?? [owner];
  r.get('/', requireAuth, requirePermission('usage'), (_req, res) => {
    const a = getAuth(res)!;
    // 本人自查也折算：自己各角色在外部通道里的历史消耗不再「看不见」（老账原先只挂在 r: 键上）。
    res.json(usage.summaryOf(keysOf(a.username)));
  });
  // ★按客户分账（2026-08-30 真机使用画像：十来家客户各一账号，管理员要看清每个客户项目花了多少）：
  //   仅管理员；每个有用量记录的账号一行（调用数/成功数/出字量），按调用量降序。普通账号 403（只能看自己那条=GET /）。
  r.get('/all', requireAuth, requirePermission('usage'), (_req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') return res.status(403).json({ error: '仅管理员可看全部客户的用量' });
    // T81（2026-09-04）：每行带客户名（账号→customerId→档案名；未挂=空）——月度成本报表按客户对账用。
    const custName = (u: string): string => {
      if (!accounts || !customers) return '';
      const cid = accounts.findByUsername(u)?.customerId;
      return cid ? (customers.byId(cid)?.name || '') : '';
    };
    // T131：按拥有者账号分组出行——老的 r:<id> 通道账折进它所属客户那一行（user 字段不再冒出 r: 前缀）；
    //   反查不到拥有者的键保留成独立一行，折算前后 calls 合计一字不差（绝不过滤、绝不丢账）。
    const clients = [...usage.keysByAccount(resolveOwner).entries()]
      .map(([owner, keys]) => ({ user: owner, customer: custName(owner), ...usage.summaryOf(keys) }))
      .sort((x, y) => y.total.count - x.total.count);
    res.json({ ok: true, clients });
  });
  // T83 月度成本报表（2026-09-04·验收「报表一键出·数字与模型账单可对账」）：指定北京时间年月，
  // 按客户分行（调用数/成功数/出字量/按模型明细），客户合计行置顶；
  // 口径=用量台账（对话 + 通道 + 定时任务 + 对外接口 + 群聊精炼的全部模型调用·T131 起五面齐记）。
  r.get('/report', requireAuth, requirePermission('usage'), (req, res) => {
    const a = getAuth(res)!;
    if (a.role !== 'admin') return res.status(403).json({ error: '仅管理员可出月度成本报表' });
    const now = new Date(Date.now() + 8 * 3600_000);
    const y = Number((req.query as { y?: string }).y) || now.getUTCFullYear();
    const m = Number((req.query as { m?: string }).m) || now.getUTCMonth() + 1;
    if (m < 1 || m > 12) return res.status(400).json({ error: '月份不合法（1-12）' });
    const custName = (u: string): string => {
      if (!accounts || !customers) return '';
      const cid = accounts.findByUsername(u)?.customerId;
      return cid ? (customers.byId(cid)?.name || '') : '';
    };
    // T131：与 /all 同一把尺——按拥有者账号分组，老的角色键通道账折进正确客户行。
    const rows = [...usage.keysByAccount(resolveOwner).entries()].map(([u, keys]) => {
      const evs = usage.monthEventsOf(keys, y, m);
      const byModel = new Map<string, { model: string; count: number; ok: number; outChars: number; evs: UsageEvent[] }>();
      for (const e of evs) {
        const b = byModel.get(e.model) || { model: e.model, count: 0, ok: 0, outChars: 0, evs: [] };
        b.count++; if (e.ok) b.ok++; b.outChars += e.outChars;
        b.evs.push(e); // T146：按模型的 token 合计走同一把尺（aggregateTokens），绝不各写一份各漏一截
        byModel.set(e.model, b);
      }
      const agg = aggregateTokens(evs);
      return {
        customer: custName(u),
        user: u,
        calls: evs.length,
        ok: evs.filter((e) => e.ok).length,
        outChars: evs.reduce((n, e) => n + e.outChars, 0),
        // T146 真 token 列：只是**加列**——字符口径的 outChars 一字不动，两把尺并存。
        ...agg,
        // ★「估算」只做标注、绝不做过滤：这一行里还有没拿到真 token 的调用（老账、不认 include_usage 的通道…），
        //   合计里照样算它、报表里照样出现它，只是如实告诉人「这行不能全拿去跟服务商账单对」。
        estimated: agg.tokRealCalls < agg.modelCalls,
        byModel: [...byModel.values()].map((b) => {
          const ba = aggregateTokens(b.evs);
          return { model: b.model, count: b.count, ok: b.ok, outChars: b.outChars, ...ba, estimated: ba.tokRealCalls < ba.modelCalls };
        }).sort((x, z) => z.count - x.count),
      };
    }).filter((r2) => r2.calls > 0).sort((x, z) => z.calls - x.calls);
    // 客户合计（同客户多账号合并一行·对账用）
    const custAgg = new Map<string, { customer: string; calls: number; ok: number; outChars: number } & TokenAgg & { estimated: boolean }>();
    for (const r2 of rows) {
      const key = r2.customer || '（未挂客户）';
      const a2 = custAgg.get(key)
        || { customer: key, calls: 0, ok: 0, outChars: 0, inTok: 0, outTok: 0, cachedTok: 0, cacheWriteTok: 0, reasoningTok: 0, modelCalls: 0, tokRealCalls: 0, cacheUnknownCalls: 0, estimated: false };
      a2.calls += r2.calls; a2.ok += r2.ok; a2.outChars += r2.outChars;
      // T146：token 列逐项相加（合计行与逐行相加必须一分不差，否则报表没法拿去对账）。
      a2.inTok += r2.inTok; a2.outTok += r2.outTok; a2.cachedTok += r2.cachedTok; a2.cacheWriteTok += r2.cacheWriteTok; a2.reasoningTok += r2.reasoningTok;
      a2.modelCalls += r2.modelCalls; a2.tokRealCalls += r2.tokRealCalls;
      // C16：口径不明的调用次数也要逐行汇总——合并成客户行之后，只要有一行说不清，这一行的命中率就不能出。
      a2.cacheUnknownCalls += r2.cacheUnknownCalls;
      a2.estimated = a2.tokRealCalls < a2.modelCalls;
      custAgg.set(key, a2);
    }
    // T146 合计（token 列与逐行相加一分不差）+ 覆盖面：账本里有几次调用拿到了真 token、几次只有字符口径——
    //   「少记了多少」一眼可见，绝不让人误以为整本账都能跟服务商账单对得上。
    const totalTok = rows.reduce(
      (n, r2) => ({
        inTok: n.inTok + r2.inTok, outTok: n.outTok + r2.outTok,
        cachedTok: n.cachedTok + r2.cachedTok, cacheWriteTok: n.cacheWriteTok + r2.cacheWriteTok,
        reasoningTok: n.reasoningTok + r2.reasoningTok,
        modelCalls: n.modelCalls + r2.modelCalls, tokRealCalls: n.tokRealCalls + r2.tokRealCalls,
        cacheUnknownCalls: n.cacheUnknownCalls + r2.cacheUnknownCalls,
      }),
      { inTok: 0, outTok: 0, cachedTok: 0, cacheWriteTok: 0, reasoningTok: 0, modelCalls: 0, tokRealCalls: 0, cacheUnknownCalls: 0 },
    );
    res.json({
      ok: true, year: y, month: m,
      scope: '用量台账（对话 + 通道 + 定时任务 + 对外接口 + 群聊精炼的全部模型调用·出字量为字符数）；token 列＝上游真返回的用量，'
        + '拿不到真 token 的调用**一个 token 都不编**（该行 estimated=true，只按字符数口径计），故 token 合计只覆盖 tokenCoverage.withToken 那几次调用',
      rows, byCustomer: [...custAgg.values()].sort((x, z) => z.calls - x.calls),
      totals: {
        calls: rows.reduce((n, r2) => n + r2.calls, 0),
        outChars: rows.reduce((n, r2) => n + r2.outChars, 0),
        ...totalTok,
        estimated: totalTok.tokRealCalls < totalTok.modelCalls,
      },
      // T146 诚实收口：真 token 覆盖了多少次调用（withToken/total）——账本哪几成能对账，一眼看得见。
      tokenCoverage: { withToken: totalTok.tokRealCalls, total: totalTok.modelCalls },
      // C16 缓存账：read＝命中（比原价便宜）、write＝为建缓存多付的输入量（比原价贵）、in＝**没走缓存的**输入量。
      //   三个数与 tokenCoverage 同一把尺：只覆盖 withToken 那几次调用，拿不到真 token 的一个都不编。
      //   ★命中率的分母是**三桶之和**（read + write + in ＝ 本次总输入），不是 read+in：
      //     write 那一截同样是这次真发上去、按输入价计费、**没有走缓存**的量。少算它，比例就被抬高——
      //     实测：真命中 80% 的一笔（in 200 / read 8000 / write 1800）按 read÷(read+in) 会渲染成 97.6%。
      //     而 write 只有 anthropic 协议会报、提示缓存断点也只打在那条通道上，所以那是**常态**不是极端情形。
      //     所以这里三个数一个都不少地给出去，折成台账行与出比值都在前端 utils/usagefmt.ts 那一处
      //     （rowFromCacheHit + totalInputTok + cacheHitRate），这里只给原料，绝不各算一份。
      //   ★unknownCalls＝这批账里「带着命中量却说不清口径」的调用次数（2026-09-07 引擎在协议出口把
      //     OpenAI 的「cached ⊆ prompt」折成「两者并列」之前落盘的老账）。它 >0 时命中量与输入量来自
      //     两种互相打架的记法，比值算不出真数——同样 80% 的真命中会算成 44.4%。
      //     所以比值该不该出，判据是 estimated 与 unknownCalls 两条；**算得对不对**还要看分母的项数——
      //     那是另一件事，unknownCalls===0 证明不了它（上一轮就是分母漏一项、这一列照样是 0）。
      cacheHit: { read: totalTok.cachedTok, write: totalTok.cacheWriteTok, in: totalTok.inTok, unknownCalls: totalTok.cacheUnknownCalls },
      // ★T98（升级方案 2026-09-04）：落盘主线程停顿的按天聚合（进程内近 30 天·与 y/m 无关，重启即从零重算）——
      //   周报直接取用；convBytes 是当天会话库盘上体量，用于对照分片立项阈值（40MB / p95 200ms）。
      persistTiming: persistTimingReport(),
    });
  });
  // T117 首响分段观测：最近 N 天「装配 / 起作业 / 首事件」三段的 p50/p95 + 样本数。
  //   普通用户看自己（含其各角色键的老账）、管理员看全量；样本 <100 时 trend=true——
  //   ★样本少就只报趋势、绝不拿几条数据冒充分布（诚实收口）。
  r.get('/latency', requireAuth, requirePermission('usage'), (req, res) => {
    const a = getAuth(res)!;
    const days = Math.min(Math.max(Number((req.query as { days?: string }).days) || 7, 1), 90);
    const keys = a.role === 'admin' ? usage.usernames() : keysOf(a.username);
    const stat = usage.latencyOf(keys, days);
    res.json({
      ok: true,
      days,
      trend: stat.samples < 100,
      scope: a.role === 'admin' ? '全部账号' : '本账号',
      ...stat,
    });
  });

  return r;
}

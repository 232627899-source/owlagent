import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../core/logger.js';
import { assertAgentNavigable } from '../bigdata/store.js';
import type { BrowserManager } from './manager.js';

const log = createLogger('dycrawl');

/**
 * 抖音评论「确定性抓取器」（用户 2026-07-21：现在的抓取又慢又漏又重——
 * 「先让浏览器把所有要抓取的视频和评论的接口拿到，然后像批量整理知识库一样，
 *   把每个视频下面的评论保存为 markdown 文件，最后再把所有视频评论的 markdown 文档整理在一起」）。
 *
 * 打法（与旧「AI 一屏屏点浏览器」彻底不同·全部确定性）：
 *   ① 开博主主页 → 用「抓包自现」旁听页面自己发的接口请求，拿到真实的视频列表/评论列表/二级评论接口形状（接口随账号/版本漂移也不怕）；
 *   ② 用页面同源 fetch（自带登录 cookie·无需破解签名）按 cursor 逐页翻完：先翻完全部视频，再逐视频翻完全部评论（含二级回复）；
 *   ③ 每个视频的评论去重（按评论 id cid·不再是旧 harvest 的整行哈希——同一评论换格式绝不重复）后落一个 markdown 文件（像批量整理知识库）；
 *   ④ 全部视频落完 → 拼一份「全部评论汇总.md」。失败段不连累整条（某个视频抓挂了如实记跳过、其余照常）。
 * 事件：NDJSON 逐行 {type:'progress'|'done'|'error', ...}，供引擎/前端实时播报。
 */

export interface DyVideo {
  awemeId: string;
  title: string;
  commentCount: number;
}

export interface DyComment {
  cid: string;
  nickname: string;
  text: string;
  digg: number;
  time: string;
  replyTotal: number;
  replies: DyComment[];
}

export interface DyCrawlSummary {
  ok: boolean;
  homeUrl: string;
  blogger: string;
  dir: string;
  videosTotal: number;
  videosDone: number;
  videosSkipped: string[];
  commentsTotal: number;
  mergedFile: string;
  error?: string;
}

/** 文件名安全化（跨平台：去掉 \ / : * ? " < > | 与控制字符·裁 60 字防超长路径）。 */
export function dySafeName(s: string): string {
  const t = String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim();
  return (t || '未命名').slice(0, 60);
}

/** 从博主主页地址抠 sec_uid（…/user/<sec_uid>；分享短链跳转后的最终地址也是这个形状）。保留段（self 等）不是 uid、一律排除。 */
export function dyExtractSecUid(url: string): string {
  const m = /\/user\/([A-Za-z0-9_-]+)/.exec(String(url || ''));
  const id = m ? m[1] : '';
  return id && id !== 'self' ? id : ''; // /user/self＝登录者自己主页（不重定向·真 uid 要从页面里再认）
}

/** 秒级时间戳 →「YYYY-MM-DD HH:mm」（**北京时间** UTC+8·评论时间给用户看，绝不能拿 UTC 差 8 小时糊弄）。 */
export function dyFmtTime(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const d = new Date(sec * 1000 + 8 * 3600 * 1000); // 平移 8 小时后用 UTC 读数＝北京时间（不受运行机器时区影响）
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/** 抖音一条评论（一级或二级同构）JSON → 归一形状。只认对象、没有 cid 的用「昵称+文本」拼稳定 id 兜底（绝不重复也不漏）。 */
export function dyNormalizeComment(raw: unknown, cidPrefix = ''): DyComment | null {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const text = String(o.text ?? '').trim();
  const user = (o.user && typeof o.user === 'object' ? o.user : {}) as Record<string, unknown>;
  const nickname = String(user.nickname ?? user.nick ?? '').trim() || '匿名';
  if (!text) return null; // 空评论（被删占位）跳过
  const cidRaw = String(o.cid ?? '').trim();
  const cid = cidRaw || `${cidPrefix}anon-${nickname}-${text.slice(0, 24)}`;
  const ts = Number(o.create_time ?? 0);
  const time = dyFmtTime(ts);
  const digg = Number(o.digg_count ?? 0);
  return {
    cid,
    nickname,
    text,
    digg: Number.isFinite(digg) ? digg : 0,
    time,
    replyTotal: Math.max(0, Number(o.reply_comment_total ?? 0) || 0),
    replies: [],
  };
}

/** 按评论 id 去重（一级、二级各自去重；保留先到的·接口翻页重叠区绝不重复——用户「经常重复抓取」的根治）。 */
export function dyDedupe(comments: DyComment[]): DyComment[] {
  const seen = new Set<string>();
  const out: DyComment[] = [];
  for (const c of comments) {
    if (seen.has(c.cid)) continue;
    seen.add(c.cid);
    const rSeen = new Set<string>();
    c.replies = c.replies.filter((r) => (rSeen.has(r.cid) ? false : (rSeen.add(r.cid), true)));
    out.push(c);
  }
  return out;
}

/** 一条评论 → markdown 行（一级带头像昵称/赞数/时间；二级缩进）。 */
function commentLine(c: DyComment, depth: number): string {
  const pad = depth > 0 ? '  '.repeat(depth) : '';
  const meta: string[] = [];
  if (c.digg > 0) meta.push(`赞 ${c.digg}`);
  if (c.time) meta.push(c.time);
  return `${pad}- **${c.nickname}**：${c.text}${meta.length ? `（${meta.join(' · ')}）` : ''}`;
}

/** 评论树总条数（含各级回复·对账与汇总共用这一处·同一逻辑只留一处）。 */
export function dyCountDeep(comments: DyComment[]): number {
  return (comments || []).reduce((n, c) => n + 1 + dyCountDeep(c.replies), 0);
}

/** 一个视频的全部评论 → 它的 markdown 文件内容（像批量整理知识库的逐份落盘）。
 *  标称评论数（平台在视频上显示的数·**含各级回复**）与实抓数对账——差得多了如实标注「可能没抓全」（用户「漏抓取」要看得见，绝不闷声）。
 *  repliesPending＝true（一阶段·二级还没抓）：标称含回复、当前只有一级数，**绝不能拿总数标称冤枉一级**——只记当前进度、不出⚠误报。 */
export function dyVideoMarkdown(v: DyVideo, comments: DyComment[], repliesPending = false): string {
  const lines: string[] = [];
  lines.push(`# ${v.title || v.awemeId}`, '');
  lines.push(`- 视频 ID：${v.awemeId}`);
  const replyN = dyCountDeep(comments) - comments.length; // 二级+三级回复总数
  lines.push(`- 评论总数（本次抓取去重后）：${comments.length} 条一级评论${replyN ? `（含 ${replyN} 条二级/三级回复）` : ''}`);
  if (v.commentCount > 0) {
    const got = dyCountDeep(comments);
    if (repliesPending) {
      lines.push(`- 对账：平台标称约 ${v.commentCount} 条（**含各级回复**）· 当前已抓一级 ${got} 条（二级/三级回复待确认后补抓，补抓后对账自动更新）`);
    } else if (got < v.commentCount * 0.7) {
      lines.push(`- ⚠ 对账提醒：平台标称约 ${v.commentCount} 条评论，本次实抓 ${got} 条（差得较多·可能被限流/折叠，或有部分评论平台本身不可见）——漏抓看得见、绝不闷声`);
    } else {
      lines.push(`- 对账：平台标称约 ${v.commentCount} 条 · 实抓 ${got} 条`);
    }
  }
  lines.push('');
  const render = (c: DyComment, depth: number): void => {
    lines.push(commentLine(c, depth));
    for (const r of c.replies) render(r, depth + 1);
  };
  for (const c of comments) render(c, 0);
  if (!comments.length) lines.push('（这个视频没有抓到评论）');
  lines.push('');
  return lines.join('\n');
}

/** 全部视频的索引汇总 → 「全部评论汇总.md」的内容（目录 + 逐视频全文·与逐份 md 同一来源）。 */
export function dyAssemble(blogger: string, homeUrl: string, parts: { video: DyVideo; comments: DyComment[] }[]): string {
  const totalC = parts.reduce((n, p) => n + p.comments.length, 0);
  const totalR = parts.reduce((n, p) => n + p.comments.reduce((m, c) => m + c.replies.length, 0), 0);
  const lines: string[] = [];
  lines.push(`# ${blogger} · 全部视频评论汇总`, '');
  lines.push(`- 博主主页：${homeUrl}`);
  lines.push(`- 视频数：${parts.length}（评论已全部去重·按评论 id）`);
  lines.push(`- 评论总数：一级 ${totalC} 条、二级回复 ${totalR} 条`);
  lines.push('');
  lines.push('## 目录', '');
  parts.forEach((p, i) => {
    lines.push(`${i + 1}. ${p.video.title || p.video.awemeId}（${p.comments.length} 条）`);
  });
  lines.push('');
  for (const p of parts) {
    lines.push('---', '');
    lines.push(dyVideoMarkdown(p.video, p.comments));
  }
  return lines.join('\n');
}

/** 分页接口的 URL 拼装：从抓包摸到的接口路径 + 允许保留的无签名参数，换掉游标。 */
export function dyPageUrl(origin: string, apiPath: string, params: Record<string, string>, cursorField: string, cursor: number | string): string {
  const q = new URLSearchParams(params);
  q.set(cursorField, String(cursor));
  return `${origin}${apiPath}?${q.toString()}`;
}

/** 从抓包 URL 提炼「接口路径 + 可保留参数」（签名类参数一律丢：X-Bogus/a_bogus/msToken/verifyFp/fp/网页vid 等——同源 fetch 自带登录 cookie、无需破解签名）。 */
export function dyTemplateFromCaptured(capturedUrl: string): { apiPath: string; params: Record<string, string> } | null {
  try {
    const u = new URL(capturedUrl);
    const DROP = new Set(['X-Bogus', 'a_bogus', 'msToken', 'verifyFp', 'fp', 'webid', 'web_id', '_signature', 'signature']);
    const params: Record<string, string> = {};
    u.searchParams.forEach((v, k) => {
      if (!DROP.has(k)) params[k] = v;
    });
    return { apiPath: u.pathname, params };
  } catch {
    return null;
  }
}

/** 页内压缩映射（把回包只留要用的字段再返回——真机实证：aweme/post 单页 ≈600KB 会撞 evalJs 200KB 回灌上限被截成无法解析，必须在页内先瘦身）。 */
const DY_MAPS = {
  postList: "j=>({max_cursor:j.max_cursor,has_more:j.has_more,aweme_list:(j.aweme_list||[]).map(v=>({aweme_id:v.aweme_id,desc:v.desc,create_time:v.create_time,statistics:{comment_count:v.statistics&&v.statistics.comment_count}}))})",
  commentList: "j=>({cursor:j.cursor,has_more:j.has_more,comments:(j.comments||[]).map(c=>({cid:c.cid,text:c.text,digg_count:c.digg_count,create_time:c.create_time,reply_comment_total:c.reply_comment_total,user:{nickname:c.user&&c.user.nickname}}))})",
};

// ---------- 抓取编排（依赖 BrowserManager·非纯函数） ----------

type Emit = (ev: Record<string, unknown>) => void;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** evalJs 取 JSON（页面同源 fetch·自带登录 cookie）：失败/非 JSON 一律 {ok:false,error}（调用方决定重试/跳过）。
 *  mapJs＝页内压缩映射（可选·防大 JSON 撞 evalJs 200KB 回灌上限被截断——真机实证 aweme/post 单页 ≈600KB 会被截成无法解析）。 */
async function fetchJson(manager: BrowserManager, url: string, mapJs?: string): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
  const code = mapJs
    ? `(async()=>{try{const r=await fetch(${JSON.stringify(url)},{credentials:'include',headers:{'accept':'application/json'}});const t=await r.text();if(!r.ok)return 'HTTP '+r.status+' '+t.slice(0,120);const j=JSON.parse(t);return JSON.stringify((${mapJs})(j));}catch(e){return 'FETCH-ERR '+(e&&e.message?e.message:String(e));}})()`
    : `(async()=>{try{const r=await fetch(${JSON.stringify(url)},{credentials:'include',headers:{'accept':'application/json'}});const t=await r.text();if(!r.ok)return 'HTTP '+r.status+' '+t.slice(0,120);return t;}catch(e){return 'FETCH-ERR '+(e&&e.message?e.message:String(e));}})()`;
  const out = await manager.evalJs(code, 60000);
  if (!out.ok || !out.result) return { ok: false, error: out.error || '页面取数失败' };
  let s = out.result.trim();
  if (s.startsWith('"') && s.endsWith('"')) { try { s = JSON.parse(s) as string; } catch { /* 原样 */ } }
  if (s.startsWith('HTTP ') || s.startsWith('FETCH-ERR')) return { ok: false, error: s.slice(0, 160) };
  try {
    const d = JSON.parse(s) as Record<string, unknown>;
    if (d && typeof d === 'object' && (d.status_code === 0 || d.status_code === undefined)) return { ok: true, data: d };
    return { ok: false, error: `接口回绝（status_code=${String((d as Record<string, unknown>).status_code)}·${String((d as Record<string, unknown>).status_msg || '').slice(0, 80)}）` };
  } catch {
    return { ok: false, error: `接口返回的不是 JSON（可能要登录/被风控拦·${s.slice(0, 80).replace(/\s+/g, ' ')}）` };
  }
}

/** 把抓包摸到的接口模板用于分页；摸不到就用平台当前通行的默认形状兜底（同源 fetch·无需签名）。 */
const DY_DEFAULTS = {
  postList: { apiPath: '/aweme/v1/web/aweme/post/', params: { device_platform: 'webapp', aid: '6383', count: '18', publish_video_strategy_type: '2' } },
  commentList: { apiPath: '/aweme/v1/web/comment/list/', params: { device_platform: 'webapp', aid: '6383', count: '20', item_type: '0' } },
};

/** 限流型错误判定（值守重试的依据·用户「限流要值守重试不停」）：HTTP 403/412/429 或 风控/验证/频繁/rate/captcha 字样。 */
export function dyIsRateLimit(err: string): boolean {
  return /HTTP (403|412|418|429)|风控|验证|captcha|频繁|rate.?limit|too many/i.test(String(err || ''));
}

/** 翻页退避（带限流感知）：普通错 1.5s 起步指数退避封顶 20s；限流型 5s 起步封顶 45s（真机实证：抖音的 HTML 挑战页窗口期 ≈1 分钟级）。 */
function backoffMs(errs: number, rateLimited: boolean): number {
  const base = rateLimited ? 5000 : 1500;
  const cap = rateLimited ? 45000 : 20000;
  return Math.min(cap, base * Math.pow(2, Math.max(0, errs - 1))) + Math.floor(Math.random() * 400);
}

/** 翻完一个「游标分页」接口（dedupe 由调用方做·这里只按序收集原始条目）。
 *  listKey：返回 JSON 里列表字段名；cursorField：游标参数名；cursorOut：下一页游标的取值法（接口回包里的字段）。
 *  mapJs：页内压缩映射（把回包只留要用的字段再返回·防大 JSON 撞 evalJs 200KB 上限被截断——真机实证 aweme/post 单页 ≈600KB）。
 *  每页之间小睡（像真人·防风控）；限流/出错退避值守重试（连错 8 页才停·失败段不连累整条——用户「限流要值守重试不停」）。 */
async function paginate(
  manager: BrowserManager,
  tpl: { apiPath: string; params: Record<string, string> },
  fixedParams: Record<string, string>,
  cursorField: string,
  listKey: string,
  hasMoreKey: string,
  maxPages: number,
  origin = 'https://www.douyin.com',
  mapJs = '',
): Promise<{ items: unknown[]; pages: number; error?: string }> {
  const items: unknown[] = [];
  let cursor: string | number = 0;
  let errs = 0;
  for (let page = 0; page < maxPages; page++) {
    const url = dyPageUrl(origin, tpl.apiPath, { ...tpl.params, ...fixedParams }, cursorField, cursor);
    const r = await fetchJson(manager, url, mapJs || undefined);
    if (!r.ok || !r.data) {
      errs += 1;
      if (errs >= 8) return { items, pages: page, error: (r.error || '连续取数失败') + `（接口：${tpl.apiPath}）` };
      await sleep(backoffMs(errs, dyIsRateLimit(r.error || '')));
      continue;
    }
    errs = 0;
    const list = Array.isArray(r.data[listKey]) ? (r.data[listKey] as unknown[]) : [];
    items.push(...list);
    const hasMore = r.data[hasMoreKey];
    const nextCursor = r.data[cursorField];
    if (!list.length || hasMore === 0 || hasMore === false || hasMore === undefined || hasMore === null) break;
    cursor = typeof nextCursor === 'number' || typeof nextCursor === 'string' ? nextCursor : Number(cursor) + list.length;
    await sleep(220); // 翻页小睡：像真人·防风控（170 个视频量级也绝不狂轰接口）
  }
  return { items, pages: maxPages };
}

/** 主流程：抓一个抖音博主「全部视频的全部评论」，逐视频落 markdown + 汇总。
 *  两段式（用户 2026-07-21）：includeReplies=false＝**只抓一级评论**（纯接口批量、快而稳）→ 出结果给用户确认；
 *  includeReplies=true＝**补抓二级回复**（逐条翻 reply/list）——每个视频的一级评论在 phase1 已随 <md>.json 状态落盘，
 *  phase2 读状态补二级、绝不重抓一级（repliesDone=true 的更绝不重复抓）。 */
export async function runDyCrawl(
  manager: BrowserManager,
  opts: { homeUrl: string; destDir: string; maxVideos?: number; blogger?: string; includeReplies?: boolean },
  emit: Emit,
): Promise<DyCrawlSummary> {
  const includeReplies = opts.includeReplies === true;
  const homeUrl = String(opts.homeUrl || '').trim();
  const destDir = String(opts.destDir || '').trim();
  const fail = (error: string): DyCrawlSummary => ({ ok: false, homeUrl, blogger: opts.blogger || '', dir: destDir, videosTotal: 0, videosDone: 0, videosSkipped: [], commentsTotal: 0, mergedFile: '', error });
  if (!/^https?:\/\//i.test(homeUrl)) return fail('博主主页地址只支持 http(s)');
  if (!destDir) return fail('缺少保存目录');
  // ★T106·SSRF 二道闸（执行器自洽，别把安全全押在路由层）：本函数内三处 manager.navigate 的目标都由
  //   `new URL(homeUrl).origin` 拼出、与 homeUrl **同主机**，故只需在此判一次 homeUrl，后面天然同结论。
  //   assertAgentNavigable 放行环回（127.0.0.1/localhost），仿真站/本地镜像站的既有用法一字不减。
  const navOk = assertAgentNavigable(homeUrl);
  if (!navOk.ok) return fail(navOk.error);

  // ① 开主页、拿到 sec_uid 与博主名，并旁听视频列表接口形状
  emit({ type: 'progress', stage: '打开博主主页，摸清接口', homeUrl });
  const origin = new URL(homeUrl).origin; // 接口一律打到主页所在站点（仿真平台/镜像站同一打法·绝不写死 douyin.com）
  await manager.netCaptureStart('aweme/v1/web'); // 先开抓包再导航——页面首屏自己发的接口请求一条不漏（晚了会漏掉首屏那批·作品少的博主靠它摸接口）
  const nav = await manager.navigate(homeUrl);
  await sleep(2500);
  await manager.scrollBy(1200).catch(() => {});
  await sleep(1800);
  const finalUrl = nav.url || homeUrl;
  // ★防抓错人（用户 2026-07-21 真机坑「把自己账号下面的视频评论也抓进去了」）：sec_uid 只从**权威处**认——
  //   ①输入/最终地址里的真 uid（且两者必须一致：链接失效被顶到别人/自己主页时如实中止、绝不顺着错页面抓）
  //   ②og:url canonical / 页面路由数据（/user/self 自己主页不跳转时救场）——**任意锚点链接绝不作数**（那是别人的主页，认错就把别人抓进来了）。
  const wantUid = dyExtractSecUid(homeUrl);
  const landUid = dyExtractSecUid(finalUrl);
  let secUid = '';
  if (wantUid && landUid && wantUid !== landUid) {
    return fail(`主页没打开对：给的链接是 ${wantUid.slice(0, 12)}…，打开的却是 ${landUid.slice(0, 12)}… 的主页（链接可能失效/被顶到了别的页面）——绝不错抓，请核对链接或先在面板里手动打开一次`);
  }
  secUid = landUid || wantUid;
  if (!secUid) {
    const probe = await manager.evalJs(`(()=>{
      const og=(document.querySelector('meta[property="og:url"]')||{}).content||'';
      const m=og.match(/\\/user\\/([A-Za-z0-9_-]{8,})/);
      if(m&&m[1]!=='self')return m[1];
      const el=document.querySelector('link[rel="canonical"]');
      const m2=((el&&el.href)||'').match(/\\/user\\/([A-Za-z0-9_-]{8,})/);
      if(m2&&m2[1]!=='self')return m2[1];
      const h=document.documentElement.innerHTML;
      const m3=h.match(/"sec_uid"\\s*:\\s*"([A-Za-z0-9_-]{8,})"/);
      if(m3)return m3[1];
      const m4=h.match(/"secUid"\\s*:\\s*"([A-Za-z0-9_-]{8,})"/);
      return m4?m4[1]:'';
    })()`, 15000);
    secUid = (probe.result || '').trim().replace(/^"|"$/g, '');
  }
  if (!secUid) return fail(`没能从主页地址认出博主标识（最终地址：${finalUrl}）——请确认给的是「抖音博主主页」链接、且主页能正常打开`);
  const st = await manager.status().catch(() => ({ title: '' }));
  const blogger = (opts.blogger || '').trim() || String(st.title || '').split('-')[0].trim() || secUid.slice(0, 12);
  // ★真机实证：默认精简参数模板优先（已验证免签名可用）；抓包摸到的「页面同款全参数」模板去签名后重放反而易触发 HTML 挑战页——只作兜底。
  const postTpl = DY_DEFAULTS.postList;

  // ② 翻完全部视频（游标分页·dedupe 按 aweme_id）
  emit({ type: 'progress', stage: '翻页拿全部视频', secUid });
  await sleep(2200); // 起手缓一拍：开页+滚动刚发过一波请求，紧接着重放同接口易被抖音甩 HTML 挑战页（真机实证·窗口期约 1 分钟）
  const postRes = await paginate(manager, postTpl, { sec_user_id: secUid }, 'max_cursor', 'aweme_list', 'has_more', 400, origin, DY_MAPS.postList);
  if (!postRes.items.length && postRes.error) return fail(`视频列表取不到（${postRes.error}）——请确认浏览器里已登录抖音、且这位博主的主页能打开`);
  const seenV = new Set<string>();
  const videos: DyVideo[] = [];
  for (const raw of postRes.items) {
    const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const id = String(o.aweme_id ?? '').trim();
    if (!id || seenV.has(id)) continue;
    seenV.add(id);
    const stats = (o.statistics && typeof o.statistics === 'object' ? o.statistics : {}) as Record<string, unknown>;
    videos.push({
      awemeId: id,
      title: dySafeName(String(o.desc ?? '').trim() || id),
      commentCount: Math.max(0, Number(stats.comment_count ?? 0) || 0),
    });
  }
  const limited = opts.maxVideos && opts.maxVideos > 0 ? videos.slice(0, opts.maxVideos) : videos;
  emit({ type: 'progress', stage: `共 ${videos.length} 个视频${limited.length < videos.length ? `（本次只抓前 ${limited.length} 个）` : ''}，开始逐个抓评论`, videosTotal: limited.length });

  // ②b 打开第一个视频页（让页面自己把评论接口请求发出来供排障参考；评论模板用真机实证可用的默认精简参数·抓包模板不覆盖）
  const commentTpl: { apiPath: string; params: Record<string, string> } = DY_DEFAULTS.commentList;
  if (limited.length) {
    try {
      await manager.netCaptureStart('comment/list');
      await manager.navigate(`${origin}/video/${limited[0].awemeId}`);
      await sleep(2600);
      await manager.netCaptureStop().catch(() => {});
    } catch { /* 旁听失败不挡·用默认接口形状 */ }
  }

  // ③ 逐视频：两段式（用户 2026-07-21）——phase1 只翻一级评论（纯接口·快而稳）落 md + 状态 json；
  //   phase2（includeReplies）读状态 json、对有回复的一级评论逐条翻二级回复补进 md（失败段不连累整条）。
  fs.mkdirSync(destDir, { recursive: true });
  const mdDir = path.join(destDir, '评论-md');
  fs.mkdirSync(mdDir, { recursive: true });
  const skipped: string[] = [];
  const skippedV: { v: DyVideo; file: string; stateFile: string; withReplies: boolean }[] = []; // 失败视频留档（收尾补抓一轮·不轻易放弃）
  let done = 0;
  let commentsTotal = 0;
  for (let i = 0; i < limited.length; i++) {
    const v = limited[i];
    const file = path.join(mdDir, `${String(i + 1).padStart(3, '0')}-${dySafeName(v.title)}-${v.awemeId}.md`);
    const stateFile = file.replace(/\.md$/, '.json');
    // —— phase2：读一级状态补二级回复（不重抓一级）——
    if (includeReplies) {
      let st: { comments: DyComment[]; repliesDone?: boolean } | null = null;
      try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { comments: DyComment[]; repliesDone?: boolean }; } catch { st = null; }
      if (st && st.repliesDone) {
        done += 1;
        emit({ type: 'progress', stage: `(${done}/${limited.length}) 二级已抓过·跳过：${v.title}`, cached: true });
        continue;
      }
      if (!st && fs.existsSync(file)) {
        done += 1; // 有 md 没状态（旧版产物）→ 不重复抓一级，如实跳过补二级
        emit({ type: 'progress', stage: `(${done}/${limited.length}) 无一级状态·跳过补二级：${v.title}`, cached: true });
        continue;
      }
      if (!st && !fs.existsSync(file)) {
        // 一级都没抓过：phase2 先按一级流程补上（一级+二级一次抓全）
        const ok = await crawlOneVideo(v, file, stateFile, true);
        if (ok === null) { skipped.push(v.title); skippedV.push({ v, file, stateFile, withReplies: true }); emit({ type: 'progress', stage: `(${done}/${limited.length}) 抓取失败·跳过：${v.title}`, failed: true }); continue; }
        commentsTotal += ok;
        done += 1;
        emit({ type: 'progress', stage: `(${done}/${limited.length}) ${v.title}（含二级）已存`, commentsTotal });
        continue;
      }
      // 有一级状态：补二级回复（抓包+确定性展开·直连 reply/list 会挂起超时已弃）
      const comments = st!.comments;
      await collectRepliesViaExpand(v, comments);
      const deduped = dyDedupe(comments);
      fs.writeFileSync(file, dyVideoMarkdown(v, deduped), 'utf8');
      fs.writeFileSync(stateFile, JSON.stringify({ video: v, comments: deduped, repliesDone: true }), 'utf8');
      commentsTotal += deduped.reduce((n, c) => n + c.replies.length, 0);
      done += 1;
      emit({ type: 'progress', stage: `(${done}/${limited.length}) ${v.title}：二级回复已补全`, commentsTotal });
      continue;
    }
    // —— phase1：只抓一级评论（纯接口·快而稳）——
    if (fs.existsSync(file)) {
      // 断点续抓：已落过的不重抓（重复跑绝不重复抓——用户「重复抓取」的另一根治）
      done += 1;
      emit({ type: 'progress', stage: `(${done}/${limited.length}) 已有·跳过：${v.title}`, cached: true });
      continue;
    }
    const got = await crawlOneVideo(v, file, stateFile, false);
    if (got === null) {
      skipped.push(v.title);
      skippedV.push({ v, file, stateFile, withReplies: false });
      emit({ type: 'progress', stage: `(${done}/${limited.length}) 抓取失败·跳过：${v.title}`, failed: true });
      continue; // 失败段不连累整条
    }
    commentsTotal += got;
    done += 1;
    emit({ type: 'progress', stage: `(${done}/${limited.length}) ${v.title}：一级评论已存`, commentsTotal });
  }

  // 失败视频收尾补抓一轮（失败段不连累整条·但也不轻易放弃）：隔一会儿再试一次（多半是刚被限流），成了照样落盘、从跳过名单里划掉
  if (skippedV.length) {
    emit({ type: 'progress', stage: `失败视频补抓一轮（${skippedV.length} 个）` });
    for (let i = skippedV.length - 1; i >= 0; i--) {
      const f = skippedV[i];
      await sleep(1600);
      const got = await crawlOneVideo(f.v, f.file, f.stateFile, f.withReplies);
      if (got !== null) {
        skippedV.splice(i, 1);
        const ti = skipped.indexOf(f.v.title);
        if (ti >= 0) skipped.splice(ti, 1);
        commentsTotal += got;
        done += 1;
        emit({ type: 'progress', stage: `(${done}/${limited.length}) 补抓成功：${f.v.title}`, commentsTotal });
      }
    }
  }

  /** 抖音二级/三级回复收集（★用户 2026-07-21 真机实证：reply/list 无签名直连会**挂起超时**——
   *  与他真机痛点「抖音二级评论接口在抓取过程中持续超时」同一回事。故二级改走「抓包自现＋确定性展开」：
   *  打开视频页，确定性点「展开回复 / 展开更多回复」，页面自己带着签名发 reply/list——
   *  我们只把响应接住：从请求 URL 认父评论 id（comment_id=）、从响应体收评论（按 cid 去重·三级靠同一映射续上）。 */
  async function collectRepliesViaExpand(v: DyVideo, comments: DyComment[]): Promise<void> {
    if (!comments.some((c) => c.replyTotal > 0)) return; // 这个视频没有带回复的评论·不点开视频页
    const byCid = new Map<string, DyComment>();
    const indexAll = (cs: DyComment[]): void => { for (const c of cs) { byCid.set(c.cid, c); indexAll(c.replies); } };
    indexAll(comments);
    const seen = new Set<string>();
    const tops = comments.map((c) => ({ cid: c.cid, key: c.text.slice(0, 18) })).filter((t) => t.key.length >= 6);
    /** 内联回复提取（评论区虚拟化渲染：只有当前视口附近的块在 DOM 里——必须每滚一屏就地提一屏，滚完再提早就没了）。 */
    const harvestDom = async (): Promise<number> => {
      const tops2 = tops.filter((t) => !t.cid.startsWith('__done__'));
      if (!tops2.length) return 0;
      let added = 0;
      try {
        const domOut = await manager.evalJs(`(()=>{
          const T = document.body.innerText||'';
          const TOP = ${JSON.stringify(tops2)};
          const blocks = [];
          for (const t of TOP) { const i = T.indexOf(t.key); if (i >= 0) blocks.push({ cid: t.cid, key: t.key, i }); }
          blocks.sort((a, b) => a.i - b.i);
          const out = [];
          for (let b = 0; b < blocks.length; b++) {
            const from = blocks[b].i + blocks[b].key.length;
            const to = (b + 1 < blocks.length) ? blocks[b + 1].i : T.length;
            const seg = T.slice(from, to);
            const parts = seg.split('分享\\n回复').map((s) => s.trim()).filter(Boolean);
            for (let k = 1; k < parts.length; k++) {
              const lines = parts[k].split('\\n').map((s) => s.trim()).filter(Boolean);
              if (lines.length < 3) continue;
              const ti = lines.findIndex((l) => /(秒|分钟|小时|天|周|月|年)前|^\\d{4}-\\d{2}-\\d{2}/.test(l));
              if (ti <= 0) continue;
              const nick = lines[0];
              const text = lines.slice(1, ti).filter((l) => l !== '...' && l !== '作者').join(' ').trim();
              if (nick && text && nick.length <= 30) out.push({ cid: blocks[b].cid, nickname: nick, text }); // engineerin-08：不再截 200 字（文本本就在内存，截断=丢字）
            }
          }
          return JSON.stringify(out);
        })()`, 20000);
        const domReplies = JSON.parse(domOut.result || '[]') as { cid: string; nickname: string; text: string }[];
        const byCid2 = new Map(comments.map((c) => [c.cid, c] as [string, DyComment]));
        for (const r of domReplies) {
          const parent = byCid2.get(r.cid);
          if (!parent) continue;
          // 块边界靠一级评论文本认·短评论（<6 字）当不了边界会被误当回复——凡是「文本命中任意一级评论」的绝不是回复（真机实证误收）
          if (comments.some((c) => c.text === r.text || (c.text.length >= 6 && r.text.startsWith(c.text.slice(0, 18))))) continue;
          const cid = `${parent.cid}-dom-${r.nickname}-${r.text.slice(0, 24)}`;
          if (seen.has(cid) || parent.replies.some((x) => x.nickname === r.nickname && x.text === r.text)) continue;
          seen.add(cid);
          parent.replies.push({ cid, nickname: r.nickname, text: r.text, digg: 0, time: '', replyTotal: 0, replies: [] });
          added += 1;
        }
      } catch { /* DOM 提取失败不挡 */ }
      return added;
    };
    const harvest = async (): Promise<number> => {
      const cap = await manager.netCaptureRead('comment/list/reply', 200).catch(() => ({ items: [] as { url: string; body: string }[] }));
      let added = 0;
      for (const it of cap.items || []) {
        const mm = /comment_id=([^&]+)/.exec(it.url); // 父评论 id 从请求 URL 认（真实 cid 是数字·但别按 \d+ 卡死）
        const parent = mm ? byCid.get(mm[1]) : undefined;
        if (!parent) continue;
        let data: Record<string, unknown> = {};
        try { data = JSON.parse(it.body) as Record<string, unknown>; } catch { continue; }
        const list = Array.isArray(data.comments) ? (data.comments as unknown[]) : [];
        for (const raw of list) {
          const r = dyNormalizeComment(raw, parent.cid);
          if (!r || seen.has(r.cid)) continue;
          seen.add(r.cid);
          parent.replies.push(r);
          byCid.set(r.cid, r); // 三级的父也入册（抓到二级的「展开 N 条回复」时 comment_id=二级 cid·同一映射续上）
          added += 1;
        }
      }
      return added;
    };
    await manager.netCaptureStart('comment/list/reply');
    try {
      await manager.navigate(`${origin}/video/${v.awemeId}`);
      await sleep(2200);
      // 逐轮：先收新到的→往下滚一截（评论区懒加载·不滚「展开N条回复」按钮根本不进 DOM·真机实证）→真实鼠标点一个展开→再收；
      //   一轮颗粒无收且没得点就停（有界 12 轮）
      for (let round = 0; round < 12; round++) {
        const added1 = await harvest();
        const addedDom1 = await harvestDom(); // 内联回复就地提（虚拟化·每滚一屏提一屏）
        await manager.scrollBy(900).catch(() => {});
        await sleep(900);
        const addedDom2 = await harvestDom();
        // 找一个还没点过的展开按钮（先滚到它中央·再真实鼠标点；点过的打 data-owlc 记号绝不重复点）
        const found = await manager.evalJs(`(()=>{const es=[...document.querySelectorAll('div,span,a,button,p')].filter(e=>/^(展开\\d+条回复|展开更多回复|查看更多回复)$/.test((e.innerText||'').trim())&&e.offsetParent!==null&&!e.dataset.owlc);if(!es.length)return 'none';es[0].dataset.owlc='1';es[0].scrollIntoView({block:'center'});return (es[0].innerText||'').trim();})()`, 15000);
        const label = (found.result || '').trim();
        if (!label || label === 'none') {
          if (added1 + addedDom1 + addedDom2 === 0) break;
          continue;
        }
        await manager.clickText(label.slice(0, 24)).catch(() => {}); // 真实鼠标点（JS .click() 抖音不响应·已实证）
        await sleep(2000 + Math.floor(Math.random() * 800)); // 像真人·防批量点击触发人机验证
        // 人机验证探测（真机实证：批量点击会触发抖音验证码）——出了就如实告知、停下来请用户去面板点一下，绝不硬闯
        const cap = await manager.evalJs(`(()=>{const t=(document.body.innerText||'')+(((document.querySelector('iframe[src*=captcha]')||{}).src)||'');return /captcha|验证中心|点击两个形状|拖动下方滑块|按住滑块/.test(t)?'CAPTCHA':''})()`, 10000);
        if ((cap.result || '') === 'CAPTCHA') {
          emit({ type: 'progress', stage: `抖音出了人机验证——请到右侧浏览器面板里点一下验证再继续（本视频二级回复先抓到这里）`, captcha: true });
          break;
        }
        const added2 = await harvest();
        if (added1 + addedDom1 + addedDom2 + added2 === 0 && round >= 2) break; // 前两轮宽容（首屏可能要时间出按钮）
      }
    } finally {
      await manager.netCaptureStop().catch(() => {});
    }
  }

  /** 抓一个视频的一级评论（含可选二级）并落 md+状态 json；返回抓到的评论数（**失败返回 null**——0 条评论是正常结果·绝不能误判失败）。 */
  async function crawlOneVideo(v: DyVideo, file: string, stateFile: string, withReplies: boolean): Promise<number | null> {
    const cRes = await paginate(manager, commentTpl, { aweme_id: v.awemeId }, 'cursor', 'comments', 'has_more', 300, origin, DY_MAPS.commentList);
    if (cRes.error && !cRes.items.length) return null;
    let comments: DyComment[] = [];
    for (const raw of cRes.items) {
      const c = dyNormalizeComment(raw, v.awemeId);
      if (c) comments.push(c);
    }
    if (withReplies) {
      await collectRepliesViaExpand(v, comments); // 补二级（抓包+确定性展开·直连 reply/list 会挂起超时已弃）
    }
    comments = dyDedupe(comments);
    fs.writeFileSync(file, dyVideoMarkdown(v, comments, !withReplies), 'utf8'); // 一阶段（二级未抓）对账按「标称含回复」如实注明、绝不出⚠误报
    fs.writeFileSync(stateFile, JSON.stringify({ video: v, comments, repliesDone: withReplies }), 'utf8');
    return comments.length + comments.reduce((n, c) => n + c.replies.length, 0);
  }

  // ④ 汇总：以落盘的逐份 md 为唯一来源（含断点续抓跳过的那些），拼一份总 md
  const files = fs.readdirSync(mdDir).filter((f) => f.endsWith('.md')).sort();
  // 评论总数按落盘状态 json 重算（二阶段绝不能只报「这次新增的回复数」——那是口径错误·总数才诚实）
  let recounted = 0;
  for (const f of files) {
    try {
      const st = JSON.parse(fs.readFileSync(path.join(mdDir, f.replace(/\.md$/, '.json')), 'utf8')) as { comments?: DyComment[] };
      recounted += dyCountDeep(st.comments || []);
    } catch { /* 老 md 无状态·按 0 计 */ }
  }
  if (recounted > 0) commentsTotal = recounted;
  const mergedFile = path.join(destDir, '全部评论汇总.md');
  const toc = files.map((f, i) => `${i + 1}. ${f.replace(/\.md$/, '')}`).join('\n');
  const body = files.map((f) => fs.readFileSync(path.join(mdDir, f), 'utf8')).join('\n---\n\n');
  const warnN = (body.match(/对账提醒/g) || []).length; // 漏抓对账：实抓明显少于平台标称的视频数（各篇内已标注·汇总头一眼可见）
  fs.writeFileSync(mergedFile, `# ${blogger} · 全部视频评论汇总\n\n- 博主主页：${homeUrl}\n- 视频份数：${files.length}\n- 评论已全部按 id 去重\n- 漏抓对账：${warnN ? `其中 ${warnN} 个视频实抓数明显少于平台标称（各篇内已标注·可能被限流/折叠·建议隔段时间补抓）` : '实抓与平台标称基本相符'}\n\n## 目录\n\n${toc}\n\n---\n\n${body}`, 'utf8');
  log.info(`抖音评论抓取完成：${blogger} 视频 ${done}/${limited.length} 评论 ${commentsTotal}（跳过 ${skipped.length}）→ ${mergedFile}`);
  return {
    ok: true,
    homeUrl,
    blogger,
    dir: destDir,
    videosTotal: limited.length,
    videosDone: done,
    videosSkipped: skipped,
    commentsTotal,
    mergedFile,
  };
}

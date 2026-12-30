import { Router, type Request, type Response, type NextFunction } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { internalTokenOk } from '../core/internal-token.js'; // 2026-09-21 同机内部令牌校验抽成唯一真源（知识库内部接口共用）
import { getAuth } from '../auth/middleware.js';
import { createLogger } from '../core/logger.js';
import { checkWrite } from '../core/path-guard.js';
import { authorizeHttpFile } from '../core/http-file-auth.js';
import { isPublicMode } from '../config/paths.js';
import { resolveDeliveryDir } from '../chat/delivery.js';
import { safeSeg } from '../core/strbits.js';
import type { BrowserManager } from './manager.js';
import type { HarvestStore } from './harvest.js';
import { runDyCrawl } from './dycrawl.js';
import { runKsCrawl } from './kscrawl.js';
import { assertAgentNavigable } from '../bigdata/store.js';

const log = createLogger('browser');

/**
 * 篇18 §6「内置浏览器」API —— 高危能力（能开任意网页、后续还能点/输）。用户 2026-06-23 起做成**可在「用户管理」里按账号授予的「操作浏览器」权限（browser）**：管理员 或 被显式授予该权限的账号可用，其余 403。
 *   POST /navigate { url }   打开网址（只许 http/https）→ {url,title}
 *   GET  /screenshot         当前画面 PNG（右侧面板轮询呈现；前端带 token fetch 成 blob，不走 <img src> 以免 token 进 URL）
 *   GET  /status             {up,url,title}
 *   POST /scroll  { dy }     滚动（像素，正=下/负=上）
 *   POST /close              关掉浏览器、释放资源
 */
// 同机内部可信调用（引擎驱动浏览器）：带正确 X-OwlAgent-Internal 头即放行（无需登录态）——校验在 core/internal-token.ts（唯一真源）。

// 门禁：内部令牌（引擎·同机）或 登录且（管理员 或 被授予「操作浏览器」权限）。attachAuth 已全局注入 res.locals.auth，直接读 getAuth。
function gate(req: Request, res: Response, next: NextFunction): void {
  if (internalTokenOk(req)) {
    next();
    return;
  }
  const a = getAuth(res);
  if (!a) {
    res.status(401).json({ error: '未登录或登录已过期' });
    return;
  }
  if (a.role !== 'admin' && !a.permissions.browser) {
    res.status(403).json({ error: '没有「操作浏览器」权限（请管理员在用户管理里授予）' });
    return;
  }
  next();
}

// ★2026-09-24 自检 T05：AI（内部令牌）驱动内置浏览器时，OwlAgent 自己的管理界面只许看、不许动手。
//   病根：本机版前端没登录会自动领管理员会话，内置浏览器打开 127.0.0.1:<本机端口> 就是管理员身份——网页里若藏着
//   恶意指令，AI 可能被诱导去点「删除 / 保存设置」、执行脚本、甚至把本机接口返回的登录凭证读进上下文。
//   人工在面板里操作不受任何影响（不带内部令牌）；AI 看界面、读页面文字照旧可以（能力不降，只收动手与读凭证两处）。
const SELF_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', '0.0.0.0']);
/** AI 在本产品界面上不许做的动作（点 / 填 / 选 / 按键 / 插文字 / 执行脚本 / 截网络包 / 抓取）。 */
export const SELF_ACT = new Set(['/click', '/mouse', '/clicktext', '/type', '/choose', '/key', '/insert', '/eval', '/capture', '/dycrawl']);
/** 读页面的端点：本产品界面照读，只有「本机接口返回的内容」不给读（里面可能有登录凭证）。 */
export const SELF_VIEW = new Set(['/text', '/links', '/fields', '/selects', '/screenshot']);

/** 这个地址是不是本产品自己（本机回环地址 + 本后端端口）。认不出一律算「不是」（不误伤外站）。 */
export function isSelfOrigin(url: string, selfPort: number): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (!SELF_HOSTS.has(u.hostname)) return false;
    return Number(u.port || (u.protocol === 'https:' ? 443 : 80)) === selfPort;
  } catch {
    return false;
  }
}

/** 本产品的接口地址（/api/…）：返回的是数据不是界面，可能带登录凭证。 */
export function isSelfApi(url: string, selfPort: number): boolean {
  if (!isSelfOrigin(url, selfPort)) return false;
  try {
    return new URL(url).pathname.toLowerCase().startsWith('/api/');
  } catch {
    return false;
  }
}

export const SELF_ACT_DENIED =
  '这是 OwlAgent 自己的管理界面：AI 只能看、不能在里面点按钮 / 填表 / 执行脚本（防网页里的恶意指令借 AI 之手改设置、删数据）。要改设置请用对应的工具，或请用户在面板里自己操作。';
export const SELF_API_DENIED =
  '这是 OwlAgent 本机接口的返回内容（里面可能有登录凭证），不给 AI 打开和读取。要查系统状态（版本、运行状况、报错、各模型快慢、数据健康）请用「系统体检」工具 system_checkup（管理员可用）；用不了就请用户到「运行日志」和「设置 → 关于」里看。';

/** AI 在当前页上做 p 这件事放不放行：返回拒绝原因，放行返回 null。 */
export function selfOriginVerdict(p: string, currentUrl: string, selfPort: number): string | null {
  if (!isSelfOrigin(currentUrl, selfPort)) return null;
  if (SELF_ACT.has(p)) return SELF_ACT_DENIED;
  if (SELF_VIEW.has(p) && isSelfApi(currentUrl, selfPort)) return SELF_API_DENIED;
  return null;
}

/**
 * ★T106·公开模式下「视频评论抓取」的落点计算（纯函数·可单测）：
 *   `<交付夹>/视频评论/<主页主机名>-<homeUrl 的 sha1 前 8 位>`。
 * 两条硬要求都靠它保住：
 *   ① **确定性**——同一个博主主页永远算出同一个目录，故 dycrawl「已落过的视频跳过」的断点续抓一字不减；
 *   ② **一博主一目录**——汇总时是把 `<destDir>/评论-md` 整目录 readdir 后合并的，多个博主共用一个目录
 *      会把别人的视频并进本次汇总、`全部评论汇总.md` 还会被后一次覆盖（那才是真的数据串台）。
 */
export function crawlOutDirFor(baseDir: string, homeUrl: string): string {
  let host = 'site';
  try {
    host = new URL(homeUrl).hostname || 'site';
  } catch {
    host = 'site'; // 地址不成形也照样算得出确定性落点（真正的地址校验在上游 SSRF 闸与爬虫内）
  }
  const fp = createHash('sha1').update(homeUrl).digest('hex').slice(0, 8);
  return path.join(baseDir, '视频评论', `${safeSeg(host, 'site')}-${fp}`);
}

/** T105 · 路由依赖（全部可选：既有两参调用逐字不动、行为零回归）。 */
export interface BrowserRouterDeps {
  /** 内部令牌（引擎）调用带 `X-OwlAgent-Job` 头 → 反查这轮作业归谁。返回 null＝查不到（一律不认，绝不猜）。 */
  resolveJobWorkspace?: (jobId: string) => { username: string; workspaceKey: string } | null;
  /** 本后端端口（认「本产品自己的页面」用）。不传＝按 OWLAGENT_PORT，缺省 8787。 */
  selfPort?: number;
}

/**
 * T105 · 采集仓 / 浏览器实例的「这是谁」：
 *  · 本地模式（非 OWLAGENT_PUBLIC_MODE=1）→ 恒返回 ''（不分区、逐字节零回归，本地用户永远看得见自己所有的采集件、
 *    浏览器也永远不会被「占用者」挡住）；
 *  · 公开模式 + 内部令牌（引擎同机调用）→ **只认 X-OwlAgent-Job 头**，由后端自己反查身份；
 *    ★这个头只在**带对内部令牌**时才被采信——登录会话再怎么伪造它也一概不看（否则任何同事拿到别人的
 *      作业号就能越权读写别人的采集仓）；
 *  · 公开模式 + 登录会话 → 账号名；管理员另可带 `?owner=<账号>` 接管（T102「管理员全权」口径不缩水）；
 *  · 公开模式 + 既无内部令牌又无登录态 → 401。
 * ★分区键刻意用**账号名**而非 workspaceKey：W10 的安全要求是「任一客户账号不能读他人数据」，账号级已足额；
 *   按角色键分会让同一个人「换个角色就看不见自己昨天的采集仓、断点续抓从零重来」＝白扔已抓的几十万字（铁律 0）。
 */
function harvestScope(
  req: Request,
  res: Response,
  deps: BrowserRouterDeps,
): { ok: true; ws: string; wsKey: string; admin: boolean } | { ok: false; status: number; error: string } {
  if (!isPublicMode()) return { ok: true, ws: '', wsKey: '', admin: false };
  if (internalTokenOk(req)) {
    const jid = String(req.header('x-owlagent-job') || '').trim();
    const own = jid && deps.resolveJobWorkspace ? deps.resolveJobWorkspace(jid) : null;
    if (own?.username) return { ok: true, ws: own.username, wsKey: own.workspaceKey || own.username, admin: false };
    return { ok: false, status: 401, error: '这轮任务没有可核实的归属（公开模式下采集仓与浏览器按账号隔离，需随作业下发身份）' };
  }
  const a = getAuth(res);
  if (!a) return { ok: false, status: 401, error: '未登录或登录已过期' };
  const admin = a.role === 'admin';
  const asked = String((req.query?.owner ?? (req.body as Record<string, unknown> | undefined)?.owner) || '').trim();
  if (asked && admin) return { ok: true, ws: asked, wsKey: asked, admin }; // 管理员接管他人采集仓：能力不缩水
  return { ok: true, ws: a.username, wsKey: a.workspaceKey || a.username, admin };
}

// T105 · 内置浏览器实例的空闲自动释放门槛：占用者连续这么久没动手，下一位（含 AI）就能接手。
//   ★这条是「别人在用你就干不了活」的解药，不是可有可无的优化：没有它，谁开了一次网页就把全站的浏览器锁死了。
const OWNER_IDLE_MS = 10 * 60 * 1000;
// 「会动手 / 会改变当前页」的端点：命中即**认领 / 续占**实例。
const OWN_ACT = new Set(['/navigate', '/nav', '/scroll', '/click', '/mouse', '/clicktext', '/type', '/choose',
  '/wheel', '/key', '/insert', '/eval', '/capture', '/dycrawl', '/close', '/mode']);
// 「只看当前页」的端点：要占用者身份才看得到（画面/正文/可点元素都是占用者的私料），但**不认领也不续期**——
//   否则谁把面板挂着轮询截图，就等于把实例一直占住，别人永远轮不到。
const OWN_VIEW = new Set(['/screenshot', '/text', '/links', '/fields', '/selects']);

export function createBrowserRouter(manager: BrowserManager, harvest: HarvestStore, deps: BrowserRouterDeps = {}): Router {
  const r = Router();
  r.use(gate);
  const selfPort = deps.selfPort ?? Number(process.env.OWLAGENT_PORT || 8787);
  r.use(function selfOriginGate(req, res, next) {
    if (!internalTokenOk(req) || !(SELF_ACT.has(req.path) || SELF_VIEW.has(req.path))) {
      next();
      return;
    }
    const why = selfOriginVerdict(req.path, manager.currentUrl?.() || '', selfPort);
    if (why) {
      log.warn(`拦下 AI 在 OwlAgent 自己界面上的动作：${req.path}`);
      res.status(403).json({ error: why });
      return;
    }
    next();
  });

  /**
   * ★T105 · 公开模式「实例占用者」约束（本地模式一律直接 next()、行为逐字节不变）。
   * 为什么不是只锁 /capture、/close、/mode 三处：真正的泄漏面是 /screenshot、/text、/links、/fields、/selects、
   *   /eval、/dycrawl——它们直接把**占用者当前页的内容**吐给任何有「操作浏览器」权限的人。只锁那三个＝门开着装了把锁。
   * 不弱化的三条出路（绝不是「别人在用你就干不了活」）：
   *   ① 占用者空闲满 10 分钟自动释放，下一位自动轮到；
   *   ② 管理员随时接管（T102「管理员全权」不缩水）；
   *   ③ 被挡住的一方拿到的是 202 + 「还要等多久」+ 排队提示，而不是一句冷冰冰的拒绝；截图走 409（前端本就把 409 当「暂无画面」静默跳过）。
   */
  r.use((req, res, next) => {
    if (!isPublicMode()) {
      next();
      return;
    }
    const p = req.path;
    const act = OWN_ACT.has(p);
    const view = OWN_VIEW.has(p);
    if (!act && !view) {
      next(); // /status、/harvest/* 等：不碰当前页内容，或另有自己的账号分区
      return;
    }
    if (req.method === 'GET' && p === '/mode') {
      next(); // 只回 headed/up 两个开关位，不含任何页面内容
      return;
    }
    const sc = harvestScope(req, res, deps); // 与采集仓同一把尺（同一逻辑只留一处）
    if (!sc.ok) {
      res.status(sc.status).json({ error: sc.error });
      return;
    }
    if (sc.admin) {
      // 管理员恒放行。★接管只在**真动手**时发生：管理员光看画面（面板每几百毫秒轮询一次 /screenshot）
      //   若也算接管，就会把正在干活的同事一遍遍踢下来——那是弱化能力，不是全权。
      if (act) {
        manager.releaseOwner();
        manager.claimOwner(sc.ws, OWNER_IDLE_MS);
      }
      next();
      return;
    }
    if (act ? manager.claimOwner(sc.ws, OWNER_IDLE_MS) : !manager.isOwnedByOther(sc.ws, OWNER_IDLE_MS)) {
      next();
      return;
    }
    const waitMs = Math.max(0, OWNER_IDLE_MS - manager.ownerInfo().idleMs);
    const msg = `内置浏览器正被另一位同事使用，已为您排队：对方停手、或空闲满 ${Math.ceil(OWNER_IDLE_MS / 60000)} 分钟（还剩约 ${Math.ceil(waitMs / 60000)} 分钟）就自动轮到您；急用可请管理员接管。`;
    if (p === '/screenshot') {
      res.status(409).json({ error: '暂无画面（内置浏览器正被另一位同事使用）' });
      return;
    }
    if (p === '/dycrawl') {
      // 抓取是 NDJSON 流式：排队这句**必须按 NDJSON 吐一行**（含结尾换行），否则引擎那头按行读根本读不到，
      //   只会回一句「抓取结束但没拿到结果」再立刻重试——变成空转刷屏，而不是如实告诉用户「在排队、还要等多久」。
      res.status(202);
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.end(JSON.stringify({ type: 'error', queued: true, retryAfterMs: Math.min(15000, waitMs || 15000), freeInMs: waitMs, error: msg }) + '\n');
      return;
    }
    res.status(202).json({
      ok: false,
      queued: true,
      retryAfterMs: Math.min(15000, waitMs || 15000),
      freeInMs: waitMs,
      error: msg,
    });
  });

  // 打开网址：http/https + file:///（编程验证本地网页的正路·用户 2026-07-31「要真实打开 index.html」；
  //   javascript:/data: 等仍一律挡掉）。AI 内部调用先过引擎 fsafety；人工 HTTP 会话的 file:// 在下方过同一文件属主闸。
  r.post('/navigate', async (req, res) => {
    const url = String((req.body as Record<string, unknown>)?.url || '').trim();
    if (!/^(https?:\/\/|file:\/\/\/)/i.test(url)) {
      // file://主机/… 会让这台电脑去连那台主机，网页里的指令能借它往外带信息，所以不放行
      res.status(400).json({ error: /^file:\/\/[^/]/i.test(url)
        ? '网络位置上的网页不能直接打开：请先把这个位置映射成盘符，或把文件复制到本机再打开'
        : '只支持 http(s) 网址或 file:/// 本地文件地址' });
      return;
    }
    const fileVerdict = (candidate: string): { status: number; error: string } | null => {
      if (internalTokenOk(req) || !/^file:\/\/\//i.test(candidate)) return null;
      try {
        const owned = authorizeHttpFile(getAuth(res)!, fileURLToPath(candidate), 'read');
        return owned.ok ? null : { status: 403, error: owned.error };
      } catch {
        return { status: 400, error: '本地文件地址不合法' };
      }
    };
    const initialFileVerdict = fileVerdict(url);
    if (initialFileVerdict) {
      res.status(initialFileVerdict.status).json({ error: initialFileVerdict.error });
      return;
    }
    // SSRF 收口（用户 2026-08-11）：仅对 **AI 驱动**（内部令牌）的 http(s) 导航拦私网/云元数据——防网页里的注入指令
    //   诱导 AI 去探测内网服务；放行环回（AI 跑编程工作台要真开本地 dev server）。人工在面板里手输网址不受限
    //   （同事可能要开内网站点，是本人明确意图、非注入）。
    if (internalTokenOk(req) && isSelfApi(url, selfPort)) {
      log.warn('拦下 AI 打开本机接口地址');
      res.status(403).json({ error: SELF_API_DENIED });
      return;
    }
    if (internalTokenOk(req) && /^https?:\/\//i.test(url)) {
      const verdict = assertAgentNavigable(url);
      if (!verdict.ok) {
        log.warn(`拦截 AI 导航到内网/受限地址：${url.slice(0, 120)}`);
        res.status(400).json({ error: verdict.error });
        return;
      }
    }
    try {
      const s = await manager.navigate(url);
      const finalFileVerdict = fileVerdict(s.url);
      if (finalFileVerdict) {
        await manager.navigate('about:blank').catch(() => undefined);
        res.status(finalFileVerdict.status).json({ error: finalFileVerdict.error });
        return;
      }
      if (internalTokenOk(req) && isSelfApi(s.url, selfPort)) {
        // 外站一跳就跳到了本机接口地址：退回空白页，内容一个字不给（绕过「只查请求地址」的那条缝）
        await manager.navigate('about:blank').catch(() => undefined);
        log.warn('AI 打开的网页跳到了本机接口地址，已退回空白页');
        res.status(403).json({ error: SELF_API_DENIED });
        return;
      }
      res.json({ ok: true, ...s });
    } catch (e) {
      log.warn(`浏览器导航失败：${(e as Error).message}`);
      res.status(502).json({ error: '打开网页失败：' + ((e as Error).message || '未知错误') });
    }
  });

  // 后退 / 前进 / 刷新（面板导航按钮，像真浏览器）。
  r.post('/nav', async (req, res) => {
    const action = String((req.body as Record<string, unknown>)?.action || '');
    try {
      if (action === 'back') await manager.goBack();
      else if (action === 'forward') await manager.goForward();
      else if (action === 'reload') await manager.reload();
      else {
        res.status(400).json({ error: 'action 不合法（back/forward/reload）' });
        return;
      }
      res.json({ ok: true });
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  // 当前画面 PNG（轮询呈现）。
  r.get('/screenshot', async (_req, res) => {
    try {
      const png = await manager.screenshot();
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      res.end(png);
    } catch {
      res.status(409).json({ error: '暂无画面（浏览器未开或正在加载）' });
    }
  });

  // 当前页可见文本（供 AI 读网页——抓评论/读正文的基础）。
  // ★2026-09-12（rpa-browse-03）：offset/max 分页——不带参数时响应与旧版逐字节一致（{ok,text}、10 万字截断）；
  //   带了就按切片返回并多给 total/next_offset，长页后半段读得到（零回归）。
  r.get('/text', async (req, res) => {
    try {
      const q = req.query as { offset?: string; max?: string };
      const hasPaging = q.offset !== undefined || q.max !== undefined;
      const got = await manager.getText(
        hasPaging ? Number(q.offset || 0) : 0,
        hasPaging ? Number(q.max || 100000) : 100000,
      );
      // 看不见的文字（F-05）只在页面上真有时才多带一项 hidden——普通页面响应逐字节照旧。
      //   页面还在变 / 打开后跳了地址（F-09）同样只在真有时才带。
      const hidden = { ...(got.hidden ? { hidden: got.hidden } : {}), ...(got.unstable ? { unstable: true } : {}), ...(got.url ? { url: got.url } : {}) };
      if (!hasPaging) {
        res.json({ ok: true, text: got.text, ...hidden });
        return;
      }
      const nextOffset = Number(q.offset || 0) + got.text.length;
      res.json({
        ok: true,
        text: got.text,
        total: got.total,
        offset: Number(q.offset || 0),
        ...(nextOffset < got.total ? { next_offset: nextOffset } : {}),
        ...hidden,
      });
    } catch {
      res.status(409).json({ error: '暂无内容（浏览器未开或正在加载）' });
    }
  });

  // 本页可点元素的可见文字（供 AI 先看清有哪些能点的、别瞎猜）。
  r.get('/links', async (_req, res) => {
    try {
      res.json({ ok: true, links: await manager.clickables() });
    } catch {
      res.status(409).json({ error: '暂无内容（浏览器未开或正在加载）' });
    }
  });

  // 本页可填的输入框标签（供 AI 填表/搜索前先看清有哪些框能填、各自该填什么、别瞎猜 into；与 /links「有哪些能点」对称）。
  r.get('/fields', async (_req, res) => {
    try {
      res.json({ ok: true, fields: await manager.fillables() });
    } catch {
      res.status(409).json({ error: '暂无内容（浏览器未开或正在加载）' });
    }
  });

  // 本页原生下拉框（<select>）及其选项（供 AI 筛选/排序前先看清有哪些下拉框、各自能选什么，再用 /choose 去选；
  // 原生 <select> 的选项在系统层绘制、DOM 里点不到，故单列一类与 /links、/fields 并列）。
  r.get('/selects', async (_req, res) => {
    try {
      res.json({ ok: true, selects: await manager.selects() });
    } catch {
      res.status(409).json({ error: '暂无内容（浏览器未开或正在加载）' });
    }
  });

  r.get('/status', async (req, res) => {
    try {
      const s = await manager.status();
      // ★T105：公开模式下**当前网址与标题也是占用者的私料**（能看出他在办哪家客户的事）。非占用者仍照旧
      //   看得到「浏览器开着没」——面板的空态/开态判断一点不受影响——但网址与标题一律抹空。
      //   这条刻意不放进占用者中间件：状态查询绝不能被拒（一拒面板就以为浏览器没开），只做减字段。
      if (isPublicMode()) {
        const sc = harvestScope(req, res, deps);
        if (!sc.ok || (!sc.admin && manager.isOwnedByOther(sc.ws, OWNER_IDLE_MS))) {
          res.json({ ...s, url: '', title: '' });
          return;
        }
      }
      res.json(s);
    } catch {
      res.json({ up: false, url: '', title: '' });
    }
  });

  r.post('/scroll', async (req, res) => {
    const dy = Number((req.body as Record<string, unknown>)?.dy);
    if (!Number.isFinite(dy)) {
      res.status(400).json({ error: 'dy 不合法' });
      return;
    }
    try {
      await manager.scrollBy(dy);
      res.json({ ok: true });
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  // 人工像用真浏览器一样操作：点击 / 滚轮 / 键盘 / 直接插入文字（中文/粘贴）。
  r.post('/click', async (req, res) => {
    const b = req.body as Record<string, unknown>;
    const x = Number(b?.x);
    const y = Number(b?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      res.status(400).json({ error: '坐标不合法' });
      return;
    }
    try {
      await manager.click(x, y);
      res.json({ ok: true });
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  // 鼠标按下/移动/松开（拖拽：人工解滑块验证、拖动选择等如实分段转发；按下+松开即一次点击）。
  r.post('/mouse', async (req, res) => {
    const b = req.body as Record<string, unknown>;
    const action = String(b?.action || '');
    const x = Number(b?.x);
    const y = Number(b?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      res.status(400).json({ error: '坐标不合法' });
      return;
    }
    try {
      if (action === 'down') await manager.mouseDown(x, y);
      else if (action === 'move') await manager.mouseMove(x, y);
      else if (action === 'up') await manager.mouseUp(x, y);
      else {
        res.status(400).json({ error: 'action 不合法（down/move/up）' });
        return;
      }
      res.json({ ok: true });
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  // 按可见文字点击（供 AI 点「展开更多回复 / 加载更多 / 链接」等；人工面板用坐标点 /click、/mouse）。
  r.post('/clicktext', async (req, res) => {
    const text = String((req.body as Record<string, unknown>)?.text || '').trim();
    if (!text) {
      res.status(400).json({ error: '缺要点击的文字' });
      return;
    }
    try {
      await manager.clickText(text);
      res.json({ ok: true });
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  // 在输入框里打字（供 AI 搜索 / 填表）：into 定位输入框（placeholder / 角色名），enter 是否回车提交。
  r.post('/type', async (req, res) => {
    const b = req.body as Record<string, unknown>;
    const text = String(b?.text || '');
    try {
      const field = await manager.typeText(text, { enter: !!b?.enter, into: b?.into ? String(b.into) : undefined });
      res.json({ ok: true, field }); // 输进了哪个框（引擎回执据它写明·2026-09-27 本机自检 F-18）
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  // 在原生下拉框里选一个选项（供 AI 操作 省份/城市/行业/排序 等 <select> 筛选）：option＝选项文字（必填），
  // into＝下拉框标签（可选，多个下拉框时精准锁定）。Playwright selectOption 按下标选、派发真实 change 事件。
  r.post('/choose', async (req, res) => {
    const b = req.body as Record<string, unknown>;
    const option = String(b?.option || '').trim();
    if (!option) {
      res.status(400).json({ error: '缺要选择的选项（option）' });
      return;
    }
    try {
      const r2 = await manager.chooseOption(b?.into ? String(b.into) : '', option);
      res.json({ ok: true, ...r2 });
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  r.post('/wheel', async (req, res) => {
    const b = req.body as Record<string, unknown>;
    try {
      await manager.wheel(Number(b?.dx) || 0, Number(b?.dy) || 0);
      res.json({ ok: true });
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  r.post('/key', async (req, res) => {
    const b = req.body as Record<string, unknown>;
    const key = String(b?.key || '');
    if (!key) {
      res.status(400).json({ error: '缺 key' });
      return;
    }
    try {
      await manager.key(key, { ctrl: !!b?.ctrl, shift: !!b?.shift, alt: !!b?.alt, meta: !!b?.meta });
      res.json({ ok: true });
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  r.post('/insert', async (req, res) => {
    const text = String((req.body as Record<string, unknown>)?.text || '');
    try {
      await manager.insertText(text);
      res.json({ ok: true });
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  r.post('/close', async (_req, res) => {
    try {
      await manager.close();
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });

  // 真窗口 / 无窗口模式：GET 看当前；POST 切换（切换会关掉当前浏览器、下次打开按新模式启动；登录态留在 profile 不丢）。
  r.get('/mode', (_req, res) => {
    res.json({ ok: true, ...manager.getMode() });
  });
  r.post('/mode', async (req, res) => {
    const headed = !!(req.body as Record<string, unknown>)?.headed;
    try {
      await manager.setHeaded(headed);
      res.json({ ok: true, headed });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });

  // 在当前页里执行 JS（与控制台同权、绕过 CSP unsafe-eval）：字符串当表达式求值、await Promise。
  // 这是「调用平台自家接口快速取数」的地基（页面同源 fetch + credentials 可用），失败也回 200+{ok:false,error} 让引擎自行决策。
  r.post('/eval', async (req, res) => {
    const b = req.body as Record<string, unknown>;
    const code = String(b?.code || '');
    const raw = Number(b?.timeoutMs);
    const timeoutMs = Number.isFinite(raw) ? Math.min(120000, Math.max(2000, raw)) : 55000;
    try {
      res.json(await manager.evalJs(code, timeoutMs));
    } catch (e) {
      res.status(200).json({ ok: false, error: (e as Error).message || '页面脚本执行失败' });
    }
  });

  // 「抓包自现」：把网页**自己**发出的（含它自家脚本现算签名的）请求所收到的响应悄悄接住——不破签名、只旁听它自己的返回。
  //   action=start { urlIncludes? }  开始接（urlIncludes 只留 URL 含该子串的响应）
  //   action=read  { urlIncludes?, max? }  读回已接住的（默认最近 50、最多 200；不清空缓冲）→ {on,filter,total,items:[{url,status,body}]}
  //   action=stop                    停止（缓冲留着可再 read）→ {total}
  // 纯旁听取数、无对外后果，故与 /eval /text 同属"只读"一类。
  r.post('/capture', async (req, res) => {
    const b = req.body as Record<string, unknown>;
    const action = String(b?.action || '').trim().toLowerCase();
    const urlIncludes = b?.urlIncludes ? String(b.urlIncludes) : undefined;
    try {
      if (action === 'start') {
        await manager.netCaptureStart(urlIncludes);
        res.json({ ok: true });
      } else if (action === 'read') {
        const raw = Number(b?.max);
        const r2 = await manager.netCaptureRead(urlIncludes, Number.isFinite(raw) ? raw : 50);
        res.json({ ok: true, ...r2 });
      } else if (action === 'stop') {
        const r2 = await manager.netCaptureStop();
        res.json({ ok: true, ...r2 });
      } else {
        res.status(400).json({ error: 'action 不合法（start/read/stop）' });
      }
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  // —— 抖音评论「确定性抓取」（用户 2026-07-21「先让浏览器把接口拿到·逐视频落 md·再汇总」）——
  //   NDJSON 流式：{type:'progress',stage}… {type:'done',summary} / {type:'error',error}。
  //   打法：抓包摸清接口 → 页面同源 fetch 按游标翻完（全部视频→逐视频全部评论含二级）→ 按评论 id 去重逐视频落 md → 汇总 md。
  //   逐页小睡像真人防风控；失败段不连累整条；已落过的视频跳过（断点续抓·重复跑绝不重复抓）。
  r.post('/dycrawl', async (req, res) => {
    const b = req.body as Record<string, unknown>;
    const homeUrl = String(b?.homeUrl || '').trim();
    const destDir = String(b?.destDir || '').trim();
    const maxVideos = Number(b?.maxVideos) > 0 ? Math.floor(Number(b.maxVideos)) : undefined;
    const includeReplies = b?.includeReplies === true; // 两段式：缺省只抓一级评论出结果·用户确认后才补二级（用户 2026-07-21）
    if (!homeUrl || !destDir) {
      res.status(400).json({ error: '缺 homeUrl（博主主页）或 destDir（保存目录）' });
      return;
    }
    // ★T106 闸①·SSRF：homeUrl 后面是**直连函数调用** manager.navigate（dycrawl/kscrawl 内），绕开了本文件
    //   POST /navigate 上的同款闸——这是全仓唯一一条能让 AI 把内置浏览器开到 169.254.169.254 之类地址的旁路。
    //   判据与 /navigate **逐字同条件**：只对 AI 驱动（内部令牌）判；人工在面板里手输网址照旧不受限
    //   （同事要抓内网仿真站/镜像站是本人明确意图、不是注入。真实链路 100% 走内部令牌，安全效果一致、能力不减）。
    if (internalTokenOk(req)) {
      const verdict = assertAgentNavigable(homeUrl);
      if (!verdict.ok) {
        log.warn(`拦截 AI 抓取到内网/受限地址：${homeUrl.slice(0, 120)}`);
        res.status(400).json({ error: verdict.error });
        return;
      }
    }
    // ★T106 闸②·落盘位置（注意：所有 400 判定必须写在 res.status(200) 之前——那之后已 flushHeaders、改不了状态码）：
    //   · 本地/桌面模式：destDir 照给的位置落，只过三红线 checkWrite（密钥/凭据、系统目录、产品自身），
    //     其它目录一律放行（用户「除三红线外本机文件全权」）。修复前 destDir 原样进 mkdirSync，`C:\Windows\x` 真会建目录。
    //   · 公开/云端模式：服务器多人共用，让任意调用方指定绝对路径写盘＝越权写服务端文件系统。故忽略传入 destDir、
    //     改落「本人交付夹 / 视频评论 / <本次主页专属子目录>」——**不婉拒、只改落点**，抓取能力一点不减，
    //     成品照旧经下载卡回传；子目录按主页指纹确定性生成，断点续抓与汇总都不受影响（见 crawlOutDirFor）。
    let outDir = destDir;
    if (isPublicMode()) {
      // ★T105 补齐身份通道（T106 在这里留的替换点）：登录会话直接取；引擎经内部令牌调进来时按 X-OwlAgent-Job
      //   反查作业登记表拿真身份——**不再回落到共用的 deliveries/_crawl/_crawl 抓取区**，成品真正按人分栏。
      //   万一身份仍解析不出（理论上到不了这：上面的实例占用者中间件已先拒），照旧退回 _crawl 共用区、
      //   绝不因为「认不出人」就不给抓（能力一字不减·仍在 deliveries 根内、仍受既有清理管辖）。
      const sc = harvestScope(req, res, deps);
      const base = sc.ok && sc.ws ? resolveDeliveryDir(sc.ws, sc.wsKey || sc.ws) : resolveDeliveryDir('_crawl', '_crawl');
      outDir = crawlOutDirFor(base, homeUrl);
    } else {
      const bad = checkWrite(destDir);
      if (bad) {
        res.status(400).json({ error: '保存目录不可用：' + bad });
        return;
      }
    }
    res.status(200);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    const writeLine = (obj: unknown) => {
      try {
        res.write(JSON.stringify(obj) + '\n');
      } catch {
        /* 连接已断，忽略 */
      }
    };
    // ★T106：落点被改了就如实播报（回执不许撒谎——用户得知道文件真去了哪）。
    if (outDir !== destDir) {
      writeLine({ type: 'progress', stage: `云端部署：评论文件统一存到你的专属文件夹（${outDir}）` });
    }
    try {
      // 按平台自动分流（同一套「摸清接口→游标翻页→按 id 去重→逐视频落 md→汇总」打法·用户 2026-07-21 抖音+快手）
      const isKs = /kuaishou\.com|gifshow\.com|kuaishou\.cn/i.test(homeUrl);
      const runner = isKs ? runKsCrawl : runDyCrawl;
      const summary = await runner(manager, { homeUrl, destDir: outDir, maxVideos, includeReplies }, writeLine);
      if (summary.ok) writeLine({ type: 'done', summary });
      else writeLine({ type: 'error', error: summary.error || '抓取失败' });
    } catch (e) {
      writeLine({ type: 'error', error: (e as Error).message || '抓取失败' });
    }
    res.end();
  });

  // —— 长任务「采集仓」：增量去重落盘（崩了不丢）+ 断点续抓进度 + 分卷取内容（供汇总成 Word）——
  //   ★T105：五个端点一律先解析身份（harvestScope），公开模式按**账号**分区落盘；本地模式 ws=''＝原来的裸路径、
  //     逐字节零回归。越权者读到的是「0 字 / 0 卷 / 空文本」——A 的内容一个字也过不去，而自家还没存内容的新任务
  //     照旧拿到引擎那句诚实提示（「采集仓还没有内容可汇总（先用 append 存一些）」），绝不把它误伤成 404。
  r.post('/harvest/append', (req, res) => {
    const b = req.body as Record<string, unknown>;
    const task = String(b?.task || '').trim();
    if (!task) {
      res.status(400).json({ error: '缺 task（任务名）' });
      return;
    }
    const sc = harvestScope(req, res, deps);
    if (!sc.ok) {
      res.status(sc.status).json({ error: sc.error });
      return;
    }
    try {
      res.json({ ok: true, ...harvest.append(sc.ws, task, String(b?.text || '')) });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });
  r.get('/harvest/status', (req, res) => {
    const task = String(req.query.task || '').trim();
    if (!task) {
      res.status(400).json({ error: '缺 task' });
      return;
    }
    const sc = harvestScope(req, res, deps);
    if (!sc.ok) {
      res.status(sc.status).json({ error: sc.error });
      return;
    }
    try {
      res.json({ ok: true, ...harvest.status(sc.ws, task) });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });
  r.post('/harvest/checkpoint', (req, res) => {
    const b = req.body as Record<string, unknown>;
    const task = String(b?.task || '').trim();
    if (!task) {
      res.status(400).json({ error: '缺 task' });
      return;
    }
    const sc = harvestScope(req, res, deps);
    if (!sc.ok) {
      res.status(sc.status).json({ error: sc.error });
      return;
    }
    try {
      harvest.setCheckpoint(sc.ws, task, String(b?.note || ''));
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });
  r.get('/harvest/chunk', (req, res) => {
    const task = String(req.query.task || '').trim();
    if (!task) {
      res.status(400).json({ error: '缺 task' });
      return;
    }
    const sc = harvestScope(req, res, deps);
    if (!sc.ok) {
      res.status(sc.status).json({ error: sc.error });
      return;
    }
    try {
      res.json({ ok: true, ...harvest.chunk(sc.ws, task, Number(req.query.part) || 1, Number(req.query.max) || 1000000) });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });
  // 任务收尾后清空它的临时工作台文件夹、释放磁盘（用户 2026-07-15；引擎在最后一卷 finalize 后调用）。
  //   ★T105：只清**本人分区下**的那个任务夹——B 拿 A 的任务名来清，清的是 B 自己那把空目录，A 的一个字都动不了。
  r.post('/harvest/cleanup', (req, res) => {
    const b = req.body as Record<string, unknown>;
    const task = String(b?.task || '').trim();
    if (!task) {
      res.status(400).json({ error: '缺 task' });
      return;
    }
    const sc = harvestScope(req, res, deps);
    if (!sc.ok) {
      res.status(sc.status).json({ error: sc.error });
      return;
    }
    try {
      res.json({ ok: true, ...harvest.cleanup(sc.ws, task) });
    } catch (e) {
      res.status(500).json({ error: (e as Error).message });
    }
  });

  return r;
}

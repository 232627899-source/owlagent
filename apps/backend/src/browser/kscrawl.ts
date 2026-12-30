import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../core/logger.js';
import { assertAgentNavigable } from '../bigdata/store.js';
import type { BrowserManager } from './manager.js';
import {
  dySafeName, dyVideoMarkdown, dyDedupe, dyFmtTime, dyIsRateLimit, dyCountDeep,
  type DyVideo, type DyComment, type DyCrawlSummary,
} from './dycrawl.js';

const log = createLogger('kscrawl');

/**
 * 快手评论「确定性抓取器」（用户 2026-07-21「抖音和快手评论」——抖音先落地，这里把快手按同一个架子补上）。
 * 与抖音版的差别只在接口层：快手走 GraphQL POST（接口形状在**请求体**里）——故先「抓包自现」旁听页面自己发的
 * GraphQL 请求（请求体里有 operationName/变量/pcursor 游标），克隆其形状只换游标逐页翻完；响应里的列表位置
 * 不硬编码路径、按 id 字段深搜（字段漂移也不怕）。去重/落 md/汇总与抖音同一套纯函数（同一逻辑只留一处）。
 * 二级回复：先确定性点「展开回复」让页面自己发出二级请求、摸清二级接口形状后逐条按游标翻完（全量展开）；
 * 摸不到二级模板时退回接口内嵌的 subComments（如实不硬凑）。
 */

// ---------- 纯函数（离线可测） ----------

/** 从快手主页地址抠用户 id（/profile/<userId>）。 */
export function ksExtractUserId(url: string): string {
  const m = /\/profile\/([A-Za-z0-9_-]+)/.exec(String(url || ''));
  return m ? m[1] : '';
}

/** 深度优先在 JSON 里找「值为数组、且数组元素是含任一 idKey 的对象」的第一个数组（响应路径漂移也不怕）。 */
export function ksFindListDeep(node: unknown, idKeys: string[], depth = 0): unknown[] {
  if (depth > 8 || node === null || node === undefined) return [];
  if (Array.isArray(node)) {
    if (node.length && typeof node[0] === 'object' && node[0] !== null) {
      const o = node[0] as Record<string, unknown>;
      if (idKeys.some((k) => typeof o[k] === 'string' && (o[k] as string).length > 0)) return node;
    }
    return [];
  }
  if (typeof node === 'object') {
    for (const v of Object.values(node as Record<string, unknown>)) {
      const hit = ksFindListDeep(v, idKeys, depth + 1);
      if (hit.length) return hit;
    }
  }
  return [];
}

/** 深度优先找某个标量键的值（pcursor / noMore / timestamp 等）。 */
export function ksFindKeyDeep(node: unknown, key: string, depth = 0): unknown {
  if (depth > 8 || node === null || typeof node !== 'object') return undefined;
  const o = node as Record<string, unknown>;
  if (key in o && (typeof o[key] === 'string' || typeof o[key] === 'number' || typeof o[key] === 'boolean')) return o[key];
  for (const v of Object.values(o)) {
    const hit = ksFindKeyDeep(v, key, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** 深度优先找某个键的**路径**（供把模板请求体里的游标换掉）。 */
export function ksFindKeyPath(node: unknown, key: string, path: string[] = [], depth = 0): string[] | null {
  if (depth > 8 || node === null || typeof node !== 'object') return null;
  const o = node as Record<string, unknown>;
  if (key in o) return [...path, key];
  for (const [k, v] of Object.entries(o)) {
    const hit = ksFindKeyPath(v, key, [...path, k], depth + 1);
    if (hit) return hit;
  }
  return null;
}

/** 按路径深设值（返回新对象·不改原对象）。 */
export function ksSetKeyPath(obj: Record<string, unknown>, path: string[], value: unknown): Record<string, unknown> {
  if (!path.length) return obj;
  const [head, ...rest] = path;
  const next: Record<string, unknown> = { ...obj };
  if (!rest.length) {
    next[head] = value;
  } else {
    const child = obj[head];
    next[head] = ksSetKeyPath(child && typeof child === 'object' ? (child as Record<string, unknown>) : {}, rest, value);
  }
  return next;
}

/** 快手一条评论（一级或内嵌二级同构）JSON → 归一形状（与抖音同一 DyComment 形状·同一逻辑只留一处）。 */
export function ksNormalizeComment(raw: unknown, cidPrefix = ''): DyComment | null {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const text = String(o.content ?? o.text ?? '').trim();
  if (!text) return null;
  const author = (o.author && typeof o.author === 'object' ? o.author : {}) as Record<string, unknown>;
  const user = (o.user && typeof o.user === 'object' ? o.user : {}) as Record<string, unknown>;
  const nickname = String(o.authorName ?? author.name ?? user.name ?? '').trim() || '匿名';
  const cidRaw = String(o.commentId ?? o.comment_id ?? o.id ?? '').trim();
  const cid = cidRaw || `${cidPrefix}anon-${nickname}-${text.slice(0, 24)}`;
  let ts = Number(o.timestamp ?? o.createTime ?? o.create_time ?? 0);
  if (Number.isFinite(ts) && ts > 1e12) ts = Math.floor(ts / 1000); // 毫秒→秒
  const time = dyFmtTime(ts); // 北京时间（与抖音同一处·同一逻辑只留一处）
  const digg = Number(o.likedCount ?? o.digg_count ?? 0);
  const subRaw = Array.isArray(o.subComments) ? (o.subComments as unknown[]) : [];
  const replies: DyComment[] = [];
  for (const r of subRaw) {
    const n = ksNormalizeComment(r, cid);
    if (n) replies.push(n);
  }
  return {
    cid,
    nickname,
    text,
    digg: Number.isFinite(digg) ? digg : 0,
    time,
    replyTotal: Math.max(0, Number(o.subCommentCount ?? 0) || 0),
    replies,
  };
}

/** 快手一条视频（feed）JSON → {photoId,title}。 */
export function ksNormalizeVideo(raw: unknown): DyVideo | null {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const id = String(o.photoId ?? o.photo_id ?? o.id ?? '').trim();
  if (!id) return null;
  const title = dySafeName(String(o.caption ?? o.title ?? '').trim() || id);
  const cc = Number(o.commentCount ?? o.comment_count ?? 0);
  return { awemeId: id, title, commentCount: Number.isFinite(cc) ? Math.max(0, cc) : 0 };
}

/** 从抓包缓冲里挑「请求体带 pcursor 的 GraphQL POST」当接口模板（operationName/变量/游标路径全照页面自己发的形状）。 */
export function ksTemplatesFromCaptured(items: { url: string; requestBody?: string }[]): { url: string; body: Record<string, unknown>; cursorPath: string[] } | null {
  for (const it of items) {
    if (!it.url.includes('graphql') || !it.requestBody) continue;
    try {
      const body = JSON.parse(it.requestBody) as Record<string, unknown>;
      const cursorPath = ksFindKeyPath(body, 'pcursor');
      if (cursorPath) return { url: it.url, body, cursorPath };
    } catch { /* 不是 JSON·看下一条 */ }
  }
  return null;
}

/** 接口模板分类（二级评论「展开回复」全量展开用）：变量里带 commentId/rootCommentId＝二级回复接口；只带 photoId＝顶层（视频/评论）接口。 */
export function ksClassifyBody(body: Record<string, unknown>): 'subComment' | 'topComment' | null {
  if (ksFindKeyPath(body, 'commentId') || ksFindKeyPath(body, 'rootCommentId')) return 'subComment';
  if (ksFindKeyPath(body, 'photoId')) return 'topComment';
  return null;
}

/** 从抓包缓冲里按分类挑模板（二级回复全量展开：先点「展开回复」让页面自己发出二级请求，再克隆它的形状翻页）。 */
export function ksTemplateByKind(
  items: { url: string; requestBody?: string }[],
  kind: 'subComment' | 'topComment',
): { url: string; body: Record<string, unknown>; cursorPath: string[] } | null {
  for (const it of items) {
    if (!it.url.includes('graphql') || !it.requestBody) continue;
    try {
      const body = JSON.parse(it.requestBody) as Record<string, unknown>;
      const cursorPath = ksFindKeyPath(body, 'pcursor');
      if (cursorPath && ksClassifyBody(body) === kind) return { url: it.url, body, cursorPath };
    } catch { /* 不是 JSON·看下一条 */ }
  }
  return null;
}

// ---------- 抓取编排 ----------

type Emit = (ev: Record<string, unknown>) => void;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** evalJs 发 GraphQL POST 取 JSON（页面同源·自带登录 cookie 与站点自管头）。 */
async function postGraphql(manager: BrowserManager, url: string, body: Record<string, unknown>): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
  const code = `(async()=>{try{const r=await fetch(${JSON.stringify(url)},{method:'POST',credentials:'include',headers:{'content-type':'application/json','accept':'*/*'},body:${JSON.stringify(JSON.stringify(body))}});const t=await r.text();if(!r.ok)return 'HTTP '+r.status+' '+t.slice(0,120);return t;}catch(e){return 'FETCH-ERR '+(e&&e.message?e.message:String(e));}})()`;
  const out = await manager.evalJs(code, 60000);
  if (!out.ok || !out.result) return { ok: false, error: out.error || '页面取数失败' };
  let s = out.result.trim();
  if (s.startsWith('"') && s.endsWith('"')) { try { s = JSON.parse(s) as string; } catch { /* 原样 */ } }
  if (s.startsWith('HTTP ') || s.startsWith('FETCH-ERR')) return { ok: false, error: s.slice(0, 160) };
  try {
    const d = JSON.parse(s) as Record<string, unknown>;
    if (Array.isArray(d.errors) && d.errors.length) return { ok: false, error: 'GraphQL 回绝：' + String((d.errors[0] as Record<string, unknown>).message || '').slice(0, 120) };
    return { ok: true, data: d };
  } catch {
    return { ok: false, error: '接口返回的不是 JSON（可能要登录/被风控拦）' };
  }
}

/** 按模板翻完一个 GraphQL 游标分页接口（idKeys＝列表元素的 id 字段候选）。连错 3 页停（失败段不连累整条）。 */
async function paginateKs(
  manager: BrowserManager,
  tpl: { url: string; body: Record<string, unknown>; cursorPath: string[] },
  mutateBody: (b: Record<string, unknown>) => Record<string, unknown>,
  idKeys: string[],
  maxPages: number,
): Promise<{ items: unknown[]; pages: number; error?: string }> {
  const items: unknown[] = [];
  let cursor = '';
  let errs = 0;
  for (let page = 0; page < maxPages; page++) {
    let body = ksSetKeyPath(tpl.body, tpl.cursorPath, cursor);
    body = mutateBody(body);
    const r = await postGraphql(manager, tpl.url, body);
    if (!r.ok || !r.data) {
      errs += 1;
      if (errs >= 8) return { items, pages: page, error: r.error || '连续取数失败' };
      // 退避值守重试（与抖音同一判定·同一逻辑只留一处）：普通错 1.5s 起步、限流型 4s 起步，指数封顶
      const rl = dyIsRateLimit(r.error || '');
      await sleep(Math.min(rl ? 45000 : 20000, (rl ? 5000 : 1500) * Math.pow(2, errs - 1)) + Math.floor(Math.random() * 400));
      continue;
    }
    errs = 0;
    const list = ksFindListDeep(r.data, idKeys);
    items.push(...list);
    const noMore = ksFindKeyDeep(r.data, 'noMore');
    const next = ksFindKeyDeep(r.data, 'pcursor');
    if (!list.length || noMore === true) break;
    cursor = typeof next === 'string' ? next : String(next ?? '');
    if (!cursor) break;
    await sleep(260); // 翻页小睡：像真人·防风控
  }
  return { items, pages: maxPages };
}

/** 主流程：抓一个快手博主「全部视频的全部评论」，逐视频落 markdown + 汇总（与抖音同一份产物形状）。 */
export async function runKsCrawl(
  manager: BrowserManager,
  opts: { homeUrl: string; destDir: string; maxVideos?: number; blogger?: string; includeReplies?: boolean },
  emit: Emit,
): Promise<DyCrawlSummary> {
  const includeReplies = opts.includeReplies === true;
  const homeUrl = String(opts.homeUrl || '').trim();
  const destDir = String(opts.destDir || '').trim();
  const fail = (error: string): DyCrawlSummary => ({ ok: false, homeUrl, blogger: opts.blogger || '', dir: destDir, videosTotal: 0, videosDone: 0, videosSkipped: [], commentsTotal: 0, mergedFile: '', error });
  if (!destDir) return fail('缺少保存目录');
  // ★T106：与 dycrawl 同形——①补上这里原先缺的协议校验；②SSRF 二道闸判一次 homeUrl
  //   （本函数三处 manager.navigate 的目标都由 `new URL(homeUrl).origin` 拼出、与 homeUrl 同主机）。
  //   放行环回，仿真站/本地镜像站的既有用法一字不减。
  if (!/^https?:\/\//i.test(homeUrl)) return fail('博主主页地址只支持 http(s)');
  const navOk = assertAgentNavigable(homeUrl);
  if (!navOk.ok) return fail(navOk.error);

  // ① 开主页、拿用户 id，并旁听 GraphQL 视频列表接口（请求体里带 pcursor 的那条）
  emit({ type: 'progress', stage: '打开博主主页，摸清接口', homeUrl });
  await manager.netCaptureStart('graphql'); // 先开抓包再导航——页面首屏自己发的接口请求一条不漏（晚了会漏掉首屏那批·作品少的博主靠它摸接口）
  await manager.navigate(homeUrl);
  await sleep(2600);
  await manager.scrollBy(1500).catch(() => {});
  await sleep(2200);
  const cap1 = await manager.netCaptureRead('graphql', 80).catch(() => ({ items: [] as { url: string; requestBody?: string }[] }));
  const videoTpl = ksTemplatesFromCaptured(cap1.items || []);
  if (!videoTpl) return fail('没摸清快手的视频列表接口（GraphQL）——请确认浏览器里已登录快手、且这位博主的主页能打开（可手动滚动一下作品列表再重试）');
  // ★防抓错人（用户 2026-07-21 真机坑·与抖音同一条）：用户 id 优先用**页面自己发的接口请求里的 userId**（权威·就是这位博主的），
  //   地址里带的 id 与它不一致时如实中止（链接失效被顶到别人/自己主页·绝不顺着错页面抓）。
  const tplUserId = String(ksFindKeyDeep(videoTpl.body, 'userId') || '');
  const wantUserId = ksExtractUserId(homeUrl);
  if (wantUserId && tplUserId && wantUserId !== tplUserId) {
    return fail(`主页没打开对：给的链接是 ${wantUserId}，打开的却是 ${tplUserId} 的主页（链接可能失效/被顶到了别的页面）——绝不错抓，请核对链接或先在面板里手动打开一次`);
  }
  const userId = tplUserId || wantUserId || ksExtractUserId((await manager.status().catch(() => ({ url: '' }))).url);
  if (!userId) return fail('没能从主页地址认出快手用户标识——请确认给的是「快手博主主页」链接（/profile/xxx）');
  const st = await manager.status().catch(() => ({ title: '' }));
  const blogger = (opts.blogger || '').trim() || String(st.title || '').split('-')[0].trim() || userId;

  // ② 翻完全部视频（photoId 去重）
  emit({ type: 'progress', stage: '翻页拿全部视频', userId });
  const vRes = await paginateKs(manager, videoTpl, (b) => b, ['photoId'], 400);
  if (!vRes.items.length && vRes.error) return fail(`视频列表取不到（${vRes.error}）——请确认浏览器里已登录快手、且主页能打开`);
  const seenV = new Set<string>();
  const videos: DyVideo[] = [];
  for (const raw of vRes.items) {
    const v = ksNormalizeVideo(raw);
    if (v && !seenV.has(v.awemeId)) { seenV.add(v.awemeId); videos.push(v); }
  }
  const limited = opts.maxVideos && opts.maxVideos > 0 ? videos.slice(0, opts.maxVideos) : videos;
  emit({ type: 'progress', stage: `共 ${videos.length} 个视频${limited.length < videos.length ? `（本次只抓前 ${limited.length} 个）` : ''}，开始逐个抓评论`, videosTotal: limited.length });

  // ②b 打开第一个视频页旁听评论接口（一级评论接口·phase1/phase2 都要）；二级回复接口只在 phase2 才点「展开回复」去摸
  //   （用户 2026-07-21 两段式：先纯接口抓完一级出结果·确认后才花时间做二级，二级慢/可能失败绝不拖累一级成果）。
  const origin = new URL(homeUrl).origin; // 视频页/接口一律打到主页所在站点（仿真平台/镜像站同一打法·绝不写死 kuaishou.com）
  let commentTpl: { url: string; body: Record<string, unknown>; cursorPath: string[] } | null = null;
  if (limited.length) {
    try {
      await manager.netCaptureStart('graphql');
      await manager.navigate(`${origin}/short-video/${limited[0].awemeId}`);
      await sleep(2800);
      const cap2 = await manager.netCaptureRead('graphql', 120).catch(() => ({ items: [] as { url: string; requestBody?: string }[] }));
      commentTpl = ksTemplateByKind(cap2.items || [], 'topComment') || ksTemplatesFromCaptured(cap2.items || []);
      await manager.netCaptureStop().catch(() => {});
    } catch { /* 旁听失败不挡 */ }
  }
  if (!commentTpl) return fail('没摸清快手的评论接口（GraphQL）——请确认浏览器里已登录快手、且视频评论能打开');
  /** phase2 专用：确定性点「展开回复」让页面自己发出二级请求，摸清二级接口形状（摸不到→退回内嵌 subComments·如实不硬凑）。 */
  async function discoverSubTpl(): Promise<{ url: string; body: Record<string, unknown>; cursorPath: string[] } | null> {
    if (!limited.length) return null;
    try {
      await manager.netCaptureStart('graphql');
      await manager.navigate(`${origin}/short-video/${limited[0].awemeId}`);
      await sleep(2200);
      await manager.evalJs(`(()=>{let n=0;document.querySelectorAll('div,span,a,button').forEach(e=>{const t=(e.innerText||'').trim();if(t.length>2&&t.length<24&&/展开.*回复|查看.*回复|条回复/.test(t)){try{e.click();n++;}catch(_){}}});return 'clicked '+n})()`, 15000);
      await sleep(2200);
      const cap = await manager.netCaptureRead('graphql', 120).catch(() => ({ items: [] as { url: string; requestBody?: string }[] }));
      await manager.netCaptureStop().catch(() => {});
      return ksTemplateByKind(cap.items || [], 'subComment');
    } catch {
      return null;
    }
  }
  emit({ type: 'progress', stage: includeReplies ? '评论接口已摸清·补抓二级回复' : '评论接口已摸清·先抓一级评论' });

  // ③ 逐视频：两段式（用户 2026-07-21）——phase1 只翻一级评论（接口内嵌二级照收·不额外点展开）落 md + 状态 json；
  //   phase2（includeReplies）读状态、对「回复数 > 内嵌已收数」的逐条补全（失败段不连累整条）。
  fs.mkdirSync(destDir, { recursive: true });
  const mdDir = path.join(destDir, '评论-md');
  fs.mkdirSync(mdDir, { recursive: true });
  const skipped: string[] = [];
  const skippedV: { v: DyVideo; file: string; stateFile: string }[] = []; // 失败视频留档（收尾补抓一轮·不轻易放弃）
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
      const subTpl = await discoverSubTpl();
      if (!st) {
        // 一级都没抓过：先按一级流程补上（一级+二级一次抓全）
        const got = await crawlOneVideo(v, file, stateFile, subTpl);
        if (got === null) { skipped.push(v.title); skippedV.push({ v, file, stateFile }); emit({ type: 'progress', stage: `(${done}/${limited.length}) 抓取失败·跳过：${v.title}`, failed: true }); continue; }
        commentsTotal += got;
        done += 1;
        emit({ type: 'progress', stage: `(${done}/${limited.length}) ${v.title}（含二级）已存`, commentsTotal });
        continue;
      }
      if (subTpl) {
        const comments = st.comments;
        for (const c of comments) {
          if (c.replyTotal <= c.replies.length) continue;
          const rRes = await paginateKs(
            manager, subTpl,
            (b) => {
              const cidPath = ksFindKeyPath(b, 'commentId') || ksFindKeyPath(b, 'rootCommentId');
              let nb = cidPath ? ksSetKeyPath(b, cidPath, c.cid) : b;
              const pidPath = ksFindKeyPath(nb, 'photoId');
              if (pidPath) nb = ksSetKeyPath(nb, pidPath, v.awemeId);
              return nb;
            },
            ['commentId'], 100,
          );
          for (const raw of rRes.items) {
            const r = ksNormalizeComment(raw, c.cid);
            if (r) c.replies.push(r);
          }
          await sleep(120);
        }
      }
      const deduped = dyDedupe(st.comments);
      fs.writeFileSync(file, dyVideoMarkdown(v, deduped), 'utf8');
      fs.writeFileSync(stateFile, JSON.stringify({ video: v, comments: deduped, repliesDone: true }), 'utf8');
      commentsTotal += deduped.reduce((n, c) => n + c.replies.length, 0);
      done += 1;
      emit({ type: 'progress', stage: `(${done}/${limited.length}) ${v.title}：二级回复已补全`, commentsTotal });
      continue;
    }
    // —— phase1：只抓一级评论（接口内嵌二级照收·不额外点展开）——
    if (fs.existsSync(file)) {
      done += 1;
      emit({ type: 'progress', stage: `(${done}/${limited.length}) 已有·跳过：${v.title}`, cached: true });
      continue;
    }
    const got = await crawlOneVideo(v, file, stateFile, null);
    if (got === null) {
      skipped.push(v.title);
      skippedV.push({ v, file, stateFile });
      emit({ type: 'progress', stage: `(${done}/${limited.length}) 抓取失败·跳过：${v.title}`, failed: true });
      continue; // 失败段不连累整条
    }
    commentsTotal += got;
    done += 1;
    emit({ type: 'progress', stage: `(${done}/${limited.length}) ${v.title}：一级评论已存`, commentsTotal });
  }

  // 失败视频收尾补抓一轮（与抖音同一条·不轻易放弃）：隔一会儿再试一次，成了照样落盘、从跳过名单里划掉
  if (skippedV.length) {
    emit({ type: 'progress', stage: `失败视频补抓一轮（${skippedV.length} 个）` });
    for (let i = skippedV.length - 1; i >= 0; i--) {
      const f = skippedV[i];
      await sleep(1600);
      const got = await crawlOneVideo(f.v, f.file, f.stateFile, includeReplies ? await discoverSubTpl() : null);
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

  /** 抓一个视频的评论（一级·内嵌二级照收；给了 subTpl 再补全二级）并落 md+状态 json；返回抓到的评论数（失败 0）。 */
  async function crawlOneVideo(
    v: DyVideo, file: string, stateFile: string,
    subTpl: { url: string; body: Record<string, unknown>; cursorPath: string[] } | null,
  ): Promise<number | null> {
    const cRes = await paginateKs(
      manager, commentTpl!,
      (b) => ksSetKeyPath(b, ksFindKeyPath(b, 'photoId') || ['variables', 'photoId'], v.awemeId),
      ['commentId'], 300,
    );
    if (cRes.error && !cRes.items.length) return null;
    let comments: DyComment[] = [];
    for (const raw of cRes.items) {
      const c = ksNormalizeComment(raw, v.awemeId);
      if (c) comments.push(c);
    }
    if (subTpl) {
      for (const c of comments) {
        if (c.replyTotal <= c.replies.length) continue;
        const rRes = await paginateKs(
          manager, subTpl,
          (b) => {
            const cidPath = ksFindKeyPath(b, 'commentId') || ksFindKeyPath(b, 'rootCommentId');
            let nb = cidPath ? ksSetKeyPath(b, cidPath, c.cid) : b;
            const pidPath = ksFindKeyPath(nb, 'photoId');
            if (pidPath) nb = ksSetKeyPath(nb, pidPath, v.awemeId);
            return nb;
          },
          ['commentId'], 100,
        );
        for (const raw of rRes.items) {
          const r = ksNormalizeComment(raw, c.cid);
          if (r) c.replies.push(r);
        }
        await sleep(120);
      }
    }
    comments = dyDedupe(comments);
    fs.writeFileSync(file, dyVideoMarkdown(v, comments, !subTpl), 'utf8'); // 一阶段（二级未抓）对账如实注明、绝不出⚠误报（与抖音同一条）
    fs.writeFileSync(stateFile, JSON.stringify({ video: v, comments, repliesDone: !!subTpl }), 'utf8');
    return comments.length + comments.reduce((n, c) => n + c.replies.length, 0);
  }

  // ④ 汇总（与抖音同一份做法：以落盘的逐份 md 为唯一来源拼总 md）
  const files = fs.readdirSync(mdDir).filter((f) => f.endsWith('.md')).sort();
  // 评论总数按落盘状态 json 重算（与抖音同一处·二阶段绝不能只报「新增回复数」）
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
  const warnN = (body.match(/对账提醒/g) || []).length; // 漏抓对账（与抖音同一处·同一逻辑只留一处）
  fs.writeFileSync(mergedFile, `# ${blogger} · 全部视频评论汇总\n\n- 博主主页：${homeUrl}\n- 视频份数：${files.length}\n- 评论已全部按 id 去重\n- 漏抓对账：${warnN ? `其中 ${warnN} 个视频实抓数明显少于平台标称（各篇内已标注·可能被限流/折叠·建议隔段时间补抓）` : '实抓与平台标称基本相符'}\n\n## 目录\n\n${toc}\n\n---\n\n${body}`, 'utf8');
  log.info(`快手评论抓取完成：${blogger} 视频 ${done}/${limited.length} 评论 ${commentsTotal}（跳过 ${skipped.length}）→ ${mergedFile}`);
  return { ok: true, homeUrl, blogger, dir: destDir, videosTotal: limited.length, videosDone: done, videosSkipped: skipped, commentsTotal, mergedFile };
}

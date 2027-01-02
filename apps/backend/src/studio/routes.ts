import { Router } from 'express';

// 请求负载解析族已拆到 ./parse.ts（2026-08-23·纯函数·可单测）；这里再导出全家（消费方 import 路径不变）+ 本地引工厂要用的。
import {
  safeJsonParse, sanitizeStudioOutputEffects,
  parseTimelineSegments, parseTimelineSegmentsMulti, parseOverlays, parseAudios,
  parseImageSources, parsePosterSource, parseExportCanvas, parseExportCues, parseExportCueStyle,
} from './parse.js';
export {
  STUDIO_EFFECT_TYPES, STUDIO_OUTPUT_EFFECT_ORDER, safeJsonParse, type StudioSegEffect,
  sanitizeStudioEffects, sanitizeStudioOutputEffects,
  parseTimelineSegments, parseTimelineSegmentsMulti, parseOverlays, parseAudios,
  parseImageSources, parsePosterSource, parseExportCanvas, parseExportCues, parseExportCueStyle,
  sanitizeExportBox, sanitizeExportCrop,
} from './parse.js';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import type { AuthService } from '../auth/service.js';
import { MEDIA_SESSION_COOKIE, ownerFromToken, readCookie } from '../media/guard.js';
import type { ModelStore } from '../models/store.js';
import type { MemoryStore } from '../memory/store.js';
import type { MediaStore } from '../media/store.js';
import { buildProviders, runEngineStudio } from '../core/engine-run.js';
import { resolveImageGen, resolveVideoGen } from '../chat/mediaresolve.js';
import { resolveBrandStyle, resolveBrandLogo } from '../chat/brand-style.js';
import { resolveVideoFormat, withVideoSubtitleDefaults } from '../chat/video-format.js';
import { streamExportRunAndSave } from './export-run.js';
export { streamExportRunAndSave } from './export-run.js';
import { studioTmp, receiveUpload, ndjsonHead } from './upload.js';
import { byteLimitTransform } from './bytelimit.js'; // 视频字节上限流（八处归一·2026-08-25）
import { studioCapabilities } from './capabilities.js';
import { createStudioMediaRouter } from './media-routes.js';
import { StudioJobsManager, studioJobView } from './jobs.js';
import { ensurePreviewProxy, isProxyableVideo, previewCacheFresh, previewCachePath } from './preview-proxy.js';
import type { StudioAuditStore } from './audit.js';
// C8 智能海报「像对话窗口一样参考本账号知识库/记忆/技能」（用户 2026-07-17）：复用**与网页对话完全同一套** helper 装配上下文——
//   知识库走统一知识网关 gatewayAssemble（共享库判定收口网关内）；技能共享库键 sharedSkillsKeyFor；记忆走已注入的 memory.renderBlockAuto。
import { gatewayAssemble } from '../knowledge/gateway.js';
import { sharedSkillsKeyFor, type SkillsStore } from '../skills/store.js';
import { skillMatchModelKey } from '../core/workspace-key.js'; // T131：技能匹配取模型的键＝当前角色工作区（单源）
import type { KnowledgeStore } from '../knowledge/store.js';
import type { KnowledgeVectorIndex } from '../knowledge/vector-store.js';

/**
 * 智能录屏创作系统（OwlAgent Studio·PRD C1–C8 的 AI 编排层）路由（权限 studio）。
 * 纯算法沉在引擎 studio.py（可单测），这里只做「解析当前生效的模型连接/品牌 → spawn 对应引擎子命令 → 如实回传」：
 *   POST /cover     C1 智能封面：融合标题/摘要/代表帧 + 品牌规范生成封面主视觉（走当前生效生图模型）
 *   POST /poster    C8 智能背景海报：生成「中央耐脏低对比、供视频覆盖、边缘出彩」的品牌化衬底（附如实设计说明）
 *   POST /subtitle  C2 智能字幕：给带时间的分段→断行排版+派生逐句时间+SRT/VTT；只给录音→识别整段文字但如实不编造时间轴
 *   POST /analyze   C3 前置·多模态对齐：只给时长→回抽帧计划（客户端去抽帧）；给帧→逐帧识图+语音对齐；只给语音→降级对齐
 *   POST /edit      C3 智能剪辑：把对齐上下文+EDL Schema 喂对话模型→解析+安全校验；没配/不合法→光标空闲段自动剪辑，无遥测则如实回不合格
 *   POST /autocut   一键「自动剪掉停顿」：录像原始字节走请求体（边收边写盘、不进内存）→引擎 studio-autocut+ffmpeg 真检测「静音且静止」的废片剪掉拼成成片→成片落媒体库回同源 URL；没有可剪的停顿则如实 cut:false 不产文件、不假装
 *
 * 范围（用户 2026-07-14 明令）：录屏采集、自动剪辑等全部在 OwlAgent 系统里做，不外包给任何客户端——
 *   录屏走浏览器 getDisplayMedia + MediaRecorder；自动剪辑走引擎 + ffmpeg（/autocut）。analyze 所需的帧由前端从录像里抽（canvas），
 *   引擎不解码视频、只做编排与识图；能力矩阵里未成的（如一键成片）仍如实标注，绝不假装已交付。
 * 安全：本系列端点只处理**调用方随请求带上来的素材**（标题/分段/帧 dataUrl/录音 b64/遥测），从不读服务器本机文件系统，
 *   故无需公开模式 FS 守卫；且 payload 一律不带任何高危工具开关（跑命令/读写删文件/操作电脑/浏览器），安全红线不变。
 */

// ============ 多素材导出的共用「流式收字节 + 边导边推」骨架（多素材版 /timeline-export-multi 与画中画合成版 /timeline-export-composite 共用·同一逻辑只留一处） ============

/** 多素材请求体（一行 JSON 头 + N 段素材字节顺序拼接·octet-stream）的**流式收取器**：
 *  头里 files:[{ext,bytes}] 声明每段素材字节数（到第一个换行 0x0A 为界），正文按声明长度依次切成 N 个临时文件写进 tmp（流式落盘·绝不进内存）。
 *  成功→{ok:true, headerObj, srcPaths}（srcPaths 全部落盘完毕·可交引擎读）；任一步不对→{ok:false, status, error}（调用方原样 res 回，绝不改状态码）。
 *  绝不抛（内部异常收敛成 500）、总量 4GB 上限、首行头过大/条数超上限/字节比声明多或少都如实拦。多素材版与合成版把这套「边收边写盘」逻辑只写一份。 */
export async function receiveMultiFileBody(
  req: AsyncIterable<Buffer>,
  tmp: string,
): Promise<{ ok: true; headerObj: Record<string, unknown>; srcPaths: string[] } | { ok: false; status: number; error: string }> {
  const MAX_TOTAL = 4 * 1024 * 1024 * 1024; // 4GB：多素材总字节上限（仍流式落盘·绝不进内存）
  const HEADER_CAP = 256 * 1024 * 1024; // 首行 JSON 头上限（带整份 segments/overlays/cues·再长也够·又不被无换行坏请求撑爆内存）
  const MAX_FILES = 32; // 一条时间线拼接的素材条数上限（够用又防滥用）
  let headerDone = false;
  const headerChunks: Buffer[] = [];
  let headerLen = 0;
  let headerObj: Record<string, unknown> | null = null;
  const filesMeta: Array<{ ext: string; bytes: number }> = [];
  const srcPaths: string[] = [];
  const finishes: Array<Promise<void>> = [];
  let totalBody = 0;
  let curIdx = -1;
  // 「当前正在收字节的素材」：写流 + 还差多少字节。null＝还没开或全部收完。
  // 关键：推进到下一段的 advanceFrom() 只「返回」新状态、绝不改写外层这些 let——
  //   闭包若改写被 await 跨越的 let，TS 会在 await 后把它重新放宽成可空类型（narrowing 失效）。
  //   改成纯返回后，正文循环里把 cur 快照进 const 再用，跨 await 类型稳如磐石。
  type CurFile = { ws: fs.WriteStream; remaining: number };
  let cur: CurFile | null = null;
  let earlyErr: { status: number; error: string } | null = null;

  const writeChunk = (ws: fs.WriteStream, b: Buffer): Promise<void> =>
    new Promise((resolve, reject) => ws.write(b, (err) => (err ? reject(err) : resolve())));
  // 从 fromIdx 之后找到下一个「真有字节」的素材、开写流并返回；声明 0 字节的素材当空文件立即收尾并跳过（引擎侧 probe 会如实失败）。
  // 只读 filesMeta、只 push 到 finishes/srcPaths（不改写 cur/curIdx 这些被 await 跨越的 let），返回 { cur, idx } 交由调用处本地赋值。
  const advanceFrom = (fromIdx: number): { cur: CurFile | null; idx: number } => {
    let i = fromIdx;
    for (;;) {
      i += 1;
      if (i >= filesMeta.length) return { cur: null, idx: i };
      const p = path.join(tmp, `in${i}.${filesMeta[i].ext}`);
      srcPaths[i] = p;
      const ws = fs.createWriteStream(p);
      // 只求「落盘完毕」这个信号settle（close 表示写句柄已关·随后引擎子进程读得到完整文件）；出错也 settle（真错另由 writeChunk 拒绝捕获）
      finishes.push(new Promise((resolve) => {
        ws.on('close', () => resolve());
        ws.on('error', () => resolve());
      }));
      const remaining = filesMeta[i].bytes;
      if (remaining === 0) {
        ws.end();
        continue; // 空素材：收尾后继续找下一个真有字节的
      }
      return { cur: { ws, remaining }, idx: i };
    }
  };

  try {
    for await (const chunkRaw of req) {
      let chunk = chunkRaw;
      if (!headerDone) {
        const nl = chunk.indexOf(0x0A);
        if (nl === -1) {
          headerLen += chunk.length;
          if (headerLen > HEADER_CAP) {
            earlyErr = { status: 413, error: '素材清单头过大' };
            break;
          }
          headerChunks.push(chunk);
          continue;
        }
        const head = chunk.subarray(0, nl);
        headerLen += head.length;
        if (headerLen > HEADER_CAP) {
          earlyErr = { status: 413, error: '素材清单头过大' };
          break;
        }
        headerChunks.push(head);
        headerDone = true;
        try {
          headerObj = JSON.parse(Buffer.concat(headerChunks).toString('utf8')) as Record<string, unknown>;
        } catch {
          earlyErr = { status: 400, error: '素材清单头解析失败，请重试' };
          break;
        }
        const rawFiles = Array.isArray(headerObj.files) ? (headerObj.files as unknown[]) : null;
        if (!rawFiles || !rawFiles.length) {
          earlyErr = { status: 400, error: '没有要拼接的素材（素材清单为空）' };
          break;
        }
        if (rawFiles.length > MAX_FILES) {
          earlyErr = { status: 400, error: `拼接的素材条数超过上限（${MAX_FILES} 条）` };
          break;
        }
        let declaredTotal = 0;
        let badMeta = false;
        for (const f of rawFiles) {
          const fo = (f && typeof f === 'object' ? f : {}) as { ext?: unknown; bytes?: unknown };
          const ext = String(fo.ext ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'webm';
          const b = Math.round(Number(fo.bytes));
          if (!Number.isFinite(b) || b < 0) {
            earlyErr = { status: 400, error: '素材清单里有非法的字节数' };
            badMeta = true;
            break;
          }
          declaredTotal += b;
          filesMeta.push({ ext, bytes: b });
        }
        if (badMeta) break;
        if (declaredTotal > MAX_TOTAL) {
          earlyErr = { status: 413, error: `素材总大小超过上限（${Math.round(MAX_TOTAL / 1024 / 1024)}MB）` };
          break;
        }
        if (declaredTotal === 0) {
          earlyErr = { status: 400, error: '没有收到有效的素材数据（素材都是空的），请重试' };
          break;
        }
        {
          const nx = advanceFrom(curIdx); // 开第一个真有字节的素材（跳过声明 0 字节的空素材）
          cur = nx.cur;
          curIdx = nx.idx;
        }
        chunk = chunk.subarray(nl + 1); // 头之后的第一段正文字节
      }
      // —— 正文：按各素材声明字节数依次写盘（流式·绝不进内存） ——
      let off = 0;
      while (off < chunk.length) {
        if (!cur) {
          earlyErr = { status: 400, error: '收到的素材字节比声明的多，请重试' }; // 已收满声明的全部素材却还有多余字节＝请求撒谎
          break;
        }
        const active = cur; // 快照进 const·跨下面的 await 类型恒为 CurFile（不受循环回边/闭包放宽影响）
        const take = Math.min(active.remaining, chunk.length - off);
        const slice = chunk.subarray(off, off + take);
        off += take;
        active.remaining -= take;
        totalBody += take;
        if (totalBody > MAX_TOTAL) {
          earlyErr = { status: 413, error: `素材总大小超过上限（${Math.round(MAX_TOTAL / 1024 / 1024)}MB）` };
          break;
        }
        await writeChunk(active.ws, slice);
        if (active.remaining === 0) {
          active.ws.end();
          const nx = advanceFrom(curIdx); // 本段收满→推进到下一个真有字节的素材（本地赋值·非闭包改写）
          cur = nx.cur;
          curIdx = nx.idx;
        }
      }
      if (earlyErr) break;
    }
  } catch (e) {
    earlyErr = { status: 500, error: (e as Error).message || '接收素材失败' };
  }
  // ★审查发现（2026-09-12 深读剪辑内核·高危）：提前出错/客户端断线时，正在写的那个流从没被 end——
  //   fs.WriteStream 不 end 就永远不发 close，下面 Promise.all 会整段挂死（处理器永挂、tmp 目录与句柄只漏不收）。
  //   任何提前收尾都把当前写流销毁（destroy 触发 error/close → 该流的 finish 落定），挂死在结构上消掉。
  if (cur) {
    try { cur.ws.destroy(); } catch { /* 销毁失败也不挡收尾 */ }
  }
  // 等所有已开的文件流真正落盘完毕（end/close 是异步的），再判成败——否则引擎可能读到半截文件
  await Promise.all(finishes);

  if (earlyErr) return { ok: false, status: earlyErr.status, error: earlyErr.error };
  if (!headerDone || !headerObj) return { ok: false, status: 400, error: '请求格式不对（没找到素材清单头），请重试' };
  if (cur !== null || curIdx < filesMeta.length) return { ok: false, status: 400, error: '素材数据不完整（收到的字节比声明的少），请重试' };
  return { ok: true, headerObj, srcPaths };
}

/** ★Studio 审查发现③（2026-09-12 深读剪辑内核·高危）：单素材导出把 cues/segments 塞进查询串，
 *  撞 Node 默认 16KB 头上限 → 自动字幕轨稍长就 431 且文案看不懂（「录屏→自动字幕→导出」主流流程 5 分钟以上必炸）。
 *  修法＝参数改走**请求体首行**（{"_params":{…}}\n + 录像字节·与多素材接收器同一种「头行+字节」线规）：
 *  本函数把首行剥出来解析（认得出才当参数·认不出逐字节原样奉还＝老客户端/小 cues 零回归），
 *  返回 {params, rest}：rest 是「剥掉头行后」的字节流（可直接 pipeline 落盘）。首行上限 32MB（自动字幕整轨也装得下）。 */
export async function peelParamsHeader(
  req: AsyncIterable<Buffer>,
): Promise<{ params: Record<string, unknown>; rest: AsyncIterable<Buffer> }> {
  const CAP = 32 * 1024 * 1024;
  const chunks: Buffer[] = [];
  let len = 0;
  let nlAt = -1;
  const it = req[Symbol.asyncIterator]();
  // 逐块攒到首个换行为止（或超帽/流尽）
  while (nlAt < 0 && len <= CAP) {
    const nx = await it.next();
    if (nx.done) break;
    const c = nx.value as Buffer;
    chunks.push(c);
    len += c.length;
    nlAt = c.indexOf(0x0A);
  }
  let params: Record<string, unknown> = {};
  let bodyChunks = chunks;
  if (nlAt >= 0) {
    const all = Buffer.concat(chunks);
    const head = all.subarray(0, all.indexOf(0x0A));
    const rest0 = all.subarray(all.indexOf(0x0A) + 1);
    try {
      const parsed = JSON.parse(head.toString('utf8')) as { _params?: unknown };
      if (parsed && typeof parsed === 'object' && parsed._params && typeof parsed._params === 'object') {
        params = parsed._params as Record<string, unknown>;
        bodyChunks = [rest0]; // 认出了参数头 → 正文从换行后开始
      }
    } catch {
      /* 不是参数头 → 全字节原样奉还（录像二进制就是这个情形） */
    }
  }
  const prefix = bodyChunks;
  async function* rest(): AsyncGenerator<Buffer> {
    for (const c of prefix) yield c;
    for (;;) {
      const nx = await it.next();
      if (nx.done) break;
      yield nx.value as Buffer;
    }
  }
  return { params, rest: rest() };
}


export function createStudioRouter(
  modelStore: ModelStore,
  memory: MemoryStore,
  media?: MediaStore,
  audit?: StudioAuditStore,
  knowledge?: KnowledgeStore,
  knowledgeVec?: KnowledgeVectorIndex,
  skills?: SkillsStore,
  jobs?: StudioJobsManager,
  auth?: AuthService,
): Router {
  const r = Router();

  type GenConn = { type?: string; baseURL?: string; apiKey?: string; model?: string; userParams?: Record<string, unknown> };
  const NO_IMAGE_MODEL =
    '当前没有可用的生图模型，请在「模型 → 生图」里指定一个图像模型（如火山方舟 doubao-seedream）';
  const NO_VIDEO_MODEL =
    '当前没有可用的视频模型，请在「模型 → 视频」里指定一个支持图生视频的模型（如火山方舟 doubao-seedance）';

  // C1/C8 封面·海报共用：解析当前生效生图模型 + 本角色品牌风格 → spawn 对应子命令 → 回图（海报另附设计说明）。
  //   没配生图模型即如实 400（绝不 spawn、绝不凭空假装出图，与 /api/chat/image 同口径）。
  const runImage = async (
    subcmd: 'studio-cover' | 'studio-poster',
    workspaceKey: string,
    username: string,
    body: Record<string, unknown>,
    res: import('express').Response,
  ): Promise<void> => {
    const title = String(body.title ?? '').trim();
    if (!title) {
      res.status(400).json({ error: '请先给视频起个标题，才能设计封面/海报' });
      return;
    }
    const img = resolveImageGen(modelStore, workspaceKey) as GenConn | null;
    if (!img) {
      res.status(400).json({ error: NO_IMAGE_MODEL });
      return;
    }
    const brandStyle = resolveBrandStyle(memory, media, workspaceKey);
    // C8 智能海报「像对话窗口一样参考本账号知识库/记忆/技能」（用户 2026-07-17）＋ 剪辑器智能封面同款（用户 2026-07-20「再参考知识库/记忆」）。
    //   以「视频标题 + 摘要」作检索问题，复用**与网页对话完全同一套** helper 把该账号的记忆/知识库/技能要点装配成 context，
    //   并附上当前对话模型 chatProvider（buildProviders 的第一顺位＝当前生效对话模型）——交给引擎用对话模型把要点提炼成"贴合本账号"的画面创意方向。
    //   查询按角色工作区（workspaceKey）、共享订阅按账号（username），与对话窗口同口径；任何一步失败都吞掉、绝不挡住出图。
    //   T131：模型链也按角色工作区取——该角色配了模型就用它（此前一律拿默认角色的，等于角色里配的模型白配）；
    //   角色没配任何模型才回落账号（旧能力一字不减，绝不因换角色让创意方向没模型可用）。
    let context = '';
    let chatProvider: unknown = undefined;
    if (subcmd === 'studio-poster' || subcmd === 'studio-cover') {
      const query = [title, String(body.summary ?? '')].filter(Boolean).join(' ').slice(0, 400);
      const parts: string[] = [];
      try {
        const memBlock = await memory.renderBlockAuto(workspaceKey, query, { sensitive: 'gate' });
        if (memBlock) parts.push(memBlock);
      } catch { /* 记忆取用失败绝不挡出图 */ }
      try {
        if (knowledge) {
          const kb = await gatewayAssemble({ knowledge, vectorIndex: knowledgeVec }, { account: username, workspaceKey, channel: 'studio' }, query);
          if (kb.block) parts.push(kb.block);
        }
      } catch { /* 知识库检索失败绝不挡出图 */ }
      try {
        if (skills) {
          const skShared = sharedSkillsKeyFor(skills, username);
          const auto = await skills.autoInject(workspaceKey, query, { modelKey: skillMatchModelKey({ workspaceKey, username }), extraKeys: skShared ? [skShared] : [] });
          if (auto?.block) parts.push(auto.block);
        }
      } catch { /* 技能注入失败绝不挡出图 */ }
      context = parts.join('\n\n');
      // 当前生效对话模型（与网页对话/接口服务/定时任务同源 buildProviders）——引擎据它把上面要点提炼成画面创意方向；
      //   没配对话模型 → 空数组 → chatProvider 为 undefined → 引擎自动退回直接截取要点本身（绝不因缺对话模型挡住出图）。
      const providers = buildProviders(modelStore, modelStore.hasModel(workspaceKey) ? workspaceKey : username);
      // 用户 2026-07-17「把所有字幕总结后连当前预览帧一起交 AI」：只要配了对话模型，且有可供它消化的东西
      //   ——账号要点 context / 这条视频的画面截图 frameImage / 整段字幕 summary 任一——就把当前对话模型交给引擎，
      //   让它读完整段字幕 + 看着这一帧，提炼贴合本条视频的创意方向。绝不再因「账号暂无匹配知识」就让截图/字幕白抓（那样海报永远看不到画面、读不到字幕）。
      if (providers.length && (context || body.frameImage || String(body.summary ?? '').trim())) chatProvider = providers[0];
    }
    const out = await runEngineStudio(
      subcmd,
      {
        type: img.type,
        baseURL: img.baseURL,
        apiKey: img.apiKey,
        model: img.model,
        userParams: img.userParams,
        brandStyle,
        title,
        summary: body.summary,
        frameDesc: body.frameDesc,
        aspect: body.aspect,
        extra: body.extra,
        custom: body.custom, // 海报专用：用户在按钮下方自填的提示词（用户：完全按它自定义背景海报）。封面命令不读它、无害透传。
        frameImage: body.frameImage, // 海报专用：这条视频的代表画面截图（data URL）——像对话窗口发张截图那样，让对话模型看着它定创意方向。封面不发、引擎不读、无害透传。
        context, // 海报/封面共用：本账号知识库/记忆/技能要点（剪辑器智能封面也参考·用户 2026-07-20）
        chatProvider, // 海报/封面共用：当前生效对话模型（提炼创意方向用）；没配对话模型 → undefined，引擎自动退回截取要点本身
      },
      // 封面/海报走生图模型：灵刻等异步生图内部要轮询到 300s、同步生图 HTTP 到 180s——后端铡刀给足 6 分钟（严格 > 引擎那份预算），
      // 只当引擎真卡死时才当安全网兜底，绝不像原先吃默认 180s 那样把正在正常出图的引擎拦腰砍掉（用户 2026-07-14 真机「智能封面/海报超时失败」根治）。
      { timeoutMs: 360000, fairKey: username, client: res },
    );
    if (out.images?.length) {
      const payload: Record<string, unknown> = { images: out.images, note: out.status };
      // 智能海报：把本角色标准 LOGO 原字节({b64,mime})一并回给前端，让它把 LOGO 当**可移动可缩放的画中画**单独叠上（LOGO 不再烧进背景图·用户 2026-07-17 明令）。
      //   封面不带（LOGO 已烧进封面设计里）；品牌主题关 / 没配 LOGO / 读盘失败 → resolveBrandLogo 返回 null·不带·海报照常出。
        if (typeof out.title === 'string' && out.title.trim()) payload.title = out.title.trim();
        // 智能海报：把本角色标准 LOGO 原字节({b64,mime})一并回给前端，让它把 LOGO 当**可移动可缩放的画中画**单独叠上（LOGO 不再烧进背景图·用户 2026-07-17 明令）。
        //   封面不带（LOGO 已烧进封面设计里）；品牌主题关 / 没配 LOGO / 读盘失败 → resolveBrandLogo 返回 null·不带·海报照常出。
        if (subcmd === 'studio-poster') {
          const logo = resolveBrandLogo(memory, media, workspaceKey);
          if (logo) payload.logo = logo;
        }
      res.json(payload);
      // 2.6 留痕：封面/海报真出图（花了生图额度）才记一笔——只记动作码+一句人话，绝不含标题/图。
      audit?.record(workspaceKey, subcmd === 'studio-cover' ? 'cover' : 'poster', subcmd === 'studio-cover' ? '智能封面 1 张' : '智能海报 1 张');
    } else res.status(502).json({ error: out.error || '生成失败，请稍后重试' });
  };

  // 2.1 能力探测（降级先行）：如实回「各用途是否已配置」+ 人话提示（绝不含密钥），前端据此把用不了的智能功能置灰。
  //   探测口径与真正调用同源（见 capabilities.ts），杜绝「探测说能用、真点又报错」。
  r.get('/capabilities', requireAuth, requirePermission('studio'), (_req, res) => {
    const a = getAuth(res)!;
    res.json(studioCapabilities(modelStore, a.workspaceKey));
  });

  // 2.6 操作留痕（只读·可审计·设计文档二期 2.6）：回本工作区最近的高消耗智能动作（动作码 + 一句人话消耗 + 时刻），
  //   绝不含任何素材（标题/帧/录音/字幕/模型回复）。limit 可选（>0 时只回前 limit 条）。未接审计实例时回空数组，绝不 500。
  r.get('/audit', requireAuth, requirePermission('studio'), (req, res) => {
    const a = getAuth(res)!;
    const limitRaw = Number((req.query.limit as string) ?? '');
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : undefined;
    res.json({ entries: audit ? audit.list(a.workspaceKey, limit) : [] });
  });

  r.post('/cover', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    await runImage('studio-cover', a.workspaceKey, a.username, (req.body ?? {}) as Record<string, unknown>, res);
  });

  r.post('/poster', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    await runImage('studio-poster', a.workspaceKey, a.username, (req.body ?? {}) as Record<string, unknown>, res);
  });

  // 字幕一键配图：选中一句字幕 → 据它的意思生成一张可当视频画面用的配图（画面内不出文字·不贴 LOGO/水印）。
  //   复用当前生效生图模型；没配生图模型即如实 400（绝不 spawn、绝不假装出图，与封面/海报同口径）。
  r.post('/illustrate', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = String(body.text ?? '').trim();
    if (!text) {
      res.status(400).json({ error: '请先选中一句字幕，才能为它配图' });
      return;
    }
    const img = resolveImageGen(modelStore, a.workspaceKey) as GenConn | null;
    if (!img) {
      res.status(400).json({ error: NO_IMAGE_MODEL });
      return;
    }
    const out = await runEngineStudio(
      'studio-illustrate',
      {
        type: img.type,
        baseURL: img.baseURL,
        apiKey: img.apiKey,
        model: img.model,
        userParams: img.userParams,
        text,
        aspect: body.aspect,
        extra: body.extra,
      },
      { timeoutMs: 360000, fairKey: a.username, client: res }, // 与封面/海报同档铡刀：异步生图内部要轮询·后端安全网给足 6 分钟（严格 > 引擎预算）
    );
    if (out.images?.length) {
      res.json({ images: out.images, note: out.status });
      audit?.record(a.workspaceKey, 'illustrate', '字幕配图 1 张'); // 只记动作码+一句人话消耗·绝不含字幕文本/图
    } else res.status(502).json({ error: out.error || '生成失败，请稍后重试' });
  });

  // 字幕配图一键图生视频：选中轨道上的一张配图 → 把它当首帧、连同「当初为它配图那句字幕文字」一起交给当前生效的视频大模型，生成一小段视频。
  //   走当前生效的视频模型 + 用户为它存过的全面参数（resolveVideoGen 同网页对话那处·绝不写死）；没配视频模型即如实 400（绝不 spawn、绝不假装出片）。
  //   铡刀 10 分钟（严格 > 引擎 generate_video 那份 8 分钟轮询预算·满足「串接管道下游上限≥上游」），只当引擎真卡死时兜底、绝不把正在正常出片的引擎拦腰砍断。
  r.post('/image-to-video', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const imageB64 = String(body.imageB64 ?? '').trim();
    if (!imageB64) {
      res.status(400).json({ error: '请先选中一张配图，才能图生视频' });
      return;
    }
    const vid = resolveVideoGen(modelStore, a.workspaceKey);
    if (!vid) {
      res.status(400).json({ error: NO_VIDEO_MODEL });
      return;
    }
    const out = await runEngineStudio(
      'studio-image-to-video',
      {
        type: vid.type,
        baseURL: vid.baseURL,
        apiKey: vid.apiKey,
        model: vid.model,
        userParams: vid.userParams, // 用户为该视频模型存过的全面参数（分辨率/比例/时长等），引擎侧叠进平台请求体
        imageB64,
        imageMime: body.imageMime,
        text: body.text, // 当初为这张图配图所依据的那句字幕——一并交给视频大模型（用户明令：图 + 来源字幕都给到）
        seconds: body.seconds,
        aspect: body.aspect, // 用户在「图生视频」按钮旁选的画面比例（W:H）；引擎校验后转成 --ratio / 平台 ratio 参数，缺省自适应（与旧行为逐字节一致）
      },
      { timeoutMs: 600000, fairKey: a.username, client: res },
    );
    const data = out.data as { b64?: string; mime?: string; seconds?: number } | undefined;
    if (data?.b64) {
      res.json({ video: { b64: data.b64, mime: data.mime || 'video/mp4', seconds: data.seconds }, note: out.status });
      audit?.record(a.workspaceKey, 'imageToVideo', '图生视频 1 段'); // 只记动作码+一句人话消耗·绝不含图/字幕/视频
    } else res.status(502).json({ error: out.error || '生成失败，请稍后重试' });
  });

  // C2 智能字幕：带时间的分段 segments → 断行排版 + 派生逐句时间 + SRT/VTT；只给录音 audioB64 → 走当前生效语音识别
  //   模型识别整段文字（但如实不编造逐句时间轴）；两者都没有即如实 400，绝不 spawn。
  r.post('/subtitle', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as {
      segments?: unknown;
      audioB64?: string;
      format?: string;
      aspect?: string;
      maxCpl?: number;
      maxLines?: number;
      minDwellMs?: number;
    };
    const hasSegments = Array.isArray(body.segments) && body.segments.length > 0;
    const audioB64 = String(body.audioB64 ?? '').trim();
    if (!hasSegments && !audioB64) {
      res.status(400).json({ error: '缺少字幕来源：请提供带时间的分段 segments（每段含 start/end/text），或提供录音 audioB64' });
      return;
    }
    const payload: Record<string, unknown> = {
      aspect: body.aspect,
      maxCpl: body.maxCpl,
      maxLines: body.maxLines,
      minDwellMs: body.minDwellMs,
      format: body.format,
    };
    if (hasSegments) {
      payload.segments = body.segments;
    } else {
      const asrGen = modelStore.resolveRole(a.workspaceKey, 'asr');
      if (!asrGen) {
        res.status(400).json({
          error: '当前没有配置语音识别模型（如火山方舟豆包），无法从录音出字幕；或直接提供带时间的分段 segments',
        });
        return;
      }
      payload.audioB64 = audioB64;
      payload.asrGen = asrGen;
    }
    // 录音转字幕走 ASR：单次 socket 收包超时 60s、长录音整体墙钟可达数分钟——后端铡刀给足 5 分钟，
    // 绝不像原先吃默认 180s 那样把正在识别的引擎中途 kill 掉（用户 2026-07-14 真机「录音转字幕超时失败」根治）。
    const out = await runEngineStudio('studio-subtitle', payload, { timeoutMs: 300000, fairKey: a.username, client: res });
    if (out.data) {
      res.json(out.data);
      // 2.6 留痕：只有「录音转字幕」真走了语音识别模型（花额度）才记；纯分段排版不耗模型、不记。
      if (!hasSegments) audit?.record(a.workspaceKey, 'subtitle', '录音转字幕（语音识别）');
    } else res.status(502).json({ error: out.error || '字幕生成失败，请稍后重试' });
  });

  // C3 前置·多模态对齐：只给 durationMs → 回抽帧计划（引擎不解码视频，交客户端抽帧）；给 frames → 逐帧识图 + 语音对齐；
  //   只给 asrSentences → 仅按语音时间轴对齐。三者全无即如实 400，绝不空跑。识图走当前生效对话模型（buildProviders 回退链）。
  r.post('/analyze', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as {
      frames?: unknown;
      durationMs?: unknown;
      asrSentences?: unknown;
      subtitles?: unknown;
      intervalS?: number;
      maxFrames?: number;
    };
    const hasFrames = Array.isArray(body.frames) && body.frames.length > 0;
    const hasAsr = Array.isArray(body.asrSentences) && body.asrSentences.length > 0;
    if (!hasFrames && body.durationMs == null && !hasAsr) {
      res.status(400).json({
        error: '缺少分析素材：请提供 durationMs（取抽帧计划）、或 frames（逐帧识图）、或 asrSentences（仅语音对齐）',
      });
      return;
    }
    const out = await runEngineStudio(
      'studio-analyze',
      {
        providers: buildProviders(modelStore, a.workspaceKey),
        frames: body.frames,
        durationMs: body.durationMs,
        asrSentences: body.asrSentences,
        subtitles: body.subtitles,
        intervalS: body.intervalS,
        maxFrames: body.maxFrames,
      },
      { timeoutMs: 300000, fairKey: a.username, client: res },
    );
    if (out.data) {
      res.json(out.data);
      // 2.6 留痕：只有「给帧逐帧识图」真走了视觉模型（花额度）才记；只取抽帧计划/仅语音对齐不耗模型、不记。
      if (hasFrames) {
        const n = Array.isArray(body.frames) ? body.frames.length : 0;
        audit?.record(a.workspaceKey, 'analyze', `逐帧识图 ${n} 帧`);
      }
    } else res.status(502).json({ error: out.error || '分析失败，请稍后重试' });
  });

  // C3 智能剪辑：把对齐上下文 + EDL Schema 喂对话模型 → 解析 + 安全校验；模型没配/产出不合法 → 降级到「光标空闲段自动剪辑」，
  //   没有光标遥测则如实回不合格（引擎侧「绝不编造剪辑清单」）。totalMs 非法即 400，绝不空跑。
  r.post('/edit', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as {
      totalMs?: unknown;
      context?: string;
      alignment?: unknown;
      maxCutRatio?: number;
      lockedRanges?: unknown;
      cursorTelemetry?: unknown;
    };
    const totalMs = Number(body.totalMs);
    if (!Number.isFinite(totalMs) || totalMs <= 0) {
      res.status(400).json({ error: '缺少或非法的视频总时长 totalMs' });
      return;
    }
    const out = await runEngineStudio(
      'studio-edit',
      {
        providers: buildProviders(modelStore, a.workspaceKey),
        totalMs,
        context: body.context,
        alignment: body.alignment,
        maxCutRatio: body.maxCutRatio,
        lockedRanges: body.lockedRanges,
        cursorTelemetry: body.cursorTelemetry,
      },
      { timeoutMs: 240000, fairKey: a.username, client: res },
    );
    if (out.data) {
      res.json(out.data);
      // 2.6 留痕：只有走了对话模型的「AI 剪辑推理」才记（花额度）；降级到光标空闲段是纯算法、不耗模型、不记（诚实：没花额度就别报花了）。
      if ((out.data as { source?: string }).source === 'ai') audit?.record(a.workspaceKey, 'edit', '剪辑推理 1 次');
    } else res.status(502).json({ error: out.error || '剪辑清单生成失败，请稍后重试' });
  });

  // 重点句挑选（用户 2026-07-19：重要内容自动配图、关键内容自动生成视频作画中画）：把逐句字幕交对话模型挑出
  //   最值得配画面的句编号 {images,videos}。没配对话模型/模型失败 → 502 诚实报错（前端跳过这一步、绝不编造挑选）。
  r.post('/pick-highlights', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { cues?: unknown; wantImages?: unknown; wantVideos?: unknown };
    const cues = Array.isArray(body.cues) ? body.cues : [];
    if (!cues.length) {
      res.status(400).json({ error: '没有可挑选的字幕句（cues 为空）' });
      return;
    }
    const out = await runEngineStudio(
      'studio-pick-highlights',
      {
        providers: buildProviders(modelStore, a.workspaceKey),
        cues,
        wantImages: body.wantImages,
        wantVideos: body.wantVideos,
      },
      { timeoutMs: 240000, fairKey: a.username, client: res },
    );
    if (out.data) {
      res.json(out.data);
      audit?.record(a.workspaceKey, 'pick-highlights', '重点句挑选 1 次');
    } else res.status(502).json({ error: out.error || '挑选重点句失败，请稍后重试' });
  });

  // 一键「自动剪掉停顿」：录像原始字节即请求体（application/octet-stream，边收边写临时盘、不进内存，绕开 JSON 体积上限）。
  //   选项走 query：?ext=（源容器扩展名，默认 webm）&minIdleMs=（多久算一段停顿）&maxCutRatio=（最多剪掉的比例）。
  //   引擎 studio-autocut 真跑 ffmpeg 检测「静音且静止」的废片→剪掉拼成 mp4 成片→落媒体库回同源 URL；
  //   没有可剪的停顿就如实 cut:false、绝不产假成片。临时目录用完必删（finally），子进程超时会被 kill。
  r.post('/autocut', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(500).json({ error: '媒体存储未就绪，无法保存剪辑成片' });
      return;
    }
    const q = req.query as Record<string, string | undefined>;
    const ext = (q.ext || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'webm';
    const minIdleMs = q.minIdleMs != null && q.minIdleMs !== '' ? Number(q.minIdleMs) : undefined;
    const maxCutRatio = q.maxCutRatio != null && q.maxCutRatio !== '' ? Number(q.maxCutRatio) : undefined;
    const { tmp, cleanup } = studioTmp('owl-autocut-');
    const srcPath = path.join(tmp, `in.${ext}`);
    const outPath = path.join(tmp, 'out.mp4');
    try {
      if (!(await receiveUpload(req, res, srcPath, '没有收到录像数据（请先录制或选择一段视频再自动剪辑）'))) return;
      // —— 前置校验全过（媒体就绪·收到录像·未超上限）→ 切成 NDJSON「边剪边推」：
      //   ffmpeg 检测+渲染长录像可能好几分钟，引擎逐段吐进度（读取视频信息→分析画面静止段→分析静音段→拼接成片），
      //   这里逐行推给前端实时上屏，别让用户干瞪一句写死的「自动剪辑中…」。**此刻起 HTTP 状态码已定 200，
      //   之后一切成败都走流内事件（{type:'status'|'result'|'error'}），绝不再改状态码。**空录像 400 已在上面守住（e2e ⑨）。
      const writeLine = ndjsonHead(res);
      try {
        const out = await runEngineStudio(
          'studio-autocut',
          { srcPath, outPath, minIdleMs, maxCutRatio },
          {
            fairKey: a.username, client: res,
            timeoutMs: 1800000, // 检测+渲染可能较久（长录像），给足 30 分钟；引擎内部各段另有超时守护
            onStatus: (text) => writeLine({ type: 'status', text }), // 每一段进度实时推给前端
          },
        );
        if (!out.data) {
          writeLine({ type: 'error', error: out.error || '自动剪辑失败，请稍后重试' });
        } else {
          const data = out.data as { cut?: boolean; report?: unknown; message?: unknown; outPath?: string };
          if (data.cut === true) {
            const finalPath = typeof data.outPath === 'string' && data.outPath ? data.outPath : outPath;
            if (!fs.existsSync(finalPath)) {
              writeLine({ type: 'error', error: '剪辑已完成但没找到成片文件' });
            } else {
              writeLine({ type: 'status', text: '保存成片…' }); // 落媒体库（大文件要一会儿）也告诉用户一声
              const saved = await media.saveStream(a.profileDir, fs.createReadStream(finalPath), {
                name: 'edited.mp4',
                mime: 'video/mp4',
              });
              writeLine({ type: 'result', data: { cut: true, url: saved.url, bytes: saved.bytes, report: data.report, message: data.message } });
            }
          } else {
            // 没有可剪的停顿：如实告知，不产文件、不假装剪过。
            writeLine({ type: 'result', data: { cut: false, report: data.report, message: data.message } });
          }
        }
      } catch (e) {
        // 流式已开工（200 已发），任何后续异常都只能走流内 error，绝不再 res.status()（否则「头已发」崩）。
        writeLine({ type: 'error', error: (e as Error).message || '自动剪辑失败，请稍后重试' });
      }
      res.end();
    } finally {
      cleanup();
    }
  });

  // —— 「我的录像」库（用户 2026-07-15：录制的每段都存进 OwlAgent 专属文件夹·可在应用内取用/剪辑/下载/删）——
  //   POST /recordings：把浏览器录到的原始字节（octet-stream）流式落进 <用户>/recordings/（不进内存·4GB 上限·与 autocut 同量级）。
  //   GET  /recordings：列出「我的录像」（最新在前）+ 磁盘位置（告诉用户「录像存在哪」）。
  //   DELETE /recordings?url=：删自己的一段。三条都按 profileDir 属主隔离（saveStream/list/delete 各自只碰自己目录）。
  r.post('/recordings', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(500).json({ error: '媒体存储未就绪，无法保存录像' });
      return;
    }
    const q = req.query as Record<string, string | undefined>;
    const ext = (q.ext || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'webm';
    const mime = ext === 'mp4' ? 'video/mp4' : 'video/webm';
    // 显示名：前端传人话名（不含扩展名）；只净化路径分隔符（保留空格·连字符·中文等正常文件名字符）、超长截断；缺省给个带时刻的默认名。
    const rawName = (q.name || '').toString().replace(/[\\/:*?"<>|]/g, ' ').trim().slice(0, 80);
    const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '-');
    const displayName = `${rawName || '屏幕录制 ' + stamp}.${ext}`;
    const MAX_BYTES = 4 * 1024 * 1024 * 1024; // 4GB：录屏可能很大，与媒体上限同量级
    try {
      const saved = await media.saveStream(a.profileDir, req, {
        name: `rec.${ext}`,
        mime,
        category: 'recordings',
        displayName,
        maxBytes: MAX_BYTES,
      });
      if (saved.bytes === 0) {
        // 空录像：别在库里留 0 字节空壳——删掉它，如实回 400。
        media.deleteByUrl(a.profileDir, saved.url);
        res.status(400).json({ error: '没有收到录像数据（请先录制一段再保存）' });
        return;
      }
      res.json({ url: saved.url, name: displayName, bytes: saved.bytes });
    } catch (e) {
      const msg = (e as Error).message || '保存录像失败';
      res.status(/超过上限/.test(msg) ? 413 : 500).json({ error: msg });
    }
  });

  r.get('/recordings', requireAuth, requirePermission('studio'), (_req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.json({ recordings: [], folder: '' });
      return;
    }
    res.json({ recordings: media.listRecordings(a.profileDir), folder: media.recordingsDir(a.profileDir) });
  });

  r.delete('/recordings', requireAuth, requirePermission('studio'), (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(500).json({ error: '媒体存储未就绪' });
      return;
    }
    const url = (req.query.url || '').toString();
    if (!url) {
      res.status(400).json({ error: '缺少要删除的录像地址' });
      return;
    }
    const del = media.deleteByUrl(a.profileDir, url);
    if (!del.ok) {
      res.status(400).json({ error: '删除失败：地址不合法或无权限' });
      return;
    }
    res.json({ ok: true, deleted: del.deleted });
  });

  // —— 预览代理（用户 2026-07-21「预览老是卡·彻底解决」）：轻量预览片服务 + 后台预热 ——
  //   GET /preview-proxy?src=/api/media/...：缓存好→直接发 720p H.264 轻量片（sendFile 自带 Range·拖放秒定位）；
  //     没好→顺手起后台转码、302 放原片（第一次播放绝不等待）；非视频/解析不出→如实 400 或直通原地址。
  //   ★鉴权必须走「媒体同款」而非 requireAuth（用户 2026-07-22 真机坑「打开保存的工程点播放没反应、摄像头画面全黑」的病根）：
  //     <video> 元素发请求**带不了 Authorization 头**——requireAuth 401 会把整条视频请求挡死、预览台瘫痪。
  //     与 /api/media 下载安全闸同一口径：本地模式单机可信放行；公开模式认 Authorization 头或 httpOnly 媒体 cookie、普通用户只取自己目录。
  r.get('/preview-proxy', (req, res) => {
    const src = String(req.query.src ?? '');
    const disk = media ? media.resolveUrlToPath(src) : null;
    if (!media || !disk) {
      res.status(400).json({ error: '只认同源媒体地址' });
      return;
    }
    if (auth?.publicMode) {
      const hdr = getAuth(res);
      let role: 'admin' | 'user' | null = hdr?.role ?? null;
      let userSeg: string | null = hdr ? media.userSeg(hdr.profileDir) : null;
      if (!hdr) {
        const o = ownerFromToken(auth, media, readCookie(req, MEDIA_SESSION_COOKIE));
        if (o) {
          role = o.role;
          userSeg = o.userSeg;
        }
      }
      if (!role || !userSeg) {
        res.status(401).end();
        return;
      }
      // ★T106：属主判定改按**真实落盘路径**（media.isOwnedBySeg），不再比 URL 首段字符串——
      //   首段可以写成自己的、再用 `../` 横穿到别人目录（resolveUrlToPath 已堵住穿越，这里是第二道）；
      //   同时去掉原来的 `m &&` 短路：正则不匹配时原先一道闸都不跑。管理员照旧跨用户放行。
      if (role !== 'admin' && !media.isOwnedBySeg(userSeg, disk)) {
        res.status(403).end();
        return;
      }
    }
    if (!isProxyableVideo(disk)) {
      res.redirect(302, src); // 非视频本就轻·直通原片
      return;
    }
    const cache = previewCachePath(media.directory, disk);
    if (previewCacheFresh(disk, cache)) {
      res.sendFile(cache, { acceptRanges: true, dotfiles: 'allow' }); // dotfiles:'allow'（升 Express 5）：轻量片在媒体根 .preview-cache 隐藏夹里，send 1.x 对路径里「.」开头的段默认回 404（老版只看文件名）——路径由服务端算出、只放行这一个缓存夹（e2e-preview-proxy ⑤ 抓到）
      return;
    }
    void ensurePreviewProxy(media.directory, disk); // 后台转码·本次先放原片
    res.redirect(302, src);
  });

  //   POST /preview-proxy/prepare {src}：前端打开工程/载入素材时逐条预热——剪辑时常播的那几条提前转好，播放即走轻量片（fetch 带令牌·照走 requireAuth）。
  r.post('/preview-proxy/prepare', requireAuth, requirePermission('studio'), (req, res) => {
    const src = String((req.body as { src?: unknown } | undefined)?.src ?? '');
    const disk = media ? media.resolveUrlToPath(src) : null;
    if (!media || !disk) {
      res.status(400).json({ error: '只认同源媒体地址' });
      return;
    }
    // ★T106：prepare 此前一道属主闸都没有——任何有 studio 权限的用户都能对他人视频起后台转码，
    //   并借 ready 字段探测他人媒体库里有没有某个文件。补成与 GET 同一把尺（media.isOwnedPath）。
    //   两种部署都判（prepare 走 requireAuth、身份恒在，不像 <video> 那样带不了令牌）；管理员照旧放行。
    const pa = getAuth(res)!;
    if (pa.role !== 'admin' && !media.isOwnedPath(pa.profileDir, disk)) {
      res.status(403).json({ error: '只能预热自己的素材' });
      return;
    }
    if (!isProxyableVideo(disk)) {
      res.json({ ready: true, proxied: false });
      return;
    }
    const ready = previewCacheFresh(disk, previewCachePath(media.directory, disk));
    if (!ready) void ensurePreviewProxy(media.directory, disk);
    res.json({ ready });
  });

  // —— 工程素材字节持久化（用户 2026-07-17：画中画/导入/生成素材随工程存下、重开能恢复）——
  //   POST /materials：把剪辑器里本次会话内的一条素材（导入的视频、配音、配图、图生视频、摄像头画中画等·前端此刻是 blob: 临时字节）
  //   以 octet-stream 流式落进媒体库（不进内存·512MB 上限），换回**能长期打开的同源地址**，供工程存档（params.materials）引用——下次打开画面/声音就都能恢复。
  //   真实 MIME 由前端带上（?mime=·octet-stream 只是传输编码）：据它把字节归类到 images/audio/video 并定扩展名——**绝不落进 recordings**，免污染「我的录像」库；
  //   非法/缺失 MIME 退到 files 类目（仍是同源可取地址）。按 profileDir 属主隔离（只写自己目录）。
  r.post('/materials', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(500).json({ error: '媒体存储未就绪，无法保存素材' });
      return;
    }
    const q = req.query as Record<string, string | undefined>;
    const rawMime = (q.mime || '').toString().toLowerCase();
    // 只认 image/audio/video 三大类的规范 MIME（据它自动归类+定扩展名）；其余一律不透传给存储层（退 files 类目·由 saveStream 兜底）。
    const mime = /^(image|audio|video)\/[a-z0-9][a-z0-9.+-]{0,40}$/.test(rawMime) ? rawMime : '';
    const MAX_BYTES = 512 * 1024 * 1024; // 512MB：单条素材（配图/配音/画中画视频/导入片段）足够，又不至于让工程素材撑爆磁盘
    try {
      const saved = await media.saveStream(a.profileDir, req, {
        ...(mime ? { mime } : {}),
        maxBytes: MAX_BYTES,
      });
      if (saved.bytes === 0) {
        // 空素材：别在库里留 0 字节空壳——删掉它，如实回 400。
        media.deleteByUrl(a.profileDir, saved.url);
        res.status(400).json({ error: '没有收到素材数据' });
        return;
      }
      res.json({ url: saved.url, bytes: saved.bytes });
    } catch (e) {
      const msg = (e as Error).message || '保存素材失败';
      res.status(/超过上限/.test(msg) ? 413 : 500).json({ error: msg });
    }
  });

  // 录屏创作「按时间线导出成片」v1：把剪辑器时间线视频轨各片段的素材区间逐段切、按时间线顺序拼成一份 H.264/AAC MP4。
  //   段清单 segments＝[[start,end],…]（秒·源内时间）走查询串（小数据），录像原始字节即请求体（octet-stream，边收边写临时盘）。
  //   先把 segments 解析+校验干净（坏/空一律 400·在收录像字节之前就诚实挡住，别白收一大坨），再流式收录像→引擎 studio-timeline-export
  //   →ffmpeg trim+concat→落媒体库回同源 URL。诚实边界 v1：只单轨顺拼——空档不产黑场、多轨叠加/画面变换不纳入。临时目录用完必删。
  r.post('/timeline-export', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(500).json({ error: '媒体存储未就绪，无法保存导出成片' });
      return;
    }
    // ★Studio 审查发现③：参数两路都认——查询串（老客户端/小数据·零回归）+ 请求体首行 _params（自动字幕整轨
    //   这类大致本走这里，绕开 16KB 头上限）。先剥首行再校验（校验完才收正文·不白收一大坨的口径不变）。
    const peeled = await peelParamsHeader(req as AsyncIterable<Buffer>);
    const q = { ...(req.query as Record<string, unknown>), ...peeled.params } as Record<string, unknown>;
    // 取参统一走这一把尺：字符串原样、对象（体路来的）JSON 化回文本、没给就是 undefined——与原先「只读查询串」逐字节同口径。
    const qs = (k: string): string | undefined =>
      typeof q[k] === 'string' ? (q[k] as string) : (q[k] === undefined ? undefined : JSON.stringify(q[k]));
    const ext = (qs('ext') || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'webm';
    // 先把时间线段解析+校验干净：坏 JSON/空清单一律 400（在收录像字节之前就诚实挡住·不白收一大坨录像）。
    //   每段 [start,end] 之外可选带第三位 effects（该段挂的效果层·如去掉声音）：只透白名单效果，无效果的段仍是 2 元组（发给引擎逐字节零回归）。
    //   解析/清洗这套逻辑与多素材版共用（parseTimelineSegments 等模块级纯函数·同一逻辑只留一处）。
    const segments = parseTimelineSegments(safeJsonParse(qs('segments'), []));
    if (segments.length === 0) {
      res.status(400).json({ error: '时间线上没有可导出的视频片段（请先在时间线上保留至少一段再导出）' });
      return;
    }
    // 目标画布（竖/横/方切换）：可选·脏/缺一律当没给（→按素材原尺寸导出，零回归）。宽高强转正偶数、fit 只认 contain/cover/blur。
    const canvas = parseExportCanvas(safeJsonParse(qs('canvas'), null));
    // 可编辑字幕轨（前端已按导出压缩时间重映射成秒·[{start,end,text,style?}]）：可选·脏/缺一律当没给（→不烧字幕·零回归）。
    //   最终归一（秒→毫秒·丢空句·排序）在引擎 normalize_export_cues 里做；这里只安全解析+清洗白名单（同一逻辑只留一处）。逐句 style 白名单同上。
    const cues = parseExportCues(safeJsonParse(qs('cues'), null));
    // 字幕整轨颜色/位置样式（cueStyle）：可选·只认白名单值（颜色 white/yellow/black·位置 bottom/top），脏/缺一律当没给（→引擎默认白字底部·零回归）。
    const cueStyle = withVideoSubtitleDefaults(parseExportCueStyle(safeJsonParse(qs('cueStyle'), null)), resolveVideoFormat(memory, media, a.workspaceKey));
    // 整片输出效果（beautify 美化衬底 / progress 加进度条）：可选·只透白名单、去重、按固定顺序（先衬底后进度条），脏/缺/空一律当没给（→不套·零回归）。
    const outputEffectsClean = sanitizeStudioOutputEffects(safeJsonParse(qs('outputEffects'), null));
    const outputEffects = outputEffectsClean.length ? outputEffectsClean : undefined;
    // 去黑边：可选布尔·导出时自动探测源四周纯黑边、在装画布之前裁掉；没黑边则照常导出并如实标注（缺/非真值＝不去·零回归）。
    const deblack = qs('deblack') === 'true' || qs('deblack') === '1' || q.deblack === true;
    const { tmp, cleanup } = studioTmp('owl-tlexport-');
    const srcPath = path.join(tmp, `in.${ext}`);
    const outPath = path.join(tmp, 'out.mp4');
    try {
      const limiter = byteLimitTransform();
      try {
        await pipeline(peeled.rest, limiter, fs.createWriteStream(srcPath));
      } catch (e) {
        const msg = (e as Error).message || '接收录像失败';
        res.status(/超过上限/.test(msg) ? 413 : 500).json({ error: msg });
        return;
      }
      if (limiter.bytes === 0) {
        res.status(400).json({ error: '没有收到录像数据（请先录制或选择一段视频再导出）' });
        return;
      }
      // —— 前置校验全过（媒体就绪·段合法·收到录像·未超上限）→ 切成 NDJSON「边导边推」（共用收尾·同一逻辑只留一处）：
      //   此刻起 HTTP 状态码已定 200，之后一切成败都走流内事件。空段/空录像 400 已在上面守住。
      await streamExportRunAndSave(
        'studio-timeline-export',
        { srcPath, outPath, segments, ...(canvas ? { canvas } : {}), ...(cues ? { cues } : {}), ...(cueStyle ? { cueStyle } : {}), ...(outputEffects ? { outputEffects } : {}), ...(deblack ? { deblack: true } : {}) },
        outPath, media, a.profileDir, res, '按时间线导出失败，请稍后重试',
        resolveVideoFormat(memory, media, a.workspaceKey), !canvas,
      );
    } finally {
      cleanup();
    }
  });

  // 「按时间线导出成片·多素材版」：把编辑器里多条素材（本次录像 + 导入的素材）取自各自的片段，按时间线顺序拼成一整条成片。
  //   与单素材版的关键区别——请求体是「一行 JSON 头 + N 段素材字节顺序拼接」（octet-stream）：
  //     {"files":[{"ext":"webm","bytes":…},{"ext":"mp4","bytes":…}], "segments":[[source,start,end],…], "canvas":…, "cues":…, "cueStyle":…, "outputEffects":…}\n<素材0字节><素材1字节>…
  //   头里声明每段素材的字节数，正文按声明长度依次切成 N 个临时文件（流式落盘·绝不进内存·总量 4GB 上限）。段里的 source＝取自第几个素材（0 基）。
  //   多素材必给画布（各素材尺寸各异·逐段归一到同一张画布才拼得齐）。诚实边界：只做顺序拼接（画中画/多轨叠放属后续叠层合成）；不做去黑边（逐素材各异·不一刀切错）。
  //   解析 segments/canvas/cues/cueStyle/outputEffects 全走与单素材共用的那套纯函数（同一逻辑只留一处）。
  r.post('/timeline-export-multi', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(500).json({ error: '媒体存储未就绪，无法保存导出成片' });
      return;
    }
    const { tmp, cleanup } = studioTmp('owl-tlexportm-');
    const outPath = path.join(tmp, 'out.mp4');
    try {
      // —— 流式收 N 段素材字节：先攒首行 JSON 头再按声明字节数切成 N 个临时文件（共用「边收边写盘·绝不进内存」骨架·同一逻辑只留一处）——
      const recv = await receiveMultiFileBody(req as AsyncIterable<Buffer>, tmp);
      if (!recv.ok) {
        res.status(recv.status).json({ error: recv.error });
        return;
      }
      const { headerObj, srcPaths } = recv;
      // —— 素材全部落盘 → 解析时间线（走与单素材共用的那套纯函数·同一逻辑只留一处）——
      const segments = parseTimelineSegmentsMulti(headerObj.segments, srcPaths.length);
      if (segments.length === 0) {
        res.status(400).json({ error: '时间线上没有可导出的视频片段（都落在素材范围外或时长为零）' });
        return;
      }
      const canvas = parseExportCanvas(headerObj.canvas);
      if (!canvas) {
        res.status(400).json({ error: '多素材拼接必须给定画布尺寸（各素材尺寸不一·要先归一到同一张画布），无法凭空拼起' });
        return;
      }
      const cues = parseExportCues(headerObj.cues);
      const cueStyle = withVideoSubtitleDefaults(parseExportCueStyle(headerObj.cueStyle), resolveVideoFormat(memory, media, a.workspaceKey));
      const oe = sanitizeStudioOutputEffects(headerObj.outputEffects);
      const outputEffects = oe.length ? oe : undefined;
      // —— 前置校验全过 → 切成 NDJSON「边导边推」（共用收尾·同一逻辑只留一处）——
      await streamExportRunAndSave(
        'studio-timeline-export-multi',
        { srcPaths, outPath, segments, canvas, ...(cues ? { cues } : {}), ...(cueStyle ? { cueStyle } : {}), ...(outputEffects ? { outputEffects } : {}) },
        outPath, media, a.profileDir, res, '多素材拼接导出失败，请稍后重试',
        resolveVideoFormat(memory, media, a.workspaceKey),
      );
    } finally {
      cleanup();
    }
  });

  // 画中画合成导出：底轨（多素材拼接）之上再叠若干「画中画」小窗（相机/贴片/二次录屏等），
  //   每个叠加层落在画布指定位置和大小、在指定时间段显现，声音也一并混进底轨。
  //   请求体与多素材拼接同构（首行 JSON 头 + N 段素材字节·边收边写盘），头里多带一个 overlays 数组。
  //   前置校验（素材/底轨时间线/画布/叠加层）全在本机做，全过才切 NDJSON「边导边推」；引擎 studio-timeline-export-composite
  //   全在本机 ffmpeg 合成（无大模型、不联网）→ 落媒体库回同源 URL。临时目录用完必删（finally）。
  r.post('/timeline-export-composite', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(500).json({ error: '媒体存储未就绪，无法保存导出成片' });
      return;
    }
    const { tmp, cleanup } = studioTmp('owl-tlexportc-');
    const outPath = path.join(tmp, 'out.mp4');
    try {
      // —— 流式收 N 段素材字节（与多素材拼接共用同一套「边收边写盘」骨架·同一逻辑只留一处）——
      const recv = await receiveMultiFileBody(req as AsyncIterable<Buffer>, tmp);
      if (!recv.ok) {
        res.status(recv.status).json({ error: recv.error });
        return;
      }
      const { headerObj, srcPaths } = recv;
      // —— 底轨时间线（与单/多素材共用的那套纯函数·同一逻辑只留一处）——
      const segments = parseTimelineSegmentsMulti(headerObj.segments, srcPaths.length);
      if (segments.length === 0) {
        res.status(400).json({ error: '底轨时间线上没有可导出的视频片段（都落在素材范围外或时长为零）' });
        return;
      }
      const canvas = parseExportCanvas(headerObj.canvas);
      if (!canvas) {
        res.status(400).json({ error: '画中画合成必须给定画布尺寸（各素材尺寸不一·要先归一到同一张画布），无法凭空叠起' });
        return;
      }
      // —— 画中画叠加层：越界/时长为零/尺寸非法的逐个剔除（纯函数·与时间线同源校验思路）——
      const overlays = parseOverlays(headerObj.overlays, srcPaths.length);
      // —— 纯音频轨（字幕配音/配乐·无画面只混声）：越界/时长为零的逐条剔除（同源校验·前端有配音才带·缺则空数组零回归）——
      const audios = parseAudios(headerObj.audios, srcPaths.length);
      // —— 静态图源下标（字幕一键配图落成的图片素材）：越界/非法/重复剔除·前端有配图才带·缺则空数组零回归（全按视频）——
      const imageSources = parseImageSources(headerObj.imageSources, srcPaths.length);
      // —— 智能海报背景下标（草稿参数一键生成的背景图·单个下标）：越界/非法一律 undefined·前端点了海报才带·缺则无海报零回归——
      const posterSource = parsePosterSource(headerObj.posterSource, srcPaths.length);
      const cues = parseExportCues(headerObj.cues);
      const cueStyle = withVideoSubtitleDefaults(parseExportCueStyle(headerObj.cueStyle), resolveVideoFormat(memory, media, a.workspaceKey));
      const oe = sanitizeStudioOutputEffects(headerObj.outputEffects);
      const outputEffects = oe.length ? oe : undefined;
      // —— 底轨开头空档秒数（智能封面全轨后移·用户 2026-07-22「LOGO 前面留了 1 秒空白导出却没留」）：有限正数才透给引擎补黑场段·缺省/脏值一律不带（零回归）——
      const leadGapN = Number(headerObj.leadGapS);
      const leadGapS = Number.isFinite(leadGapN) && leadGapN > 0.02 && leadGapN <= 600 ? leadGapN : undefined;
      // —— 前置校验全过 → 切成 NDJSON「边导边推」（共用收尾·同一逻辑只留一处）——
      await streamExportRunAndSave(
        'studio-timeline-export-composite',
        { srcPaths, outPath, segments, overlays, ...(audios.length ? { audios } : {}), ...(imageSources.length ? { imageSources } : {}), ...(posterSource !== undefined ? { posterSource } : {}), ...(leadGapS !== undefined ? { leadGapS } : {}), canvas, ...(cues ? { cues } : {}), ...(cueStyle ? { cueStyle } : {}), ...(outputEffects ? { outputEffects } : {}) },
        outPath, media, a.profileDir, res, '画中画合成导出失败，请稍后重试',
        resolveVideoFormat(memory, media, a.workspaceKey),
      );
    } finally {
      cleanup();
    }
  });

  // 4.3 长任务后台化：后台任务（发起即回 id·引擎后台真跑·进度落盘·关页/刷新不丢·回来接着看）。
  //   kind=text-video（图文成片·纯服务端生成）；kind=oneclick（一键成片·前端先把素材上传成媒体 URL，这里反解成落盘路径再后台跑）。
  r.post('/jobs', requireAuth, requirePermission('studio'), (req, res) => {
    const a = getAuth(res)!;
    if (!jobs) {
      res.status(503).json({ error: '后台任务服务未就绪' });
      return;
    }
    const body = (req.body ?? {}) as { requestId?: unknown; kind?: unknown; text?: unknown; title?: unknown; canvas?: unknown; materialUrls?: unknown; durations?: unknown; totalMs?: unknown; alignment?: unknown };
    const requestId = body.requestId;
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{12,96}$/.test(requestId))) {
      res.status(400).json({ error: '成片提交编号无效' });
      return;
    }
    const canvas = parseExportCanvas(body.canvas);
    if (body.kind === 'oneclick') {
      if (!media) {
        res.status(500).json({ error: '媒体存储未就绪' });
        return;
      }
      const urls = Array.isArray(body.materialUrls) ? body.materialUrls.filter((u) => typeof u === 'string' && u.trim()) : [];
      if (!urls.length) {
        res.status(400).json({ error: '没有可成片的素材（materialUrls 为空）' });
        return;
      }
      const srcPaths: string[] = [];
      for (const u of urls) {
        const hit = media.resolveByUrl(a.profileDir, String(u));
        if (!hit || !hit.diskPath || !fs.existsSync(hit.diskPath)) {
          res.status(400).json({ error: '有素材找不到了（可能已删除或换账号），请重新上传后再一键成片' });
          return;
        }
        srcPaths.push(hit.diskPath);
      }
      const cutJob = jobs.startOneclick(a.username, a.workspaceKey, a.profileDir, {
        requestId, srcPaths,
        durations: Array.isArray(body.durations) ? body.durations as number[] : undefined,
        canvas: canvas || undefined,
        totalMs: Number.isFinite(Number(body.totalMs)) ? Number(body.totalMs) : undefined,
        alignment: Array.isArray(body.alignment) ? body.alignment as unknown[] : undefined,
      });
      if (!('id' in cutJob)) {
        res.status(400).json({ error: cutJob.error });
        return;
      }
      res.json({ job: studioJobView(cutJob) });
      return;
    }
    if (body.kind !== 'text-video') {
      res.status(400).json({ error: '暂只支持图文成片（kind=text-video）与一键成片（kind=oneclick）后台任务' });
      return;
    }
    const videoJob = jobs.startTextVideo(a.username, a.workspaceKey, a.profileDir, {
      requestId,
      text: typeof body.text === 'string' ? body.text : '',
      title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : undefined,
      canvas: canvas || undefined,
    });
    if (!('id' in videoJob)) {
      res.status(400).json({ error: videoJob.error });
      return;
    }
    res.json({ job: studioJobView(videoJob) });
  });
  r.get('/jobs', requireAuth, requirePermission('studio'), (_req, res) => {
    const a = getAuth(res)!;
    if (!jobs) {
      res.status(503).json({ error: '后台任务服务未就绪' });
      return;
    }
    res.json({ jobs: jobs.list(a.username, a.workspaceKey).map(studioJobView) });
  });
  r.get('/jobs/:id', requireAuth, requirePermission('studio'), (req, res) => {
    const a = getAuth(res)!;
    if (!jobs) {
      res.status(503).json({ error: '后台任务服务未就绪' });
      return;
    }
    const job = jobs.get(a.username, String(req.params.id || ''), a.workspaceKey);
    if (!job) {
      res.status(404).json({ error: '任务不存在或已过期' });
      return;
    }
    res.json({ job: studioJobView(job) });
  });

  r.post('/jobs/:id/cancel', requireAuth, requirePermission('studio'), (req, res) => {
    const a = getAuth(res)!;
    if (!jobs) {
      res.status(503).json({ error: '后台任务服务未就绪' });
      return;
    }
    const job = jobs.cancel(a.username, String(req.params.id || ''), a.workspaceKey);
    if (!job) {
      res.status(404).json({ error: '任务不存在或已过期' });
      return;
    }
    res.json({ job: studioJobView(job) });
  });

  // 一键「转成 MP4」：把浏览器录出的 WebM 原样重编码成通吃各端的 H.264/AAC MP4（不剪辑、不改内容），
  //   专治「PPT 插不进、发微信打不开、老播放器不认」。录像原始字节即请求体（octet-stream，边收边写临时盘）。
  //   引擎 studio-transcode 全在本机 ffmpeg 做（无大模型、不联网）→ 落媒体库回同源 URL；
  //   ffmpeg 缺失/读不出/转换失败都如实原因、绝不产半截假文件。临时目录用完必删（finally），子进程超时会被 kill。
  r.use('/', createStudioMediaRouter({ media, modelStore })); // 媒体加工族拆出（2026-08-23·原位挂载·顺序不变）

  return r;
}

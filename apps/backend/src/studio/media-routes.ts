// 视频创作台·媒体加工路由族（2026-08-23 从 studio/routes.ts 拆出）：
// transcode（转码）/gif（动图）/trim（裁剪）/subtitle-burn（字幕烧录）/auto-subtitle（自动字幕）/frame（抽帧）/
// compress（压缩）/storyboard（分镜图）/vertical（转竖屏）——全部「收素材字节 → spawn 引擎子命令真加工 → 落媒体库回同源 URL」。
// 解析用 ./parse.js 纯函数族；接收父工厂注入的 media/modelStore。routes.ts 原位挂载（顺序不变）。
import { Router } from 'express';
import { pipeline } from 'node:stream/promises';
import fs from 'node:fs';
import path from 'node:path';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { runEngineStudio } from '../core/engine-run.js';
import type { ModelStore } from '../models/store.js';
import type { MediaStore } from '../media/store.js';
import { Transform } from 'node:stream'; // 首行 JSON 头拆分流（splitter·非上限流）
import { studioTmp, receiveUpload, ndjsonHead } from './upload.js'; // 上传处理器三件套（九端点前言归一·2026-08-25）
import { receiveMultiFileBody } from './routes.js';

/** 媒体加工族路由（deps 由 createStudioRouter 注入·一处挂载）。 */
export function createStudioMediaRouter(deps: { media?: MediaStore; modelStore: ModelStore }): Router {
  const { media, modelStore } = deps;
  const r = Router();
  void modelStore; // 现族内未直接用（保留签名与父工厂对齐·后续媒体族要用模型时免改签名）

  r.post('/transcode', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(500).json({ error: '媒体存储未就绪，无法保存转换成片' });
      return;
    }
    const q = req.query as Record<string, string | undefined>;
    const ext = (q.ext || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'webm';
    const { tmp, cleanup } = studioTmp('owl-transcode-');
    const srcPath = path.join(tmp, `in.${ext}`);
    const outPath = path.join(tmp, 'out.mp4');
    try {
      if (!(await receiveUpload(req, res, srcPath, '没有收到录像数据（请先录制或选择一段视频再转换格式）'))) return;
      const writeLine = ndjsonHead(res);
      try {
        const out = await runEngineStudio(
          'studio-transcode',
          { srcPath, outPath },
          {
            fairKey: a.username, client: res,
            timeoutMs: 1800000, // 长录像重编码可能较久，给足 30 分钟
            onStatus: (text) => writeLine({ type: 'status', text }),
          },
        );
        if (!out.data) {
          writeLine({ type: 'error', error: out.error || '转换 MP4 失败，请稍后重试' });
        } else {
          const data = out.data as { report?: unknown; outPath?: string };
          const finalPath = typeof data.outPath === 'string' && data.outPath ? data.outPath : outPath;
          if (!fs.existsSync(finalPath)) {
            writeLine({ type: 'error', error: '转换已完成但没找到成片文件' });
          } else {
            writeLine({ type: 'status', text: '保存成片…' });
            const saved = await media.saveStream(a.profileDir, fs.createReadStream(finalPath), {
              name: 'converted.mp4',
              mime: 'video/mp4',
            });
            writeLine({ type: 'result', data: { url: saved.url, bytes: saved.bytes, report: data.report } });
          }
        }
      } catch (e) {
        writeLine({ type: 'error', error: (e as Error).message || '转换 MP4 失败，请稍后重试' });
      }
      res.end();
    } finally {
      cleanup();
    }
  });

  // 一键「转成 GIF」：把一段短录屏降帧+缩宽+自适应调色板转成到处能自动循环播放的动图（贴进聊天/文档/工单即播、不用播放器）。
  //   录像原始字节即请求体（octet-stream，边收边写临时盘）。引擎 studio-gif 全在本机 ffmpeg 做（无大模型、不联网）→ 落媒体库回同源 URL；
  //   GIF 无声（丢音轨是格式所限，前端已如实说明）。ffmpeg 缺失/读不出/转换失败都如实原因、绝不产半截假文件。临时目录用完必删（finally），子进程超时会被 kill。
  r.post('/gif', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(500).json({ error: '媒体存储未就绪，无法保存 GIF' });
      return;
    }
    const q = req.query as Record<string, string | undefined>;
    const ext = (q.ext || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'webm';
    const { tmp, cleanup } = studioTmp('owl-gif-');
    const srcPath = path.join(tmp, `in.${ext}`);
    const outPath = path.join(tmp, 'out.gif');
    try {
      if (!(await receiveUpload(req, res, srcPath, '没有收到录像数据（请先录制或选择一段视频再转成 GIF）'))) return;
      const writeLine = ndjsonHead(res);
      try {
        const out = await runEngineStudio(
          'studio-gif',
          { srcPath, outPath },
          {
            fairKey: a.username, client: res,
            timeoutMs: 1800000, // 与转 MP4 同量级，给足余量
            onStatus: (text) => writeLine({ type: 'status', text }),
          },
        );
        if (!out.data) {
          writeLine({ type: 'error', error: out.error || '转换 GIF 失败，请稍后重试' });
        } else {
          const data = out.data as { report?: unknown; outPath?: string };
          const finalPath = typeof data.outPath === 'string' && data.outPath ? data.outPath : outPath;
          if (!fs.existsSync(finalPath)) {
            writeLine({ type: 'error', error: '转换已完成但没找到 GIF 文件' });
          } else {
            writeLine({ type: 'status', text: '保存成片…' });
            const saved = await media.saveStream(a.profileDir, fs.createReadStream(finalPath), {
              name: 'converted.gif',
              mime: 'image/gif',
            });
            writeLine({ type: 'result', data: { url: saved.url, bytes: saved.bytes, report: data.report } });
          }
        }
      } catch (e) {
        writeLine({ type: 'error', error: (e as Error).message || '转换 GIF 失败，请稍后重试' });
      }
      res.end();
    } finally {
      cleanup();
    }
  });

  // 一键「裁掉片头片尾」：按秒数掐掉开头手忙脚乱的几秒、去掉结尾伸手去停的几秒——录屏最常用的一刀。
  //   头/尾秒数走 query（head/tail），录像原始字节即请求体（octet-stream，边收边写临时盘）。引擎 studio-trim 全在本机 ffmpeg 帧级精确切
  //   （无大模型、不联网）→ 落媒体库回同源 MP4；掐头去尾都填 0（nothing_to_trim）或加起来比整段还长（over_trim）→ 引擎如实告知、绝不产空片。临时目录用完必删。
  r.post('/trim', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(500).json({ error: '媒体存储未就绪，无法保存裁剪结果' });
      return;
    }
    const q = req.query as Record<string, string | undefined>;
    const ext = (q.ext || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'webm';
    const headSec = Math.max(0, Number(q.head) || 0);
    const tailSec = Math.max(0, Number(q.tail) || 0);
    const { tmp, cleanup } = studioTmp('owl-trim-');
    const srcPath = path.join(tmp, `in.${ext}`);
    const outPath = path.join(tmp, 'out.mp4');
    try {
      if (!(await receiveUpload(req, res, srcPath, '没有收到录像数据（请先录制或选择一段视频再裁剪片头片尾）'))) return;
      const writeLine = ndjsonHead(res);
      try {
        const out = await runEngineStudio(
          'studio-trim',
          { srcPath, outPath, headSec, tailSec },
          {
            fairKey: a.username, client: res,
            timeoutMs: 1800000,
            onStatus: (text) => writeLine({ type: 'status', text }),
          },
        );
        if (!out.data) {
          // 引擎的诚实原因（含 nothing_to_trim / over_trim「裁完就没有画面了」）原样带回前端，绝不含糊成一句「失败」
          writeLine({ type: 'error', error: out.error || '裁剪失败，请稍后重试' });
        } else {
          const data = out.data as { report?: unknown; outPath?: string };
          const finalPath = typeof data.outPath === 'string' && data.outPath ? data.outPath : outPath;
          if (!fs.existsSync(finalPath)) {
            writeLine({ type: 'error', error: '裁剪已完成但没找到成片' });
          } else {
            writeLine({ type: 'status', text: '保存成片…' });
            const saved = await media.saveStream(a.profileDir, fs.createReadStream(finalPath), {
              name: 'converted-trim.mp4',
              mime: 'video/mp4',
            });
            writeLine({ type: 'result', data: { url: saved.url, bytes: saved.bytes, report: data.report } });
          }
        }
      } catch (e) {
        writeLine({ type: 'error', error: (e as Error).message || '裁剪失败，请稍后重试' });
      }
      res.end();
    } finally {
      cleanup();
    }
  });

  r.post('/subtitle-burn', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(500).json({ error: '媒体存储未就绪，无法保存烧字幕结果' });
      return;
    }
    const q = req.query as Record<string, string | undefined>;
    const ext = (q.ext || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'webm';
    const { tmp, cleanup } = studioTmp('owl-burn-');
    const srcPath = path.join(tmp, `in.${ext}`);
    const srtPath = path.join(tmp, 'sub.srt');
    const outPath = path.join(tmp, 'out.mp4');
    const MAX_BYTES = 4 * 1024 * 1024 * 1024; // 4GB：录屏可能很大，与媒体上限同量级（视频仍走流式落盘·绝不读进内存）
    const HEADER_CAP = 256 * 1024 * 1024; // 首行 JSON 头（带整份 SRT）的上限：字幕再长也够用，又不至于被无换行的坏请求撑爆内存
    // 字幕经**请求体首行的一行 JSON header** 送来：{"srt":…}\n<视频字节>。JSON.stringify 会把真换行转义成 \n，
    // 故正文里第一个 0x0A 字节必是「头 / 视频」的分界；中文不被转义但其 UTF-8 字节都 ≥0x80、绝不会被误当换行。
    // 这样长字幕不会被查询串 ~16KB 请求行截断，视频又照旧流式落盘（保住 4GB 上限、不进内存）。
    let headerDone = false;
    let headerJson = '';
    const headerChunks: Buffer[] = [];
    let headerLen = 0;
    let videoBytes = 0;
    const splitter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        if (headerDone) {
          videoBytes += chunk.length;
          if (videoBytes > MAX_BYTES) return cb(new Error(`视频超过上限（${Math.round(MAX_BYTES / 1024 / 1024)}MB）`));
          return cb(null, chunk);
        }
        const nl = chunk.indexOf(0x0A); // 首行 JSON header 结尾的换行字节
        if (nl === -1) {
          headerLen += chunk.length;
          if (headerLen > HEADER_CAP) return cb(new Error('字幕内容过大'));
          headerChunks.push(chunk);
          return cb(null, Buffer.alloc(0));
        }
        const head = chunk.subarray(0, nl);
        headerLen += head.length;
        if (headerLen > HEADER_CAP) return cb(new Error('字幕内容过大'));
        headerChunks.push(head);
        headerJson = Buffer.concat(headerChunks).toString('utf8');
        headerDone = true;
        const rest = chunk.subarray(nl + 1);
        videoBytes += rest.length;
        if (videoBytes > MAX_BYTES) return cb(new Error(`视频超过上限（${Math.round(MAX_BYTES / 1024 / 1024)}MB）`));
        return cb(null, rest);
      },
    });
    try {
      try {
        await pipeline(req, splitter, fs.createWriteStream(srcPath));
      } catch (e) {
        const msg = (e as Error).message || '接收数据失败';
        res.status(/超过上限|过大/.test(msg) ? 413 : 500).json({ error: msg });
        return;
      }
      if (!headerDone) {
        res.status(400).json({ error: '请求格式不对（没找到字幕头），请重试' });
        return;
      }
      let srtText = '';
      try {
        const parsed = JSON.parse(headerJson) as { srt?: unknown };
        srtText = typeof parsed.srt === 'string' ? parsed.srt : '';
      } catch {
        res.status(400).json({ error: '字幕头解析失败，请重试' });
        return;
      }
      if (!srtText.trim()) {
        res.status(400).json({ error: '没有可烧录的字幕内容（请先生成字幕，再把它烧进视频）' });
        return;
      }
      if (videoBytes === 0) {
        res.status(400).json({ error: '没有收到视频数据（请先录制或选择一段视频再烧字幕）' });
        return;
      }
      fs.writeFileSync(srtPath, srtText, 'utf8');
      // 前置校验全过 → 200 起流式 NDJSON：烧字幕要重编码、可能好几秒，逐段吐进度别让用户干瞪。
      //   此刻起 HTTP 状态码已定 200，之后一切成败都走流内事件，绝不再改状态码。空视频/空字幕/坏头 400 已在上面守住。
      const writeLine = ndjsonHead(res);
      try {
        const out = await runEngineStudio(
          'studio-burn',
          { srcPath, outPath, srtPath },
          {
            fairKey: a.username, client: res,
            timeoutMs: 1800000,
            onStatus: (text) => writeLine({ type: 'status', text }),
          },
        );
        if (!out.data) {
          // 引擎的诚实原因（no_subtitle / no_ffmpeg / probe_failed / render_failed）原样带回前端，绝不含糊成一句「失败」
          writeLine({ type: 'error', error: out.error || '把字幕烧进视频失败，请稍后重试' });
        } else {
          const data = out.data as { report?: unknown; outPath?: string };
          const finalPath = typeof data.outPath === 'string' && data.outPath ? data.outPath : outPath;
          if (!fs.existsSync(finalPath)) {
            writeLine({ type: 'error', error: '烧字幕已完成但没找到成片' });
          } else {
            writeLine({ type: 'status', text: '保存成片…' });
            const saved = await media.saveStream(a.profileDir, fs.createReadStream(finalPath), {
              name: 'subtitled.mp4',
              mime: 'video/mp4',
            });
            writeLine({ type: 'result', data: { url: saved.url, bytes: saved.bytes, report: data.report } });
          }
        }
      } catch (e) {
        writeLine({ type: 'error', error: (e as Error).message || '把字幕烧进视频失败，请稍后重试' });
      }
      res.end();
    } finally {
      cleanup();
    }
  });

  // 录屏一键字幕（自动转字幕 → 烧回这段录像）：录完屏点一下，服务端一条龙——抽音频 → 火山逐句识别 → 排版成带时间轴字幕 →
  //   libass 硬烧回**这同一段视频**，出带硬字幕成片。视频只上传一次（流式落盘、绝不进内存、绝不二次上传 4GB）。
  //   语音识别配置服务端解析（apiKey 绝不经前端）；没配能出逐句时间轴的识别就如实 400；只出整段文字没时间轴 → 引擎回 no_timing，
  //   把识别到的整段文字如实带回前端（让用户在「智能字幕」里编辑好时间再烧），绝不瞎编时间硬烧、绝不产假成品。
  r.post('/auto-subtitle', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    const asrGen = modelStore.resolveRole(a.workspaceKey, 'asr');
    if (!asrGen) {
      res.status(400).json({
        error: '当前没有配置语音识别模型（如火山方舟豆包），无法把这段录像自动转成字幕；请先在模型设置里配置语音识别（ASR）',
      });
      return;
    }
    const { tmp, cleanup } = studioTmp('owl-autosub-');
    try {
      // 请求体＝「一行 JSON 素材清单头（files[].bytes 声明每段字节数）+ 随后 N 段视频字节顺序拼接」信封（与多素材导出共用同一接收器·全程流式落盘不进内存·不引分包库）。
      //   单个视频＝只一段的信封；没选中某段时前端会把时间线上所有视频（含画中画）拼进来，服务端切回后交引擎混音识别，人声一定在里头。
      const recv = await receiveMultiFileBody(req, tmp);
      if (!recv.ok) {
        res.status(recv.status).json({ error: recv.error });
        return;
      }
      const srcPaths = recv.srcPaths;
      if (!srcPaths.length) {
        res.status(400).json({ error: '没有收到录像数据（请先录制或选择一段视频再自动生成字幕）' });
        return;
      }
      const srcPath = srcPaths[0]; // 第一段＝主视频；其余为要一起混音识别的视频（画中画等）
      const extraPaths = srcPaths.slice(1);
      // —— 保留片段混音规格（用户 2026-07-22 两个真机坑：音频轨人声漏识别 / 已删段落字幕残留）——
      //   前端把时间线上**保留的**视频/音频片段折成 [{source,s,e,t}]（source 索引进上传顺序）：服务端按它切片+按 t 定时混音，
      //   被剪掉的段落不参与识别、混出来就是剪辑后时间线。逐条校验：source 越界丢、e-s<=0.02 丢、非法数丢（防穿越·上限 2000 条防超大请求体）。
      const mixSpec: Array<{ source: number; s: number; e: number; t: number }> = [];
      const rawSpec = (recv.headerObj as Record<string, unknown> | undefined)?.mixSpec;
      if (Array.isArray(rawSpec)) {
        for (const it of rawSpec.slice(0, 2000)) {
          if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
          const o = it as Record<string, unknown>;
          const source = Number(o.source);
          const s = Number(o.s);
          const e = Number(o.e);
          const t = Number(o.t);
          if (!Number.isInteger(source) || source < 0 || source >= srcPaths.length) continue;
          if (![s, e, t].every((n) => Number.isFinite(n))) continue;
          if (e - s <= 0.02 || t < 0) continue;
          mixSpec.push({ source, s, e, t });
        }
      }
      // 前置校验全过 → 200 起流式 NDJSON：抽音频 + 识别 + 逐帧烧字幕重编码可能好几分钟，逐段吐进度别让用户干瞪。
      //   此刻起 HTTP 状态码已定 200，之后一切成败都走流内事件，绝不再改状态码。无 ASR / 空录像 400 已在上面守住。
      const writeLine = ndjsonHead(res);
      try {
        const out = await runEngineStudio(
          'studio-autosub',
          { srcPath, ...(extraPaths.length ? { extraPaths } : {}), ...(mixSpec.length ? { mixSpec } : {}), asrGen, format: 'wav' },
          {
            fairKey: a.username, client: res,
            timeoutMs: 3600000, // ASR（长录音可数分钟）不设时长上限，给足 1 小时
            onStatus: (text) => writeLine({ type: 'status', text }),
          },
        );
        if (!out.data) {
          // 引擎诚实原因（no_timing / extract_failed / transcribe_failed / no_ffmpeg）原样带回；
          //   no_timing 时把识别到的整段文字一并带回，前端好提示「识别到文字但没逐句时间轴」并给出手改路径。
          const payload: Record<string, unknown> = { type: 'error', error: out.error || '自动生成字幕失败，请稍后重试' };
          if (out.reason) payload.reason = out.reason;
          if (out.transcript) payload.transcript = out.transcript;
          writeLine(payload);
        } else {
          // 出的是逐句带时间轴的可编辑字幕（cues），交给剪辑台在时间线上建可编辑字幕轨，绝不再产成品文件。
          const data = out.data as { cues?: unknown; transcript?: unknown; corrected?: unknown; filler_cuts?: unknown };
          const payload: Record<string, unknown> = { cues: Array.isArray(data.cues) ? data.cues : [] };
          if (typeof data.transcript === 'string') payload.transcript = data.transcript;
          if (typeof data.corrected === 'number') payload.corrected = data.corrected;
          // 口头禅/语气词剪切段（与字幕同一次识别顺带产出·源时间毫秒 cut 决策），前端并入剪辑清单一并应用
          if (Array.isArray(data.filler_cuts)) payload.fillerCuts = data.filler_cuts;
          writeLine({ type: 'result', data: payload });
        }
      } catch (e) {
        writeLine({ type: 'error', error: (e as Error).message || '自动生成字幕失败，请稍后重试' });
      }
      res.end();
    } finally {
      cleanup();
    }
  });

  r.post('/frame', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(500).json({ error: '媒体存储未就绪，无法保存封面图' });
      return;
    }
    const q = req.query as Record<string, string | undefined>;
    const ext = (q.ext || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'webm';
    const atSec = Number(q.atSec) || 0; // 缺省/乱填 → 0（截片头第一帧），停在片尾传时长交引擎从结尾数一帧
    const { tmp, cleanup } = studioTmp('owl-frame-');
    const srcPath = path.join(tmp, `in.${ext}`);
    const outPath = path.join(tmp, 'cover.png');
    try {
      if (!(await receiveUpload(req, res, srcPath, '没有收到录像数据（请先录制或选择一段视频再截取封面图）'))) return;
      const writeLine = ndjsonHead(res);
      try {
        const out = await runEngineStudio(
          'studio-frame',
          { srcPath, outPath, atSec },
          {
            fairKey: a.username, client: res,
            timeoutMs: 1800000,
            onStatus: (text) => writeLine({ type: 'status', text }),
          },
        );
        if (!out.data) {
          // 引擎的诚实原因（含 bad_time「时刻不能是负数/超出片长」）原样带回前端，绝不含糊成一句「失败」
          writeLine({ type: 'error', error: out.error || '截取封面图失败，请稍后重试' });
        } else {
          const data = out.data as { report?: unknown; outPath?: string };
          const finalPath = typeof data.outPath === 'string' && data.outPath ? data.outPath : outPath;
          if (!fs.existsSync(finalPath)) {
            writeLine({ type: 'error', error: '封面图已生成但没找到文件' });
          } else {
            writeLine({ type: 'status', text: '保存封面图…' });
            const saved = await media.saveStream(a.profileDir, fs.createReadStream(finalPath), {
              name: 'cover.png',
              mime: 'image/png',
            });
            writeLine({ type: 'result', data: { url: saved.url, bytes: saved.bytes, report: data.report } });
          }
        }
      } catch (e) {
        writeLine({ type: 'error', error: (e as Error).message || '截取封面图失败，请稍后重试' });
      }
      res.end();
    } finally {
      cleanup();
    }
  });

  // 压缩变小·方便分享：把动辄几十兆的屏幕录像缩到 ≤1280 宽 + 提高压缩率重编码成小得多的 MP4，发微信/邮件更省事。
  //   和 /transcode 两回事：那条只求到处能播、不缩体积；这条专治「文件太大发不出去」。零配置、一键。
  r.post('/compress', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(500).json({ error: '媒体存储未就绪，无法保存压缩后的视频' });
      return;
    }
    const q = req.query as Record<string, string | undefined>;
    const ext = (q.ext || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'webm';
    const { tmp, cleanup } = studioTmp('owl-cmp-');
    const srcPath = path.join(tmp, `in.${ext}`);
    const outPath = path.join(tmp, 'share.mp4');
    try {
      if (!(await receiveUpload(req, res, srcPath, '没有收到录像数据（请先录制或选择一段视频再压缩）'))) return;
      // 前置校验全过 → 切 NDJSON「边压边推」：压缩要真重编码整段、可能几十秒到几分钟，逐段吐进度别让用户干等。
      //   **此刻起 HTTP 状态码已定 200，之后一切成败都走流内事件，绝不再改状态码。**空录像 400 已在上面守住。
      const writeLine = ndjsonHead(res);
      try {
        const out = await runEngineStudio(
          'studio-compress',
          { srcPath, outPath },
          {
            fairKey: a.username, client: res,
            timeoutMs: 3600000, // 压缩是整段重编码，长片可能几分钟，给足 1 小时（引擎内部超时更严）
            onStatus: (text) => writeLine({ type: 'status', text }),
          },
        );
        if (!out.data) {
          writeLine({ type: 'error', error: out.error || '压缩视频失败，请稍后重试' });
        } else {
          const data = out.data as { report?: unknown; outPath?: string };
          const finalPath = typeof data.outPath === 'string' && data.outPath ? data.outPath : outPath;
          if (!fs.existsSync(finalPath)) {
            writeLine({ type: 'error', error: '视频已压缩但没找到文件' });
          } else {
            writeLine({ type: 'status', text: '保存压缩后的视频…' });
            const saved = await media.saveStream(a.profileDir, fs.createReadStream(finalPath), {
              name: 'share.mp4',
              mime: 'video/mp4',
            });
            writeLine({ type: 'result', data: { url: saved.url, bytes: saved.bytes, report: data.report } });
          }
        }
      } catch (e) {
        writeLine({ type: 'error', error: (e as Error).message || '压缩视频失败，请稍后重试' });
      }
      res.end();
    } finally {
      cleanup();
    }
  });

  // 录屏「视频概览图」：把整段录像等距抽 9 帧（3×3）拼成一张缩略图墙 PNG（贴进文档/工单一眼看懂全片；和「截取封面图」两回事）。
  //   零配置一键；出 PNG 落媒体库归到 images/、同源可直接 <img src> 显示。空录像先如实 400，再切 NDJSON 边拼边推。
  r.post('/storyboard', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(500).json({ error: '媒体存储未就绪，无法保存概览图' });
      return;
    }
    const q = req.query as Record<string, string | undefined>;
    const ext = (q.ext || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'webm';
    const { tmp, cleanup } = studioTmp('owl-board-');
    const srcPath = path.join(tmp, `in.${ext}`);
    const outPath = path.join(tmp, 'board.png');
    try {
      if (!(await receiveUpload(req, res, srcPath, '没有收到录像数据（请先录制或选择一段视频再生成概览图）'))) return;
      // 前置校验全过 → 切 NDJSON「边拼边推」：抽帧拼图要真解码整段、长片可能几十秒，逐段吐进度别让用户干等。
      //   **此刻起 HTTP 状态码已定 200，之后一切成败都走流内事件，绝不再改状态码。**空录像 400 已在上面守住。
      const writeLine = ndjsonHead(res);
      try {
        const out = await runEngineStudio(
          'studio-storyboard',
          { srcPath, outPath },
          {
            fairKey: a.username, client: res,
            timeoutMs: 3600000, // 抽帧拼图要解码整段，长片可能几分钟，给足 1 小时（引擎内部超时更严）
            onStatus: (text) => writeLine({ type: 'status', text }),
          },
        );
        if (!out.data) {
          writeLine({ type: 'error', error: out.error || '生成概览图失败，请稍后重试' });
        } else {
          const data = out.data as { report?: unknown; outPath?: string };
          const finalPath = typeof data.outPath === 'string' && data.outPath ? data.outPath : outPath;
          if (!fs.existsSync(finalPath)) {
            writeLine({ type: 'error', error: '概览图已生成但没找到文件' });
          } else {
            writeLine({ type: 'status', text: '保存概览图…' });
            const saved = await media.saveStream(a.profileDir, fs.createReadStream(finalPath), {
              name: 'board.png',
              mime: 'image/png',
            });
            writeLine({ type: 'result', data: { url: saved.url, bytes: saved.bytes, report: data.report } });
          }
        }
      } catch (e) {
        writeLine({ type: 'error', error: (e as Error).message || '生成概览图失败，请稍后重试' });
      }
      res.end();
    } finally {
      cleanup();
    }
  });

  // 「转竖屏」：把横屏录像一键转成 9:16 手机竖屏（发抖音/视频号/小红书竖屏短视频专用）——画面居中按宽铺满、
  //   上下留白处拿同一画面放大模糊铺底，不留黑边、不变形、不裁掉内容。与去黑边一样**不看有没有声音**，故不做 recHadAudio 门禁。
  //   源画面本就是竖屏（高 > 宽）时引擎如实回 already_vertical（绝不重编码一份和原片几乎一样的假片），原样带回前端。
  r.post('/vertical', requireAuth, requirePermission('studio'), async (req, res) => {
    const a = getAuth(res)!;
    if (!media) {
      res.status(500).json({ error: '媒体存储未就绪，无法保存转竖屏后的视频' });
      return;
    }
    const q = req.query as Record<string, string | undefined>;
    const ext = (q.ext || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'webm';
    const { tmp, cleanup } = studioTmp('owl-vertical-');
    const srcPath = path.join(tmp, `in.${ext}`);
    const outPath = path.join(tmp, 'vertical.mp4');
    try {
      if (!(await receiveUpload(req, res, srcPath, '没有收到录像数据（请先录制或选择一段视频再转竖屏）'))) return;
      // 前置校验全过 → 切 NDJSON「边转边推」：转竖屏要整段重编码（生成模糊背景 + 叠前景）、长片可能几十秒，逐段吐进度别让用户干等。
      //   **此刻起 HTTP 状态码已定 200，之后一切成败都走流内事件，绝不再改状态码。**空录像 400 已在上面守住。
      const writeLine = ndjsonHead(res);
      try {
        const out = await runEngineStudio(
          'studio-vertical',
          { srcPath, outPath },
          {
            fairKey: a.username, client: res,
            timeoutMs: 3600000, // 转竖屏要重编码整段，长片可能几分钟，给足 1 小时（引擎内部超时更严）
            onStatus: (text) => writeLine({ type: 'status', text }),
          },
        );
        if (!out.data) {
          // 源本就是竖屏时引擎如实回 already_vertical（out.error 已是诚实话术），原样带回前端、绝不假装转过。
          writeLine({ type: 'error', error: out.error || '转竖屏失败，请稍后重试' });
        } else {
          const data = out.data as { report?: unknown; outPath?: string };
          const finalPath = typeof data.outPath === 'string' && data.outPath ? data.outPath : outPath;
          if (!fs.existsSync(finalPath)) {
            writeLine({ type: 'error', error: '已转竖屏但没找到文件' });
          } else {
            writeLine({ type: 'status', text: '保存视频…' });
            const saved = await media.saveStream(a.profileDir, fs.createReadStream(finalPath), {
              name: 'vertical.mp4',
              mime: 'video/mp4',
            });
            writeLine({ type: 'result', data: { url: saved.url, bytes: saved.bytes, report: data.report } });
          }
        }
      } catch (e) {
        writeLine({ type: 'error', error: (e as Error).message || '转竖屏失败，请稍后重试' });
      }
      res.end();
    } finally {
      cleanup();
    }
  });

  return r;
}

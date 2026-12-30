/**
 * 作业内媒体预处理族（2026-08-24 从 chat/jobs.ts 等价拆出）：云端识别回调构造（cloudAsrFor·云端优先失败兜本机）/
 * 附件转写预处理（preprocessMediaRefs·断点续传·整篇转成才持久化删源）/逐字稿专线（transcribeAudiosToWord·逐个完整转写各出一份 Word·
 * 流式转好一个推一个）/Markdown→Word 短任务（genDocxFromMarkdown）。jobs.ts 里 ChatJobManager 以 deps 注入调用（行为逐字节零回归）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createLogger } from '../core/logger.js';
import { preprocessMedia, buildMediaText, mimeFromUrl, readTranscriptDoneCache, type CloudAsrFn } from '../media/media-preprocess.js';
import { conversationWorkspaceRoot, runEngineAsr, onChildLines } from '../core/engine-run.js';
import { copyConversationSource } from '../media/workspace-source.js';
import type { MediaStore } from '../media/store.js';
import { engineMediaAccess, mediaAccessForWorkspace, resolveMediaUrl } from '../media/access.js';
import { wantsMediaEditing, currentTurnAudioFiles, wantsDesktop, resolveLocalSaveDir, localSavePhrase, mirrorBackendChatFileToWorkspace, buildTranscriptMarkdown } from './delivery.js';
import type { ChatJob, ChatJobOpts } from './jobs.js'; // 类型仅编译期引用（擦除后无运行期环）

const log = createLogger('chat-media-prep');

/** 族内共享的宿主依赖（jobs.ts 的 ChatJobManager 注入 emit/handleLine/media）。 */
export interface MediaPrepDeps {
  emit: (job: ChatJob, line: string) => void;
  handleLine: (job: ChatJob, line: string) => void;
  media?: MediaStore;
  /** 测试替身入口；生产缺省始终使用上面的真实 preprocessMedia。 */
  preprocess?: typeof preprocessMedia;
}
/** 据本作业配置的云端语音识别（asrGen）构造「云端转写一段 WAV」回调——**与麦克风 /asr 同一口径**（DRY·复用 runEngineAsr 打火山极速版）。
 * 没配云端识别（asrGen 空）→ 返回 undefined，音频转写照旧只走本机免费识别(SenseVoice)、零回归。
 * 配了→每段先云端（短音频尤其快准），识别失败/超时/异常都返回 {error}，由 media-preprocess **自动兜回本机**——"云端不行照样兜回本机"（用户 2026-07-08）。
 * ★瞬时错退避重试（2026-08-30 真机日志审计：163 次失败全是火山 ark「acquire failed」——并发路数争抢/服务端瞬时错，集中在 3 个故障日）：
 *   这类错隔 2 秒多半已恢复（并发路让出来了），补一次重试把「本可云端转准」的段从本机兜底里救回来；仍败/非瞬时错（密钥无效等）
 *   照旧立刻兜本机——重试只救瞬时抖动，绝不为终态错白等。 */
const CLOUD_ASR_RETRY_DELAY_MS = 2000; // 重试前退避：让并发路/瞬时抖动过去（测试可注入更小值）
const CLOUD_ASR_TRANSIENT_RE = /acquire failed|status code:5|timeout|超时|econnreset|econnrefused|连接/i;
/** 终态错（账号级/参数级·重试一万次也一样）——**必须先于** CLOUD_ASR_TRANSIENT_RE 判（用户 2026-09-05 真机）：
 *  火山的错误信封恒为「acquire failed err:call ark get status code:NNN code:XXX」，401/403 因为信封里带
 *  「acquire failed」全被当成瞬时错，于是每段白等 2s、白打两次引擎——30 段音频 + 订阅过期＝60 次进程 60 秒纯等待。
 *  408（请求超时）/429（限流）刻意**不算终态**：这两类退避后真能成，判成终态就把「本可云端转准」的段白送本机了。 */
const CLOUD_ASR_TERMINAL_RE = /status code:4(?!08|29)\d\d|AuthenticationError|InvalidSubscription|InvalidParameter|鉴权|Invalid API key/i;
/** 账号级终态错（密钥不对 / 订阅过期或没开通）：这类必然对**这个文件的每一段**都成立，才配拿来熔断整份文件。
 *  参数级终态（InvalidParameter / 400）只是「这一段别重试」，**绝不熔断**——下一段照常打云端，
 *  否则某一段编码怪就把后面本来能云端转准的段全降级到本机＝白丢精度。 */
const CLOUD_ASR_ACCOUNT_FATAL_RE = /AuthenticationError|InvalidSubscription|鉴权|Invalid API key|status code:401|status code:403/i;
/** 该云端识别错误是不是「瞬时类」（重试一次多半就好）：并发争抢/服务端 5xx/超时/连接抖动。
 *  密钥无效/参数错等终态错 → false（重试纯属白等，立刻兜本机）。导出供门禁单测。 */
export function _cloudAsrTransient(err: string): boolean {
  const s = err || '';
  if (CLOUD_ASR_TERMINAL_RE.test(s)) return false; // 终态优先：401/403 别被信封里的 acquire failed 骗成瞬时
  return CLOUD_ASR_TRANSIENT_RE.test(s);
}
/** 是不是**账号级**终态（密钥/订阅）——只有它配熔断整份文件的后续段。导出供门禁单测。 */
export function _cloudAsrAccountFatal(err: string): boolean {
  return CLOUD_ASR_ACCOUNT_FATAL_RE.test(err || '');
}
/** 每份文件一只的熔断记事本：拿到账号级终态就记下来，这份文件后面的段直接说明原因、不再空打引擎。
 *  **换一份文件就换一只新的**（下一文件重置：换了文件说不定密钥已经换好了）。 */
export interface CloudAsrFileScope {
  dead?: string;
}
export function cloudAsrFor(asrGen: unknown, fastRetryMsForTest?: number, scope?: CloudAsrFileScope): CloudAsrFn | undefined {
  if (!asrGen) return undefined;
  const retryDelayMs = fastRetryMsForTest ?? CLOUD_ASR_RETRY_DELAY_MS;
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  return async (wavPath: string) => {
    // 这份文件已经确认是账号级终态（密钥错/订阅过期）→ 后面每段直接如实回原因、不再空打引擎空等；
    // 本机兜底对每一段照跑，熔断只省掉必然失败的云端调用，一个字都不会少。
    if (scope?.dead) return { error: scope.dead, terminal: true };
    // 收口一处：每条「云端这段没成」的出口都过它——顺手把账号级终态记进本文件的熔断记事本。
    const bail = (e: string): { error: string } => {
      if (scope && _cloudAsrAccountFatal(e)) scope.dead = e;
      return { error: e };
    };
    let lastErr = '';
    for (let attempt = 0; attempt < 2; attempt++) { // 首次 + 至多 1 次重试
      if (attempt > 0) await sleep(retryDelayMs);
      try {
        const b64 = fs.readFileSync(wavPath).toString('base64');
        const { data, error } = await runEngineAsr({ asrGen, audioB64: b64, format: 'wav' });
        const text = (data?.text || '').trim();
        if (text) return { text };
        lastErr = error || '云端语音识别没识别出文字';
        // 诊断日志（用户 2026-08-14「转写失败」排查）：云端每段返回什么如实记日志——空文本/报错都能从日志看清，
        //   别再只报一句「没听到语音」让人误判成音频坏了（真因可能是云端空/本机服务被 idle 误杀）。
        if (_cloudAsrTransient(lastErr) && attempt === 0) {
          log.warn(`云端语音识别瞬时错（${lastErr}），${CLOUD_ASR_RETRY_DELAY_MS / 1000}s 后重试一次，仍失败落本机兜底`);
          continue;
        }
        log.warn(`云端语音识别本段未出文字：${lastErr}（将落本机兜底）`);
        return bail(lastErr);
      } catch (e) {
        lastErr = (e as Error).message;
        if (_cloudAsrTransient(lastErr) && attempt === 0) {
          log.warn(`云端语音识别本段异常（${lastErr}），重试一次，仍失败落本机兜底`);
          continue;
        }
        log.warn('云端语音识别本段异常（将落本机兜底）：' + lastErr);
        return bail(lastErr);
      }
    }
    return bail(lastErr || '云端语音识别没识别出文字');
  };
}

/**
 * 作业内媒体预处理：按要求准备剪辑原件，或把带 mediaUrl 的音视频转成文字（已有部分 text 时也继续未完成转写）。
 * - 进度用 status 事件发出（前端在 AI 气泡显示"正在转写…"，刷新重连仍可见）；
 * - 转写文本写回 files[].text（交引擎注入主模型），并用 media 事件回传前端持久化（后续追问也带着）；
 * - 用完即删源音视频（与 /preprocess 一致，几个 G 不久占盘）；失败/找不到都给人话说明、绝不静默。
 */
export async function preprocessMediaRefs(deps: MediaPrepDeps, job: ChatJob, opts: ChatJobOpts): Promise<void> {
  if (!deps.media) return;
  const media = deps.media;
  const access = opts.mediaAccess ?? mediaAccessForWorkspace(media, job.workspaceKey);
  const runPreprocess = deps.preprocess ?? preprocessMedia;
  const messages = opts.payload.messages;
  const current = messages.findLast(m => m?.role === 'user');
  // 配了云端语音识别→每段云端优先、失败兜回本机（用户 2026-07-08）。
  // 熔断记事本**按文件一只**（下面每个附件各建一只）：这份文件确认密钥错/订阅过期后，
  // 后面的段不再空打引擎；换下一份文件重新给机会（说不定这中间密钥已经换好了）。
  for (const m of messages) {
    if (!m || m.role !== 'user' || !Array.isArray(m.files)) continue;
    const prompt = typeof m.content === 'string' ? m.content : '';
    const editing = wantsMediaEditing(prompt);
    const needsTranscript = /转写|转录|识别语音|听写|提取台词|转成文字|文字记录|字幕|文稿|逐字|文案|纪要|总结|摘要|transcri|subtitle/i.test(prompt);
    for (const f of m.files) {
      if (job.cancelled) return;
      if (!f || !f.mediaUrl) continue; // mediaUrl 尚在即未完成；已有部分 text 也要继续断点重试
      const url = f.mediaUrl;
      const name = f.name || '媒体文件';
      const mime = f.mime || mimeFromUrl(url);
      // 先按真实作业身份裁决；拒绝时不创建/读取缓存、不探测源，也不进入任何 ASR 分支。
      const resolved = resolveMediaUrl(media, url, access);
      const model = /\.glb$/i.test(name) || mime === 'model/gltf-binary' || (resolved.kind === 'ok' && /\.glb$/i.test(resolved.path));
      // 历史轮次的编辑请求可能已失效或已取消，不能重新写入素材、阻塞新问题。普通未完转写仍可断点续跑。
      if ((model || editing) && m !== current) continue;
      if (resolved.kind === 'invalid') {
        if (model || editing) throw new Error('编辑素材地址无效，请重新上传原件。');
        const note = `［附件「${name}」地址无效，已拒绝读取］`;
        f.text = note;
        delete f.mediaUrl;
        deps.emit(job, JSON.stringify({ type: 'media', url, name, text: note }));
        continue;
      }
      if (resolved.kind === 'denied') {
        if (model || editing) throw new Error('无权读取这份编辑素材，请重新上传自己的原件。');
        const note = `［附件「${name}」无权读取，已拒绝转写］`;
        f.text = note;
        delete f.mediaUrl;
        deps.emit(job, JSON.stringify({ type: 'media', url, name, text: note }));
        continue;
      }
      // 编辑只读取已核对属主的 URL，保存在服务端指定的对话目录。
      let notice = '';
      if (model || editing) {
        if (resolved.kind !== 'ok') throw new Error('编辑素材已失效，请重新上传原件。');
        if (!opts.payload.allow_fs_read) throw new Error('编辑素材需要文件读取权限，请联系管理员开通。');
        const dir = opts.childEnv?.OWLAGENT_FS_ROOT;
        if (!dir || !job.workspaceKey || !job.convId ||
            dir !== conversationWorkspaceRoot(opts.childEnv, job.convId, job.workspaceKey)) {
          throw new Error('当前对话没有可用的素材目录，请重新打开对话。');
        }
        if (model && !/\.glb$/i.test(resolved.path)) throw new Error('模型文件格式不符，请上传 GLB 文件。');
        try {
          const file = await copyConversationSource(resolved.path, dir, name);
          if (job.cancelled) return;
          f.name = file;
          notice = '【对话素材】' + file + ' 已保存在当前对话。请按此文件名读取原件。';
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code) throw new Error('未能保存编辑素材，请检查磁盘空间和目录权限。');
          throw e;
        }
        delete f.dataUrl;
        if (model || !needsTranscript) {
          f.text = notice;
          delete f.mediaUrl;
          deps.emit(job, JSON.stringify({ type: 'media', url, name, text: f.text }));
          continue;
        }
        notice += '\n';
      }
      const cacheDir = media.transcriptCacheDir(job.profileDir, media.mediaKeyFromUrl(url));
      // 断点续传①：先授权再读；新缓存校验版本/源指纹，旧缓存仅在源已删除时只读兜底。
      const cached = readTranscriptDoneCache(cacheDir, resolved.kind === 'ok' ? resolved.path : undefined);
      if (cached) {
        f.text = notice + (buildMediaText(name, { subtitle: cached, notes: [], ok: true, done: true }) || cached);
        delete f.mediaUrl;
        deps.emit(job, JSON.stringify({ type: 'media', url, name, text: f.text }));
        continue;
      }
      if (resolved.kind !== 'ok') {
        const note = `［附件「${name}」找不到了（可能已过期），这次没能分析它］`;
        f.text = note;
        deps.emit(job, JSON.stringify({ type: 'media', url, name, text: note }));
        continue;
      }
      const diskPath = resolved.path;
      let fullyDone = true;
      const cloudAsr = cloudAsrFor(opts.asrGen, undefined, {}); // 每份文件一只熔断记事本
      try {
        const result = await runPreprocess(
          diskPath,
          mime,
          media.scratchDir(job.profileDir),
          (text) => deps.emit(job, JSON.stringify({ type: 'status', text })),
          () => !!job.cancelled, // 作业被取代/取消 → 转写循环及时收手，不白烧 GPU
          cacheDir, // 断点续传②：按段缓存，长文件断了从断点接着转、不从头来
          cloudAsr, // 配了云端语音识别→每段云端优先、失败兜回本机（用户 2026-07-08「向麦克风看齐」）
        );
        fullyDone = result.done;
        const txt = notice + (buildMediaText(name, result) || `［附件「${name}」没分析出可用内容］`);
        f.text = txt;
        // 只有"整篇转完"才把结果回传前端持久化——半截/失败不持久化，免得下次被当"已完成"跳过（断点续传关键）。
        if (result.ok && result.done) {
          deps.emit(job, JSON.stringify({ type: 'media', url, name, text: txt }));
        }
      } catch (e) {
        fullyDone = false; // 失败 → 保留源以便下次断点续传
        f.text = notice + `［附件「${name}」转写失败：${(e as Error).message}］`;
        deps.emit(job, JSON.stringify({ type: 'status', text: `附件「${name}」转写失败` }));
      } finally {
        // 只在"整篇转完"时删源；被取消/没转完 → **保留源**，下次断点续传不从头来（用户 2026-06-11 要求）。
        if (!notice && fullyDone && (mime.startsWith('video/') || mime.startsWith('audio/'))) {
          try {
            fs.unlinkSync(diskPath);
          } catch {
            /* 已删/不存在，忽略 */
          }
        }
        if (fullyDone) delete f.mediaUrl; // 失败/取消保留引用，下一轮即使已有部分 text 也能续跑
      }
    }
  }
}

/**
 * 逐字稿专线：把本轮所有音/视频**逐个**完整转写，每个**单独**生成一份 Word，转好一个**立刻**推一个
 * （流式：不集中、不合并、不归纳、不经主模型）。复用转写断点续传缓存；源转完即删。用户 2026-06-11。
 */
export async function transcribeAudiosToWord(deps: MediaPrepDeps, job: ChatJob, opts: ChatJobOpts): Promise<void> {
  if (!deps.media) {
    deps.emit(job, JSON.stringify({ type: 'delta', text: '当前环境没有媒体服务，无法转写音频。' }));
    return;
  }
  const media = deps.media;
  const access = opts.mediaAccess ?? mediaAccessForWorkspace(media, job.workspaceKey);
  const runPreprocess = deps.preprocess ?? preprocessMedia;
  // 只收**本轮**那条 user 消息的音/视频（与 wantsVerbatimTranscript 同一口径，DRY）——绝不把前几轮的旧附件也扫进来重转。
  const items = currentTurnAudioFiles(opts.payload.messages);
  if (!items.length) {
    deps.emit(job, JSON.stringify({ type: 'delta', text: '没找到可转写的音频文件。' }));
    return;
  }
  const total = items.length;
  const saveTo = wantsDesktop(opts.payload.messages) ? '桌面' : '';
  // 落地话术按**实际落点**说（本机→桌面；云端→专属文件夹；解析不到→不声称），绝不在云端谎称"保存到桌面"。
  const savePhrase = localSavePhrase(
    saveTo ? resolveLocalSaveDir(saveTo, { username: job.username, workspaceKey: job.workspaceKey })?.scope : undefined,
  );
  deps.emit(
    job,
    JSON.stringify({
      type: 'delta',
      text: `共 ${total} 个音频。我会逐个完整转成文字、每个单独生成一份 Word${savePhrase ? `（${savePhrase}）` : ''}，转好一个就给你一个——尽量还原全部内容、不做总结。\n\n`,
    }),
  );
  let okCount = 0;
  for (let i = 0; i < items.length; i++) {
    if (job.cancelled) break;
    const { name, url, mime } = items[i];
    const base = (name.replace(/\.[^.]+$/, '') || `录音${i + 1}`).trim();
    // 属主拒绝必须先于 done 缓存、源文件、ASR 和 DOCX 生成；只回通用原因，不带出任何缓存文本。
    const resolved = resolveMediaUrl(media, url, access);
    if (resolved.kind === 'invalid') {
      deps.emit(job, JSON.stringify({ type: 'delta', text: `⚠️ 第 ${i + 1} 个「${base}」地址无效，已跳过。\n` }));
      continue;
    }
    if (resolved.kind === 'denied') {
      deps.emit(job, JSON.stringify({ type: 'delta', text: `⚠️ 第 ${i + 1} 个「${base}」无权读取，已拒绝转写。\n` }));
      continue;
    }
    deps.emit(job, JSON.stringify({ type: 'status', text: `正在转写第 ${i + 1}/共 ${total} 个：「${base}」…` }));
    let transcript = '';
    let resultNotes: string[] = [];  // 转写失败时的真实原因（供空转写时的诚实话术透出）
    try {
      const cacheDir = media.transcriptCacheDir(job.profileDir, media.mediaKeyFromUrl(url));
      transcript = (readTranscriptDoneCache(cacheDir, resolved.kind === 'ok' ? resolved.path : undefined) || '').trim();
      if (!transcript) {
        if (resolved.kind !== 'ok') {
          deps.emit(job, JSON.stringify({ type: 'delta', text: `⚠️ 第 ${i + 1} 个「${base}」源文件找不到了（可能已过期），已跳过。\n` }));
          continue;
        }
        const diskPath = resolved.path;
        // 配了云端语音识别→逐字稿也每段云端优先、失败兜回本机（用户 2026-07-08）；熔断记事本按文件一只（下一份重置）。
        const cloudAsr = cloudAsrFor(opts.asrGen, undefined, {});
        const result = await runPreprocess(
          diskPath,
          mime,
          media.scratchDir(job.profileDir),
          (text) => deps.emit(job, JSON.stringify({ type: 'status', text: `「${base}」${text}` })),
          () => !!job.cancelled,
          cacheDir,
          cloudAsr, // 配了云端语音识别→逐字稿也每段云端优先、失败兜回本机（用户 2026-07-08「向麦克风看齐」）
        );
        transcript = (result.subtitle || '').trim();
        resultNotes = result.notes || [];
        if (result.done && /^(audio|video)\//.test(mime)) {
          try {
            fs.unlinkSync(diskPath);
          } catch {
            /* 已删/不存在，忽略 */
          }
        }
      }
    } catch (e) {
      deps.emit(job, JSON.stringify({ type: 'delta', text: `⚠️ 第 ${i + 1} 个「${base}」转写失败：${(e as Error).message}\n` }));
      continue;
    }
    if (job.cancelled) break;
    if (!transcript) {
      // 诚实话术（用户 2026-08-14 真机坑「转写录音为word失败」）：转写为空时，先前一律说「没听到可转写的语音」——
      //   可若是「语音识别服务没起来/调用失败」（preprocessMedia 的 notes 里写着真实原因），这话就是把**服务故障**误报成
      //   「录音本身没语音」，误导用户以为音频是坏的。这里先把 notes 里的真实原因透出来（服务没起来/没配识别模型/调用失败），
      //   只有 notes 里明确说「没听到可转写的语音」才照那句报——是什么就说什么，绝不张冠李戴。
      const realReason = resultNotes.filter((n) => !/没听到可转写的语音/.test(n)).join('；');
      const friendly = realReason
        ? `⚠️ 第 ${i + 1} 个「${base}」这次没转成：${realReason.replace(/。$/, '')}。可以稍后重试（服务可能刚在启动），或检查「模型」里的语音识别配置。\n`
        : `⚠️ 第 ${i + 1} 个「${base}」没听到可转写的语音，已跳过。\n`;
      deps.emit(job, JSON.stringify({ type: 'delta', text: friendly }));
      continue;
    }
    const docTitle = `${base}（录音文字记录）`;
    const md = buildTranscriptMarkdown(base, transcript);
    try {
      opts.payload.mediaAccess = engineMediaAccess(media, opts.mediaAccess);
      const doc = await genDocxFromMarkdown(opts, docTitle, md);
      // 这份逐字稿 Word 由后端直接生成、不走引擎 run_tool（引擎的 _mirror_output_docs_to_workspace 镜像不到它）
      // → 在这里补镜像进对话工作区，供下一轮「根据这份录音文字记录再做另一份文档」按名 read_file 命中（用户 2026-07-03）。
      mirrorBackendChatFileToWorkspace(opts.childEnv.OWLAGENT_FS_ROOT, docTitle, 'docx', doc.b64);
      // 走 handleLine 那套：落盘 files + 记 OutputStore + 桌面落地 + 出下载卡片（流式：本条音频转好就推这一份）。
      deps.handleLine(
        job,
        JSON.stringify({ type: 'file', b64: doc.b64, name: docTitle, ext: 'docx', mime: doc.mime, save_to: saveTo }),
      );
      okCount++;
      deps.emit(
        job,
        JSON.stringify({
          type: 'delta',
          text: `✅ 第 ${i + 1}/${total} 个「${base}」已完整转成文字并生成 Word（约 ${transcript.length} 字）。\n`,
        }),
      );
    } catch (e) {
      deps.emit(job, JSON.stringify({ type: 'delta', text: `⚠️ 第 ${i + 1} 个「${base}」生成 Word 失败：${(e as Error).message}\n` }));
    }
  }
  if (!job.cancelled) {
    deps.emit(
      job,
      JSON.stringify({
        type: 'delta',
        text: `\n全部完成：成功 ${okCount}/${total} 个，每个音频各自生成了一份完整文字 Word${savePhrase ? `，已${savePhrase}` : ''}。`,
      }),
    );
  }
}

/** 用引擎 docgen 把 Markdown 生成一份 Word（docx），返回 {b64,mime,ext}。短任务、独立子进程、跑完即退。 */
export function genDocxFromMarkdown(
  opts: ChatJobOpts,
  title: string,
  markdown: string,
): Promise<{ b64: string; mime: string; ext: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.py, ['-m', 'owlagent_engine.cli', 'docgen'], {
      cwd: opts.engineDir,
      env: opts.childEnv,
      windowsHide: true,
    });
    let result: { b64: string; mime: string; ext: string } | null = null;
    let err = '';
    onChildLines(child.stdout, (line) => {
      try {
        const ev = JSON.parse(line) as { type?: string; b64?: string; mime?: string; ext?: string; error?: string };
        if (ev.type === 'file' && ev.b64) result = { b64: ev.b64, mime: ev.mime || '', ext: ev.ext || 'docx' };
        else if (ev.type === 'error') err = ev.error || '生成失败';
      } catch {
        /* 忽略非 JSON 行 */
      }
    });
    child.stderr.on('data', () => {});
    child.on('close', () => (result ? resolve(result) : reject(new Error(err || '未生成文档'))));
    child.on('error', (e) => reject(e));
    child.stdin.write(JSON.stringify({ format: 'docx', title, markdown, mediaAccess: opts.payload.mediaAccess }));
    child.stdin.end();
  });
}

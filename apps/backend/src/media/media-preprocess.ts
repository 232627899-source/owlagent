import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createLogger } from '../core/logger.js';
import {
  capabilities,
  transcribe,
  ffmpegPath,
  type LocalCapabilities,
} from './local-multimodal.js';
import { installHint } from './tool-paths.js';

/**
 * 媒体自动预处理（篇20 二/四/五）：把落盘的音视频，变成"字幕"文字小产物，再由对话层注入上下文交主模型。
 * 按能力路由（缺服务/包都优雅降级），单步重试。
 *
 * 用户 2026-06-26：视频/图片画面识别(Qwen-VL 本地模型)已移除——识图统一走你在「模型设置」里配置的
 * 对话/识图模型（在线视觉模型，或本地 Ollama 视觉模型）：
 *   · 图片：不在此处理，对话层会把图片直接发给识图模型；
 *   · 视频：只转声音，画面识别另行用在线/Ollama 视觉模型（视频不会被当作图片块直发）。
 */
const log = createLogger('media-preprocess');

export interface PreprocessResult {
  subtitle?: string; // 语音转写字幕（音频/视频有声时）
  notes: string[]; // 给用户的友好降级/说明（如"本次只分析了声音"）
  ok: boolean; // 是否拿到任何有用产物
  done: boolean; // 全部段成功且完成缓存可用才为 true；失败、取消或缓存写失败都须保留源
  failedSegments?: number[]; // 未成功段的零基下标；部分文本可返回，但这些段仍待重试
}

/**
 * 云端语音识别回调（用户 2026-07-08「音频转文字也向麦克风看齐」）：把一段 WAV 交给**用户在模型页配置的
 * 云端语音识别模型**转成文字。给了它＝云端优先（短音频尤其快准），这段没识别出/出错/根本没给＝自动兜回本机免费识别。
 * 约定：返回带非空 text 即这段成功；返回 error 或空文本＝这段云端没成、落本机兜底。内部必须自己兜住异常、绝不抛错拖垮整条流水线。
 */
export type CloudAsrFn = (wavPath: string) => Promise<{ text?: string; error?: string; terminal?: boolean }>;

/** 云端识别失败原因的人话简述（订阅过期/限流/网络各说各的；认不出的截短原文，别把一长串英文甩给用户）。 */
export function cloudAsrFailBrief(raw: string): string {
  const s = raw || '';
  if (/InvalidSubscription|subscription has expired|not have a valid/i.test(s)) return '云端识别订阅已过期或未开通';
  if (/quota|额度|429|rate/i.test(s)) return '云端识别被限流或额度用尽';
  if (/timeout|timed? ?out|ETIMEDOUT|connect/i.test(s)) return '连不上云端识别';
  return s.slice(0, 40);
}

/**
 * 单段语音转写的**路由决策**（云端优先、本机兜底）——用户 2026-07-08「音频转文字向麦克风看齐」。
 * 抽成纯路由（外部依赖全从参数注入：云端识别 + 本机识别），既让分段主循环一处清爽，也能被回归门禁**真跑**
 * （不必拉起 ffmpeg / 本地 SenseVoice 服务就能验「先云端、失败落本机、都不成才跳过」）。
 *
 * 语义（与麦克风口径一致）：
 *  · 配了云端(cloudAsr)：先走云端；云端**没报错且给了字符串** = 这段用云端结果（哪怕是空串＝这段确无语音，照记已转完，不再劳烦本机）；
 *  · 云端报错 / 抛异常 / 根本没配 → 落**本机免费识别**兜底；本机成了就用本机结果；
 *  · 两条路都没成 → ok:false（这段跳过，长音频里单段失败绝不拖垮整体）。
 * 返回 text 可能为 ''（转了但无语音）；ok:false 时 text 无意义。
 */
export async function transcribeSegment(
  chunkPath: string,
  cloudAsr: CloudAsrFn | undefined,
  localTranscribe: (p: string) => Promise<{ ok: boolean; text?: string }>,
): Promise<{ ok: boolean; text?: string; cloudFailed?: string }> {
  if (cloudAsr) {
    let cloudErr = '';
    try {
      const c = await cloudAsr(chunkPath);
      // 云端没报错且真给了字符串（含空串）→ 这段就用云端；否则（有 error / text 非字符串）落本机兜底。
      if (!c.error && typeof c.text === 'string') return { ok: true, text: c.text.trim() };
      cloudErr = c.error || '没识别出文字';
    } catch (e) {
      cloudErr = (e as Error).message; // 云端这段抖动/超时 → 落本机兜底，绝不让整条流水线崩
    }
    const r = await localTranscribe(chunkPath);
    // cloudFailed＝云端没成的原因（订阅过期/网络等）——带给上层报给用户一声（别让「一直静默用本机」
    // 蒙在鼓里：想要云端精度得知道云端其实坏了、该去续订/检查配置）。本机兜底成功才算「降级可用」。
    if (r.ok) return { ok: true, text: (r.text || '').trim(), cloudFailed: cloudErr };
    // 两条路都没成也要把**云端为什么坏**带出去（2026-09-05）：不然上层只会甩一句「各段都没转写成功」，
    // 用户既不知道是订阅过期还是密钥错，也不知道本机识别根本没起来——诊断信息不许在这里断掉。
    return { ok: false, cloudFailed: cloudErr };
  }
  const r = await localTranscribe(chunkPath);
  if (r.ok) return { ok: true, text: (r.text || '').trim() };
  return { ok: false };
}

/** 把预处理结果拼成给模型/记录看的文字（字幕 + 降级说明）。空结果返回 ''。 */
export function buildMediaText(name: string, r: PreprocessResult): string {
  const parts: string[] = [];
  if (r.subtitle) parts.push('【语音/字幕】\n' + r.subtitle);
  if (!parts.length && !r.notes.length) return '';
  let out = `［附件「${name}」的自动分析结果］`;
  if (parts.length) out += '\n' + parts.join('\n\n');
  if (r.notes.length) out += '\n\n（说明：' + r.notes.join('；') + '）';
  return out;
}

/** 缺显式 MIME 时，从同源媒体 URL 的类型子目录推断（/images//audio//video/）。 */
export function mimeFromUrl(url: string): string {
  if (/\/video\//.test(url)) return 'video/*';
  if (/\/audio\//.test(url)) return 'audio/*';
  if (/\/images\//.test(url)) return 'image/*';
  return '';
}

// —— 单步重试（篇20 四 / 08#41）：瞬时失败自动重试约 3 次，不因一步抖动拖垮整条流水线 ——
//    isRetryable（2026-09-05 新增·可不传）：**不抛异常、只是返回「没成」**的那一类也该重试——
//    本机识别服务刚被 idle 杀掉正在冷启的那几秒就是这样（返回 {ok:false} 而不是抛错），
//    以前直接当最终结果，这段字就白丢了。不传第 4 参的调用点行为逐字节不变（抛错分支一个字没动）。
export async function withRetry<T>(label: string, fn: () => Promise<T>, tries = 3, isRetryable?: (r: T) => boolean): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fn();
      if (i < tries - 1 && isRetryable?.(r)) {
        log.warn(`${label} 第 ${i + 1}/${tries} 次没成（未抛错），退避后重试`);
        await new Promise((rs) => setTimeout(rs, 800 * (i + 1)));
        continue;
      }
      return r;
    } catch (e) {
      last = e;
      log.warn(`${label} 第 ${i + 1}/${tries} 次失败：${(e as Error).message}`);
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  throw last;
}

/** 单段时长（秒）：把长音频切成短段逐段转写——SenseVoice 吃不下几十分钟的整段，分段才稳、还能报进度。可 env 覆盖。 */
const CHUNK_SECONDS = Number(process.env.OWLAGENT_ASR_CHUNK_SECONDS) || 120;

/**
 * 用 ffmpeg 把音视频音轨**切成定长小段** WAV（16kHz/单声道/16bit PCM，ASR 标准输入）。
 * 一次 ffmpeg 调用分段输出 outDir/<base>_000.wav,_001.wav…；返回这些分段路径（已排序）。
 * 几十分钟/几小时的长音频也能逐段喂 ASR（短段才转得动、转得快），并能逐段报进度。
 */
function segmentAudioToWavs(srcPath: string, outDir: string, base: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const pattern = path.join(outDir, `${base}_%04d.wav`);
    execFile(
      ffmpegPath(),
      [
        '-y', '-i', srcPath, '-vn', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le',
        '-f', 'segment', '-segment_time', String(CHUNK_SECONDS), '-segment_format', 'wav', pattern,
      ],
      { timeout: 60 * 60_000, maxBuffer: 1 << 20 },
      (err) => {
        if (err) return reject(err);
        try {
          const files = fs
            .readdirSync(outDir)
            .filter((f) => f.startsWith(base + '_') && f.endsWith('.wav'))
            .sort()
            .map((f) => path.join(outDir, f));
          resolve(files);
        } catch (e) {
          reject(e as Error);
        }
      },
    );
  });
}

export interface MediaPreprocessDeps {
  capabilities?: typeof capabilities;
  segmentAudioToWavs?: typeof segmentAudioToWavs;
  transcribeSegment?: typeof transcribeSegment;
  writeTextFile?: (filePath: string, text: string) => void;
}

interface SegmentFailure {
  index: number;
  error: string;
}

interface ChunkedTranscription {
  ok: boolean;
  text?: string;
  error?: string;
  done: boolean;
  failedSegments?: SegmentFailure[];
  cacheError?: string;
}

const DONE_CACHE_VERSION = 1;

function sourceStamp(srcPath: string): { size: number; mtimeMs: number } | null {
  try {
    const st = fs.statSync(srcPath);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function discardDoneCache(cacheDir: string): void {
  for (const name of ['done.txt', 'done.meta.json']) {
    try {
      fs.unlinkSync(path.join(cacheDir, name));
    } catch {
      /* 不存在或无法清理时，源仍在会继续阻止盲信 */
    }
  }
}

/** 新版完成缓存校验版本与源指纹；无元数据的旧缓存只在源已删除时作只读兼容兜底。 */
export function readTranscriptDoneCache(cacheDir: string, srcPath?: string): string | undefined {
  const donePath = path.join(cacheDir, 'done.txt');
  if (!fs.existsSync(donePath)) return undefined;
  const metaPath = path.join(cacheDir, 'done.meta.json');
  const sourceExists = !!srcPath && fs.existsSync(srcPath);
  let trusted = false;
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
        version?: number;
        source?: { size?: number; mtimeMs?: number };
      };
      trusted = meta.version === DONE_CACHE_VERSION;
      if (trusted && sourceExists) {
        const stamp = sourceStamp(srcPath!);
        trusted = !!stamp && meta.source?.size === stamp.size && meta.source?.mtimeMs === stamp.mtimeMs;
      }
    } catch {
      trusted = false;
    }
  } else {
    trusted = !sourceExists;
  }
  if (!trusted) {
    if (sourceExists) discardDoneCache(cacheDir);
    return undefined;
  }
  try {
    return fs.readFileSync(donePath, 'utf8');
  } catch {
    return undefined;
  }
}

function writeTranscriptDoneCache(
  cacheDir: string,
  srcPath: string,
  text: string,
  writeTextFile: (filePath: string, text: string) => void,
): void {
  const stamp = sourceStamp(srcPath);
  if (!stamp) throw new Error('源文件已不可用，不能写完成缓存');
  try {
    writeTextFile(path.join(cacheDir, 'done.meta.json'), JSON.stringify({ version: DONE_CACHE_VERSION, source: stamp }));
    writeTextFile(path.join(cacheDir, 'done.txt'), text);
  } catch (e) {
    discardDoneCache(cacheDir);
    throw e;
  }
}

/**
 * 长音频转写：先切小段，再逐段转写拼接；逐段报进度（"第 N/共 M 段"）。
 * 单段失败保留其它段的结果与缓存；只有全部段未取消且成功、完成缓存也落盘后才算 done。
 */
async function transcribeAudioChunked(
  srcPath: string,
  scratchDir: string,
  tick: (t: string) => void,
  shouldCancel?: () => boolean,
  cacheDir?: string,
  cloudAsr?: CloudAsrFn,
  deps: MediaPreprocessDeps = {},
): Promise<ChunkedTranscription> {
  fs.mkdirSync(scratchDir, { recursive: true });
  if (cacheDir) {
    const cached = readTranscriptDoneCache(cacheDir, srcPath);
    if (cached !== undefined) return { ok: true, text: cached, done: true };
  }
  const base = randomUUID();
  const runSegmenter = deps.segmentAudioToWavs ?? segmentAudioToWavs;
  const runTranscriber = deps.transcribeSegment ?? transcribeSegment;
  const writeTextFile = deps.writeTextFile ?? ((filePath: string, text: string) => fs.writeFileSync(filePath, text));
  tick('正在切分音频…');
  let chunks: string[] = [];
  try {
    chunks = await withRetry('切分音频', () => runSegmenter(srcPath, scratchDir, base));
  } catch (e) {
    return { ok: false, error: '音频切分失败：' + (e as Error).message, done: false };
  }
  if (!chunks.length) return { ok: false, error: '音频切分后没有可转写的片段', done: false };
  const segCache = (i: number) => (cacheDir ? path.join(cacheDir, `seg_${String(i).padStart(4, '0')}.txt`) : '');
  const parts: string[] = [];
  const failedSegments: SegmentFailure[] = [];
  let anyOk = false;
  let cancelled = false;
  let cloudFailTold = false;
  let lastCloudFail = '';
  try {
    for (let i = 0; i < chunks.length; i++) {
      if (shouldCancel?.()) {
        cancelled = true;
        break;
      }
      tick(chunks.length > 1 ? `正在转写语音…（第 ${i + 1}/${chunks.length} 段）` : '正在转写语音…');
      const cf = segCache(i);
      if (cf && fs.existsSync(cf)) {
        let cacheRead = false;
        try {
          const t = fs.readFileSync(cf, 'utf8');
          anyOk = true;
          cacheRead = true;
          if (t.trim()) parts.push(t.trim());
        } catch {
          /* 缓存读失败 → 落到下面重转 */
        }
        if (cacheRead) {
          try {
            fs.unlinkSync(chunks[i]);
          } catch {
            /* 忽略 */
          }
          continue;
        }
      }
      try {
        const seg = await runTranscriber(
          chunks[i],
          cloudAsr,
          (p) => withRetry('语音转写', () => transcribe(p, 5 * 60_000), 3, (r) => !r.ok),
        );
        if (seg.cloudFailed) lastCloudFail = seg.cloudFailed;
        if (seg.ok) {
          anyOk = true;
          const t = seg.text;
          if (t) parts.push(t);
          if (!cloudFailTold && seg.cloudFailed) {
            cloudFailTold = true;
            tick(`云端语音识别暂不可用（${cloudAsrFailBrief(seg.cloudFailed)}），已自动改用本机识别继续…`);
          }
          if (cf) {
            try {
              writeTextFile(cf, t || '');
            } catch {
              /* 若本轮稍后未完，源仍在，下一次可重转这一段 */
            }
          }
        } else {
          failedSegments.push({
            index: i,
            error: seg.cloudFailed
              ? `云端识别不可用（${cloudAsrFailBrief(seg.cloudFailed)}）且本机识别未成功`
              : '语音识别返回失败',
          });
        }
      } catch (e) {
        failedSegments.push({ index: i, error: (e as Error).message || '语音识别异常' });
      } finally {
        try {
          fs.unlinkSync(chunks[i]);
        } catch {
          /* 临时 WAV 清理失败不影响源与文本缓存 */
        }
      }
    }
  } finally {
    for (const c of chunks) {
      try {
        fs.unlinkSync(c);
      } catch {
        /* 兜底清掉可能漏删的临时 WAV */
      }
    }
  }
  const text = parts.join('\n');
  if (!anyOk) {
    const why = cancelled
      ? '转写已取消'
      : lastCloudFail
        ? `云端识别不可用（${cloudAsrFailBrief(lastCloudFail)}）且本机识别未就绪`
        : '各段都没转写成功';
    return { ok: false, text: text || undefined, error: why, done: false, failedSegments };
  }
  let done = !cancelled && failedSegments.length === 0;
  let cacheError = '';
  if (done && cacheDir) {
    try {
      writeTranscriptDoneCache(cacheDir, srcPath, text, writeTextFile);
      for (let i = 0; i < chunks.length; i++) {
        try {
          fs.unlinkSync(segCache(i));
        } catch {
          /* 完成缓存已可信，残留段缓存不影响下次秒回 */
        }
      }
    } catch (e) {
      done = false;
      cacheError = (e as Error).message || '完成缓存写入失败';
    }
  }
  return { ok: true, text, done, failedSegments, cacheError: cacheError || undefined };
}

function kindOf(mime?: string): 'video' | 'audio' | 'image' | 'other' {
  if (mime?.startsWith('video/')) return 'video';
  if (mime?.startsWith('audio/')) return 'audio';
  if (mime?.startsWith('image/')) return 'image';
  return 'other';
}

/**
 * @param srcPath    受管区内的源文件磁盘绝对路径（调用方须确保来自上传/产出白名单）。
 * @param mime       媒体类型。
 * @param scratchDir 中间产物（提取出的 WAV）落地目录（受管的用户专属目录，处理后即删）。
 */
export async function preprocessMedia(
  srcPath: string,
  mime: string | undefined,
  scratchDir: string,
  onProgress?: (text: string) => void,
  shouldCancel?: () => boolean,
  cacheDir?: string, // 转写断点续传缓存目录（按媒体 key）；给了就开启"完成秒回 + 断点续段"
  cloudAsr?: CloudAsrFn, // 云端语音识别（配了云端识别模型才有）：转写时每段云端优先、失败兜回本机（用户 2026-07-08「音频转文字向麦克风看齐」）
  deps: MediaPreprocessDeps = {},
): Promise<PreprocessResult> {
  const notes: string[] = [];
  const k = kindOf(mime);
  if (k === 'other') return { notes: ['这个文件类型暂不支持自动分析。'], ok: false, done: true };
  const tick = (t: string) => {
    try {
      onProgress?.(t);
    } catch {
      /* 进度回调出错不影响主流程 */
    }
  };

  const caps: LocalCapabilities = await (deps.capabilities ?? capabilities)();
  let subtitle: string | undefined;
  let failedSegments: number[] | undefined;
  let done = true; // 只有转写完整且完成缓存可用才算处理完整；失败、取消或缓存写失败都须保留源

  // —— 声音 → 字幕（音频/视频；不需 GPU，篇20 第一期）——
  //  能转写的条件：本机语音服务可用(canTranscribe)**或**配了云端语音识别(cloudAsr)——配了云端就算本机没起也能转（用户 2026-07-08）。
  if (k === 'audio' || k === 'video') {
    if (caps.canTranscribe || cloudAsr) {
      try {
        // 分段转写（长音频也扛得住）：切小段→逐段转→拼接，逐段报进度；**按段缓存断点续传**；每段云端优先、失败兜回本机。
        const r = await transcribeAudioChunked(srcPath, scratchDir, tick, shouldCancel, cacheDir, cloudAsr, deps);
        if (r.ok && (r.text || '').trim()) subtitle = r.text!.trim();
        else if (r.ok) notes.push('这段音视频里没听到可转写的语音。');
        else notes.push('语音转写没成功：' + (r.error || '未知原因') + '。');
        if (r.failedSegments?.length) {
          failedSegments = r.failedSegments.map((f) => f.index);
          for (const f of r.failedSegments) {
            notes.push(`第 ${f.index + 1} 段语音转写失败（${f.error}），已保留源文件以便重试。`);
          }
        }
        if (r.cacheError) notes.push(`完成缓存写入失败（${r.cacheError}），已保留分段缓存和源文件以便重试。`);
        if (!r.done) done = false;
      } catch (e) {
        notes.push('提取/转写音频失败：' + (e as Error).message + '。');
        done = false;
      }
    } else if (!caps.packagePresent) {
      notes.push(`没装本地多模态包、也没配云端语音识别模型，无法转写音频。${installHint('voice', '')}`);
      done = false; // ★ 根本没转（BUG-30）：不算「处理完整」——源文件必须留着，装好/启动后点重试直接用
    } else {
      // 文件夹在、服务起不来：多半只装了主程序（里面带着字体），语音组件没装或没装全
      notes.push(`本地语音服务没启动（多半是语音组件没装或没装全）、也没配云端语音识别模型，无法转写音频。${installHint('voice', '请打开「一键配置」安装「本地语音合成与识别」。')}`);
      done = false; // ★ 同上：没处理就不能删源（几个 G 不该白传）
    }
  }

  // —— 画面识别：本地视觉(Qwen-VL)已移除，识图统一走对话层在线/Ollama 视觉模型 ——
  //  · 图片：不在此处处理——对话层会把图片直接发给你配置的识图模型（在线视觉模型 / 本地 Ollama），此处不插手、不加噪声；
  //  · 视频：画面无法在预处理阶段交给对话层（视频不会被当作图片块直发），故只转声音、并友好告知画面识别的去处。
  if (k === 'video') {
    notes.push('视频画面识别请改用支持识图的在线视觉模型，或在「模型设置」里配置本地 Ollama 识图模型。');
  }

  return { subtitle, notes, ok: !!subtitle, done, ...(failedSegments ? { failedSegments } : {}) };
}

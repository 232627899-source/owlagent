import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { undici } from '../core/undici.js';
import { createLogger } from '../core/logger.js';
import { componentsDir } from '../core/platform/components-dir.js';
import { componentPath, ffmpegPath, installHint, multimodalRoots, speechPython } from './tool-paths.js';

export { ffmpegPath };

/**
 * 本地多模态客户端：封装对「本地多模态包」常驻服务的调用——
 *   - 语音转写 (SenseVoice)：把磁盘 WAV 转成文字（任意 CPU 即可，无需独显）。
 *   - 语音合成 (Kokoro-82M v1.1-zh)：把文字念成人声 WAV（纯 CPU 离线，82M 小模型，103 个中文音色）。
 *
 * 用户 2026-06-26：视频/图片分析(Qwen-VL)本地模型已从系统移除——识图统一走你在「模型设置」里
 * 配置的对话/识图模型（在线视觉模型，或本地 Ollama 视觉模型）。
 * 用户 2026-07-03：装入本地语音合成，作为「朗读语音」的第三档（离线免费）。
 * 用户 2026-07-21：本地语音合成从 MOSS-TTS-Nano 换成 Kokoro-82M（音质更好、口碑最佳的开源免费
 * TTS 之一；代价是它不支持声音克隆——克隆走 MiniMax 云端那档，本地 /clone 如实回 400 指路）。
 *
 * 设计要点：
 *   - 语音服务按「磁盘文件路径」读取（非上传/base64）；后端与服务同机，传路径即可，大视频不必搬运。
 *   - 一律**本机直连、绝不走代理**（血泪第 4 条：localhost/127.0.0.1 免代理）——用 undici fetch 不挂 dispatcher。
 *   - 地址可用环境变量覆盖（OWLAGENT_ASR_URL / OWLAGENT_TTS_URL），默认指向本地多模态包的 38081 / 38086。
 */
const log = createLogger('local-mm');

const ASR_URL = (process.env.OWLAGENT_ASR_URL || 'http://127.0.0.1:38081').replace(/\/+$/, '');
const TTS_URL = (process.env.OWLAGENT_TTS_URL || 'http://127.0.0.1:38086').replace(/\/+$/, '');

// —— 按需自动启停（用户 2026-07-03）：「涉及到相关任务的时候自动开启，任务结束 30 秒后没有其他任务就自动关闭」 ——
// 实测本机：语音识别冷启动→可用 3.4 秒、语音合成 5 秒，关闭都在 0.2 秒内——都很短，任务来了现拉起完全来得及。
// 空闲自动关闭由服务进程自己做（ASR_IDLE_EXIT_S / TTS_IDLE_EXIT_S>0 才生效，本文件拉起时传 180）；
// 用户手动「一键启动」的常驻实例不带该变量 → 永不自退，我们也绝不去杀外部实例。
// ⚠️ 2026-08-14 真机坑（用户「转写录音为word失败」）：原阈值 30 秒太短——多段转写任务里每段先走云端识别，
//   本机服务在「等云端返回」的间隙被判空闲误杀；落本机兜底时服务已死、拉起又赶不上 → 39 段全落空、误报「没听到语音」。
//   调到 180 秒：任务中途的段间间隙（云端等待/长段处理）绝不误杀，任务真正结束 3 分钟后仍释放内存（照样省资源）。
const AUTOSTART_DISABLED = process.env.OWLAGENT_AUTOSTART_MM === '0';
const IDLE_EXIT_S = process.env.OWLAGENT_MM_IDLE_EXIT_S || '180';
// 单一开关源：引擎子进程（所有 spawn 处都 {...process.env}）继承这两个变量后，才敢自己按需拉起 ASR；
// 测试/云端 OWLAGENT_AUTOSTART_MM=0 时传 0，引擎也绝不拉起——测试确定性不破。
if (!process.env.OWLAGENT_MM_AUTOSTART) {
  process.env.OWLAGENT_MM_AUTOSTART = AUTOSTART_DISABLED ? '0' : '1';
}
if (!process.env.OWLAGENT_MM_IDLE_EXIT_S) process.env.OWLAGENT_MM_IDLE_EXIT_S = IDLE_EXIT_S;

export interface MMResult {
  ok: boolean;
  text?: string;
  error?: string;
}

// macOS / Linux：引擎子进程继承这两个变量后，找组件的目录、起课件生成程序用的 Node 都与后端一致（引擎自己也有同样的缺省）。
if (process.platform !== 'win32') {
  process.env.OWLAGENT_COMPONENTS_DIR = componentsDir();
  process.env.OWLAGENT_NODE ||= process.execPath;
}
// 服务和引擎会切到各自的工作目录，传入绝对路径才不会读到另一份模型。
if (process.env.OWLAGENT_LOCAL_MM_DIR?.trim()) process.env.OWLAGENT_LOCAL_MM_DIR = multimodalRoots()[0]!;

/** 本地多模态包是否就位（没拷这个文件夹→当本地模型不存在，优雅降级）。主包可单独包含字体，语音服务能不能起要单独判断。 */
export function packagePresent(): boolean {
  return multimodalRoots().some((dir) => {
    try {
      if (!fs.statSync(dir).isDirectory()) return false;
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export interface LocalCapabilities {
  packagePresent: boolean;
  asrUp: boolean;
  /** 能做音频转写：语音服务在跑，**或没在跑但能按需自动启动**（用到时 transcribe 会先拉起）。 */
  canTranscribe: boolean;
}

/** 一次性汇总当前本地多模态可用能力——上层据此路由 + 优雅降级。 */
export async function capabilities(): Promise<LocalCapabilities> {
  const present = packagePresent();
  const asrUp = await asrAvailable();
  return {
    packagePresent: present,
    asrUp,
    // 按需启停后服务平时不在跑——「能自动拉起」也算能转写，否则附件转写这条路会被误关。
    canTranscribe: asrUp || asrStartable(),
  };
}

/** 健康探活（短超时）：服务没起来时上层据此优雅降级，而不是干等。 */
async function ping(url: string): Promise<boolean> {
  try {
    const r = await undici().fetch(`${url}/health`, { signal: AbortSignal.timeout(2500) });
    await r.body?.cancel();
    return r.ok;
  } catch {
    return false;
  }
}

export function asrAvailable(): Promise<boolean> {
  return ping(ASR_URL);
}

export function ttsAvailable(): Promise<boolean> {
  return ping(TTS_URL);
}

export interface LocalTtsStatus {
  /** 语音合成服务在跑（进程起来了、能连上）。 */
  up: boolean;
  /** 模型已加载完、可立即合成（未就位时前端别把「本地语音合成」当可用）。 */
  modelLoaded: boolean;
  /** 默认音色，如 zf_001。 */
  voice?: string;
  /** 全部音色名（Kokoro 内置 103 个中/英文音色）。 */
  voices?: string[];
  /** 音色明细（含显示名/分组，按 中文女声/中文男声/英文 分组）——前端下拉据此显示人话名并分组。 */
  voiceDetails?: Array<{ voice: string; display_name?: string; group?: string }>;
  /** 合成输出采样率（Hz）。 */
  sampleRate?: number;
  /** 模型未就位/加载失败时的原因（如「未下载语音合成模型」）。 */
  error?: string;
  /** 服务没在跑但**能按需自动启动**（包在+模型已下载）——前端别再教用户手动双击，说明会自动启动即可。 */
  startable?: boolean;
  /** 没装、或模型加载失败时怎么装（只在 macOS / Linux 上给；Windows 的页面文案本来就对）。 */
  hint?: string;
}

/** 服务开着却答不上来：多半是正忙或刚退出，先请人再试。Windows 上页面自己有话说。 */
const ttsNotAnswering = (): string | undefined =>
  (process.platform === 'win32' ? undefined : `请稍后再试。还是不行，${installHint('voice', '', { again: true })}`);

/**
 * 探本地语音合成服务的状态：服务没起→{up:false}；起了但模型还没加载好→{up:true,modelLoaded:false,error}；
 * 就绪→带上默认音色/全部音色/采样率。前端「朗读语音」据此决定「本地语音合成」这一档能不能选。
 */
export async function ttsStatus(): Promise<LocalTtsStatus> {
  if (!(await ttsAvailable())) {
    const startable = ttsStartable();
    return { up: false, modelLoaded: false, startable, hint: (!startable && installHint('voice', '')) || undefined };
  }
  try {
    const r = await undici().fetch(`${TTS_URL}/status`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) {
      await r.body?.cancel();
      return { up: true, modelLoaded: false, error: `语音合成服务返回 ${r.status}`, hint: ttsNotAnswering() };
    }
    const j = (await r.json()) as {
      model_loaded?: boolean;
      voice?: string;
      voices?: unknown[];
      voice_details?: Array<{ voice?: string; display_name?: string; group?: string }>;
      sample_rate?: number;
      error?: string;
    };
    // voices 规范成 string[]：老版服务曾发对象列表（{voice,...}），防御性取其 voice 字段，绝不把 JSON 团展示给用户。
    const voices = Array.isArray(j.voices)
      ? j.voices
          .map((v) => (typeof v === 'string' ? v : String((v as { voice?: string } | null)?.voice || '')))
          .filter(Boolean)
      : undefined;
    const voiceDetails = Array.isArray(j.voice_details)
      ? j.voice_details
          .filter((d): d is { voice: string; display_name?: string; group?: string } => !!d && typeof d.voice === 'string' && !!d.voice)
          .map((d) => ({ voice: d.voice, display_name: d.display_name, group: d.group }))
      : undefined;
    return {
      up: true,
      modelLoaded: !!j.model_loaded,
      startable: !j.model_loaded && !j.error && ttsStartable(),
      voice: j.voice,
      voices,
      voiceDetails,
      sampleRate: typeof j.sample_rate === 'number' ? j.sample_rate : undefined,
      error: j.error,
      hint: (j.error && installHint('voice', '', { again: true })) || undefined,
    };
  } catch (e) {
    return { up: true, modelLoaded: false, error: (e as Error).message, hint: ttsNotAnswering() };
  }
}

export interface LocalTtsResult {
  ok: boolean;
  /** 合成好的音频字节（audio/wav）。 */
  audio?: Buffer;
  mime?: string;
  /** 实际使用的音色（可能因请求音色不存在而回退到默认）。 */
  voice?: string;
  /** 服务/模型没就位（进程没起、模型未加载）——上层据此让前端优雅退回浏览器嗓音，而非当合成出错。 */
  notReady?: boolean;
  busy?: boolean;
  error?: string;
}

// 共享 CPU 模型逐个执行，队列等待不扣除实际合成预算。客户端断开后跳过尚未执行的任务。
type SpeechOptions = { signal?: AbortSignal; user?: string };
const speechUsers = new Map<string, number>();
let speechTail = Promise.resolve();
let speechPending = 0;
const busy = (): LocalTtsResult => ({ ok: false, busy: true, error: '朗读任务较多，请稍后重试' });
const cancelled = (): LocalTtsResult => ({ ok: false, error: '已停止朗读' });

export async function ttsSpeak(
  text: string, voice?: string, timeoutMs?: number, options: SpeechOptions = {},
): Promise<LocalTtsResult> {
  const t = String(text ?? '').trim();
  if (!t) return { ok: false, error: '没有可朗读的文字' };
  if (options.signal?.aborted) return cancelled();
  if (!localPortOf(TTS_URL)) return synthesize(t, voice, timeoutMs ?? 300_000, options.signal);
  const user = options.user;
  if (speechPending >= 16 || (user && (speechUsers.get(user) ?? 0) >= 2)) return busy();
  if (user) speechUsers.set(user, (speechUsers.get(user) ?? 0) + 1);
  speechPending++;
  const job = speechTail.then(async () => {
    if (options.signal?.aborted) return cancelled();
    // 冷启动和低配设备首次推理可能超过 HTTP 客户端默认的 300 秒。
    return synthesize(t, voice, timeoutMs ?? 1_200_000, options.signal);
  }).finally(() => {
    speechPending--;
    if (user) {
      const remaining = (speechUsers.get(user) ?? 1) - 1;
      if (remaining) speechUsers.set(user, remaining);
      else speechUsers.delete(user);
    }
  });
  speechTail = job.then(() => {}, () => {});
  return job;
}

async function synthesize(text: string, voice: string | undefined, timeoutMs: number, stop?: AbortSignal): Promise<LocalTtsResult> {
  const ready = await ensureTtsUp().catch(() => false);
  if (stop?.aborted) return cancelled();
  if (!ready && ttsStartable()) return { ok: false, notReady: true, error: '本地语音服务启动失败，请检查语音组件' };
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const r = await undici().request(`${TTS_URL}/speak`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice: voice || undefined }),
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
      signal: stop ? AbortSignal.any([stop, timeout]) : timeout,
    });
    if (r.statusCode !== 200) {
      const detail = await r.body.json().catch(() => null) as {detail?: string; error?: string} | null;
      if (r.statusCode === 503) return { ok: false, notReady: true, error: `本地语音模型未就绪，${installHint('voice', '请检查一键配置包中的语音组件', { again: true })}` };
      return { ok: false, error: detail?.detail || detail?.error || `语音合成服务返回 ${r.statusCode}` };
    }
    const audio = Buffer.from(await r.body.arrayBuffer());
    if (!audio.length) return { ok: false, error: '语音服务没有返回音频' };
    return { ok: true, audio, mime: String(r.headers['content-type'] || 'audio/wav'),
      voice: String(r.headers['x-tts-voice'] || voice || '') || undefined };
  } catch (e) {
    if (stop?.aborted) return cancelled();
    if ((e as Error).name === 'TimeoutError') return { ok: false, error: '本地朗读超时，请缩短文字后重试' };
    return { ok: false, notReady: true, error: '调用本地语音合成失败：' + (e as Error).message };
  }
}

export interface LocalTtsCloneResult {
  ok: boolean;
  /** 克隆出的音色 ID（如 User20260703150130），/speak 传它即用克隆嗓音。 */
  voice?: string;
  /** 人话显示名（如「我的克隆音色 07-03 15:01」）。 */
  displayName?: string;
  /** 参考录音实际时长（秒）。 */
  seconds?: number;
  /** 服务/模型没就位——上层报 503，前端提示先把本地语音模型装好。 */
  notReady?: boolean;
  /** 录音本身不合规（太短/不是 WAV/全程静音）——上层报 400，把人话原样给用户。 */
  badInput?: boolean;
  error?: string;
}

/**
 * 本地声音克隆：Kokoro 不支持声音克隆（2026-07-21 换模型后的诚实收口）——本机服务 /clone 会
 * 如实回 400 人话（指路 MiniMax 云端克隆 / 100+ 内置音色），这里原样透传，绝不假装克隆成功。
 * （旧 MOSS 时代的克隆音色编码只适配 MOSS，已随旧模型一并移除。）
 */
export async function ttsClone(wav: Buffer, name?: string, timeoutMs = 5 * 60_000): Promise<LocalTtsCloneResult> {
  await ensureTtsUp().catch(() => false);
  try {
    const r = await undici().fetch(`${TTS_URL}/clone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audio_b64: wav.toString('base64'), name: name || undefined }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (r.status === 503) {
      return { ok: false, notReady: true, error: `本地语音模型未就绪，${installHint('voice', '请检查一键配置包中的语音组件', { again: true })}` };
    }
    if (!r.ok) {
      let msg = `本地克隆服务返回 ${r.status}`;
      try {
        const j = (await r.json()) as { detail?: string; error?: string };
        msg = j.detail || j.error || msg;
      } catch {
        /* 非 JSON 错误体，用状态码兜底 */
      }
      return { ok: false, badInput: r.status === 400, error: msg };
    }
    const j = (await r.json()) as { voice?: string; display_name?: string; seconds?: number };
    if (!j.voice) return { ok: false, error: '本地克隆服务没有返回音色 ID' };
    return {
      ok: true,
      voice: j.voice,
      displayName: j.display_name,
      seconds: typeof j.seconds === 'number' ? j.seconds : undefined,
    };
  } catch (e) {
    return { ok: false, notReady: true, error: '调用本地声音克隆失败：' + (e as Error).message };
  }
}

// —— 按需拉起（替代旧「开机常驻」ensureServicesUp）：任务来了才启动，空闲 30 秒服务自己退出 ——

/** URL 是本机地址才给端口（只有本机才自动拉起进程——远程 ASR/TTS 不归我们管进程）。 */
function localPortOf(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return null;
    return u.port || '80';
  } catch {
    return null;
  }
}

// 每次现查：macOS / Linux 的组件装在程序目录外，后端运行期间装好就能用，不必重启。
const asrModels = (): string => componentPath('models/sense-voice');
const ttsModels = (): string => componentPath('models/kokoro');
const asrScript = (): string => componentPath('engines/asr_gpu_server.py');
const ttsScript = (): string => componentPath('engines/tts_server.py');

function hasFile(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/** Windows 不新建独立控制台，子进程提前退出时立即停止等待。 */
function spawnSvc(scriptPath: string, extraEnv: Record<string, string>, cwd = path.dirname(scriptPath)): (() => boolean) | null {
  try {
    const child = spawn(speechPython(), [scriptPath], {
      cwd,
      env: { ...process.env, FFMPEG_BIN: ffmpegPath(), ...extraEnv },
      detached: process.platform !== 'win32',
      stdio: 'ignore',
      windowsHide: true,
    });
    if (child.pid && os.availableParallelism() <= 4) {
      // 低配电脑优先保证界面和服务有 CPU 可用。只调整本次拉起的子进程。
      try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* 受限环境保持默认优先级 */ }
    }
    let failed = false;
    child.once('error', (err) => {
      failed = true;
      log.warn(`${path.basename(scriptPath)} 启动失败：${err.message}`);
    });
    child.unref();
    return () => !failed && child.exitCode === null && child.signalCode === null;
  } catch {
    return null;
  }
}

async function waitUp(check: () => Promise<boolean>, deadlineMs: number, running: () => boolean): Promise<boolean> {
  const t0 = Date.now();
  for (;;) {
    if (await check()) return true;
    if (!running() || Date.now() - t0 > deadlineMs) return false;
    await new Promise((r) => setTimeout(r, 400));
  }
}

function canStart(url: string, script: string): boolean {
  return !AUTOSTART_DISABLED && localPortOf(url) !== null && hasFile(script) && hasFile(speechPython());
}

/** 跟随各自服务实际读取的权重、词典和音色。缺少任一必要文件时不进入启动等待。 */
export function asrStartable(): boolean {
  if (!canStart(ASR_URL, asrScript())) return false;
  const dir = asrModels();
  return hasFile(path.join(dir, 'tokens.txt')) &&
    (hasFile(path.join(dir, 'model.onnx')) || hasFile(path.join(dir, 'model.int8.onnx')));
}

export function ttsStartable(): boolean {
  return canStart(TTS_URL, ttsScript()) &&
    ['kokoro-v1.1-zh.onnx', 'voices-v1.1-zh.bin', 'config.json'].every(file =>
      hasFile(path.join(ttsModels(), file)));
}

const START_FAIL_COOLDOWN_MS = 15_000;
let asrStarting: Promise<boolean> | null = null;
let asrFailedAt = 0;
let ttsStarting: Promise<boolean> | null = null;
let ttsFailedAt = 0;

/**
 * 确保本地语音识别在跑：在跑 → true；没跑且能拉 → 现场拉起并等到就绪（实测约 3.4 秒）。
 * 单飞（并发请求共享同一次启动等待）；拉不起来记冷却，绝不反复空转。
 */
export async function ensureAsrUp(deadlineMs = 120_000): Promise<boolean> {
  if (await asrAvailable()) return true;
  if (!asrStartable()) return false;
  if (Date.now() - asrFailedAt < START_FAIL_COOLDOWN_MS) return false;
  if (!asrStarting) {
    asrStarting = (async () => {
      const port = localPortOf(ASR_URL)!;
      log.info(`本地语音识别未运行，任务来了 → 自动启动（空闲 ${IDLE_EXIT_S} 秒自动关闭省内存）`);
      const running = spawnSvc(asrScript(), {
        // 只切换识别子进程的工作目录。原生库读取纯 ASCII 相对路径，无需公共目录或共享联接。
        ASR_MODELS_DIR: '.',
        OWLAGENT_ASR_CPUS: String(os.availableParallelism()),
        OPENBLAS_NUM_THREADS: '1',
        ASR_GPU_PORT: port,
        ASR_IDLE_EXIT_S: IDLE_EXIT_S,
      }, asrModels());
      if (!running) {
        asrFailedAt = Date.now();
        return false;
      }
      const ok = await waitUp(asrAvailable, deadlineMs, running);
      if (ok) {
        log.info('本地语音识别已就绪（自动启动）');
      } else {
        asrFailedAt = Date.now();
        log.warn('本地语音识别启动失败或超时，15 秒后可重试');
      }
      return ok;
    })().finally(() => {
      asrStarting = null;
    });
  }
  return asrStarting;
}

/** 等待 HTTP 服务可用。R16 起首次请求在推理线程加载模型，探活不等待权重。 */
export async function ensureTtsUp(deadlineMs = 120_000): Promise<boolean> {
  if (await ttsAvailable()) return true;
  if (!ttsStartable()) return false;
  if (Date.now() - ttsFailedAt < START_FAIL_COOLDOWN_MS) return false;
  if (!ttsStarting) {
    ttsStarting = (async () => {
      const port = localPortOf(TTS_URL)!;
      log.info(`本地语音合成未运行，要朗读 → 自动启动（空闲 ${IDLE_EXIT_S} 秒自动关闭省内存）`);
      const running = spawnSvc(ttsScript(), {
        TTS_MODELS_DIR: path.dirname(ttsModels()),
        TTS_PORT: port,
        OWLAGENT_TTS_CPUS: String(os.availableParallelism()),
        OPENBLAS_NUM_THREADS: '1',
        TTS_VOICE: process.env.OWLAGENT_TTS_VOICE || 'zf_001',
        TTS_IDLE_EXIT_S: IDLE_EXIT_S,
      });
      if (!running) {
        ttsFailedAt = Date.now();
        return false;
      }
      const ok = await waitUp(ttsAvailable, deadlineMs, running);
      if (ok) {
        log.info('本地语音合成已就绪（自动启动）');
      } else {
        ttsFailedAt = Date.now();
        log.warn('本地语音合成启动失败，15 秒后可重试');
      }
      return ok;
    })().finally(() => {
      ttsStarting = null;
    });
  }
  return ttsStarting;
}

/**
 * 语音转写：把磁盘上的 WAV 路径交给本地 ASR；解析 SSE 流取最终文本。
 * （ASR /transcribe 返回 text/event-stream：逐块发进度，末条 {status:"success",text}。转写完成即关流。）
 */
export async function transcribe(audioPath: string, timeoutMs = 10 * 60_000): Promise<MMResult> {
  // 任务来了才启动：没在跑就现场拉起（约 3.4 秒）；拉不起也照样直连试一把——错误话术保持如实。
  await ensureAsrUp().catch(() => false);
  try {
    const r = await undici().fetch(`${ASR_URL}/transcribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audio_path: audioPath, use_gpu: true, num_threads: 4 }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return { ok: false, error: `语音服务返回 ${r.status}` };
    const raw = await r.text(); // 流不长（转写完即结束），整体读回再解析最稳
    let final: { status?: string; text?: string; error?: string } | null = null;
    for (const line of raw.split('\n')) {
      const s = line.trim();
      if (!s.startsWith('data:')) continue;
      try {
        const obj = JSON.parse(s.slice(5).trim());
        if (obj && (obj.status === 'success' || obj.status === 'error')) final = obj;
      } catch {
        /* 跳过非 JSON 行 */
      }
    }
    if (!final) return { ok: false, error: '语音服务无最终结果' };
    if (final.status === 'error') return { ok: false, error: final.error || '语音转写出错' };
    return { ok: true, text: final.text || '' };
  } catch (e) {
    return { ok: false, error: '调用语音服务失败：' + (e as Error).message };
  }
}

/**
 * 语音转写（内存字节版）：给「浏览器麦克风录音」用——
 * ASR 服务只按磁盘路径读（同机设计，见文件头），所以把这段录音字节先落成临时 WAV，
 * 交给 transcribe(path) 走同一条 SenseVoice 流水线，转写完（无论成败）都删掉临时文件。
 * （录音很短、几秒到一分钟，落盘/清理开销可忽略；用 os.tmpdir 不污染用户数据目录。）
 */
export async function transcribeBytes(buf: Buffer, ext = '.wav'): Promise<MMResult> {
  let tmp = '';
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-asr-'));
    tmp = path.join(dir, `rec${ext}`);
    fs.writeFileSync(tmp, buf);
    return await transcribe(tmp);
  } catch (e) {
    return { ok: false, error: '写入临时录音失败：' + (e as Error).message };
  } finally {
    if (tmp) {
      try {
        fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
      } catch {
        /* 清理失败不影响转写结果（临时目录系统会回收） */
      }
    }
  }
}

log.info(`本地多模态客户端就绪（ASR=${ASR_URL}；TTS=${TTS_URL}；识图统一走在线/Ollama 视觉模型）`);

export const localMultimodal = {
  asrUrl: ASR_URL,
  ttsUrl: TTS_URL,
  dir: multimodalRoots()[0],
  packagePresent,
  capabilities,
  asrAvailable,
  ensureAsrUp,
  asrStartable,
  transcribe,
  transcribeBytes,
  ttsAvailable,
  ensureTtsUp,
  ttsStartable,
  ttsStatus,
  ttsSpeak,
};

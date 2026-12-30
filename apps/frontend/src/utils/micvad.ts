// 能量 VAD 分段器（纯函数·零依赖）——麦克风「流式语音输入」的切段大脑。
//
// 用户 2026-07-03：「单次最长录 60 秒限制取消不要限制时长，流式输入」+「是边听边输入到对话框里面的」。
// 不限总时长的前提是内存有界、边说边出字：录音不再"攒满一整段再识别"，而是
//   ① 说了话（≥minSpeechMs）后停顿 ≥silenceCutMs → 'cut'：一句说完，这段拿去识别；
//   ①' 说满 softCutMs 后逢"小换气"（≥softSilenceMs 的微停顿）→ 'cut'：长句不必等大停顿也勤定稿——
//       配合调用方的"滚动识别上屏"（开口段先识别先显示、定稿时替换），做到真·边听边打字；
//   ② 连续说话不停顿攒到 forceCutMs → 'cut'：硬切一刀，防单段无限攒内存；
//   ③ 一直没人说话攒到 idleResetMs → 'idle-reset'：丢掉纯静音重新攒（调用方留几帧尾巴防掐下个字头）。
// 帧能量用 RMS；底噪自适应 = 运行最小值缓慢上浮（环境变吵/变静都跟得上），
// 判「在说话」阈值 = max(absMinRms, 底噪×floorRatio)。
//
// 为什么独立成纯模块：切段逻辑是这条功能最容易改坏的地方（改坏=丢字/永不切段/内存无界），
// 抽成零 DOM 依赖的纯类，后端回归门禁能真跑它（见 apps/backend/test/regression.test.ts），谁改坏当场红灯。

export interface MicVadOptions {
  /** 一段里至少累计这么多毫秒"像在说话"，才算有内容（不够=纯呼吸/杂音，段被丢弃不送识别）。 */
  minSpeechMs?: number;
  /** 说过话之后，连续安静这么久 → 判"一句说完"切段。 */
  silenceCutMs?: number;
  /** 段龄到这么久之后，逢"小换气"（silence ≥ softSilenceMs）就先切一刀勤定稿（长句不必等大停顿）。 */
  softCutMs?: number;
  /** "小换气"的最短安静时长（只在段龄 ≥ softCutMs 后生效；比 silenceCutMs 短得多）。 */
  softSilenceMs?: number;
  /** 单段硬上限：连续说话不停顿也切（识别照样连贯，内存有界）。 */
  forceCutMs?: number;
  /** 一直没人说话时，攒到这么久就丢掉重攒（防开着麦克风发呆把静音攒成大数组）。 */
  idleResetMs?: number;
  /** "在说话"的绝对下限 RMS（防底噪极低时阈值跟着低到把电流声当人声）。 */
  absMinRms?: number;
  /** 阈值 = 底噪 × 这个倍率（不低于 absMinRms）。 */
  floorRatio?: number;
  /** 底噪每帧允许上浮的比例（运行最小值缓慢回升，适应环境变吵）。 */
  floorRise?: number;
  /** 底噪每帧允许上浮的绝对量。 */
  floorRiseAbs?: number;
}

export type MicVadAction = 'cut' | 'idle-reset' | null;

const DEFAULTS: Required<MicVadOptions> = {
  minSpeechMs: 250,
  silenceCutMs: 700,
  softCutMs: 3500,
  softSilenceMs: 240,
  forceCutMs: 15_000,
  idleResetMs: 12_000,
  absMinRms: 0.008,
  floorRatio: 3,
  floorRise: 1.008,
  floorRiseAbs: 1e-5,
};

/** 算一帧采样的 RMS 能量（调用方从 AudioBuffer 拿 Float32Array 后喂进来）。 */
export function frameRms(samples: Float32Array): number {
  if (!samples.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

export class MicSegmenter {
  readonly opts: Required<MicVadOptions>;
  /** 本段累计时长（ms）。 */
  segMs = 0;
  /** 本段累计"像在说话"的时长（ms）。 */
  speechMs = 0;
  /** 本段结尾连续安静时长（ms）。 */
  silenceMs = 0;
  private noiseFloor = 0; // 0=还没喂过帧

  constructor(opts?: MicVadOptions) {
    this.opts = { ...DEFAULTS, ...(opts || {}) };
  }

  /** 当前"在说话"判定阈值（底噪自适应后的实际值，供调试/测试观察）。 */
  threshold(): number {
    return Math.max(this.opts.absMinRms, this.noiseFloor * this.opts.floorRatio);
  }

  /**
   * 喂一帧能量；返回这帧之后该做的动作：
   *   'cut'        → 切段：调用方取走已攒的采样送识别（hasSpeech() 判送不送），然后必须调 reset()；
   *   'idle-reset' → 纯静音攒太久：调用方丢掉采样（可留几帧尾巴防掐字头），然后必须调 noteKept(留了多少 ms)；
   *   null         → 继续攒。
   */
  feed(rms: number, frameMs: number): MicVadAction {
    this.segMs += frameMs;
    // 底噪 = 运行最小值 + 缓慢上浮：首帧直接当底噪（首帧就在说话也没事——之后字间停顿会把它拉下来，
    // 而采样从第一帧就全在攒，切段后照样整段送识别，一个字不丢）。
    this.noiseFloor = this.noiseFloor === 0 ? rms : Math.min(rms, this.noiseFloor * this.opts.floorRise + this.opts.floorRiseAbs);
    if (rms >= this.threshold()) {
      this.speechMs += frameMs;
      this.silenceMs = 0;
    } else {
      this.silenceMs += frameMs;
    }
    if (this.speechMs >= this.opts.minSpeechMs && this.silenceMs >= this.opts.silenceCutMs) return 'cut';
    // 软切：说了一阵（段龄够）之后，逢小换气就先定稿一段——长句边说边出定稿，不必等 0.7s 大停顿
    if (this.speechMs >= this.opts.minSpeechMs && this.segMs >= this.opts.softCutMs && this.silenceMs >= this.opts.softSilenceMs) return 'cut';
    if (this.segMs >= this.opts.forceCutMs) return 'cut';
    if (this.speechMs === 0 && this.segMs >= this.opts.idleResetMs) return 'idle-reset';
    return null;
  }

  /** 本段有没有够格的人声（'cut' 后由它决定这段送不送识别）。 */
  hasSpeech(): boolean {
    return this.speechMs >= this.opts.minSpeechMs;
  }

  /** 'cut' 后开新段（底噪保留——环境没变，不用重学）。 */
  reset(): void {
    this.segMs = 0;
    this.speechMs = 0;
    this.silenceMs = 0;
  }

  /** 'idle-reset' 后：调用方留了 keptMs 毫秒尾巴当字头缓冲，计数照实归位。 */
  noteKept(keptMs: number): void {
    this.segMs = keptMs;
    this.speechMs = 0;
    this.silenceMs = keptMs;
  }
}

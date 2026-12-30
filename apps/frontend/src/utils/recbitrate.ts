/** 按录制分辨率与帧率估算一个「够清晰又不发卡」的视频码率（单位 bps）。
 *
 *  为什么要显式算：MediaRecorder 不显式给 videoBitsPerSecond 时，浏览器默认往往只有 ~2.5Mbps——
 *  满屏 30fps 一有动作（滚动/拖窗/放视频）就被硬压成一团，码控还会因扛不住高速画面而丢帧发卡（用户真机「很卡」的病根）。
 *  这里按「像素数 × 帧率 × 每像素比特」估目标码率，并夹在合理上下限内：
 *    下限保底＝再小的窗口也不至于糊；上限封顶＝4K/高帧也够用、且软件编码器扛得住、文件不失控。
 *  缺分辨率/非法值一律兜底成 1080p30，绝不返回 0/NaN 把 MediaRecorder 逼回默认低码率。 */
export function recVideoBitsPerSecond(width: number, height: number, fps: number): number {
  const w = Number.isFinite(width) && width > 0 ? Math.round(width) : 1920;
  const h = Number.isFinite(height) && height > 0 ? Math.round(height) : 1080;
  const f = Number.isFinite(fps) && fps > 0 ? Math.min(60, Math.round(fps)) : 30;
  const BITS_PER_PIXEL = 0.12; // 屏幕内容经验值：兼顾清晰与编码负担
  const MIN = 4_000_000; //  4Mbps 保底（再小的窗口也别糊）
  const MAX = 40_000_000; // 40Mbps 封顶（4K 也够用·软件编码器扛得住·文件不失控）
  const est = w * h * f * BITS_PER_PIXEL;
  return Math.round(Math.max(MIN, Math.min(MAX, est)));
}

/** 录制音频码率（bps）：128kbps 足以清晰承载人声讲解 + 系统声，且体积可控。 */
export const REC_AUDIO_BITS_PER_SECOND = 128_000;

/** 一组分辨率「理想值」约束（喂给 getDisplayMedia / getUserMedia 的 video.width/height）。 */
export interface CaptureWH {
  width: { ideal: number };
  height: { ideal: number };
}

/**
 * 屏幕采集的分辨率约束（用户 2026-07-17「屏幕/摄像头录制清晰度不够·帧数够了·和分辨率有关吗」的答案之一：清晰度＝分辨率×码率）。
 *
 *  为什么要显式给：getDisplayMedia 只给 frameRate、不给 width/height 时，浏览器可能把屏幕压到一个偏低的分辨率再交给你——
 *  尤其高分屏（HiDPI，缩放 150%/200%）默认往往按**逻辑像素**（如 1920×1080）而非**物理像素**（如 3840×2160）采集，画面看着就发糊。
 *  这里按「逻辑分辨率 × 设备像素比 = 物理原生分辨率」请求原生像素（ideal ≥ 原生 → 浏览器给足原生、绝不再下采样），
 *  并把宽封顶在 4K（3840）等比缩：5K/8K 徒增码率负担、软件编码器吃不消，且固定码率摊到超高分辨率反而更糊——4K@40Mbps 观感更实。
 *  缺/非法值兜底 1920×1080。返回的是 ideal 提示：选窗口/标签页等更小来源时，浏览器自然只给该来源的原生尺寸（绝不把小窗放大糊）。 */
export function screenCaptureIdeal(logicalW: number, logicalH: number, dpr: number): CaptureWH {
  const d = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const lw = Number.isFinite(logicalW) && logicalW > 0 ? logicalW : 1920;
  const lh = Number.isFinite(logicalH) && logicalH > 0 ? logicalH : 1080;
  let pw = Math.round(lw * d);
  let ph = Math.round(lh * d);
  const MAX_W = 3840; // 4K 宽封顶（等比缩高）：更高分辨率码率吃不消、反而更糊
  if (pw > MAX_W) {
    ph = Math.round(ph * (MAX_W / pw));
    pw = MAX_W;
  }
  return { width: { ideal: pw }, height: { ideal: ph } };
}

/**
 * 摄像头采集的分辨率约束——用户 2026-07-18「摄像头录制我要这台电脑最高清晰度的录制」：
 *  getUserMedia({ video: true }) 不给分辨率时，浏览器常默认 640×480（480p）——摄像头画中画看着就糊。
 *  这里显式请求 4K（ideal 3840×2160）＝**顶格要设备能给的最高清晰度**：ideal 只是「就近取」，摄像头有多高就给多高、绝不硬撑失败——
 *    720p 内置摄像头 → 720p、1080p 摄像头 → 1080p、4K 摄像头 → 4K（各自的物理上限，本机内置摄像头是硬件天花板，软件不再人为压低）。
 *  帧率 30 与屏幕一致（清晰度优先·分辨率比帧率更影响出镜观感）；码率由 recVideoBitsPerSecond 按真实采集分辨率估算并封顶 40Mbps（4K 也扛得住·文件不失控）。 */
export function cameraCaptureConstraints(): { width: { ideal: number }; height: { ideal: number }; frameRate: { ideal: number } } {
  return { width: { ideal: 3840 }, height: { ideal: 2160 }, frameRate: { ideal: 30 } };
}

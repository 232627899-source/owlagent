import { ui as uiText } from '../i18n/ui.js';
/**
 * 素材探真身族（2026-08-24 从 StudioEditor.vue 等价拆出）：本机文件的真实分辨率/时长/类型探测——
 * probeVideoMeta（离屏 <video> 只读元数据·WebM 自报 Infinity 时催末尾读真时长）、probeImageDims（离屏 <img> 读像素宽高）、
 * detectMediaKindAndMeta（先按 classifyMediaFile 粗判方向探测、再用真实结果定图片/视频/音频——只探到时长无画面＝音频；
 * 全探不到按粗判登记、宽高时长留空·诚实不谎报）。原 StudioEditor 1819-1881 行整族平移，函数体逐字未改。
 */
import { classifyMediaFile } from './timeline';

/** 探本机视频文件真实分辨率/时长（离屏 <video> 只读元数据；WebM 常自报 Infinity→催末尾读真时长）。读不到就返 0，绝不瞎凑。 */
export function probeVideoMeta(url: string): Promise<{ w: number; h: number; dur: number }> {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.muted = true;
    let done = false;
    const finish = (w: number, h: number, dur: number) => { if (done) return; done = true; resolve({ w, h, dur: dur > 0 && isFinite(dur) ? dur : 0 }); };
    v.addEventListener('loadedmetadata', () => {
      const w = v.videoWidth, h = v.videoHeight;
      if (isFinite(v.duration) && v.duration > 0) { finish(w, h, v.duration); return; }
      const onDur = () => { if (isFinite(v.duration) && v.duration > 0) { v.removeEventListener('durationchange', onDur); finish(w, h, v.duration); } };
      v.addEventListener('durationchange', onDur);
      try { v.currentTime = 1e101; } catch { /* 某些浏览器拒超大值：靠下面超时兜底 */ }
    });
    v.addEventListener('error', () => finish(0, 0, 0));
    setTimeout(() => finish(v.videoWidth || 0, v.videoHeight || 0, v.duration), 4000);
    v.src = url;
  });
}

/** 探一张图片的真实像素宽高（LOGO 画中画按它定初始框比例·绝不压扁）。读不到/超时→{0,0}（调用方退方形兜底）。 */
export function probeImageDims(url: string): Promise<{ w: number; h: number }> {
  return new Promise((resolve) => {
    const im = new Image();
    let done = false;
    const finish = (w: number, h: number) => { if (done) return; done = true; resolve({ w, h }); };
    im.onload = () => finish(im.naturalWidth || 0, im.naturalHeight || 0);
    im.onerror = () => finish(0, 0);
    setTimeout(() => finish(im.naturalWidth || 0, im.naturalHeight || 0), 4000);
    im.src = url;
  });
}

// 粗判「先按 MIME、再退扩展名」的纯逻辑 classifyMediaFile 已提取到 ../utils/timeline（可离线执行门禁·喂各种格式断言认得对），此处直接引用（同一逻辑只留一处）。

/** 把一个本机文件**探真身**：先按粗判方向探测，再用真实结果定类型与宽高/时长（绝不据未知瞎报）。
 *   规则：图片探到像素宽高＝图片；<video> 探到画面宽高＝视频、只探到时长（无宽高）＝音频；都探不到再回退试另一路；
 *   实在全探不到→按粗判方向登记、宽高/时长留空（诚实：至少能导入，不谎报尺寸）。 */
export async function detectMediaKindAndMeta(url: string, file: File): Promise<{ kind: 'video' | 'image' | 'audio'; w: number; h: number; dur: number }> {
  const guess = classifyMediaFile(file);
  if (guess === 'image') {
    const d = await probeImageDims(url);
    if (d.w > 0 && d.h > 0) return { kind: 'image', w: d.w, h: d.h, dur: 0 };
    // 图片探不到（MIME/扩展名误标）→ 落到下面按媒体再探一次
  }
  if (guess !== 'audio') {
    // 视频 / 未知：用 <video> 探（能读到画面宽高＝视频；读不到宽高但有时长＝其实是音频）
    const mv = await probeVideoMeta(url);
    if (mv.w > 0 && mv.h > 0) return { kind: 'video', w: mv.w, h: mv.h, dur: mv.dur };
    if (mv.dur > 0) return { kind: 'audio', w: 0, h: 0, dur: mv.dur };
  } else {
    // 音频：用同一个 <video> 元数据探测器读时长（音频没有画面宽高，dur 即真时长）
    const ma = await probeVideoMeta(url);
    if (ma.dur > 0) return { kind: 'audio', w: 0, h: 0, dur: ma.dur };
    if (ma.w > 0 && ma.h > 0) return { kind: 'video', w: ma.w, h: ma.h, dur: ma.dur }; // 极少数被误判成音频的带画面文件
  }
  // 到这里媒体没探到→最后再试当图片（有些 <video> 不认的图片格式）
  const d2 = await probeImageDims(url);
  if (d2.w > 0 && d2.h > 0) return { kind: 'image', w: d2.w, h: d2.h, dur: 0 };
  // 全探不到：按粗判方向登记（unknown 当视频处理·可拖进轨道），宽高/时长留空绝不瞎凑
  return { kind: guess === 'unknown' ? 'video' : (guess as 'video' | 'image' | 'audio'), w: 0, h: 0, dur: 0 };
}

// —— 2026-08-24 第二批随迁（StudioEditor 等价拆出·同为零组件状态的媒体原语）：探末尾催真实时长（WebM Infinity 根治）/
//    音源批量取 blob（一路失败不连累其余）/ <img> 解码载入 / 素材地址读 base64（图生视频字节桥）。 ——

/**
 * 「探末尾催真实时长」：MediaRecorder 录的 WebM 常把 duration 报成 Infinity，光靠它建不了 clip。
 * 把 currentTime 探到一个超大值→浏览器被迫读到文件末尾→算出真实时长→派发 durationchange；催到就返回真实时长，否则 0。
 * 实测（Playwright 真录 MediaRecorder blob）：等 durationchange 可靠、真实 blob 上 seek/催时长都成功。有超时兜底，绝不卡死。
 */
export function primeVideoDuration(v: HTMLVideoElement): Promise<number> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (dur: number) => {
      if (done) return;
      done = true;
      v.removeEventListener('durationchange', onDur);
      resolve(dur);
    };
    const onDur = () => { if (isFinite(v.duration) && v.duration > 0) finish(v.duration); };
    v.addEventListener('durationchange', onDur);
    try { v.currentTime = 1e101; } catch { /* 某些浏览器拒超大值：靠下面的超时兜底 */ }
    setTimeout(() => finish(0), 3000);
  });
}

/** 把一串音源地址取成 blob（浏览器侧 fetch·blob:/同源/网络都行）：取不到的那路跳过、绝不连累其余（其余照常混合识别）·过滤空体。
 *  并发取（N 路只等最慢那路·2026-08-25 并发化）；返回顺序严格对齐 urls 原顺序（混音轨位语义不变）。 */
export async function fetchAudioBlobs(urls: string[]): Promise<Blob[]> {
  const got = await Promise.all(
    urls.map(async (u) => {
      if (!u) return null;
      try {
        const b = await (await fetch(u)).blob();
        return b && b.size > 0 ? b : null;
      } catch {
        return null; // 这一路取不到就跳过，其余照常混合识别（绝不因一路失败整体报错）
      }
    }),
  );
  return got.filter((b): b is Blob => !!b);
}

/** 载入一个 <img> 并在解码完成后 resolve（去黑底要拿到真实像素·失败/超时即 reject，让上层退回用原图·绝不卡住）。 */
export function loadHtmlImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error(uiText('LOGO 图片读取失败')));
    setTimeout(() => reject(new Error(uiText('LOGO 图片读取超时'))), 4000);
    im.src = url;
  });
}

/** 把一个（本次会话内的）素材地址读成 base64（图生视频要把整张图字节交给后端→视频大模型）。
 *  走 fetch→blob→DataURL：二进制安全、大图也稳，顺带拿到真实 mime。读不到则抛人话错误（绝不静默失败）。 */
export async function urlToBase64(url: string): Promise<{ b64: string; mime: string }> {
  const blob = await (await fetch(url)).blob();
  const dataUrl: string = await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ''));
    fr.onerror = () => reject(new Error(uiText('读不到这张配图的内容')));
    fr.readAsDataURL(blob);
  });
  const comma = dataUrl.indexOf(',');
  return { b64: comma >= 0 ? dataUrl.slice(comma + 1) : '', mime: blob.type || 'image/png' };
}

// —— 2026-08-24 第三批随迁（画布级媒体原语）：视频黑边探测（与引擎 cropdetect 一致口径·不明显不裁）/
//    LOGO 近黑实底抠透明（自检四角·白底/彩底/已透明→原样不动·LOGO 内部黑完整保留）。 ——
import { keyOutDarkBackground } from './timeline';

export async function detectBlackBars(url: string): Promise<{ l: number; t: number; r: number; b: number } | null> {
  try {
    const v = document.createElement('video');
    v.muted = true;
    v.preload = 'auto';
    v.src = url;
    const ready = await new Promise<boolean>((res) => {
      v.onloadeddata = () => { try { v.currentTime = Math.min(1, (v.duration || 2) / 2); } catch { res(true); } };
      v.onseeked = () => res(true);
      v.onerror = () => res(false);
      setTimeout(() => res(false), 4000);
    });
    if (!ready || !v.videoWidth) return null;
    const W = 160;
    const H = Math.max(2, Math.round((W * v.videoHeight) / v.videoWidth));
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(v, 0, 0, W, H);
    const data = ctx.getImageData(0, 0, W, H).data;
    const dark = (i: number) => data[i] <= 24 && data[i + 1] <= 24 && data[i + 2] <= 24;
    const blackRow = (y: number) => { for (let x = 0; x < W; x++) if (!dark((y * W + x) * 4)) return false; return true; };
    const blackCol = (x: number) => { for (let y = 0; y < H; y++) if (!dark((y * W + x) * 4)) return false; return true; };
    let t = 0, b = 0, l = 0, r = 0;
    while (t < H * 0.25 && blackRow(t)) t++;
    while (b < H * 0.25 && blackRow(H - 1 - b)) b++;
    while (l < W * 0.25 && blackCol(l)) l++;
    while (r < W * 0.25 && blackCol(W - 1 - r)) r++;
    if (t + b + l + r < 3) return null; // 没明显黑边（引擎 cropdetect 也认不出→导出同样不裁·一致）
    return { l: l / W, t: t / H, r: r / W, b: b / H };
  } catch {
    return null;
  }
}

/** 去黑底（用户 2026-07-17：智能海报 LOGO 透明背景）：把 LOGO 位图四周「与边界相连的近黑实底」抠成透明 PNG。
 *  纯客户端画布处理（图字节来自本会话同源 blob·canvas 不会被跨域污染）→ getImageData → keyOutDarkBackground（自检四角·只抠确有的黑底·LOGO 内部黑完整保留）→ putImageData → toBlob(png)。
 *  真抠掉了黑底→回透明 PNG 的 Blob；本就没黑底 / 读不到画布 / 任何异常→回 null，调用方用原图（绝不阻断出海报）。 */
export async function keyOutLogoBlackBackground(blob: Blob): Promise<Blob | null> {
  const src = URL.createObjectURL(blob);
  try {
    const img = await loadHtmlImage(src);
    const w = img.naturalWidth, h = img.naturalHeight;
    if (!w || !h) return null;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const g = c.getContext('2d');
    if (!g) return null;
    g.drawImage(img, 0, 0);
    const id = g.getImageData(0, 0, w, h);
    const cleared = keyOutDarkBackground(id.data, w, h); // 抠掉四周相连的近黑实底（自检四角·白底/彩底/已透明→原样不动·返回 0）
    if (cleared <= 0) return null; // 本就没黑底 → 用原图（诚实不误伤）
    g.putImageData(id, 0, 0);
    return await new Promise<Blob | null>((resolve) => c.toBlob((b) => resolve(b), 'image/png'));
  } catch {
    return null; // 读不到/跨域污染/任何异常 → 用原图，绝不阻断
  } finally {
    URL.revokeObjectURL(src);
  }
}

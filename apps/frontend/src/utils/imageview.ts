import { ui as uiText } from '../i18n/ui.js';
// 图片查看/取回（2026-08-23 从 ChatHome.vue 拆出·方案 7.8 状态下沉第五片）。
// 灯箱（←→翻看·显示真实分辨率）、缩略图墙（全选/反选/Shift 连选/懒加载·批量下载：选文件夹直存→zip 兜底）、
// 单张下载（中文友好命名）、坏图重试兜底。选择数学与命名/导航原语为纯函数——可独立单测。
import { reactive, ref, type ComputedRef } from 'vue';
import { zipStoreBytes, type ZipEntry } from './zipstore';
import { saveBlob } from './textfile';

/** 图片扩展名：从 data:URI 的 mime 或 URL 后缀猜，默认 png。 */
export function imgExt(src: string): string {
  if (src.startsWith('data:')) {
    const m = /^data:image\/([a-z0-9.+-]+)/i.exec(src);
    const e = m ? m[1].toLowerCase() : 'png';
    return e === 'jpeg' ? 'jpg' : e;
  }
  const m = /\.(png|jpe?g|webp|gif|bmp|svg)(?:[?#]|$)/i.exec(src);
  return m ? (m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase()) : 'png';
}
/** 文件名安全的北京时间戳：20260610-143005。 */
export function fileStamp(): string {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}
/** 批量下载的有序文件名：OwlAgent-图片-<时间戳>-01.png（连续编号·中文名·扩展名按图源猜）。 */
export function imageSeqName(stamp: string, seq: number, src: string): string {
  return `OwlAgent-图片-${stamp}-${String(seq).padStart(2, '0')}.${imgExt(src)}`;
}
/** 灯箱翻页数学：在图列表里从当前图走 dir 步（-1/+1），走到头/找不到返回 null（原地不动）。 */
export function nextImageUrl(list: readonly string[], current: string | null, dir: number): string | null {
  if (!current) return null;
  const i = list.indexOf(current);
  if (i < 0) return null;
  const ni = i + dir;
  return ni >= 0 && ni < list.length ? list[ni] : null;
}
/** 勾选切换：重建 Set 保证模板 .has()/.size 稳定响应。 */
export function toggleIndex(sel: ReadonlySet<number>, i: number): Set<number> {
  const s = new Set(sel);
  if (s.has(i)) s.delete(i);
  else s.add(i);
  return s;
}
/** Shift 连选数学：把 [anchor..target] 整段套用「锚点那张点完后的状态」——一个手势既能连选一整段、也能连消一整段。 */
export function shiftRangeSelect(sel: ReadonlySet<number>, anchor: number, target: number, anchorSelected: boolean): Set<number> {
  const s = new Set(sel);
  const lo = Math.min(anchor, target);
  const hi = Math.max(anchor, target);
  for (let j = lo; j <= hi; j++) {
    if (anchorSelected) s.add(j);
    else s.delete(j);
  }
  return s;
}
/** 全选（0..n-1 全进）。 */
export function selectAllIdx(n: number): Set<number> {
  return new Set(Array.from({ length: Math.max(0, n) }, (_, i) => i));
}
/** 反选（没选的进、选了的出）。 */
export function invertIdx(n: number, sel: ReadonlySet<number>): Set<number> {
  const s = new Set<number>();
  for (let i = 0; i < n; i++) {
    if (!sel.has(i)) s.add(i);
  }
  return s;
}

// File System Access API 的最小类型（不依赖具体 TS 版本 lib 是否内置该声明；本机 Chromium 系浏览器才有）。
interface OwlFsWritable {
  write(d: BufferSource): Promise<void>;
  close(): Promise<void>;
}
interface OwlFsFileHandle {
  createWritable(): Promise<OwlFsWritable>;
}
interface OwlFsDirHandle {
  readonly name: string; // 选中文件夹的名字（如「营销海报」），用于保存成功后如实告知存到了哪个夹子
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<OwlFsFileHandle>;
}

/**
 * 图片查看器组合式：接收当前对话的图列表与 toast 回调，返回灯箱/缩略图墙/下载/坏图重试的全部状态与操作。
 * 批量下载三档：只勾 1 张直接下 → 支持选文件夹的浏览器直接落盘（各自成文件·命名有序·中文名不乱码）→
 * 不支持则打成一个 zip 一次下到默认下载位置（免散图 +「允许下载多个文件」弹窗）。取图失败逐张跳过并如实计数。
 */
export function useImageViewer(convImages: ComputedRef<string[]>, showToast: (msg: string) => void) {
  const lightbox = ref<string | null>(null);
  /** 放大查看时显示图片真实分辨率（让"高清不降质"一眼可见）。带 src 校验，切换图片时不闪旧值。 */
  const lightboxDim = ref<{ w: number; h: number; src: string } | null>(null);
  function onLightboxLoad(e: Event) {
    const img = e.target as HTMLImageElement;
    if (img.naturalWidth) lightboxDim.value = { w: img.naturalWidth, h: img.naturalHeight, src: lightbox.value || '' };
  }
  function lightboxNav(dir: number) {
    const nx = nextImageUrl(convImages.value, lightbox.value, dir);
    if (nx !== null) lightbox.value = nx;
  }

  // 「查看所有图片」：把本次对话的全部图铺成缩略图墙，可全选/反选/逐张勾选后一次性批量下载，免得一张张点。
  const gallery = ref(false);
  const galleryList = ref<string[]>([]); // 打开时对当前对话图片做快照，边看边生成新图也不会打乱下标/选中。
  const gallerySel = ref<Set<number>>(new Set()); // 选中的图片下标（对应 galleryList）
  const galleryBusy = ref(false); // 正在取图保存/打包时置真：按钮显示"下载中…"并禁用，防重复点。
  const galleryDone = ref(0); // 批量下载进度：已处理的张数（含失败跳过的），配合 galleryTotal 在按钮上显示"下载中 3/11…"。
  const galleryTotal = ref(0); // 本次批量要处理的总张数；0 表示没有进度可显示（退回纯"下载中…"）。
  const galleryAnchor = ref(-1); // 连选锚点：上一次「普通点击」的那张下标；-1 表示还没有锚点。
  const galleryAnchorSelected = ref(false); // 锚点那张点完后的状态（勾/取消）；Shift 连选时整段都套用这个状态。
  const galleryLoaded = reactive(new Set<number>()); // 已加载出来的缩略图下标；没加载出来的先占一个竖版占位框，撑开版面让「懒加载」真正生效——图一多（如 188 张）时只先取眼前十几张、其余滚到才取，不再一次性全下、版面也不塌成一团。
  function openGallery() {
    galleryList.value = convImages.value.slice();
    gallerySel.value = new Set(galleryList.value.map((_, i) => i)); // 默认全选：多数时候就是想一次性拿走，可再取消个别。
    galleryAnchor.value = -1; // 每次打开重置锚点，免得沿用上一回的
    galleryLoaded.clear(); // 新快照重新记加载状态
    gallery.value = true;
  }
  function toggleGallerySel(i: number) {
    gallerySel.value = toggleIndex(gallerySel.value, i);
  }
  // 图片墙点击缩略图：普通点击＝切换这一张并记为锚点；按住 Shift 点＝把锚点到这张之间整段都套用锚点状态
  // （所以图一多时「点第一张、Shift 点最后一张」就能一次连选/连消一整段，不必一张张点）。
  function onGalleryCellClick(i: number, ev: MouseEvent) {
    const n = galleryList.value.length;
    if (ev.shiftKey && galleryAnchor.value >= 0 && galleryAnchor.value < n) {
      gallerySel.value = shiftRangeSelect(gallerySel.value, galleryAnchor.value, i, galleryAnchorSelected.value);
      return;
    }
    toggleGallerySel(i);
    galleryAnchor.value = i;
    galleryAnchorSelected.value = gallerySel.value.has(i); // 记下切换后的状态，供后续 Shift 连选套用
  }
  function gallerySelectAll() {
    gallerySel.value = selectAllIdx(galleryList.value.length);
  }
  function galleryInvert() {
    gallerySel.value = invertIdx(galleryList.value.length, gallerySel.value);
  }

  /**
   * 支持「选文件夹直存」的浏览器：弹出文件夹选择框，选定后把勾选的图**直接写进这个文件夹**，
   * 各自成文件、命名有序、中文名不乱码，一步到位（这正是「批量下载到哪个文件夹」）。
   * 返回 true = 已由本函数处理（含用户主动取消，取消就什么都不做、绝不偷偷塞进默认下载夹）；
   * 返回 false = 本浏览器不支持（或非安全上下文），交回上层走 zip 兜底。取图失败逐张跳过并如实计数。
   */
  async function saveImagesToChosenDir(list: string[], idxs: number[], stamp: string): Promise<boolean> {
    const picker = (window as unknown as { showDirectoryPicker?: (o?: { mode?: string; id?: string }) => Promise<OwlFsDirHandle> })
      .showDirectoryPicker;
    if (typeof picker !== 'function') return false;
    let dir: OwlFsDirHandle;
    try {
      dir = await picker({ mode: 'readwrite', id: 'owlagent-images' });
    } catch (e: unknown) {
      if (e && (e as { name?: string }).name === 'AbortError') return true; // 用户取消：什么都不做
      return false; // 其它异常（如非安全上下文）→ 交回上层走 zip 兜底
    }
    galleryBusy.value = true;
    galleryTotal.value = idxs.length; // 有总数即可在按钮上显示"下载中 3/11…"
    galleryDone.value = 0;
    try {
      let saved = 0; // 已成功保存的张数：用作连续编号（失败的不占号、文件名不跳号），也用于结尾提示
      let fail = 0;
      for (let k = 0; k < idxs.length; k++) {
        const i = idxs[k];
        try {
          const resp = await fetch(list[i]); // /api/media 同源、data: 皆可
          if (!resp.ok) throw new Error('fetch ' + resp.status);
          const buf = new Uint8Array(await resp.arrayBuffer());
          const name = imageSeqName(stamp, saved + 1, list[i]);
          const fh = await dir.getFileHandle(name, { create: true });
          const w = await fh.createWritable();
          await w.write(buf);
          await w.close();
          saved++;
        } catch {
          fail++;
        }
        galleryDone.value = k + 1; // 每处理完一张就推进进度（含失败跳过的）
      }
      // 存好后如实说清存到了哪个文件夹（选文件夹直存不像普通下载有系统提示，点名文件夹让人放心找得到）。
      const where = dir.name ? `「${dir.name}」文件夹` : '所选文件夹';
      if (!saved) showToast(uiText('这些图片都没能保存，请稍后重试或在图片上右键「图片另存为」。'));
      else showToast(fail ? uiText('已保存 {0} 张到{1}（{2} 张没能取回）', [saved, where, fail]) : uiText('已保存 {0} 张图片到{1}', [saved, where]));
    } catch {
      showToast(uiText('保存到文件夹失败，请稍后重试。'));
    } finally {
      galleryBusy.value = false;
      galleryTotal.value = 0;
    }
    return true;
  }

  /** 底层：把一张图取回为 blob 触发下载，用调用方给定的文件名。成功返回 true。批量下载复用同一处（同一逻辑只留一处）。 */
  async function downloadOneImage(src: string, filename: string): Promise<boolean> {
    try {
      const resp = await fetch(src); // /api/media 同源、data: 皆可
      if (!resp.ok) throw new Error('fetch ' + resp.status);
      const blob = await resp.blob();
      saveBlob(blob, filename);
      return true;
    } catch {
      return false;
    }
  }
  /** 下载/保存一张图片：文件名中文友好、可双击打开（铁律5c：产出要能拿来用）。 */
  async function downloadImage(src: string | null) {
    if (!src) return;
    const ok = await downloadOneImage(src, `OwlAgent-图片-${fileStamp()}.${imgExt(src)}`);
    if (!ok) showToast(uiText('图片下载失败——可在图片上右键选择"图片另存为"。'));
  }

  /**
   * 批量下载勾选的图片：
   *  · 支持「选文件夹直存」的浏览器（本机 Chromium 系）→ 弹文件夹选择框，图片直接落进你选的夹子。
   *  · 不支持的浏览器（或远程 http 部署非安全上下文）→ 退回「多张打成一个 zip 一次下到默认下载位置」，
   *    仍免去一堆散图 +「允许下载多个文件」弹窗（见 utils/zipstore）。
   * 只勾 1 张时直接下这张、不必选夹也不必打包。
   */
  async function downloadSelectedImages() {
    if (galleryBusy.value) return;
    const list = galleryList.value;
    const idxs = [...gallerySel.value].filter((i) => i >= 0 && i < list.length).sort((a, b) => a - b);
    if (!idxs.length) {
      showToast(uiText('请先勾选要下载的图片'));
      return;
    }
    const stamp = fileStamp();
    // 只选 1 张：直接下这张图，不必选夹也不必打包。
    if (idxs.length === 1) {
      await downloadImage(list[idxs[0]]);
      return;
    }
    // 多张·优先让你挑一个文件夹，图片直接落进去（本机浏览器支持时）。
    if (await saveImagesToChosenDir(list, idxs, stamp)) return;
    // 兜底：浏览器不支持选文件夹 —— 打成一个 zip 一次下到默认下载位置。
    galleryBusy.value = true;
    galleryTotal.value = idxs.length;
    galleryDone.value = 0;
    try {
      // 逐张取回字节（失败的跳过并计数），打成一个 zip 一次性下载。
      const entries: ZipEntry[] = [];
      let n = 0;
      let fail = 0;
      for (let k = 0; k < idxs.length; k++) {
        const i = idxs[k];
        try {
          const resp = await fetch(list[i]); // /api/media 同源、data: 皆可
          if (!resp.ok) throw new Error('fetch ' + resp.status);
          const buf = new Uint8Array(await resp.arrayBuffer());
          n += 1;
          entries.push({ name: imageSeqName(stamp, n, list[i]), data: buf });
        } catch {
          fail++;
        }
        galleryDone.value = k + 1; // 取图进度（打包这步是瞬时的，不再单独计数）
      }
      if (!entries.length) {
        showToast(uiText('这些图片都没能取回，请稍后重试或在图片上右键「图片另存为」。'));
        return;
      }
      const zip = zipStoreBytes(entries);
      const blob = new Blob([zip], { type: 'application/zip' });
      saveBlob(blob, `OwlAgent-图片-${stamp}.zip`);
      showToast(fail ? uiText('已打包下载 {0} 张（{1} 张没能取回）', [entries.length, fail]) : uiText('已打包下载 {0} 张图片', [entries.length]));
    } catch {
      showToast(uiText('打包下载失败，请稍后重试。'));
    } finally {
      galleryBusy.value = false;
      galleryTotal.value = 0;
    }
  }

  /**
   * ★服务端打包成 zip（2026-08-30 真机痛点：100+ 张海报的批量任务交付只能一张张下载）。
   * 与「批量下载」（浏览器侧直落/前端 zip）分工：这里把勾选图在**服务端**打成一个有序命名的压缩包、
   * 收进媒体库成为正式交付物（随时可再下、可转发），并可选**直接打包发微信**（>25MB 如实告知、网页照下）。
   */
  const zipBusy = ref(false); // 正在服务端打包：按钮显示"打包中…"并禁用，防重复点
  async function zipSelectedImages(sendWechat: boolean) {
    if (zipBusy.value || galleryBusy.value) return;
    const list = galleryList.value;
    const idxs = [...gallerySel.value].filter((i) => i >= 0 && i < list.length).sort((a, b) => a - b);
    if (!idxs.length) {
      showToast(uiText('请先勾选要打包的图片'));
      return;
    }
    const urls = idxs.map((i) => list[i]).filter((u) => !u.startsWith('data:')); // data: 内嵌图服务端没有落盘
    if (!urls.length) {
      showToast(uiText('这些是内嵌图片，请用「批量下载」直接保存'));
      return;
    }
    zipBusy.value = true;
    try {
      const { apiFetch } = await import('../api/client');
      const r = await apiFetch<{
        ok?: boolean; url?: string; name?: string; count?: number; missing?: number; bytes?: number;
        wechat?: { ok: boolean; message: string }; error?: string;
      }>('/api/chat/images-zip', { method: 'POST', body: JSON.stringify({ urls, sendWechat }) });
      if (!r || !r.ok || !r.url) throw new Error(r?.error || uiText('打包失败'));
      // 同源 URL 直接触发下载（真实文件名·服务端已收进媒体库，之后还能再下）
      const a = document.createElement('a');
      a.href = r.url;
      a.download = r.name || '图片打包.zip';
      document.body.appendChild(a);
      a.click();
      a.remove();
      const sizeMb = ((r.bytes || 0) / 1024 / 1024).toFixed(1);
      const miss = r.missing ? `（${r.missing} 张已过期跳过）` : '';
      showToast(sendWechat
        ? (r.wechat?.ok ? uiText('{0}{1}，网页也开始下载', [r.wechat.message, miss]) : uiText('{0}{1}，网页已开始下载', [r.wechat?.message || '', miss]))
        : uiText('已打包 {0} 张（{1} MB）{2}，开始下载', [r.count, sizeMb, miss]));
    } catch (e) {
      showToast(uiText('打包没成功：') + ((e as Error).message || uiText('请稍后重试')));
    } finally {
      zipBusy.value = false;
    }
  }

  // —— 图片加载失败的优雅兜底：坏掉的图不显示丑陋的"裂图"图标，而是给"无法加载·点此重试"占位 ——
  // 2026-10-21（真机：40 张主图一次铺开时大批显示「图片暂时无法加载」）：一次失败就判死太急——
  //   先自动重试两把（600ms / 1500ms，带缓存破坏参数），两把都没成才落到占位按钮上。
  const imgFailed = reactive<Record<string, boolean>>({}); // URL → 是否加载失败
  const imgNonce = reactive<Record<string, number>>({}); // URL → 重试用缓存破坏序号
  const imgRetries = reactive<Record<string, number>>({}); // URL → 已经自动重试过几次
  // 2026-10-21：两把都失败后**探一次状态码**，把「404 已被清理」和「网络/服务端没答复」分开——
  //   否则用户只看到「无法加载」，我们也没法判断是图没了还是抖了一下（真机已出现大批这种占位）。
  const imgFailReason = reactive<Record<string, string>>({});
  function imgDisplaySrc(src: string): string {
    return imgNonce[src] ? `${src}${src.includes('?') ? '&' : '?'}r=${imgNonce[src]}` : src;
  }
  function onImgError(src: string): void {
    const n = imgRetries[src] || 0;
    const delay = nextImageRetryDelay(n);
    if (delay === null) {
      imgFailed[src] = true;
      void probeImageFailure(src, (reason) => { imgFailReason[src] = reason; });
      return;
    }
    imgRetries[src] = n + 1;
    window.setTimeout(() => { imgNonce[src] = Date.now(); }, delay); // 换 URL 重拉（绕缓存）
  }
  function onImgLoad(src: string): void {
    if (imgFailed[src]) delete imgFailed[src]; // 重试后加载成功 → 清掉失败态
    if (imgRetries[src]) delete imgRetries[src]; // 成功即清零：下次再坏还能自动重试
  }
  function retryImg(src: string): void {
    imgNonce[src] = Date.now(); // 换个 URL 查询参数，绕过缓存重新拉取
    delete imgFailed[src];
    imgRetries[src] = 0; // 用户手动点重试＝重新给两把自动重试的机会
    delete imgFailReason[src];
  }

  return {
    lightbox, lightboxDim, onLightboxLoad, lightboxNav,
    gallery, galleryList, gallerySel, galleryBusy, galleryDone, galleryTotal, galleryAnchor, galleryAnchorSelected, galleryLoaded,
    openGallery, toggleGallerySel, onGalleryCellClick, gallerySelectAll, galleryInvert,
    saveImagesToChosenDir, downloadOneImage, downloadImage, downloadSelectedImages, zipSelectedImages, zipBusy,
    imgFailed, imgDisplaySrc, onImgError, onImgLoad, retryImg, imgFailReason,
  };
}

/** 图片自动重试的节奏（导出供测试）：第 1 次失败等 600ms、第 2 次等 1500ms，第 3 次起放弃（落到占位按钮）。 */
export function nextImageRetryDelay(attempts: number): number | null {
  if (attempts <= 0) return 600;
  if (attempts === 1) return 1500;
  return null;
}

/**
 * 图片两把自动重试都失败后，探一次真实状态码，给人一句能分辨原因的话（并只在控制台留一条）。
 *   404/410 → 文件已不在（多半被清理或过期）；其它 → 网络/服务端问题（可再点重试）。
 *   失败静默：诊断只是锦上添花，绝不影响界面。
 */
export async function probeImageFailure(src: string, report: (reason: string) => void): Promise<void> {
  try {
    const r = await fetch(src, { method: 'HEAD' });
    const reason = r.status === 404 || r.status === 410 ? uiText('文件已不在（{0}）', [r.status]) : uiText('暂时取不到（{0}）', [r.status]);
    report(reason);
    try { console.warn(`[OwlAgent] 图片加载失败：${src} → ${r.status}`); } catch { /* 控制台不可用 */ }
  } catch {
    report(uiText('网络未答复'));
    try { console.warn(`[OwlAgent] 图片加载失败（网络未答复）：${src}`); } catch { /* 同上 */ }
  }
}
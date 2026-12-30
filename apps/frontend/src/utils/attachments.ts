import { ui as uiText } from '../i18n/ui.js';
// 附件管线组合式（2026-08-23 从 ChatHome.vue 拆出·方案 7.8 状态下沉第三片）。
// 「各类文件都能带走」的完整分类管线：图片→压缩成 dataUrl；文本/Word/Excel→前端抽文字；
// PDF 等→原始字节卡体积直发；素材→上传到服务端、发送时按需求处理。拖拽/粘贴入口事件也在本文件——可独立单测。
import { reactive, ref, shallowReactive, type Ref } from 'vue';
import { isEmptyDraft, MAX_DRAFTS, sameDraftPayload, type DraftPayload } from './drafts';
import { getMediaCapabilities, uploadMediaStream, UploadRejected, type MediaCapabilities } from '../api/media';
import { readTextSmart } from './textfile';
import { extractFileText } from './docextract';
import { friendlyError } from './friendlyError';

/** 待发送的附件：image=图片(看图)；text=已提取的文字(Word/Excel/txt 等)；file=原始文件(PDF 等)；
 *  media=上传后使用同源地址传递的音视频或 GLB。 */
export interface Attachment {
  name: string;
  mime: string;
  kind: 'image' | 'text' | 'file' | 'media';
  dataUrl?: string; // image / file
  text?: string; // text
  status?: string; // media 处理中的状态文案（正在转写… 等）
  error?: string; // media 处理失败的人话原因
  retryable?: boolean; // 失败时原文件仍在当前页面，可以原位重试
  phase?: 'uploading' | 'processing'; // media 阶段：上传中 / 转写·分析中（用来分清两步、各给各的反馈）
  pct?: number; // 上传百分比（uploading 阶段，画进度条）
  startedAt?: number; // 进入"转写·分析"的时刻（用来显示"已用时"，让用户知道它在干活、等了多久）
  durationSec?: number; // 客户端读到的音视频时长（开传前就告诉用户"这段多长"，设好心理预期）
  mediaUrl?: string; // 流式上传素材的同源 URL。
}

/** 按扩展名认"文本类"文件（mime 不带 text/ 也能按内容喂模型）。 */
export const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'xml', 'yaml', 'yml', 'log', 'ini', 'conf',
  'toml', 'html', 'htm', 'js', 'ts', 'jsx', 'tsx', 'vue', 'py', 'java', 'c', 'h', 'cpp', 'cs',
  'go', 'rs', 'rb', 'php', 'sh', 'sql', 'css',
]);
// 附件提取文字上限：对话里把上传文档喂进当轮对话用。与「知识库单条上限」对齐到 200 万字（用户 2026-06-20：想一次喂更长的文档）——
// 前端只负责"别提前砍掉文档"：截断＝丢内容、等于阉割"据文档做PPT/逐字/完整"。真正的上下文防溢出在引擎 digest.condense_media（进主循环前先跑）：
// 忠实意图(做PPT/整理成/逐字)下文档超 ~15 万字才自动分段归纳成纪要、否则全量过，绝不丢内容只压缩。后端请求体上限 100mb，200 万字(~6MB)绰绰有余。
export const MAX_TEXT = 2000000;
// 原始文件（PDF/PPT/音视频/压缩包…）整文件 base64 直发——必须卡体积：base64 比原文件大约多 1/3。
// 后端请求体上限默认 100MB（可配），这里留足正文/历史余量，单个原始文件上限取 60MB（≈82MB base64）。图片有压缩、文本有截断，故只卡这一类。
const MAX_GLB_BYTES = 64 * 1024 * 1024;
export const MAX_FILE_MB = 60;
export const MAX_FILE_BYTES = MAX_FILE_MB * 1024 * 1024;

/** 仅本次页面。对话切换时保留 PDF、图片等大字段及暂停的上传，不写入持久化草稿。 */
export function useSessionAttachments(getUser: () => string, notice: (message: string) => void) {
  const owner = getUser();
  const entries = shallowReactive(new Map<string, { files: Attachment[]; size: number; snapshot: DraftPayload }>());
  function keep(key: string, draft: DraftPayload, files: Attachment[]) {
    if (owner !== getUser()) return entries.clear();
    if (!files.some(a => a.dataUrl || a.error)) return;
    const size = files.reduce((sum, a) => sum + (a.dataUrl?.length || 0) + (a.text?.length || 0), 0);
    entries.delete(key);
    // 只留持久化字段的独立快照。空格或换行加图片的草稿不会落库，恢复时也按空草稿比对。
    const snapshot = isEmptyDraft(draft) ? {} : { input: draft.input, atts: draft.atts?.map(a => ({ ...a })) };
    entries.set(key, { files, size, snapshot });
    let total = 0;
    for (const item of entries.values()) total += item.size;
    // 允许一份 60 MB 原件转成 Base64 后仍可在会话间切换。先释放最久未看的对话。
    let evicted = false;
    for (const [id, item] of entries) {
      if (total <= Math.ceil(MAX_FILE_BYTES * 4 / 3) + 1024 && entries.size <= MAX_DRAFTS) break;
      total -= item.size;
      entries.delete(id);
      evicted = true;
    }
    if (evicted) notice(uiText('临时附件太多，部分文件已释放。发送前请核对并重新添加。'));
  }
  function take(key: string, draft: DraftPayload) {
    if (owner !== getUser()) { entries.clear(); return; }
    const saved = entries.get(key);
    entries.delete(key);
    if (!saved) return;
    if (sameDraftPayload(saved.snapshot, isEmptyDraft(draft) ? {} : draft)) return saved.files;
    notice(uiText('草稿已更改，未恢复本页的临时附件。请核对后重新添加。'));
  }
  return { entries, keep, take };
}

/** 原始文件超过单次上传上限时抛出——由 addFiles 捕获，转成友好提示、绝不静默撑爆请求体被 413。 */
export class FileTooLargeError extends Error {
  constructor(
    public readonly fileName: string,
    public readonly bytes: number,
  ) {
    super(uiText('文件过大'));
    this.name = 'FileTooLargeError';
  }
}
export function fmtMB(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1) + 'MB';
}

export function capText(s: string): string {
  s = s || '';
  return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + ('\n' + uiText('…（内容过长已截断）')) : s;
}
export function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => typeof r.result === 'string' && r.result ? resolve(r.result) : reject(new Error(uiText('文件读取失败')));
    r.onerror = () => reject(r.error ?? new Error(uiText('文件读取失败')));
    r.onabort = () => reject(new Error(uiText('已取消读取')));
    r.readAsDataURL(file);
  });
}
// office 文档(docx/pptx/xlsx)本质是 zip、内嵌位图引擎能拆出来——这类即便已抽出文字，也要把原始字节一并发给引擎，
// 让它把文档里的「图片」也读到（用户 2026-06-20：各类文件的文字/图片/排版都要识别）。老二进制 doc/ppt/xls 拆不出、不在内。
const OFFICE_IMG_EXT = new Set(['docx', 'pptx', 'xlsx']);
export function isOfficeImgDoc(name?: string): boolean {
  const ext = (name?.split('.').pop() || '').toLowerCase();
  return OFFICE_IMG_EXT.has(ext);
}
/** 音频/视频文件（要走"上传→转写"流水线，而不是当原始文件 base64）。 */
export function isAudioVideo(mime: string, name: string): boolean {
  if (mime?.startsWith('audio/') || mime?.startsWith('video/')) return true;
  const ext = (name.split('.').pop() || '').toLowerCase();
  return ['mp4', 'mov', 'mkv', 'avi', 'webm', 'flv', 'wmv', 'm4v', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'oga', 'opus', 'wma', 'mpg', 'mpeg'].includes(ext);
}
/** 把秒数格式化成 m:ss（音视频时长展示用）。 */
export function fmtClock(sec?: number): string {
  const s = Math.max(0, Math.round(sec || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** 客户端压图：超过 1568px 的等比缩小、照片转 JPEG——又快又稳，避免超大请求体被拒。 */
export function resizeImage(file: File, max = 1568): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const raw = reader.result as string;
      const img = new Image();
      img.onerror = () => resolve(raw);
      img.onload = () => {
        let { width, height } = img;
        if (width > max || height > max) {
          const scale = max / Math.max(width, height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return resolve(raw);
        ctx.drawImage(img, 0, 0, width, height);
        const mime = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
        try {
          resolve(canvas.toDataURL(mime, 0.85));
        } catch {
          resolve(raw);
        }
      };
      img.src = raw;
    };
    reader.readAsDataURL(file);
  });
}

/**
 * 附件管线：接收组件的 attachments/mediaCaps refs 与 toast 回调，返回分类/添加/移除/中止操作。
 * 音视频和 GLB 先上传，发送时按指令处理。超大原始文件明确拒绝并提示出路、绝不静默丢。
 */
export function useAttachmentPipeline(
  attachments: Ref<Attachment[]>,
  mediaCaps: Ref<MediaCapabilities>,
  showToast: (msg: string, ms?: number) => void,
  target: 'chat' | 'channel' = 'chat',
) {
  // 音视频附件处理中的中断器：点附件✕即中止它的上传（篇20 可停止），不浪费。
  // （转写本身已挪到服务端作业内做，前端只管"上传"这步的中止。）
  let uploadEpoch = 0;
  const mediaAborters = new Map<Attachment, AbortController>();
  // 在途和可重试的原文件仅留在本页。草稿、队列和操作日志都不存文件句柄。
  let retryFiles = new WeakMap<Attachment, File>();

  async function classify(f: File): Promise<Attachment> {
    const ext = (f.name.split('.').pop() || '').toLowerCase();
    if (f.type.startsWith('image/')) {
      return { name: f.name, mime: f.type, kind: 'image', dataUrl: await resizeImage(f) };
    }
    if (f.type.startsWith('text/') || TEXT_EXT.has(ext)) {
      const text = capText(await readTextSmart(f));
      if (!text.trim()) throw new Error(uiText('文件为空或读取失败'));
      return { name: f.name, mime: f.type || 'text/plain', kind: 'text', text };
    }
    if (ext === 'docx' || ext === 'xlsx' || ext === 'xls') {
      const text = capText((await extractFileText(f).catch(() => null)) ?? '');
      // 可拆内嵌图片的文档仍保留原始字节。读取失败时有文字就继续使用文字。
      let raw: string | undefined;
      if (ext !== 'xls' && f.size <= MAX_FILE_BYTES) raw = await readDataUrl(f).catch(() => undefined);
      if (text.trim() || raw) {
        const mime = ext === 'docx' ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          : ext === 'xls' ? 'application/vnd.ms-excel' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        return { name: f.name, mime: f.type || mime, kind: 'text', text, dataUrl: raw };
      }
    }
    // 其余（PDF / PPT / 音视频 / 压缩包…）：作为原始文件附上（能否直读视模型能力）
    // ⚠️ 整文件 base64 直发 → 先卡体积，超限就明确拒绝，绝不让它撑爆请求体被 413（图片/文本走上面分支不到这里）。
    if (f.size > MAX_FILE_BYTES) throw new FileTooLargeError(f.name, f.size);
    return { name: f.name, mime: f.type || 'application/octet-stream', kind: 'file', dataUrl: await readDataUrl(f) };
  }

  /** 开传前在浏览器本地读音视频时长（设预期"这段 12:34"）；读不到/超时就算了，不影响流程。 */
  function readMediaDuration(file: File): Promise<number | undefined> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (v?: number): void => {
        if (settled) return;
        settled = true;
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* 已释放，忽略 */
        }
        resolve(v && isFinite(v) && v > 0 ? v : undefined);
      };
      let url = '';
      try {
        const isVideo =
          (file.type || '').startsWith('video/') || /\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(file.name);
        const el = document.createElement(isVideo ? 'video' : 'audio');
        el.preload = 'metadata';
        el.onloadedmetadata = () => finish(el.duration);
        el.onerror = () => finish(undefined);
        url = URL.createObjectURL(file);
        el.src = url;
        setTimeout(() => finish(undefined), 4000); // 兜底：4 秒读不到就放弃
      } catch {
        finish(undefined);
      }
    });
  }

  /**
   * 加附件时：只把音视频和 GLB「上传」到服务端（绕开聊天体积上限），**不转写**。
   * 篇20：转写是"AI 回合里的一步"，应等用户连同文字要求一起发送后再做——上传时不抢跑，
   * 发送后按要求剪辑、装配或转写，上传阶段不决定用户的用途。
   */
  async function uploadMediaAttachment(att: Attachment, file: File) {
    if (target === 'chat') retryFiles.set(att, file);
    att.error = undefined;
    att.retryable = false;
    const ac = new AbortController();
    mediaAborters.set(att, ac);
    // 开传前先在本地读时长（不阻塞上传）：让用户立刻看到"这段多长"，对要等多久心里有数。
    if (!att.durationSec && isAudioVideo(file.type, file.name)) void readMediaDuration(file).then((d) => {
      if (d) att.durationSec = d;
    });
    try {
      att.phase = 'uploading';
      att.pct = 0;
      const up = await uploadMediaStream(file, (pct) => (att.pct = pct), ac.signal);
      if (ac.signal.aborted) return;
      retryFiles.delete(att);
      att.mediaUrl = up.url; // 发送时由服务端核对属主并读取原件
      att.phase = undefined; // 上传完成 → "已就绪"，静待发送
    } catch (e) {
      if (ac.signal.aborted) return; // 用户主动取消（附件已被移除）→ 不标错、不打扰
      att.phase = undefined;
      att.error = friendlyError((e as Error).message).msg;
      if (target === 'chat' && !(e instanceof UploadRejected)) {
        att.retryable = true;
      } else retryFiles.delete(att);
    } finally {
      if (mediaAborters.get(att) === ac) mediaAborters.delete(att);
    }
  }

  function retryAttachment(att: Attachment) {
    const file = retryFiles.get(att);
    if (!file || !attachments.value.includes(att) || att.phase || att.mediaUrl || mediaAborters.has(att)) return;
    att.phase = 'processing';
    att.retryable = false;
    att.error = undefined;
    void prepare([{ att, file }]);
  }

  /** 切走即停止网络请求。用户回到原草稿后可以手动重新准备这些文件。 */
  function pauseAttachments() {
    uploadEpoch++;
    for (const att of attachments.value) {
      if (!att.phase || !retryFiles.has(att)) continue;
      mediaAborters.get(att)?.abort();
      mediaAborters.delete(att);
      att.phase = undefined;
      att.error = uiText('切换对话已暂停，点重试继续。');
      att.retryable = true;
    }
  }

  async function addFiles(files: FileList | File[] | null) {
    if (!files) return;
    // 选择器及拖放事件返回后，浏览器可能马上清空 FileList。先保留文件并在当前草稿按原序占位。
    const batch = Array.from(files, file => {
      const att = reactive<Attachment>({ name: file.name, mime: file.type, kind: 'file', phase: 'processing' });
      if (target === 'chat') retryFiles.set(att, file);
      attachments.value.push(att);
      return { file, att };
    });
    await prepare(batch);
  }

  async function prepare(batch: Array<{ file: File; att: Attachment }>) {
    const list = attachments.value;
    const epoch = uploadEpoch;
    const live = (att: Attachment) => epoch === uploadEpoch && attachments.value === list && list.includes(att);
    const tooBig: string[] = [];
    const unreadable: string[] = [];
    // 首次添加音视频或 GLB 时共用一个能力请求，普通文件可以先读取。
    await Promise.all(batch.map(async ({ file: f, att }) => {
      const glb = target === 'chat' && /\.glb$/i.test(f.name);
      const media = isAudioVideo(f.type, f.name);
      if (target === 'chat' && (media || glb) && !mediaCaps.value.pipeline) {
        mediaCaps.value = await getMediaCapabilities();
      }
      if (!live(att)) return;
      const model = glb && mediaCaps.value.sourceUploads;
      if (glb && !model) {
        att.kind = 'media';
        att.phase = undefined;
        att.error = uiText('无法上传三维原件，请检查连接和服务版本后重试。');
        att.retryable = !mediaCaps.value.pipeline;
        if (!att.retryable) retryFiles.delete(att);
        return;
      }
      if (model || (isAudioVideo(f.type, f.name) && mediaCaps.value.pipeline)) {
        att.kind = 'media';
        if (model) att.mime = 'model/gltf-binary';
        if (model && f.size > MAX_GLB_BYTES) {
          att.phase = undefined;
          retryFiles.delete(att);
          att.error = uiText('装配用 GLB 不能超过 64 MB，请精简模型后重试。');
          return;
        }
        void uploadMediaAttachment(att, f);
        return;
      }
      try {
        const ready = await classify(f);
        if (live(att)) {
          retryFiles.delete(att);
          Object.assign(att, ready, { phase: undefined });
        }
      } catch (e) {
        if (!live(att)) return;
        list.splice(list.indexOf(att), 1);
        if (e instanceof FileTooLargeError) tooBig.push('「' + e.fileName + '」(' + fmtMB(e.bytes) + ')');
        else unreadable.push(f.name);
      }
    }));
    if (epoch !== uploadEpoch || attachments.value !== list) return;
    const notices = [];
    if (tooBig.length) notices.push(uiText('{0} 超过单次上传上限（约 {1}MB），已跳过。请压缩或拆分后再传，也可粘贴文档正文。', [tooBig.join('、'), MAX_FILE_MB]));
    if (unreadable.length) notices.push(unreadable.join('、') + (' ' + uiText('为空或无法读取，已跳过，请检查文件后重试。')));
    if (notices.length) showToast(notices.join(' '));
  }

  /** 移除附件（处理中的音视频一并中止其上传，不再傻等）。 */
  function removeAttachment(i: number) {
    const att = attachments.value[i];
    if (!att) return;
    retryFiles.delete(att);
    const ac = att && mediaAborters.get(att);
    if (ac) {
      ac.abort(); // 处理中的音视频：点✕即中止其上传/分析（篇20 可停止），不再傻等
      mediaAborters.delete(att);
    }
    attachments.value.splice(i, 1);
  }

  /** 组件卸载时中止所有在途媒体上传（用户 2026-08-11：组件级卸载别把在途请求悬着）。 */
  function abortAllMediaUploads(): void {
    uploadEpoch++;
    retryFiles = new WeakMap();
    for (const ab of mediaAborters.values()) { try { ab.abort(); } catch { /* 已结束/已中止 → 忽略 */ } }
    mediaAborters.clear();
  }

  return { mediaAborters, classify, addFiles, removeAttachment, retryAttachment, pauseAttachments, abortAllMediaUploads };
}

/** 拖拽/粘贴入口（拖文件到输入框上方高亮提示、放下即加、粘贴文件拦截为附件——纯文本粘贴不受影响）。 */
export function useComposerFileDrop(addFiles: (files: FileList | File[] | null) => void) {
  // 拖文件到输入框上方时高亮提示"可在此放下"——拖放本就能用，补上视觉反馈，别让人不确定能不能放。
  const dragOver = ref(false);
  function onComposerDragOver(e: DragEvent) {
    // 仅当拖进来的是文件时才高亮（拖动页面里选中的文字不算）
    const types = e.dataTransfer?.types;
    if (types?.includes('Files')) {
      e.preventDefault();
      dragOver.value = true;
    }
  }
  function onComposerDragLeave(e: DragEvent) {
    // 只有真正离开整个 composer（而非在它的子元素间移动）才取消高亮，避免闪烁
    const ct = e.currentTarget as HTMLElement;
    const rt = e.relatedTarget as Node | null;
    if (!rt || !ct.contains(rt)) dragOver.value = false;
  }
  function onDrop(e: DragEvent) {
    dragOver.value = false;
    const data = e.dataTransfer;
    if (!data?.files.length && !data?.types.includes('Files')) return;
    e.preventDefault();
    if (data.files.length) addFiles(data.files);
  }
  function onPaste(e: ClipboardEvent) {
    const data = e.clipboardData;
    if (!data) return;
    // 部分剪贴板只提供 files。两种接口都有时只添加一次，且在同步事件内取出文件。
    const files = Array.from(data.files || []);
    if (!files.length) {
      for (const it of Array.from(data.items || [])) {
        if (it.kind !== 'file') continue;
        const file = it.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length) {
      e.preventDefault(); // 粘贴的是文件 → 拦截、加为附件（纯文本粘贴不受影响）
      addFiles(files);
    }
  }
  return { dragOver, onComposerDragOver, onComposerDragLeave, onDrop, onPaste };
}

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import type { MediaStore } from '../media/store.js';
import { resolveMediaUrl, type MediaAccess } from '../media/access.js';

/**
 * 定时任务 → 外部通道「主动推送 / 补发」时随文本一起带出的产物（图片 + 文件）。
 *
 * 用户 2026-07-04：定时任务在无人值守下产出的海报/文档/音频/视频等各类文件，也要像真人在对话窗口里一样
 *   **真发到外部通道**（个人微信/企业微信/钉钉/飞书），而不是只发一段文字、让文件烂在面板里。
 *
 * 形状与各网关既有的交互式交付方法（deliverProducts / sendProducts / pushProducts）入参**完全同形**——
 *   故定时投递可直接复用那几段已在真机验证过的「上传平台 + 落网页记录」代码，无需另写一套上传逻辑（同一逻辑只留一处）。
 *   视频统一折成 .mp4 文件塞进 files（与 gateway-reply 交互路径同一约定），走文件直发通道。
 */
export interface ChannelProducts {
  /** 图片：{b64,mime}（引擎产图为 base64）；url 图各通道暂不直发（与 deliverProducts 一致）。 */
  images: Array<{ b64?: string; mime?: string; url?: string }>;
  /** 文件（Word/Excel/PPT/PDF/音频/视频…）：b64 为文件字节。 */
  files: Array<{ name?: string; mime?: string; ext?: string; b64?: string }>;
}

/**
 * 补发队列里**持久化**的产物引用：企微/钉钉不支持到点主动推，产出要排队等用户下次说话时补发；
 *   队列会落盘（pending-delivery.json），故绝不把动辄几 MB 的 b64 塞进 JSON（会撑爆、拖慢每次 IO）——
 *   改为入队时把字节先存进媒体库拿到**同源小 URL**，只把 URL（+ 元信息）排进队列；补发时反解回字节再上传。
 */
export interface PendingProductRef {
  kind: 'image' | 'file';
  /** 已落媒体库的同源 URL（/api/media/<user>/<cat>/<file>）。 */
  url: string;
  name?: string;
  mime?: string;
  ext?: string;
  /** 内容哈希（sha256 前 32 位·入队时算一次）：在同一工作区、同一平台内作为 48h 补发去重判据。 */
  hash?: string;
}

/** 内容哈希（与媒体库内容寻址同款：sha256 前 32 位）——补发去重/媒体去重同一口径。 */
export function contentHash(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').slice(0, 32);
}

/** 有无可交付产物（图片或文件任一非空）。 */
export function hasChannelProducts(p?: ChannelProducts | null): boolean {
  return !!p && ((p.images?.length || 0) > 0 || (p.files?.length || 0) > 0);
}

/** 产物项数（图片 + 文件），用于补一句「已为你生成 N 项产出」的说明。 */
export function channelProductCount(p?: ChannelProducts | null): number {
  if (!p) return 0;
  return (p.images?.length || 0) + (p.files?.length || 0);
}

export type ChannelProductRefStatus = 'ok' | 'missing' | 'denied' | 'invalid' | 'error';

export interface ResolvedChannelProductRef {
  ref: PendingProductRef;
  status: ChannelProductRefStatus;
  b64?: string;
  /** 实际用于送达去重的哈希；旧引用没有 hash 时由真实字节补算。 */
  deliveryHash?: string;
  error?: string;
}

/**
 * 逐引用反解，保留 missing / denied / invalid / read-error 的区别。
 * 只有 ok 项带有字节；任何失败都不会读另一个用户的源文件。
 */
export function resolveChannelProductRefs(
  media: MediaStore | undefined,
  refs: PendingProductRef[] | undefined,
  access?: MediaAccess,
): ResolvedChannelProductRef[] {
  if (!refs?.length) return [];
  return refs.map((ref) => {
    if (!ref?.url) return { ref, status: 'invalid' as const, error: '产物引用缺少 URL' };
    if (!media) return { ref, status: 'error' as const, error: '媒体库不可用' };
    try {
      const resolved = resolveMediaUrl(media, ref.url, access);
      if (resolved.kind !== 'ok') return { ref, status: resolved.kind };
      const b64 = fs.readFileSync(resolved.path).toString('base64');
      if (!b64) return { ref, status: 'invalid' as const, error: '媒体文件为空' };
      return {
        ref,
        status: 'ok' as const,
        b64,
        deliveryHash: ref.hash || contentHash(Buffer.from(b64, 'base64')),
      };
    } catch (e) {
      return { ref, status: 'error' as const, error: e instanceof Error ? e.message : String(e) };
    }
  });
}

/** 把已反解的 ok 项拼成网关原有产物形状；失败项绝不混入上传批次。 */
export function resolvedRefsToChannelProducts(refs: ResolvedChannelProductRef[]): ChannelProducts {
  const out: ChannelProducts = { images: [], files: [] };
  for (const item of refs) {
    if (item.status !== 'ok' || !item.b64) continue;
    const { ref, b64 } = item;
    if (ref.kind === 'image') out.images.push({ b64, mime: ref.mime });
    else out.files.push({ name: ref.name, b64, mime: ref.mime, ext: ref.ext });
  }
  return out;
}

/**
 * 把补发队列里的 URL 引用**反解回字节**（读媒体库磁盘文件 → base64），拼成各网关 deliverProducts 能直接吃的 ChannelProducts。
 * 这个兼容入口仍只返回字节形状；需要结算队列的调用方必须使用 resolveChannelProductRefs 保留失败原因。
 */
export function refsToChannelProducts(
  media: MediaStore | undefined,
  refs: PendingProductRef[] | undefined,
  access?: MediaAccess,
): ChannelProducts {
  return resolvedRefsToChannelProducts(resolveChannelProductRefs(media, refs, access));
}

/** ★产物文件名+扩展名（2026-08-28 体检收口：三网关逐字同·零 this 依赖·抽单源）。 */
export function fileNameWithExt(f: { name?: string; ext?: string }): string {
  const base = (f.name || '文件').replace(/[\/:*?"<>|\n\r\t]+/g, ' ').trim() || '文件';
  const ext = (f.ext || '').replace(/[^a-z0-9]/gi, '');
  if (ext && !base.toLowerCase().endsWith('.' + ext.toLowerCase())) return base + '.' + ext;
  return base;
}

/** ★图片魔数嗅探（2026-08-30 收口一处真源）：同一张「PNG/JPEG/GIF/BMP/WEBP 五格式魔数表」此前在
 *   wecom-gateway×4 / wechat-gateway×2 / feishu-gateway×1 / dingtalk-rich×1 各抄一份、口径还各自漂移
 *   （有的认 GIF/BMP、有的只认 3 格式、有的 RIFF 就当 webp）。现在全走这里：
 *   认得出 → 对应 image/* MIME；认不出 / <12 字节 → ''（调用方按需拒绝或兜底）。
 *   用途：来图严格校验（不认的格式不进引擎）、企微 AES 解密成功判据、落媒体库命名、文件形态图片路由。
 *   纯函数·只读字节·绝不抛。 */
export function sniffImageMime(buf: Buffer): string {
  if (buf.length < 12) return '';
  const h4 = buf.subarray(0, 4).toString('hex');
  const a4 = buf.toString('ascii', 0, 4);
  if (h4.startsWith('89504e47')) return 'image/png';
  if (h4.startsWith('ffd8ff')) return 'image/jpeg';
  if (a4.startsWith('GIF8')) return 'image/gif';
  if (h4.startsWith('424d')) return 'image/bmp';
  if (a4.startsWith('RIFF') && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}

/** ★按真实字节嗅探来文件格式（2026-08-29 企微来文件：aibot 协议只有 url+aeskey **没有文件名**，
 *   而引擎按文件名扩展名选解析器——恒「文件/octet-stream」会让引擎认不出 docx/pptx、抽不出文字）。
 *   口径与引擎 attachops 对齐：docx/pptx/xlsx（zip 容器看内部目录名）、老 OLE2、PDF、图片、mp4。
 *   纯函数·只读字节，绝不抛。 */
export function sniffIncomingFile(buf: Buffer): { name: string; ext: string; mime: string } {
  if (buf.length < 8) return { name: '文件.bin', ext: 'bin', mime: 'application/octet-stream' };
  const a4 = buf.toString('ascii', 0, 4);
  const h4 = buf.subarray(0, 4).toString('hex');
  // PDF
  if (a4.startsWith('%PDF')) return { name: '文档.pdf', ext: 'pdf', mime: 'application/pdf' };
  // zip 容器：看内部条目目录名定 docx/pptx/xlsx（local file header 的文件名是明文·前 64KB 必含）
  if (a4.startsWith('PK')) {
    const zh = buf.subarray(0, Math.min(buf.length, 65536)).toString('latin1');
    if (zh.includes('word/')) return { name: '文档.docx', ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
    if (zh.includes('ppt/')) return { name: '演示文稿.pptx', ext: 'pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
    if (zh.includes('xl/')) return { name: '工作簿.xlsx', ext: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
    return { name: '压缩包.zip', ext: 'zip', mime: 'application/zip' };
  }
  // 老 OLE2 二进制 Office：扫类名标记（引擎 doc 有片段表解析·ppt/xls 老格式引擎会如实提示）
  if (h4 === 'd0cf11e0') {
    const oh = buf.subarray(0, Math.min(buf.length, 262144)).toString('latin1');
    if (oh.includes('Word.Document')) return { name: '文档.doc', ext: 'doc', mime: 'application/msword' };
    if (oh.includes('PowerPoint')) return { name: '演示文稿.ppt', ext: 'ppt', mime: 'application/vnd.ms-powerpoint' };
    if (oh.includes('Excel.Sheet')) return { name: '工作簿.xls', ext: 'xls', mime: 'application/vnd.ms-excel' };
    return { name: '文件.doc', ext: 'doc', mime: 'application/msword' };
  }
  // 图片（文件消息形态的图片 → 上层按 ext 路由识图；魔数表与各网关共用 sniffImageMime 一处真源）
  {
    const im = sniffImageMime(buf);
    if (im) {
      const ext = im === 'image/jpeg' ? 'jpg' : (im.split('/')[1] || 'bin');
      return { name: `图片.${ext}`, ext, mime: im };
    }
  }
  // mp4（ftyp 盒）
  if (buf.toString('ascii', 4, 8) === 'ftyp') return { name: '视频.mp4', ext: 'mp4', mime: 'video/mp4' };
  // RTF（{\rtf1 开头·引擎有专门的 rtf_to_text）
  if (buf.subarray(0, 5).toString('ascii') === '{\\rtf') return { name: '文档.rtf', ext: 'rtf', mime: 'text/rtf' };
  // ★纯文本兜底（txt/md/csv/json/xml/log/代码等——用户 2026-08-29：文本没魔数·按内容判）：
  //   前 64KB 无 NUL 字节、控制字符占比≈0 → 是文本（中英文都是高位字节不影响判定），交引擎智能解编码。
  {
    const sample = buf.subarray(0, Math.min(buf.length, 65536));
    let nul = 0, ctrl = 0;
    for (let i = 0; i < sample.length; i++) {
      const b = sample[i];
      if (b === 0) { nul++; if (nul > 2) break; }
      else if (b < 32 && b !== 9 && b !== 10 && b !== 13) ctrl++;
    }
    if (nul === 0 && ctrl <= Math.max(4, Math.floor(sample.length / 1000))) {
      const headStr = sample.toString('utf8', 0, Math.min(sample.length, 2048)).trimStart().toLowerCase();
      if (headStr.startsWith('<!doctype html') || headStr.startsWith('<html')) return { name: '网页.html', ext: 'html', mime: 'text/html' };
      if (headStr.startsWith('<?xml')) return { name: '文档.xml', ext: 'xml', mime: 'text/xml' };
      const c0 = headStr[0] || '';
      if (c0 === '{' || c0 === '[') return { name: '数据.json', ext: 'json', mime: 'application/json' };
      // ★markdown（标题/列表/引用/有序列表/表格语法 ≥2 处或含代码围栏 → md·用户 2026-08-29 点名）
      const textSample = sample.toString('utf8', 0, Math.min(sample.length, 8192));
      if (textSample.includes('```')) return { name: '文档.md', ext: 'md', mime: 'text/markdown' };
      {
        let hits = 0;
        for (const ln of textSample.split('\n').slice(0, 60)) {
          const t = ln.trimStart();
          if (/^#{1,6}\s/.test(t) || /^[-*+]\s/.test(t) || /^>\s?/.test(t) || /^\d+\.\s/.test(t) || /^\|.*\|/.test(t)) hits++;
          if (hits >= 2) break;
        }
        if (hits >= 2) return { name: '文档.md', ext: 'md', mime: 'text/markdown' };
      }
      return { name: '文本.txt', ext: 'txt', mime: 'text/plain' };
    }
  }
  return { name: '文件.bin', ext: 'bin', mime: 'application/octet-stream' };
}

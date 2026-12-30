// 对话里「AI 生成的媒体交付物」怎么在气泡里呈现的两小段纯逻辑——从对话主视图（ChatHome.vue）抽出。
//
// 本仓约定「纯逻辑归 utils、并真跑校验」（同 wechatTargets / toolChips / friendlyError 等）。这两段都关体验、且各有易漏的边角：
//   · isAudioDoc：决定生成的音乐/歌曲/语音要不要在对话窗口里**直接内联播放**（而不是只给个下载）。改坏＝生成的歌摆在
//     那儿点不响、只能下载，体验塌一半。认音频要三管齐下：mime、ext、文件名尾巴（有的交付物 ext 字段缺失、只名字带 .mp3）。
//   · videoFileName：AI 生成的视频只存了一串 URL、没单独存文件名，下载按钮得据此起个像样的中文名，别让浏览器存成无名串。
//     边角＝要去掉查询串、把编码过的中文解回来、认得出带扩展名的末段、认不出兜底「视频.mp4」、遇到坏串也绝不抛异常。
// 此前这两段单独嵌在视图里、没有任何自动体检——谁哪天把某个音频扩展名漏掉、或把「去查询串」那步动坏，这类坑就可能无声复发。
// 归拢到这里后即可真跑钉死（后端回归门禁 tsx 直接 import 它）。纯计算、无副作用、与任何界面/网络/状态无关。

/**
 * 是否音频交付物（生成的音乐/歌曲/语音）：按 mime 或扩展名识别——这类要在对话窗口里**直接内联播放**，不只是下载。
 * 三管齐下：mime 以 audio/ 开头、或 ext 命中常见音频扩展名、或文件名尾巴带音频扩展名（ext 字段缺失时的兜底）。
 */
export function isAudioDoc(doc: { mime?: string; ext?: string; name?: string }): boolean {
  if (doc.mime && doc.mime.toLowerCase().startsWith('audio/')) return true;
  const e = (doc.ext || '').toLowerCase().replace(/^\./, '');
  if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'flac', 'opus', 'weba'].includes(e)) return true;
  // 兜底：有的文件名自带扩展名（如「晚风里.mp3」）而 ext 字段缺失
  return /\.(mp3|wav|m4a|aac|ogg|oga|flac|opus|weba)$/i.test(doc.name || '');
}

/** 只在当前服务保存的 GLB 下载卡上提供预览，路径和 MediaStore.saveFileB64 对齐。 */
export function isModelDoc(doc: { url?: string }): boolean {
  return /^\/api\/media\/[A-Za-z0-9_一-龥-][A-Za-z0-9._一-龥-]*\/files\/[a-zA-Z0-9_-]+\.glb$/.test(doc.url || '');
}

/**
 * 是否 PPT 交付物（.pptx）：决定这张下载卡**右键**要不要弹出「PPT · 在线编辑」面板（Word/Excel/PDF 等一律不弹，保持点击即下载）。
 * 与 isAudioDoc 同款三管齐下：mime 命中 PowerPoint、或 ext 是 pptx/ppt、或文件名尾巴带 .pptx/.ppt（ext 字段缺失时的兜底）。
 * 认得严一点：只认演示文稿，绝不把普通文档误判成可在线编辑的 PPT。
 */
export function isPptDoc(doc: { mime?: string; ext?: string; name?: string }): boolean {
  const m = (doc.mime || '').toLowerCase();
  if (m.includes('presentationml') || m === 'application/vnd.ms-powerpoint' || m.includes('powerpoint')) return true;
  const e = (doc.ext || '').toLowerCase().replace(/^\./, '');
  if (e === 'pptx' || e === 'ppt') return true;
  // 兜底：有的文件名自带扩展名（如「季度汇报.pptx」）而 ext 字段缺失
  return /\.pptx?$/i.test(doc.name || '');
}

/**
 * 从视频同源 URL 里取一个「下载用文件名」：取路径末段（去查询串/解码中文），认不出就兜底「视频.mp4」。
 * AI 生成的视频(make_video)只存 URL 字符串、没单独存文件名——下载按钮据此给个像样的名字，别让浏览器存成无名串。
 * 遇到无法解码的坏串也绝不抛异常，一律兜底「视频.mp4」。
 */
export function videoFileName(url: string): string {
  try {
    const path = (url || '').split(/[?#]/)[0];
    const last = path.split('/').filter(Boolean).pop() || '';
    const name = decodeURIComponent(last);
    if (name && /\.[a-z0-9]{2,5}$/i.test(name)) return name; // 末段确实像个带扩展名的文件名
    return name ? `${name}.mp4` : '视频.mp4';
  } catch {
    return '视频.mp4';
  }
}

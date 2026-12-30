/**
 * 文本文件智能解码——中文用户的高频坑：很多中文 .txt 是 **GBK/GB2312/GB18030** 编码（记事本旧版默认 ANSI），
 * 也有少数是 UTF-16（记事本"Unicode"）。若一律按 UTF-8 读，这些文件的中文会**整段乱码**（导入知识库/当附件都白搭）。
 * 策略：① 有 UTF-16 BOM → 按 UTF-16 解；② 先按 UTF-8 **严格**解（含无 BOM 的标准 UTF-8）；
 *       ③ 严格 UTF-8 失败（多半是 GBK 系）→ 按 **GB18030**（GBK 超集、覆盖最广）解；④ 再不行 → 宽松 UTF-8 兜底（尽量出字、不抛错）。
 */
export function smartDecodeText(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  // UTF-16 BOM 探测（记事本"Unicode"/"Unicode big endian"）
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    try {
      return new TextDecoder('utf-16le').decode(bytes);
    } catch {
      /* 落到下面通用流程 */
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    try {
      return new TextDecoder('utf-16be').decode(bytes);
    } catch {
      /* 落到下面通用流程 */
    }
  }
  // 标准 UTF-8（含带 BOM 的，TextDecoder 会自动去 BOM）——严格模式：遇非法字节即抛，借此判出 GBK。
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(bytes); // 中文 GBK/GB2312/GB18030 一网打尽
    } catch {
      return new TextDecoder('utf-8').decode(bytes); // 兜底：宽松 UTF-8（不抛错，尽量出字）
    }
  }
}

/** 读取一个文本文件并智能解码（自动适配 UTF-8 / GBK / UTF-16，杜绝中文 .txt 乱码）。失败返回空串。 */
export async function readTextSmart(file: File): Promise<string> {
  try {
    return smartDecodeText(await file.arrayBuffer());
  } catch {
    return '';
  }
}

/**
 * 把任意标题/对话名净化成「安全文件名片段」（用于下载/导出/发送的文件命名）：
 *  ① 剔除 Windows/Unix 路径非法字符（\ / : * ? " < > |）与换行/制表 → 换成空格；
 *  ② 折叠多余空白、首尾去空、限长（默认 40）；③ 截断后再去一次尾随空格（避免在词中间断出 "名字 "）；
 *  ④ 去掉**结尾的点/空格**（Windows 会悄悄吞掉它们，导致文件名被改写甚至建不出，如 "结果."）；
 *  ⑤ 整段恰是 Windows **保留名**（CON/PRN/AUX/NUL/COM1–9/LPT1–9，不分大小写、连带扩展名也被占用）时补下划线避开——否则在 Windows 上根本建不出该文件。
 * **关键兜底**：若净化后为空（标题恰好全是非法字符/点，如 "???"、"***"、"..."），回退到 fallback——
 * 绝不产出像「-20260616-0859」这种没名字、只剩时间戳的裸文件名（用户对文件名屡有痛点，这里收口）。
 */
export function safeFileBase(raw: string, fallback = '整理结果', maxLen = 40): string {
  const s = (raw || '')
    .replace(/[\\/:*?"<>|\n\r\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
    .trim()
    .replace(/[. ]+$/, ''); // Windows 吞结尾点/空格 → 主动去掉，免得文件名被悄悄改写或建不出
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) return s + '_'; // 保留名加下划线避开
  return s || fallback;
}

const pageUrls = {
  create: (blob: Blob): string => URL.createObjectURL(blob),
  revoke: (url: string): void => URL.revokeObjectURL(url),
};
/**
 * 把一份数据存成文件。临时地址 8 秒后才收回：点击之后浏览器才去读它，当场收回，Safari 和 Mac 窗口会存不下来。
 * 有自己那份地址登记（objectUrlScope）的组件把它传进来，卸载时一并收走。
 */
export function saveBlob(blob: Blob, filename: string, urls: { create(blob: Blob): string; revoke(url: string): unknown } = pageUrls): void {
  const url = urls.create(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => urls.revoke(url), 8000);
}

/** 把一份数据（导出包等）序列化成带缩进的 JSON、在浏览器里触发下载。
 *  原 ImportExportPanel.downloadPkg 与 SkillsPanel.downloadPkg 各持一份（仅文件名前缀不同·2026-08-25 归一）。 */
export function downloadJsonFile(data: unknown, filename: string): void {
  saveBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), filename);
}

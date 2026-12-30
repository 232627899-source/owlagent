import { ui as uiText } from '../i18n/ui.js';
// 知识库和技能编辑共用文档提取。调用方决定超长内容的处理方式。
import { readTextSmart } from './textfile';
/** 文件选择器统一可接受的文档类型（两处导入入口共用，口径一致）。 */
export const DOC_IMPORT_ACCEPT = '.txt,.md,.markdown,.csv,.text,.log,.docx,.pptx,.xlsx,.xls,.pdf';

/** 从单个文件提取纯文本（txt/md/csv/docx/pptx/xlsx/pdf）；不支持的格式返回 null。 */
export async function extractFileText(file: File): Promise<string | null> {
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (['txt', 'md', 'markdown', 'csv', 'text', 'log'].includes(ext)) {
    return await readTextSmart(file); // 智能解码：UTF-8/GBK/UTF-16（中文 .txt/.csv 常是 GBK，按 UTF-8 读会乱码）
  }
  if (ext === 'pptx') return readSlides(file);
  if (ext === 'docx') {
    const mammoth = await import('mammoth'); // 与对话附件提取同一套（已在生产用）
    const r = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
    return r.value || '';
  }
  if (ext === 'pdf') {
    // 纯前端解析 PDF 文字（pdfjs，按需动态 import）：报告/手册/规范多是 PDF。
    // 取每页文字层、按 hasEOL 还原换行、逐页拼接。扫描件/纯图 PDF 没有文字层 → 返回空串，由上层提示"可能是扫描件"。
    const [pdfjs, { default: PdfWorkerUrl }] = await Promise.all([
      import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
    ]);
    pdfjs.GlobalWorkerOptions.workerSrc = PdfWorkerUrl;
    const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }); // pdfjs 6：收尾走加载任务的 destroy（文档对象上没有了）
    try {
      // 密码错误、文件损坏时加载本身就会失败，此时也必须销毁 worker。
      const doc = await task.promise;
      const parts: string[] = [];
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const content = await page.getTextContent();
        let s = '';
        for (const it of content.items) if ('str' in it) s += it.str + (it.hasEOL ? '\n' : '');
        page.cleanup();
        const t = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        if (t) parts.push(t);
      }
      return parts.join('\n\n');
    } finally {
      await task.destroy();
    }
  }
  if (ext === 'xlsx' || ext === 'xls') {
    const XLSX = await import('xlsx'); // 已升级到官方补丁版 0.20.3（安全）；与对话里读 Excel 同一套
    const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const parts: string[] = [];
    for (const name of wb.SheetNames) {
      const rows = XLSX.utils.sheet_to_csv(wb.Sheets[name], { blankrows: false });
      if (rows.trim()) parts.push('# ' + name, rows);
    }
    return parts.join('\n');
  }
  return null; // 不支持的格式
}

// 按演示文稿中的排列顺序读取每一页，避免按文件名排序时第 10 页排到第 2 页前面。
async function readSlides(file: File) {
  const { default: JSZip } = await import('jszip');
  const archive = await JSZip.loadAsync(await file.arrayBuffer());
  const parser = new DOMParser();
  async function xml(path: string) {
    const entry = archive.file(path);
    if (!entry) throw new Error(uiText('演示文稿缺少页面'));
    const doc = parser.parseFromString(await entry.async('string'), 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error(uiText('演示文稿内容损坏'));
    return doc;
  }
  const presentation = await xml('ppt/presentation.xml');
  const links = await xml('ppt/_rels/presentation.xml.rels');
  const targets = new Map<string, string>();
  for (const rel of links.getElementsByTagNameNS('*', 'Relationship')) {
    const path = rel.getAttribute('Target') || '';
    if (rel.getAttribute('TargetMode') !== 'External' && rel.getAttribute('Type')?.endsWith('/slide')) {
      targets.set(rel.getAttribute('Id')!, path.startsWith('/') ? path.slice(1) : 'ppt/' + path);
    }
  }
  const pages: string[] = [];
  let page = 0;
  for (const id of presentation.getElementsByTagNameNS('*', 'sldId')) {
    page++;
    const rid = [...id.attributes].find(attr => attr.localName === 'id' && attr.prefix)?.value;
    const path = rid && targets.get(rid);
    if (!path) throw new Error(uiText('演示文稿页面无法读取'));
    const slide = await xml(path);
    const lines = [...slide.getElementsByTagNameNS('*', 'p')].map(p =>
      [...p.getElementsByTagNameNS('*', 't')].map(t => t.textContent).join('').trim(),
    ).filter(Boolean);
    if (lines.length) pages.push('第 ' + page + ' 页\n' + lines.join('\n'));
  }
  return pages.join('\n\n');
}

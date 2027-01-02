import { ui as uiText } from '../i18n/ui.js';
/**
 * 消息复制族（2026-09-17 从 ChatHome 收口·主对话与外部通道记录页共用这一份）：
 *   mdToPlainText   Markdown → 给人看的纯文本（去掉 # * ` | 等排版记号），复制与朗读共用；
 *   inlineImg       图片地址 → 自包含的 data:（复制富文本、导出 HTML 时图随文走）；
 *   imgToPngBlob    任意格式的图 → PNG 二进制（Chromium 写剪贴板只收 image/png）；
 *   copyImageAsPng  复制一张图：不论原图是 jpg / webp / png，一律转 PNG 放进剪贴板；
 *   copyMessageRich 复制一条回复：富文本（渲染好的正文 + 内嵌全部图）+ 纯文本（不带排版记号）+ 第一张图的 PNG，
 *                   粘到文档图文都在、粘到微信 / 上传框也能出图；富复制失败退回纯文本，至少不空。
 * 此前两个页面各写一份：外部通道记录页复制出的是带 ** # | 的原始标记、JPEG 图一复制就失败（剪贴板不收 image/jpeg）——
 *   主对话早修过、副本没跟上。无头真跑验收见 apps/backend/test/headless-copy-parity.mjs（剪贴板读回来断言）。
 */
import { copyText } from './clipboard';
import { renderMarkdownPlain, stripHarnessTags, stripThink } from './markdown';

/** Markdown → 纯文本（给人读：去掉 # * ` 等记号）。用浏览器渲染后取纯文字，最干净。 */
export function mdToPlainText(md: string): string {
  const div = document.createElement('div');
  div.style.position = 'absolute';
  div.style.left = '-99999px';
  div.style.whiteSpace = 'pre-wrap';
  div.innerHTML = renderMarkdownPlain(md); // 干净渲染：不含"复制按钮/语言标签"，纯文本才不被污染
  document.body.appendChild(div);
  const text = (div.innerText || div.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
  div.remove();
  return text;
}

/** 把图片地址转成自包含的 data:（已是 data: 原样返回；取不到就退回原地址，绝不因一张图拖垮整次复制 / 导出）。 */
export async function inlineImg(src: string): Promise<string> {
  if (src.startsWith('data:')) return src;
  try {
    const resp = await fetch(src);
    if (!resp.ok) return src;
    const blob = await resp.blob();
    return await new Promise<string>((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result as string);
      r.onerror = () => resolve(src);
      r.readAsDataURL(blob);
    });
  } catch {
    return src;
  }
}

/** 把图片取回并转成 image/png Blob——写进剪贴板的"图片二进制"，粘到微信/图片框能直接出图。 */
export async function imgToPngBlob(src: string): Promise<Blob | null> {
  try {
    const resp = await fetch(src); // 同源 /api/media/... 或 data: / blob: 地址，皆不污染画布
    if (!resp.ok) return null;
    const blob = await resp.blob();
    if (blob.type === 'image/png') return blob; // 已是 png 直接用
    // 其它格式(jpg/webp)→画到画布转 png（Chromium 写剪贴板要求 image/png）
    const objUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = reject;
        im.src = objUrl;
      });
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const cx = canvas.getContext('2d');
      if (!cx) return null;
      cx.drawImage(img, 0, 0);
      return await new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'));
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  } catch {
    return null;
  }
}

/**
 * 把几份内容写进剪贴板，值可以是还没做完的（做不成给 null）。调用前不能有 await：
 * Safari 和 Mac 窗口只准在点击的当下写，图片又要花时间转，所以先写，让剪贴板自己等。
 * 有一份没做成，或浏览器太老、不收没做完的内容，就等齐了，用做成的那几份再写一次。
 */
async function writeClipboard(parts: Record<string, Promise<Blob | null>>): Promise<void> {
  try {
    const waiting = Object.entries(parts).map(([type, part]) => {
      const blob = part.then((b) => b ?? Promise.reject(new Error(uiText('没有内容'))));
      blob.catch(() => {}); // 老浏览器当场就不收，后面没人接这个错
      return [type, blob] as const;
    });
    return await navigator.clipboard.write([new ClipboardItem(Object.fromEntries(waiting))]);
  } catch { /* 往下等齐了再写 */ }
  const ready: Record<string, Blob> = {};
  for (const [type, part] of Object.entries(parts)) {
    const blob = await part;
    if (blob) ready[type] = blob;
  }
  if (!Object.keys(ready).length) throw new Error(uiText('图片读取或转换失败'));
  await navigator.clipboard.write([new ClipboardItem(ready)]);
}

/** 复制一张图（不论原图格式，一律转 PNG 放进剪贴板）。做不到就抛错、带一句人话原因，由调用方提示用户改用下载 / 另存。 */
export async function copyImageAsPng(src: string): Promise<void> {
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) throw new Error(uiText('该环境不支持复制图片'));
  await writeClipboard({ 'image/png': imgToPngBlob(src) });
}

/**
 * 复制整条回复——文字 + 图片一起。给剪贴板放三种"口味"：image/png(粘到微信/图片框直接出图)、
 * text/html(粘到 Word/文档图文齐全)、text/plain(纯文本退路，渲染好无 Markdown 记号)。粘贴目标各取所需。
 * 多图时图片口味取第一张（系统剪贴板单次只放得下一张图）；文档口味仍内嵌全部图。
 * 返回是否复制成功（富复制失败、或局域网 http 下没有剪贴板接口时退回纯文本；纯文本也没复制成，返回 false）。
 */
export async function copyMessageRich(markdown: string, images: string[] = []): Promise<boolean> {
  // 仅含 Markdown 图片时没有 innerText，保留可复制的原链接，不写空字符串覆盖剪贴板。
  const plain = markdown ? mdToPlainText(markdown) || stripHarnessTags(stripThink(markdown)).trim() : '';
  if (!images.length && !plain) return false;
  let texted = false;
  try {
    if (typeof ClipboardItem !== 'undefined' && !!navigator.clipboard?.write && (images.length || plain)) {
      // text/html：渲染好的正文 + 内嵌全部图片（自包含，粘到文档图文都在）
      // 用"干净渲染"：粘到 Word/文档里不该带"复制"按钮、语言标签这些界面装饰。
      const html = markdown ? renderMarkdownPlain(markdown) : '';
      const parts: Record<string, Promise<Blob | null>> = {
        'text/html': Promise.all(images.map((s) => inlineImg(s))).then((inlined) => {
          const body = html + inlined.map((s) => `<img src="${s}" style="max-width:100%"/>`).join('');
          return new Blob([body || ' '], { type: 'text/html' });
        }),
        'text/plain': Promise.resolve(new Blob([plain || ' '], { type: 'text/plain' })),
      };
      // ⭐ 关键：把第一张图的二进制(image/png)也放进剪贴板——粘到只认图片的目标(微信/上传框)就能出图。
      if (images.length) {
        parts['image/png'] = imgToPngBlob(images[0]);
        // Safari 和 Mac 窗口过了点击那一刻，连纯文本也不让写。图片可能转不成，先放一份纯文本垫底，图文写成了会盖掉它。
        if (plain && 'GestureEvent' in globalThis) void navigator.clipboard.writeText(plain).then(() => { texted = true; }, () => {});
      }
      await writeClipboard(parts);
      return true;
    }
  } catch { /* 富文本/图片复制失败 → 退回纯文本，至少不空 */ }
  return texted || (!!plain && copyText(plain));
}

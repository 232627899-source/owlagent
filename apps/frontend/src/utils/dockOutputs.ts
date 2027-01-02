import type { GenDoc, ViewMessage } from './conversation';
import { displayDocs, documentName } from './chatfmt';
import { isAudioDoc, isModelDoc, videoFileName } from './mediaDoc';
import { ui } from '../i18n/ui';

export type OutputKind = 'file' | 'image' | 'audio' | 'video' | 'model';
export interface DockOutput extends GenDoc {
  kind: OutputKind;
  turn: number;
  at?: number;
  sameName: boolean;
}

// 不允许伪装成相对路径的跨站地址。远程资源只保留用户主动打开的链接。
export function safeOutputUrl(url: string): boolean {
  if (!url || typeof url !== 'string') return false;
  // 超大内联图片只检查 MIME 头，不在每次追加回复时扫描整段数据。
  if (/^data:/i.test(url)) return /^data:(?:image\/(?:png|jpe?g|gif|webp|avif|bmp)|(?:video|audio)\/[\w.+-]+|application\/(?:pdf|zip|octet-stream|msword|vnd\.(?:openxmlformats-officedocument|ms-)[\w.-]*))(?:;[\w.+-]+=[\w.+-]+)*;base64,/i.test(url.slice(0, 384));
  if (/[\u0000-\u001f\u007f\\]/.test(url)) return false;
  if (url[0] === '/') return url.length > 1 && url[1] !== '/';
  if (/^https?:\/\/[^/]/i.test(url)) {
    try {
      const address = new URL(url);
      return !address.username && !address.password;
    } catch { return false; }
  }
  return /^blob:https?:\/\//i.test(url);
}

/** 跨站链接的 download 属性会被忽略，不能拿它导航走当前会话。 */
export function directOutputUrl(url: string, origin: string): boolean {
  if (!safeOutputUrl(url)) return false;
  if (url.startsWith('/') || /^data:/i.test(url)) return true;
  try {
    const from = new URL(url).origin;
    return from !== 'null' && from === origin;
  } catch { return false; }
}

function fileKind(doc: GenDoc): OutputKind {
  if (isAudioDoc(doc)) return 'audio';
  if (isModelDoc(doc) || /\.(glb|gltf)$/i.test(documentName(doc))) return 'model';
  if (/^video\//i.test(doc.mime || '') || /\.(mp4|m4v|webm|mov)$/i.test(documentName(doc))) return 'video';
  if (/^image\/(png|jpe?g|gif|webp|avif|bmp)$/i.test(doc.mime || '') || /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(documentName(doc))) return 'image';
  return 'file';
}

/** 按回复倒序聚合。不同轮次的同名交付物可以独立追溯，重复的地址只留最新记录。 */
export function dockOutputs(messages: readonly ViewMessage[]): DockOutput[] {
  const files: DockOutput[] = [];
  const seen = new Set<string>();
  const names = new Map<string, DockOutput>();
  for (let turn = messages.length - 1; turn >= 0; turn--) {
    const m = messages[turn];
    if (m.role !== 'assistant') continue;
    const add = (kind: OutputKind, doc: GenDoc) => {
      if (!safeOutputUrl(doc.url) || seen.has(doc.url)) return;
      seen.add(doc.url);
      const name = documentName(doc) || ui('文件');
      const match = names.get(name);
      if (match) match.sameName = true;
      const file = { ...doc, name, kind, turn, at: m.at, sameName: !!match };
      names.set(name, file);
      files.push(file);
    };
    for (const doc of displayDocs(m)) add(fileKind(doc), doc);
    m.images?.forEach((url, n) => {
      const ext = /^data:image\/(png|jpeg|gif|webp|avif|bmp)/i.exec(url)?.[1] ||
        (!/^data:/i.test(url) && /\.(png|jpe?g|gif|webp|avif|bmp)(?:[?#]|$)/i.exec(url)?.[1]) || 'png';
      add('image', { url, name: m.imageNames?.[n] || ui('图片-{0}-{1}.{2}', [turn + 1, n + 1, ext]) });
    });
    for (const url of m.videos || []) {
      add('video', { url, name: /^(data|blob):/i.test(url) ? ui('视频.mp4') : videoFileName(url) });
    }
  }
  return files;
}

export function requestTitle(m: ViewMessage): string {
  return m.content?.trim().replace(/\s+/g, ' ') || m.files?.[0]?.name || m.imageNames?.[0] ||
    (m.images?.length ? ui('图片提问') : ui('附件提问'));
}

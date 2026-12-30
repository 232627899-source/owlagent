import fs from 'node:fs';
import path from 'node:path';
import type { MediaStore } from '../media/store.js';

export interface ProducedFileRaw {
  kind: 'file' | 'image' | 'video';
  name?: string;
  mime?: string;
  ext?: string;
  b64?: string;
  source_path?: string;
  url?: string;
}

export interface SavedFile {
  kind: 'file' | 'image' | 'video';
  name: string;
  url: string;
  ext?: string;
}

export function resolveWorkspaceSourcePath(root: string, source: string): string {
  if (!root) throw new Error('大文件交付缺少对话工作区，已拒绝');
  const realRoot = fs.realpathSync(root);
  const realSource = fs.realpathSync(source);
  const relative = path.relative(realRoot, realSource);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('交付文件越过对话工作区，已拒绝');
  return realSource;
}

export function saveProducedFile(media: MediaStore, userKey: string, f: ProducedFileRaw, workspaceRoot: string): SavedFile {
  if (f.kind === 'image') {
    if (!f.b64 && f.url) return { kind: 'image', name: '图片', url: f.url };
    if (!f.b64) throw new Error('图片没有可保存的内容');
    return { kind: 'image', name: '图片', url: media.save(userKey, f.b64, f.mime) };
  }
  const ext = (f.ext || (f.kind === 'video' ? (f.mime?.includes('quicktime') ? 'mov' : 'mp4') : 'bin')).toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
  const mime = f.mime || (ext === 'mov' ? 'video/quicktime' : ext === 'mp4' ? 'video/mp4' : 'application/octet-stream');
  const name = f.name || (f.kind === 'video' ? '视频' : '文件');
  const url = f.source_path
    ? media.saveFileFromPath(userKey, resolveWorkspaceSourcePath(workspaceRoot, f.source_path), ext, mime, name)
    : media.saveFileB64(userKey, f.b64 || '', ext, mime, name);
  return { kind: f.kind, name, url, ext };
}

export function videoFromEvent(
  line: string,
  media: MediaStore,
  userKey: string,
  workspaceRoot: string,
): { url: string; mime: string; ext: string; name: string } | null {
  try {
    const ev = JSON.parse(line) as { type?: string; video?: ProducedFileRaw } | null;
    const video = ev?.video;
    if (ev?.type !== 'video' || !video || (!video.b64 && !video.source_path)) return null;
    const saved = saveProducedFile(media, userKey, { ...video, kind: 'video' }, workspaceRoot);
    const ext = saved.ext || 'mp4';
    return { ...saved, ext, mime: video.mime || (ext === 'mov' ? 'video/quicktime' : 'video/mp4') };
  } catch (e) {
    if (e instanceof SyntaxError) return null;
    throw e;
  }
}

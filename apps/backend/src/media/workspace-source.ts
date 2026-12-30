import { createHash } from 'node:crypto';
import { constants, createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { clampFileName, sha256 } from '../core/strbits.js';

const EDITABLE = /\.(?:glb|mp4|mov|m4v|m4a|webm|mkv|avi|mpg|mpeg|wmv|ts|mp3|wav|aac|ogg|oga|opus|flac|wma)$/i;

async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function validateModel(src: string, size: number) {
  if (size > 64 * 1024 ** 2) throw new Error('用于装配的 GLB 不能超过 64 MB。');
  const file = await fs.open(src, 'r');
  try {
    const header = Buffer.alloc(12);
    if (size < 20 || (await file.read(header, 0, 12, 0)).bytesRead !== 12 ||
        header.toString('ascii', 0, 4) !== 'glTF' || header.readUInt32LE(4) !== 2 || header.readUInt32LE(8) !== size) {
      throw new Error('模型文件不完整或格式不符，请重新导出 GLB 2.0 文件。');
    }
  } finally { await file.close(); }
}

/** 只接收服务端已核对属主的源和对话根。留独立副本，编辑不修改下载件，重试不重复占空间。 */
export async function copyConversationSource(src: string, dir: string, displayName: string, exact = false): Promise<string> {
  const ext = path.extname(src).toLowerCase();
  if (!EDITABLE.test(ext)) throw new Error('该格式暂不支持直接编辑，请使用 MP4、MP3 或 GLB 等素材。');
  const meta = await fs.lstat(src);
  if (!meta.isFile() || !meta.size) throw new Error('无法读取原件，请重新上传。');
  if (ext === '.glb') await validateModel(src, meta.size);
  for (const folder of [path.dirname(dir), dir]) {
    await fs.mkdir(folder, { recursive: true });
    const info = await fs.lstat(folder);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('对话工作区不可用。');
  }

  const base = path.basename(displayName.replace(/\\/g, '/')).normalize('NFC');
  const stem = path.parse(base).name.replace(/[<>:"|?*\x00-\x1f\x7f]/g, ' ').slice(0, 96).replace(/^[. ]+|[. ]+$/g, '');
  const safe = !stem || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(stem) ? '素材' : stem;
  // 名字取自界面，扩展名只认服务端实际文件。另一份同名素材使用稳定后缀，不替换已有文件。
  const names = [clampFileName(safe + ext)];
  if (!exact) names.push(clampFileName(safe + '-' + sha256(path.basename(src)).slice(0, 10) + ext));
  for (const name of names) {
    const dest = path.join(dir, name);
    if (path.dirname(dest) !== dir) throw new Error('素材文件名不合法。');
    try {
      await fs.copyFile(src, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      return name;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const cached = await fs.lstat(dest);
      if (cached.isFile() && cached.size === meta.size && await digest(src) === await digest(dest)) return name;
    }
  }
  throw new Error('同名文件已存在，请修改文件名后重试。');
}

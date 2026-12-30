/**
 * 群聊成员回复的产物交付（2026-09-18）：成员经共用底座（runEngineChatText）收下的文档 / 图片 / 拉好的本地模型名，
 * 在这里落进**房主**的媒体库、变成挂在那条回复上的附件（文档出下载卡、图片直接显示），本地模型登记进房主当前工作区。
 *
 * 此前群聊只收正文：成员调了出文档的工具，回一句「文档已生成」，文件却哪儿都没有（假回执）；
 * 9/18 先把这类工具在群聊关掉止血，用户「你决定」后改成真交付——坏掉的能力修好、而不是拿掉（铁律 0）。
 * 没存下来的如实补一句，绝不让「已生成」那句话独自留着。
 */
import { MIN_IMAGE_BYTES, type MediaStore } from '../media/store.js';
import { registerLocalModels, type LocalModelRegistrar } from '../models/local-deploy.js';
import type { TextRunProducts } from '../core/engine-run.js';
import type { GroupAttachment } from './messages-store.js';

export interface GroupProductDeps {
  /** 房主的媒体库（只用两个存盘口子）；缺省＝文件图片都存不下（如实说明）。 */
  media?: Pick<MediaStore, 'save' | 'saveFileB64'>;
  /** 房主的媒体目录名（与网页对话落图同一口径：账号专属目录）。 */
  profileDir: string;
  /** 模型库（登记拉好的本地模型）；缺省＝登记不了（如实说明）。 */
  models?: LocalModelRegistrar;
  /** 房主当前工作区键（本地模型登记进这里——模型配置按角色分开存）。 */
  workspaceKey: string;
}

/** 下载卡上显示 / 下载时用的文件名：名字没带扩展名就补上（与对话里的文档卡「名字.扩展名」同一口径）。 */
export function attachmentFileName(name: string | undefined, ext: string | undefined): string {
  const n = (name || '').trim() || '文件';
  const e = (ext || '').trim().replace(/^\.+/, '');
  return e && !n.toLowerCase().endsWith('.' + e.toLowerCase()) ? `${n}.${e}` : n;
}

/** 把一轮成员回复的产物交出去：返回挂到这条回复上的附件，以及要接在回复后面的如实说明（全都办妥＝空串）。 */
export function deliverGroupProducts(pr: TextRunProducts, deps: GroupProductDeps): { attachments: GroupAttachment[]; note: string } {
  const attachments: GroupAttachment[] = [];
  let failed = 0;
  for (const f of pr.files) {
    if (!deps.media) {
      failed += 1;
      continue;
    }
    try {
      const url = deps.media.saveFileB64(deps.profileDir, f.b64, f.ext || 'bin', f.mime, f.name);
      attachments.push({ kind: 'file', url, name: attachmentFileName(f.name, f.ext), ...(f.mime ? { mime: f.mime } : {}) });
    } catch {
      failed += 1; // 单份存盘失败只跳过这一份，绝不连累其它产物
    }
  }
  for (const im of pr.images) {
    if (Buffer.byteLength(im.b64, 'base64') < MIN_IMAGE_BYTES) continue; // 空图 / 坏图不交（与对话、通道、定时任务同一把尺）
    if (!deps.media) {
      failed += 1;
      continue;
    }
    try {
      const url = deps.media.save(deps.profileDir, im.b64, im.mime);
      attachments.push({ kind: 'image', url, ...(im.mime ? { mime: im.mime } : {}) });
    } catch {
      failed += 1;
    }
  }
  const notes: string[] = [];
  const modelMiss = registerLocalModels(deps.models, deps.workspaceKey, pr.localModels).trim();
  if (modelMiss) notes.push(modelMiss);
  if (failed) notes.push(`（这一轮有 ${failed} 份产出没能存下来——麻烦在对话窗口里让我再做一次。）`);
  return { attachments, note: notes.join('\n\n') };
}

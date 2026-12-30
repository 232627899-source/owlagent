// ★产物「落网页记录」半边公共件（T54·2026-09-03 四网关抽基座第二件）：引擎产物（图片/文件）→ 存 MediaStore →
// 落一条带 url 的 out 卡片（网页端「外部通道记录 / 交付物」的历史与下载入口）。此前这段在企微/钉钉/飞书逐字三抄、
// 个人微信小改一抄——改一处漏三处。逐个独立容错：单份存失败只 warn、绝不连累其它产物与发送主流程。
// 「直推到平台手机端」半边各家协议不同，留在各网关（deliverProducts/pushProducts/sendProducts）。

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipFileListToChunks } from '../core/zip.js';
import type { MediaStore } from '../media/store.js';
import type { ChannelMessagesStore } from './messages-store.js';
import { fileNameWithExt } from './channel-products.js';
import type { createLogger } from '../core/logger.js';

export interface ProductRecordDeps {
  /** 媒体库（落盘产物文件）；缺省＝本条跳过（网关没配媒体库时不落记录、不影响发送）。 */
  media?: MediaStore;
  messages: ChannelMessagesStore;
  log: ReturnType<typeof createLogger>;
  /** 平台中文名（warn 日志前缀：`企微图片存media失败…`）。 */
  label: string;
}

/** 单张图片产物 → 网页记录（kind=image 卡）。 */
export function recordImageProductToWeb(
  d: ProductRecordDeps,
  workspaceKey: string,
  channelId: string,
  im: { b64?: string; mime?: string; url?: string },
): void {
  if (!d.media || !im || !im.b64) return;
  try {
    const webUrl = d.media.save(workspaceKey, im.b64, im.mime);
    d.messages.append(workspaceKey, channelId, { id: randomUUID(), direction: 'out', text: '[图片]', ts: Date.now(), kind: 'image', url: webUrl, mime: im.mime });
  } catch (e) {
    d.log.warn(`${d.label}图片存media失败：${(e as Error).message}`);
  }
}

/** 单个文件产物 → 网页记录（kind=file 卡，带可读文件名）。 */
export function recordFileProductToWeb(
  d: ProductRecordDeps,
  workspaceKey: string,
  channelId: string,
  f: { name?: string; mime?: string; ext?: string; b64?: string; textPreview?: string; textTruncated?: boolean },
): void {
  if (!d.media || !f || !f.b64) return;
  const name = fileNameWithExt(f);
  try {
    const webUrl = d.media.saveFileB64(workspaceKey, f.b64, (f.ext || 'bin').replace(/[^a-z0-9]/gi, '') || 'bin', f.mime, name);
    // ★T144：引擎随文件事件带回的成品正文一并落库——下一轮「把刚才那份文档做成 PPT」靠它回挂给模型看。
    d.messages.append(workspaceKey, channelId, { id: randomUUID(), direction: 'out', text: `[文件] ${name}`, ts: Date.now(), kind: 'file', url: webUrl, fileName: name, mime: f.mime,
      ...(f.textPreview ? { extractedText: f.textPreview } : {}), ...(f.textTruncated ? { extractedTruncated: true } : {}) });
  } catch (e) {
    d.log.warn(`${d.label}文件存media失败：${(e as Error).message}`);
  }
}

/** 一批产物 → 网页记录（先图后文件，逐个独立容错）。 */
export function recordProductsToWeb(
  d: ProductRecordDeps,
  workspaceKey: string,
  channelId: string,
  images: Array<{ b64?: string; mime?: string; url?: string }>,
  files: Array<{ name?: string; mime?: string; ext?: string; b64?: string; textPreview?: string; textTruncated?: boolean }>,
): void {
  for (const im of images) recordImageProductToWeb(d, workspaceKey, channelId, im);
  for (const f of files) recordFileProductToWeb(d, workspaceKey, channelId, f);
}

/**
 * 产物没发进聊天平台时，卡在哪一步、平台回了什么——翻成人话（2026-09-26 云端真机：文件生成了、对面只收到「去网页端下载」，
 * 谁也不知道卡在哪一步）。只挂在网页端那条记录的「运行过程」里给主人看（envelope.statuses），**绝不发去聊天软件**
 * （个人微信那头可能是客户）。只认已知的几类；认不出的照原话，网址只留到域名（上传地址里带签名参数，不外露）。
 */
export function productSendFailReason(raw: string): string {
  const s = productSendFailRaw(raw).slice(0, 300);
  let m: RegExpExecArray | null;
  if ((m = /getuploadurl HTTP (\d+)/i.exec(s))) return `向平台要上传地址时，平台服务器回了 HTTP ${m[1]}`;
  if ((m = /getuploadurl ret=(\S+) errcode=(\S+)(?: errmsg=(.*))?/i.exec(s))) return `向平台要上传地址被拒了（ret=${m[1]}，errcode=${m[2]}${m[3] && m[3].trim() ? '，' + m[3].trim() : ''}）`;
  if (/getuploadurl 未返回/.test(s)) return '平台没给上传地址';
  if ((m = /CDN 上传(?:客户端|服务端)错误 HTTP (\d+)/.exec(s))) return `上传到平台的文件服务器失败（HTTP ${m[1]}）`;
  if (/x-encrypted-param/.test(s)) {
    const said = /平台说：([^；）]+)/.exec(s)?.[1];
    // 「旧版登录」写在长报错的末尾（诊断收尾），前 300 字里看不到——在整段里找。
    const relogin = /旧版登录/.test(String(raw || '')) ? '；这个微信号是旧版登录的，到「外部通道」重新扫码登录一次再发试试' : '';
    return `文件传上去了，但平台没给下载凭据${said ? `（平台说：${said.trim()}）` : ''}${relogin}`;
  }
  if (/非腾讯的地址/.test(s)) return '平台把上传转到了别家的地址，出于安全没有跟过去';
  if (/\bret=-2\b/.test(s)) return '平台说会话窗口已关（对方近一小时没在聊天软件里说过话），对方回一句话后就能重新发';
  if ((m = /\bret=(-?\d+)\s+errcode=(\S+)/.exec(s))) return `发送时被平台拒了（ret=${m[1]}，errcode=${m[2]}）`;
  if (/timeout|timed out|aborted/i.test(s)) return '网络超时：平台服务器没按时回应';
  if (/fetch failed|ENOTFOUND|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|socket|TLS|certificate/i.test(s)) return `连不上平台的服务器（${s.slice(0, 120)}）`;
  return s || '原因没查到';
}

/** 原始报错也只留到域名（上传地址 / 平台接口的网址参数里可能带签名或临时令牌），截 2000 字——挂在网页端「详情」里给主人排障。 */
export function productSendFailRaw(raw: string): string {
  return String(raw || '').replace(/(https?:\/\/[^\s/?#]+)\S*/g, '$1').trim().slice(0, 2000);
}

/**
 * 把一份文件装进只含它一个的压缩包（2026-09-26：有的平台只直接收几类文件——钉钉机器人只发 Word / Excel / PPT / PDF / 压缩包，
 * 其余类型装进同名压缩包就能发，对方解开即得原文件、一个字节不变）。临时文件用完即删。
 */
export async function zipSingleFile(buf: Buffer, name: string): Promise<Buffer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-zip1-'));
  try {
    const src = path.join(dir, 'f.bin');
    fs.writeFileSync(src, buf);
    const parts: Buffer[] = [];
    await zipFileListToChunks([{ name: (name || '文件').replace(/[\\/]/g, '_'), abs: src }], (b) => {
      parts.push(Buffer.from(b));
    });
    return Buffer.concat(parts);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

import { createHash, createCipheriv, randomBytes } from 'node:crypto';
import type { Agent } from 'undici';
import { undici } from '../core/undici.js';
import { createLogger } from '../core/logger.js';
import { isFakeIp, lookupIps } from '../core/netcheck.js';
import { ilinkBaseFor, ilinkBaseSource, ilinkHeaders, baseInfo, isTencentHost } from './wechat-text.js';

/**
 * 微信 iLink 媒体上传 / 消息项构造（净室实现，纯标准库 node:crypto + 全局 fetch）。
 *
 * 让 AI 生成的产物（图片/文档/文件）原路通过微信发回：先 AES-128-ECB 加密字节、上传到微信 CDN，
 * 再把 CDN 引用拼成可塞进 sendmessage 的 image_item / file_item。
 *
 * 协议事实（逆向自腾讯官方 openclaw-weixin 的 TS 客户端 photon-hq/wechat-ilink-client，
 * 净室参照后纯标准库重写；CDN 链路真机未验证，全程容错回退文字）：
 *  - getuploadurl：POST {filekey, media_type, to_user_id, rawsize, rawfilemd5, filesize, no_need_thumb, aeskey}
 *    → {upload_param}。media_type 用 UploadMediaType（IMAGE=1 / FILE=3），与 MessageItemType 是两套枚举，别混。
 *  - CDN 上传：POST `${CDN_BASE}/upload?encrypted_query_param=<upload_param>&filekey=<filekey>`，
 *    body=AES-128-ECB(PKCS7) 密文（application/octet-stream）；下载引用从响应头 `x-encrypted-param` 取。
 *  - image_item.media / file_item.media = {encrypt_query_param:<下载引用>, aes_key:<见下>, encrypt_type:1}，
 *    image_item.mid_size = 密文大小；file_item.file_name / len(=明文大小，字符串)。
 *
 * 铁律：aeskey / filekey / upload_param / 下载引用 一律不落日志；按用户隔离由调用方保证；全程超时。
 */

const log = createLogger('wechat-media');

/** 微信 CDN c2c 端点（与官方端常量一致）。上传/下载都挂在这个 base 下。 */
const CDN_BASE = 'https://novac2c.cdn.weixin.qq.com/c2c';

/** UploadMediaType：上传接口的媒体类型（注意与 MessageItemType 不同）。 */
const UPLOAD_MEDIA_IMAGE = 1;
const UPLOAD_MEDIA_FILE = 3;

/** MessageItemType：sendmessage item.type（TEXT=1, IMAGE=2, VOICE=3, FILE=4, VIDEO=5）。 */
export const ITEM_TYPE_IMAGE = 2;
export const ITEM_TYPE_FILE = 4;

/** 各步超时：getuploadurl 走普通接口超时；CDN 上传可能传很大字节（大 PPT/视频），给充裕窗口。 */
const UPLOAD_URL_TIMEOUT_MS = 15_000;
/** 要上传地址最多试几次、每次隔多久（与 CDN 上传 / 发送两步同一个量级）。 */
const UPLOAD_URL_TRIES = 3;
const UPLOAD_URL_RETRY_MS = 1200;
const CDN_UPLOAD_TIMEOUT_MS = 1_800_000; // 大文件上传放宽到 30 分钟（用户明令，传超大文件留足窗口）

/** 历史保留：原单产物体积上限。按用户要求**微信文件不设大小上限**，调用方已不再据此跳过——保留常量仅作参考、不启用。 */
export const MAX_MEDIA_BYTES = 25 * 1024 * 1024;

/** CDN 上传失败重试次数（瞬时网络抖动）。 */
const CDN_UPLOAD_RETRIES = 3;

/** 一个 sendmessage item（图片或文件），由调用方塞进 item_list。 */
export interface MediaItem {
  type: number;
  image_item?: {
    media: { encrypt_query_param: string; aes_key: string; encrypt_type: number };
    mid_size: number;
  };
  file_item?: {
    media: { encrypt_query_param: string; aes_key: string; encrypt_type: number };
    file_name: string;
    len: string;
  };
}

interface GetUploadUrlResp {
  upload_param?: string;
  ret?: number;
  errcode?: number;
  errmsg?: string;
}

/** AES-128-ECB(PKCS7) 加密。Node 的 aes-128-ecb 默认带 PKCS7 padding。 */
function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

/** PKCS7 补齐后的密文大小（补到 16 字节边界；满块也会再补一整块）。 */
function aesEcbPaddedSize(plaintextSize: number): number {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

/** 上传被平台转到别的节点时最多跟几次。 */
const CDN_MAX_HOPS = 3;

/**
 * 上传走哪条连接：own＝本模块自己的独立连接池（不经进程全局那条）；global＝进程全局那条（本机 9/9 就是这条传成的）。
 * 为什么要两条（2026-09-26 云端真机，新版日志：「HTTP 200；回应里有：（没有）」——平台回了成功，回应头一项都没有、内容也是空的，
 * 中间也没被转走）：一份公开案例是同一个症状——进程全局那条连接在上传这种请求上把平台的回应头弄丢了，单独开一条连接池就 5 次 5 次传成。
 * 所以先走独立连接；仍是「200 却没凭据」再换全局那条传一次，两条都试过才算这一次没成。
 */
export type CdnVia = 'own' | 'global';
interface CdnInit {
  method: 'POST';
  headers: Record<string, string>;
  body: Uint8Array<ArrayBuffer>;
  redirect: 'manual';
  signal: AbortSignal;
}
/** 两条连接回来的回应共用的那几样。 */
interface CdnResp {
  status: number;
  headers: { get(name: string): string | null; keys(): Iterable<string> };
  text(): Promise<string>;
}

/** 独立连接池：超时与上传整体窗口同一把尺（大文件要传很久，别让连接池先掐断）。 */
let cdnPool: Agent | undefined;

type CdnSend = (url: string, init: CdnInit) => Promise<CdnResp>;

/** 上传用到的网络动作（测试可换成假的，换完照原样放回）：两条上传连接 + 查上传地址解析到哪。 */
export const cdnNet: { own: CdnSend; global: CdnSend; resolve: (host: string) => Promise<string[]> } = {
  own: (url, init) => {
    const { Agent, fetch } = undici();
    cdnPool ??= new Agent({ headersTimeout: CDN_UPLOAD_TIMEOUT_MS, bodyTimeout: CDN_UPLOAD_TIMEOUT_MS });
    return fetch(url, { ...init, dispatcher: cdnPool });
  },
  global: (url, init) => fetch(url, init),
  resolve: (host) => lookupIps(host),
};

const VIA_NAME: Record<CdnVia, string> = { own: '独立连接', global: '原来那条连接' };

/** 上传地址解析到哪几个 IP（诊断用·最多等 3 秒、绝不抛）；是加速 / 代理软件的替身地址就点明。 */
async function whereTo(hostname: string): Promise<string> {
  let ips: string[] = [];
  try {
    ips = (await cdnNet.resolve(hostname)).slice(0, 4);
  } catch {
    /* 查不到就不带这一句（诊断不许连累报错本身） */
  }
  if (!ips.length) return '';
  return `（解析到 ${ips.join('、')}${ips.some(isFakeIp) ? '，其中有加速 / 代理软件的替身地址' : ''}）`;
}

/**
 * 把密文 POST 到 CDN，返回下载凭据（响应头 x-encrypted-param）。
 * ★自己跟转发（2026-09-26 云端真机：上传「成功」却没有下载凭据，本机从没遇到过）：平台会按来访机器把上传转给别的节点，
 *   按规矩自动跟转发时 POST 会被改成 GET、文件内容被丢掉——最后那一跳回 200 却没有凭据。这里不让它自动跟：遇到转发就把
 *   **同一份密文**照原样 POST 到新地址（只跟腾讯自家的 https 域名、最多 CDN_MAX_HOPS 跳）。
 * 拿不到凭据时，把平台回的原因（x-error-message）、回应里有哪些项（只列名字）、回应开头一段、回应多长、走的哪条连接、
 * 传到了哪个域名（解析到哪几个地址）写进报错，下一次一眼看出卡在哪。
 */
async function postToCdn(url: string, ciphertext: Buffer, via: CdnVia = 'own'): Promise<string> {
  let cur = url;
  const body = new Uint8Array(ciphertext);
  for (let hop = 0; ; hop++) {
    const res = await cdnNet[via](cur, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(CDN_UPLOAD_TIMEOUT_MS),
    });
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      const next = new URL(loc, cur);
      if (!isTencentHost(next)) throw new Error(`CDN 上传客户端错误：平台把上传转到了非腾讯的地址（${next.host}），没跟过去`);
      if (hop >= CDN_MAX_HOPS) throw new Error(`CDN 上传服务端错误：连续转发 ${hop + 1} 次还没落地`);
      log.info(`微信媒体：上传被平台转到另一个节点（${next.host}），照原样再传一次`);
      cur = next.toString();
      continue;
    }
    const said = res.headers.get('x-error-message') || '';
    // 4xx ＝ 客户端错误（参数/签名问题），重试无意义。
    if (res.status >= 400 && res.status < 500) throw new Error(`CDN 上传客户端错误 HTTP ${res.status}${said ? `（平台说：${said}）` : ''}`);
    if (res.status !== 200) throw new Error(`CDN 上传服务端错误 HTTP ${res.status}${said ? `（平台说：${said}）` : ''}`);
    const dp = res.headers.get('x-encrypted-param');
    if (dp) return dp;
    let text = '';
    try {
      text = await res.text();
    } catch {
      /* 读不到回应内容就不带 */
    }
    const head = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
    const names = [...res.headers.keys()].filter((k) => k !== 'set-cookie').slice(0, 24).join(',');
    const where = new URL(cur);
    throw new Error(
      `CDN 上传响应缺少 x-encrypted-param 头（HTTP 200${hop ? `，转发 ${hop} 次后` : ''}${said ? `；平台说：${said}` : ''}` +
        `；回应里有：${names || '（没有）'}${head ? `；回应开头：${head}` : ''}；回应 ${Buffer.byteLength(text)} 字节` +
        `；走${VIA_NAME[via]}；传到 ${where.host}${await whereTo(where.hostname)}）`,
    );
  }
}

/**
 * 上传一段字节到微信 CDN。
 * 返回下载引用（encrypt_query_param）+ aeskey(hex) + 明文/密文大小，供拼 media 用。
 * 失败抛错（由上层捕获回退文字）。token / aeskey / upload_param 全程不落日志。
 */
async function uploadToCdn(
  token: string,
  toUserId: string,
  buf: Buffer,
  mediaType: number,
): Promise<{ downloadParam: string; aeskey: Buffer; aeskeyHex: string; rawsize: number; filesize: number }> {
  const rawsize = buf.length;
  const rawfilemd5 = createHash('md5').update(buf).digest('hex');
  const filesize = aesEcbPaddedSize(rawsize);
  const filekey = randomBytes(16).toString('hex');
  const aeskey = randomBytes(16);

  // —— 第一步：getuploadurl 拿 upload_param ——
  const reqBody = {
    filekey,
    media_type: mediaType,
    to_user_id: toUserId,
    rawsize,
    rawfilemd5,
    filesize,
    no_need_thumb: true,
    aeskey: aeskey.toString('hex'),
    base_info: baseInfo(),
  };
  // 要上传地址这一步也重试（2026-09-26 云端真机：文件生成了却只能网页端下载——过去这一步一次不成就整份放弃，
  //   CDN 上传与发送两步早就会重试）：连不上 / 超时 / 5xx / 429 / 平台一时忙都再试；4xx 与「会话已过期」是确定性的，不白等。
  let data: (GetUploadUrlResp & Record<string, unknown>) | undefined;
  for (let attempt = 1; !data; attempt++) {
    try {
      const urlResp = await fetch(`${ilinkBaseFor(token)}/ilink/bot/getuploadurl`, {
        method: 'POST',
        headers: ilinkHeaders(token),
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(UPLOAD_URL_TIMEOUT_MS),
      });
      if (!urlResp.ok) {
        throw Object.assign(new Error(`getuploadurl HTTP ${urlResp.status}`), { retry: urlResp.status >= 500 || urlResp.status === 429 });
      }
      const d = (await urlResp.json()) as GetUploadUrlResp & Record<string, unknown>;
      if ((d.ret != null && d.ret !== 0) || (d.errcode != null && d.errcode !== 0)) {
        throw Object.assign(new Error(`getuploadurl ret=${d.ret ?? '-'} errcode=${d.errcode ?? '-'} errmsg=${d.errmsg || ''}`), { retry: d.ret !== -2 && d.errcode !== -14 });
      }
      data = d;
    } catch (e) {
      if ((e as { retry?: boolean }).retry === false || attempt >= UPLOAD_URL_TRIES) throw e;
      log.warn(`getuploadurl 第 ${attempt} 次没成（${(e as Error).message}），稍后重试`);
      await new Promise((r) => setTimeout(r, UPLOAD_URL_RETRY_MS));
    }
  }
  // 真机实测（2026-06）：getuploadurl 返回的是**完整上传 URL**，字段名 upload_full_url（直接 POST 到它）；
  // 老逆向参照里则是 upload_param（需拼 CDN_BASE）。两者都兼容：优先用 full url。
  const fullUrl = String(data.upload_full_url ?? data.uploadFullUrl ?? '').trim();
  const nested = (data.data ?? data.upload_info ?? data.result) as Record<string, unknown> | undefined;
  const pick = (o: Record<string, unknown> | undefined): string =>
    String(o?.upload_full_url ?? o?.upload_param ?? o?.uploadParam ?? o?.upload_url ?? o?.uploadUrl ?? o?.url ?? '') || '';
  const uploadParam = fullUrl || pick(data) || pick(nested);
  if (!uploadParam) {
    // 诊断：只记返回的字段名（不记值，避免泄露签名），便于真机定位真实结构。
    const keys = Object.keys(data).join(',');
    const nestedKeys = nested && typeof nested === 'object' ? Object.keys(nested).join(',') : '';
    log.warn(
      `getuploadurl 未取到 upload_param；顶层字段=[${keys}]${nestedKeys ? ` 嵌套字段=[${nestedKeys}]` : ''} ret=${data.ret ?? '-'}`,
    );
    throw new Error('getuploadurl 未返回 upload_param');
  }

  // —— 第二步：AES-128-ECB 加密后 POST 到 CDN，从响应头 x-encrypted-param 取下载引用 ——
  const ciphertext = encryptAesEcb(buf, aeskey);
  // upload_full_url 已是含签名参数的完整上传地址，直接 POST；老参照的 upload_param 则拼 CDN_BASE。
  const classicUrl = (p: string): string => `${CDN_BASE}/upload?encrypted_query_param=${encodeURIComponent(p)}&filekey=${encodeURIComponent(filekey)}`;
  const cdnUrl = fullUrl ? uploadParam : classicUrl(uploadParam);

  // 传一次＝先走独立连接；仍是「200 却没凭据」就换原来那条连接再传（两条都试过才算这一次没成）。
  const sendOnce = async (url: string): Promise<string> => {
    try {
      return await postToCdn(url, ciphertext, 'own');
    } catch (e) {
      if (!(e instanceof Error) || !e.message.includes('x-encrypted-param')) throw e;
      log.warn('微信媒体：独立连接传上去没拿到下载凭据，换原来那条连接再传一次');
      try {
        return await postToCdn(url, ciphertext, 'global');
      } catch (e2) {
        throw new Error(`${e.message}；换原来那条连接再传也没成：${(e2 as Error).message}`);
      }
    }
  };

  let downloadParam: string | undefined;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= CDN_UPLOAD_RETRIES && !downloadParam; attempt++) {
    try {
      downloadParam = await sendOnce(cdnUrl);
    } catch (e) {
      lastErr = e;
      // 客户端错误（4xx / 被转到非腾讯地址）不重试；两条连接都「200 却没凭据」是确定性的（云端同一个文件三传三空），
      //   同一个地址再传也一样——不白白重传整份文件，直接去试老式地址。
      if (e instanceof Error && e.message.includes('客户端错误')) throw e;
      if (e instanceof Error && e.message.includes('x-encrypted-param')) break;
    }
  }
  // 完整上传地址传上去了却拿不到下载凭据（2026-09-26 云端真机「CDN 上传响应缺少 x-encrypted-param 头」）：
  //   平台同时给了老式上传参数时，按老式地址再传一次——几条路都试过才算没办法。
  const classicParam = String(data.upload_param ?? data.uploadParam ?? nested?.upload_param ?? nested?.uploadParam ?? '').trim();
  if (!downloadParam && fullUrl && classicParam && lastErr instanceof Error && lastErr.message.includes('x-encrypted-param')) {
    try {
      downloadParam = await sendOnce(classicUrl(classicParam));
      log.info('微信媒体：完整上传地址没给下载凭据，已改用老式上传地址传成');
    } catch (e) {
      lastErr = new Error(`${lastErr.message}；改用老式上传地址也没成：${(e as Error).message}`);
    }
  }
  if (!downloadParam) {
    if (lastErr instanceof Error && lastErr.message.includes('x-encrypted-param')) {
      // 诊断收尾：平台给的是哪种上传地址、这个账号连的是哪个业务服务地址（只写域名）。
      const src = ilinkBaseSource(token);
      throw new Error(
        `${lastErr.message}；上传地址：${fullUrl ? `平台给的完整地址${classicParam ? '（也给了老式参数）' : '（没给老式参数）'}` : '老式参数拼的地址'}` +
          `；业务服务地址：${new URL(ilinkBaseFor(token)).host}` +
          `${src === 'given' ? '（登录时平台给的）' : src === 'none' ? '（默认：登录时平台没给别的地址）' : '（默认：这个账号是旧版登录的、没记下平台给的地址，重新扫码登录一次会记下）'}`,
      );
    }
    throw lastErr instanceof Error ? lastErr : new Error(`CDN 上传失败（已重试 ${CDN_UPLOAD_RETRIES} 次）`);
  }

  return { downloadParam, aeskey, aeskeyHex: aeskey.toString('hex'), rawsize, filesize };
}

/**
 * media.aes_key 字段编码：**发送端图片/视频/文件统一** base64(16 字节 key 的 32 字符 hex 文本)。
 * 依据 photon-hq 发送端 send.ts——sendImage/sendVideo/sendFile 的 aes_key 全是
 * `Buffer.from(aeskeyHex).toString('base64')`（hex 文本再 base64），并非按媒体类型区分。
 * （注：parseAesKey 那套"图片用 base64(16 字节)"是**接收**端解析他人消息用的，与发送端无关；
 *  早前误用它给图片做 base64(16 字节)，导致真机文档正常、图片灰框打不开——已纠正为统一 hex。）
 */
function aesKeyField(aeskeyHex: string): string {
  return Buffer.from(aeskeyHex, 'utf-8').toString('base64');
}

/**
 * 上传图片字节并构造 image_item（可直接塞进 sendmessage item_list）。
 * 失败抛错，由调用方回退文字。buf 为图片原始字节（PNG/JPEG 等）。
 */
export async function uploadAndBuildImageItem(token: string, toUserId: string, buf: Buffer): Promise<MediaItem> {
  const up = await uploadToCdn(token, toUserId, buf, UPLOAD_MEDIA_IMAGE);
  log.info(`微信媒体：图片已上传 CDN（${up.rawsize} 字节），开始发送`);
  return {
    type: ITEM_TYPE_IMAGE,
    image_item: {
      media: {
        encrypt_query_param: up.downloadParam,
        aes_key: aesKeyField(up.aeskeyHex),
        encrypt_type: 1,
      },
      mid_size: up.filesize,
    },
  };
}

/**
 * 上传文件字节并构造 file_item（可直接塞进 sendmessage item_list）。
 * 失败抛错，由调用方回退文字。fileName 用于微信里显示的附件名。
 */
export async function uploadAndBuildFileItem(
  token: string,
  toUserId: string,
  buf: Buffer,
  fileName: string,
): Promise<MediaItem> {
  const up = await uploadToCdn(token, toUserId, buf, UPLOAD_MEDIA_FILE);
  log.info(`微信媒体：文件已上传 CDN（${up.rawsize} 字节），开始发送`);
  return {
    type: ITEM_TYPE_FILE,
    file_item: {
      media: {
        encrypt_query_param: up.downloadParam,
        aes_key: aesKeyField(up.aeskeyHex),
        encrypt_type: 1,
      },
      file_name: fileName,
      // len 为**明文**字节大小（字符串），与参照一致。
      len: String(up.rawsize),
    },
  };
}

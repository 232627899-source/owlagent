/**
 * 微信 iLink 协议客户端（域名 ilinkai.weixin.qq.com）——净室实现：照 iLink HTTP/JSON 协议**直接调用**，
 * 不依赖 OpenClaw 运行时（已实测 get_bot_qrcode 匿名可取码、返回 ret:0 + 二维码链接）。
 *
 * 用途：外部通道·个人微信的"扫码登录"——取登录二维码（返回 liteapp.weixin.qq.com 链接，前端渲染成二维码图
 * 给用户扫）→ 轮询扫码状态 → 登录成功拿到账号 token（后续收发消息用）。
 */
import { acceptIlinkBase } from './wechat-text.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('wechat-ilink');
const ILINK_BASE = 'https://ilinkai.weixin.qq.com';
const BOT_TYPE = '3';

export interface WeixinQr {
  /** 二维码标识（轮询扫码状态用）。 */
  qrcode: string;
  /** 二维码内容链接（前端渲染成二维码图给用户扫）。 */
  qrcodeUrl: string;
}

/** 取登录二维码：POST ilink/bot/get_bot_qrcode（首次 local_token_list 传空）。 */
export async function fetchWeixinQrcode(localTokens: string[] = []): Promise<WeixinQr> {
  const res = await fetch(`${ILINK_BASE}/ilink/bot/get_bot_qrcode?bot_type=${BOT_TYPE}`, {
      signal: AbortSignal.timeout(30000),
      // ★超时兜底（2026-08-30 全链补齐·防挂起连接堵死通道队列）
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ local_token_list: localTokens }),
  });
  if (!res.ok) throw new Error(`微信取码失败：HTTP ${res.status}`);
  const data = (await res.json()) as { ret?: number; qrcode?: string; qrcode_img_content?: string };
  if (data.ret !== 0 || !data.qrcode || !data.qrcode_img_content) {
    throw new Error('微信取码失败：响应异常');
  }
  return { qrcode: data.qrcode, qrcodeUrl: data.qrcode_img_content };
}

export type WeixinLoginPhase = 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'error';
export interface WeixinLoginStatus {
  phase: WeixinLoginPhase;
  token?: string;
  nickname?: string;
  /** 平台给这个账号的业务服务地址（只收腾讯自家的 https 地址；没给或认不出就没有这一项＝用默认地址）。 */
  baseUrl?: string;
}

/**
 * 轮询扫码状态：GET ilink/bot/get_qrcode_status（长轮询，约 35s）。
 * 协议字段对齐专门的 iLink SDK `weixin-ilink`（crazynomad/weixin-ilink，零依赖 iLink 客户端）：
 *   - **必带请求头 `iLink-App-ClientVersion: 1`**（缺它会导致状态轮询失败/扫码后一直不确认——本次修复点）；
 *   - 响应 status ∈ wait / scaned / confirmed / expired；confirmed 时带 bot_token / ilink_bot_id / ilink_user_id / baseurl。
 * 未命中按"仍在等待"处理，由前端继续递归轮询。
 */
export async function pollWeixinStatus(qrcode: string): Promise<WeixinLoginStatus> {
  let data: Record<string, unknown>;
  try {
    // iLink 长轮询未扫码时挂起约 35s；30s 超时（略短于 iLink）后返回 waiting，让前端继续递归轮询。
    const res = await fetch(`${ILINK_BASE}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json', 'iLink-App-ClientVersion': '1' },
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) return { phase: 'waiting' };
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    // 超时或网络错误：视为仍在等待，由前端继续轮询，而不是中断报错。
    return { phase: 'waiting' };
  }
  // confirmed：SDK 以 bot_token + ilink_bot_id 为登录成功凭据；昵称无此字段，回退用 ilink_user_id 作展示。
  const token = (data.bot_token ?? data.token) as string | undefined;
  const st = String(data.status ?? data.state ?? data.qrcode_status ?? '').toLowerCase();
  if (st === 'confirmed' || token) {
    // 业务服务地址：协议约定与默认地址不同时以平台给的为准；只收腾讯自家的 https 地址（口令只往腾讯送）。
    const rawBase = data.baseurl ?? data.base_url ?? data.baseUrl;
    const baseUrl = acceptIlinkBase(rawBase);
    if (!baseUrl && typeof rawBase === 'string' && rawBase.trim()) {
      let host = '（认不出的地址）';
      try {
        host = new URL(rawBase.trim()).host || host;
      } catch {
        /* 认不出就照上面那句说 */
      }
      log.warn(`微信登录：平台给的服务地址不是腾讯自家的 https 地址（${host}），没有采用、仍用默认地址`);
    }
    return {
      phase: 'confirmed',
      token,
      nickname: (data.nickname ?? data.nick_name ?? data.ilink_user_id) as string | undefined,
      ...(baseUrl ? { baseUrl } : {}),
    };
  }
  if (/expire|invalid|timeout/.test(st)) return { phase: 'expired' };
  if (/scan/.test(st)) return { phase: 'scanned' };
  return { phase: 'waiting' };
}

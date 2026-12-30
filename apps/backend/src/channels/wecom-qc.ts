/**
 * 企业微信·AI快连「扫码取码」协议客户端（官方 work.weixin.qq.com/ai/qc，净室裸实现·零依赖）。
 *
 * 已对官方端点真机探测反推协议（2026-06，匿名 GET 可取码）：
 *  - 取码：GET /ai/qc/generate?source=<agentName>
 *      → { data: { scode, auth_url } }
 *      （auth_url = https://work.weixin.qq.com/ai/qc/c?s=<scode>&...，渲染成二维码给用户扫；scode 用于轮询）
 *  - 轮询：GET /ai/qc/query_result?scode=<scode>
 *      → { data: { status, ... } }（status="init" 未扫；扫码确认后 status 变更并带回 bot 凭据）
 *      （注意：参数名是 scode；用 ?s= 会回 errCode -30001 参数错误）
 *
 * source 只是 agent 名占位（企业微信官方协议，与 OpenClaw 产品无关、可任意命名）——本系统用 'owlagent'。
 * 取到 bot 凭据(bot_id/secret)后交给 wecom-gateway 的官方 openws 长连接收发。
 * 净室：work.weixin.qq.com 国产域名 → 全局 fetch 直连（不走代理，合 08#3）；secret 绝不落日志。
 *
 * ⚠️ 成功响应的确切字段（status 的成功值 + 凭据字段名）需真机扫码一次才能确认——本模块对 query_result 原始响应
 *    做「按多种常见字段名兜底提取 + 原始响应入日志」，首次真机扫码即可据日志精确校准（个人微信 ilink 同款做法）。
 */
import { createLogger } from '../core/logger.js';

const log = createLogger('wecom-qc');
const QC_BASE = 'https://work.weixin.qq.com/ai/qc';
/** 浏览器式 UA（探测时 curl 默认 UA 可取码；显式给一个稳妥）。 */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

export interface WecomQrcode {
  /** 轮询用会话码。 */
  scode: string;
  /** 二维码内容链接（前端渲染成二维码，用户用企业微信扫）。 */
  authUrl: string;
}

/** 取登录二维码：GET /ai/qc/generate?source=…（匿名）。失败抛错（不含敏感信息）。 */
export async function fetchWecomQrcode(source = 'owlagent'): Promise<WecomQrcode> {
  const res = await fetch(`${QC_BASE}/generate?source=${encodeURIComponent(source)}`, {
    method: 'GET',
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(30000), // ★超时兜底（2026-08-30 全链补齐·防挂起连接堵死登录流程）
  });
  if (!res.ok) throw new Error(`企微取码失败：HTTP ${res.status}`);
  const data = (await res.json()) as { data?: { scode?: string; auth_url?: string } };
  const scode = data.data?.scode;
  const authUrl = data.data?.auth_url;
  if (!scode || !authUrl) throw new Error('企微取码失败：响应缺少 scode/auth_url');
  return { scode, authUrl };
}

export type WecomScanPhase = 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'error';
export interface WecomScanStatus {
  phase: WecomScanPhase;
  /** confirmed 时带回的机器人凭据（字段名按多种兜底提取；真机校准）。 */
  botId?: string;
  secret?: string;
  nickname?: string;
}

/** 从任意对象里按多种常见键名找第一个非空字符串值（凭据/状态字段名兜底）。 */
function pick(obj: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v) return v;
  }
  return undefined;
}

/**
 * 轮询扫码状态：GET /ai/qc/query_result?scode=…。
 * status="init" → waiting；扫码中 → scanned；确认(带凭据/成功状态) → confirmed(+botId/secret)；过期/失败 → expired/error。
 * 对原始 data 做日志（首次真机扫码确认成功字段后据此精确校准）。
 */
export async function pollWecomScan(scode: string): Promise<WecomScanStatus> {
  let body: { data?: Record<string, unknown>; errCode?: number; result?: Record<string, unknown> };
  try {
    const res = await fetch(`${QC_BASE}/query_result?scode=${encodeURIComponent(scode)}`, {
      method: 'GET',
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return { phase: 'waiting' };
    body = (await res.json()) as typeof body;
  } catch {
    return { phase: 'waiting' }; // 超时/网络抖动当等待，前端继续轮询
  }
  const d = body.data || {};
  const status = String(pick(d, ['status', 'state', 'scan_status']) ?? '').toLowerCase();
  // 真机校准（2026-06-13 日志确认）：成功响应为 {status:"success", bot_info:{botid, secret}}——
  // 凭据嵌套在 bot_info 下（key 为小写 botid）。优先从 bot_info 取，再回退顶层（防协议变动）。
  const bi = d.bot_info && typeof d.bot_info === 'object' ? (d.bot_info as Record<string, unknown>) : {};
  const botId =
    pick(bi, ['botid', 'bot_id', 'botId', 'ai_bot_id', 'aibotid']) ??
    pick(d, ['bot_id', 'botid', 'botId', 'ai_bot_id', 'aibotid']);
  const secret =
    pick(bi, ['secret', 'bot_secret', 'botSecret', 'bot_token', 'token']) ??
    pick(d, ['secret', 'bot_secret', 'botSecret', 'bot_token', 'token']);
  const nickname =
    pick(bi, ['nickname', 'nick_name', 'name', 'corp_name']) ??
    pick(d, ['nickname', 'nick_name', 'name', 'corp_name']);

  if (botId && secret) {
    log.info(`企微扫码确认（取得凭据）：status=${status} bot=${botId.slice(0, 6)}…`);
    return { phase: 'confirmed', botId, secret, nickname };
  }
  // 记录非 init 的原始响应，供真机校准成功字段（绝不打印 secret——此分支尚无凭据）。
  if (status && status !== 'init' && status !== 'wait' && status !== 'waiting') {
    log.info(`企微轮询 status=${status} 原始data=${JSON.stringify(d).slice(0, 300)}`);
  }
  // status=success 但凭据缺失 → 不当作 confirmed（避免存空凭据），落日志便于排查。
  if (/expire|invalid|timeout|fail|error/.test(status)) return { phase: 'expired' };
  if (/scan|confirm|success/.test(status)) return { phase: 'scanned' }; // 已扫待确认（或确认中但凭据未到）
  return { phase: 'waiting' };
}

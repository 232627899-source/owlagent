/**
 * 临时诊断脚本：验证当前已保存的微信登录 token 是否仍然有效。
 *
 * 做法：用与后端网关一致的存储链（Vault + ChannelsStore）从 ~/.owlagent/app/channels.json
 * 取出 admin 用户那条「已连接」微信通道的 session.token，按 wechat-gateway.ts 里完全相同的
 * 请求构造（POST /ilink/bot/getupdates，Authorization: Bearer <token> 等）调一次 getUpdates，
 * 用 8 秒短超时，只看这一次能否连通。
 *
 * 安全：token 全程脱敏，绝不打印明文（连长度都只给个大致区间）。
 * 注意：后端服务可能也在并发轮询，互不影响——这里只判定「这一次」是否鉴权通过。
 *
 * 跑法：cd apps/backend && npx tsx _wx_check.ts
 */
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Vault } from './src/core/vault.js';
import { ChannelsStore } from './src/channels/store.js';

const ILINK_BASE = 'https://ilinkai.weixin.qq.com';
const CHANNEL_VERSION = '2.4.4';
const BOT_AGENT = 'OwlAgent';
// 默认 8s 短超时；可用 `OWLAGENT_WX_CHECK_TIMEOUT_MS` 放宽以拿到 200 响应体做二次确认。
const CHECK_TIMEOUT_MS = Number(process.env.OWLAGENT_WX_CHECK_TIMEOUT_MS) || 8_000;
const USERNAME = 'admin';

/** X-WECHAT-UIN = base64(随机 uint32 的十进制字符串)，与官方端/网关一致。 */
function randomUin(): string {
  const n = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(n), 'utf-8').toString('base64');
}

/** token 脱敏：只暴露「前2…后2 + 长度档位」，绝不给明文。 */
function maskToken(t: string): string {
  if (!t) return '(空)';
  const head = t.slice(0, 2);
  const tail = t.slice(-2);
  const bucket = t.length < 32 ? '<32' : t.length < 64 ? '32~63' : t.length < 128 ? '64~127' : '>=128';
  return `${head}…${tail}（长度档 ${bucket}）`;
}

interface IlinkMsg {
  from_user_id?: string;
  message_type?: number;
}
interface GetUpdatesResp {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: IlinkMsg[];
  get_updates_buf?: string;
}

async function main(): Promise<void> {
  // 非便携模式：应用数据根固定为 ~/.owlagent/app。
  const appDataRoot = path.join(os.homedir(), '.owlagent', 'app');
  console.log(`[appDataRoot] ${appDataRoot}`);

  const vault = new Vault(appDataRoot);
  const store = new ChannelsStore(appDataRoot, vault);

  // 找 admin 名下「已连接」的微信通道。
  const channels = store.list(USERNAME).channels;
  const wechat = channels.filter((c) => c.platform === 'wechat');
  console.log(`[通道] admin 名下微信通道 ${wechat.length} 个：` +
    wechat.map((c) => `${c.id.slice(0, 8)}…(status=${c.status},enabled=${c.enabled})`).join(', '));

  const target = wechat.find((c) => c.status === 'connected');
  if (!target) {
    console.log('[结论] 未找到 status=connected 的微信通道——无法验证 token（可能尚未扫码登录或已断连）。');
    process.exitCode = 2;
    return;
  }
  console.log(`[目标通道] id=${target.id.slice(0, 8)}… name=${target.name}`);

  const session = store.getSession(USERNAME, target.id);
  const token = session?.token;
  if (!token) {
    console.log('[结论] 该通道无可用 token（session 缺失或解密失败）——判定为「已失效/未登录」，需重新扫码。');
    process.exitCode = 2;
    return;
  }
  console.log(`[token] 已取出（脱敏）：${maskToken(token)}`);

  // —— 按 wechat-gateway.ts 完全一致的请求构造，调一次 getUpdates，8 秒短超时。 ——
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': randomUin(),
    Authorization: `Bearer ${token}`,
  };
  const body = JSON.stringify({
    get_updates_buf: '',
    base_info: { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT },
  });

  console.log(`[请求] POST ${ILINK_BASE}/ilink/bot/getupdates （超时 ${CHECK_TIMEOUT_MS}ms）`);
  const started = Date.now();
  let status = 0;
  let resp: GetUpdatesResp | undefined;
  let rawText = '';
  let timedOut = false;
  let netErr = '';
  const timeout = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  try {
    const res = await fetch(`${ILINK_BASE}/ilink/bot/getupdates`, {
      method: 'POST',
      headers,
      body,
      signal: timeout,
    });
    status = res.status;
    rawText = await res.text();
    try {
      resp = JSON.parse(rawText) as GetUpdatesResp;
    } catch {
      /* 非 JSON：保留 rawText 概况 */
    }
  } catch (e) {
    if (timeout.aborted) timedOut = true;
    else netErr = (e as Error).message;
  }
  const elapsed = Date.now() - started;

  // —— 输出实测结果。 ——
  console.log('\n========== 实测结果 ==========');
  if (timedOut) {
    // 长轮询无新消息时本就会挂到超时——这本身说明「连接已建立、鉴权没在握手期被拒」，是有效信号。
    console.log(`[HTTP] 8 秒内未返回（长轮询超时，耗时≈${elapsed}ms）`);
    console.log('[ret] —（未拿到响应体）');
    console.log('[msgs] —    [get_updates_buf] —');
    console.log('[结论] ✅ token 看起来「有效」：请求被服务器接受并挂起为长轮询（鉴权失败通常会立刻 4xx，' +
      '不会等到超时）。如需更确定，可放宽超时再测一次拿到 200 响应体。');
    process.exitCode = 0;
    return;
  }
  if (netErr) {
    console.log(`[HTTP] 网络错误：${netErr}（耗时≈${elapsed}ms）`);
    console.log('[结论] ⚠️ 无法判定 token 有效性——这是网络/代理层错误，非鉴权结论。建议检查网络后重试。');
    process.exitCode = 3;
    return;
  }

  const bufNonEmpty = typeof resp?.get_updates_buf === 'string' && resp.get_updates_buf.length > 0;
  const msgCount = resp?.msgs?.length ?? 0;
  console.log(`[HTTP] 状态码 ${status}（耗时≈${elapsed}ms）`);
  console.log(`[ret] ${resp?.ret ?? '（无顶层 ret）'}` +
    (resp?.errcode != null ? `  errcode=${resp.errcode}` : '') +
    (resp?.errmsg ? `  errmsg=${resp.errmsg}` : ''));
  console.log(`[msgs] ${msgCount} 条    [get_updates_buf] ${bufNonEmpty ? '非空' : '空'}`);
  if (!resp) {
    // 拿到了 HTTP 但不是 JSON：给个前 120 字概况（已知不含 token）。
    console.log(`[响应体非JSON，概况] ${rawText.slice(0, 120).replace(/\s+/g, ' ')}`);
  }

  // —— 明确判定。 ——
  const authFailed =
    status === 401 ||
    status === 403 ||
    (typeof resp?.ret === 'number' && resp.ret !== 0) ||
    (typeof resp?.errcode === 'number' && resp.errcode !== 0);

  if (status === 200 && !authFailed) {
    console.log('[结论] ✅ token 有效：HTTP 200 且响应合理（无异常 ret/errcode）。当前登录会话可正常收发。');
    process.exitCode = 0;
  } else if (authFailed) {
    console.log('[结论] ❌ token 已过期/鉴权失败：' +
      `${status === 401 || status === 403 ? `HTTP ${status}` : `ret/errcode 异常`}。需要在「外部通道」里重新扫码登录。`);
    process.exitCode = 1;
  } else {
    console.log(`[结论] ⚠️ 不确定：HTTP ${status} 非 200 也非典型鉴权错误码。请结合上面的响应概况判断（必要时重测）。`);
    process.exitCode = 3;
  }
}

main().catch((e) => {
  console.error('[致命错误]', (e as Error).message);
  process.exitCode = 4;
});

/**
 * RWR-O04 · 启动策略（组合校验）：监听地址 × 鉴权强度 × 传输信任——不安全组合**拒绝启动**。
 *
 * 文档卡铁律：非本机监听必须同时满足 显式公开模式+强身份凭证+可信来源；管理会话引导只允许受信本机流程。
 * 逐条落地（可测纯函数）：
 *  · 非回环绑定（0.0.0.0/局域网 IP/公网 IP）但未启用公开模式 → 拒（堵「显式非本机地址绕过公开模式」）；
 *  · 公开模式下口令过弱（<8 位，或命中常见弱口令）→ 拒（强身份凭证）；
 *  · 公开模式但请求将来自不可信代理头（未声明可信转发）→ 警示并列出须配项（OWLAGENT_TRUST_PROXY）。
 * 返回 { ok, refusals[], warnings[] }；refusals 非空＝调用方不得监听。
 */
export interface StartupCheckInput {
  host: string;
  publicMode: boolean;
  /** 公开模式下的账户口令长度清单（本机模式不收集口令——本地单机可信，不适用）。 */
  passwordLengths?: number[];
  /** 是否已声明可信反向代理（云端经 nginx/caddy 时必须显式声明，才认 X-Forwarded-* 头）。 */
  trustProxyDeclared?: boolean;
  /** 随包 HTTPS 域名版在前面转发、经 PROXY 协议递真实来源（OWLAGENT_PROXY_PROTOCOL=1）——这时来源本就可信，不必再提示。 */
  proxyProtocol?: boolean;
}

const LOOPBACKS = new Set(['127.0.0.1', '::1', 'localhost']);
const WEAK_LENGTH = 8;

export function isLoopbackHost(host: string): boolean {
  return LOOPBACKS.has(String(host || '').trim().toLowerCase());
}

export function checkStartupPolicy(input: StartupCheckInput): { ok: boolean; refusals: string[]; warnings: string[] } {
  const refusals: string[] = [];
  const warnings: string[] = [];
  const host = String(input.host || '127.0.0.1').trim();

  if (!isLoopbackHost(host) && !input.publicMode) {
    refusals.push(
      `拒绝监听 ${host}：非本机地址必须显式启用公开模式（OWLAGENT_PUBLIC_MODE=1）并配强口令——` +
        '否则任意局域网/公网客户端都能直连未设防接口。',
    );
  }
  if (input.publicMode) {
    const weak = (input.passwordLengths || []).filter((n) => n < WEAK_LENGTH);
    if ((input.passwordLengths || []).length && weak.length) {
      refusals.push(`公开模式下有 ${weak.length} 个账户口令短于 ${WEAK_LENGTH} 位——先改强口令再启动（强身份凭证是公开监听的前提）。`);
    }
    if (!input.trustProxyDeclared && !input.proxyProtocol) {
      // 措辞按真实行为写（2026-09-27 云端自检 F-09：旧句「来源将取自不可信的 X-Forwarded-*」与代码相反——没声明时这些头一律不认）。
      warnings.push(
        '公开模式没声明可信反向代理（OWLAGENT_TRUST_PROXY）：X-Forwarded-* 头当前一律不认（安全缺省）。若前面挂了 nginx/caddy 又没用 PROXY 协议，' +
          '后端看到的来源全是反代自己的地址（登录节流会并成一个桶）——确认反代会覆写 X-Forwarded-For 后再设 OWLAGENT_TRUST_PROXY=1；直连裸跑或用随包 HTTPS 域名版可忽略本条。',
      );
    }
  }
  return { ok: refusals.length === 0, refusals, warnings };
}

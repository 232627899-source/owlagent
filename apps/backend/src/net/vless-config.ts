export interface VlessConfig {
  uuid: string;
  host: string;
  port: number;
  name: string;
  encryption: string;
  security: string;
  type: string;
  /** security=tls 时的 SNI（缺省用服务器地址）。 */
  sni?: string;
}

/** 解析 vless://uuid@host:port?query#name（支持纯 TCP 无加密与 TLS 安全层；其余形态返回 error 如实说明）。 */
export function parseVlessUri(uri: string): { ok: true; config: VlessConfig } | { ok: false; error: string } {
  const raw = (uri || '').trim();
  const m = raw.match(/^vless:\/\/([0-9a-fA-F-]{36})@([a-zA-Z0-9._-]+|\[[0-9a-fA-F:]+\]):(\d{1,5})(?:\?([^#]*))?(?:#(.*))?$/);
  if (!m) return { ok: false, error: '配置格式不对——形如 vless://uuid@地址:端口?参数#备注' };
  const q = new URLSearchParams(m[4] || '');
  const cfg: VlessConfig = {
    uuid: m[1].toLowerCase(),
    host: m[2].replace(/^\[|\]$/g, ''),
    port: Number(m[3]),
    name: m[5] ? decodeURIComponent(m[5]) : `${m[2]}:${m[3]}`,
    encryption: (q.get('encryption') || 'none').toLowerCase(),
    security: (q.get('security') || 'none').toLowerCase(),
    type: (q.get('type') || 'tcp').toLowerCase(),
    sni: q.get('sni') || undefined,
  };
  if (!(cfg.port > 0 && cfg.port <= 65535)) return { ok: false, error: '端口不对' };
  if (cfg.encryption !== 'none') return { ok: false, error: `暂不支持 encryption=${cfg.encryption} 的加密形态（目前只支持无加密 none）` };
  if (cfg.security !== 'none' && cfg.security !== 'tls') return { ok: false, error: `暂不支持 security=${cfg.security}（Vision/REALITY 等安全层）——目前支持 none（无安全层）与 tls` };
  if (cfg.type !== 'tcp') return { ok: false, error: `暂不支持 type=${cfg.type}（ws/grpc 等传输）——目前只支持纯 TCP` };
  return { ok: true, config: cfg };
}

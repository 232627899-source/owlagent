/**
 * 系统体检摘录的打码（2026-09-27）：交给 AI 看的日志行 / 回执片段，先过日志同一把密钥尺（core/logger.redact），
 * 再把手机号（11 位 1[3-9] 开头、独立成段）打成「138****8000」，邮箱只留首字与域名。只打码、不删行——排障信息不连坐。
 */
import { redact } from '../core/logger.js';

const MOBILE = /(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g;
const EMAIL = /([A-Za-z0-9])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

export function maskForCheckup(text: string, max = 200): string {
  const s = redact(String(text ?? '')).replace(MOBILE, '$1****$2').replace(EMAIL, '$1***@$2').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

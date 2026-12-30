/**
 * RWR-R08 · IngressTicket 接入凭据（用户 2026-08-15《插件页面优化》文档）：
 * 工作被**持久接受**的那一刻立即写凭据（先写盘再响应客户端）——进程随后立刻崩溃，
 * 重启后凭据仍在、Work 可被发现并查询状态。绝不「响应了但没落盘」。
 *
 * 合同：
 *  · issue({workId, username, convId, kind, payload 摘要}) → IngressTicket（含 ticketId + 校验和）
 *  · 持久化在 <数据根>/ingress-tickets/<YYYY-MM-DD>.ndjson（按天滚动·仅追加）
 *  · find(workId) / findByUser(username, since) 重启后可查
 *  · 凭据永不删除（审计轨迹）；过期清理由外部策略管
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createLogger } from '../core/logger.js';

const log = createLogger('ingress-ticket');

function dayOffset(now: number, days: number): number {
  const date = new Date(now);
  date.setDate(date.getDate() - days);
  return date.getTime();
}

export interface IngressTicket {
  ticketId: string;
  workId: string;
  username: string;
  convId?: string;
  kind: string; // 'chat' | 'scheduled' | 'channel' | 'manual'
  payloadDigest: string; // sha256 前 32 位（不存完整内容·防泄密）
  acceptedAt: number; // Unix 毫秒
  checksum: string; // 本条记录的 sha256 前 16 位（完整性校验）
}

export class IngressTicketStore {
  private readonly dir: string;
  constructor(appDataRoot: string) {
    this.dir = path.join(appDataRoot, 'ingress-tickets');
  }

  private fileFor(ts: number): string {
    const d = new Date(ts);
    const p = (n: number): string => String(n).padStart(2, '0');
    return path.join(this.dir, `tickets-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.ndjson`);
  }

  /** 计算一条记录的校验和（不含 checksum 字段自身）。 */
  private checksumOf(t: Omit<IngressTicket, 'checksum'>): string {
    return createHash('sha256').update(JSON.stringify(t)).digest('hex').slice(0, 16);
  }

  /**
   * 接受工作：**先持久写凭据、再返回**（调用方拿到返回值才能响应客户端）。
   * 写失败 → 抛错（调用方据此返回 5xx——绝不「接受了但没凭据」）。
   */
  issue(input: { workId: string; username: string; convId?: string; kind: string; payloadDigest?: string }): IngressTicket {
    const base: Omit<IngressTicket, 'checksum'> = {
      ticketId: 'ing_' + randomBytes(8).toString('hex'),
      workId: input.workId,
      username: input.username,
      convId: input.convId,
      kind: input.kind,
      payloadDigest: input.payloadDigest || '',
      acceptedAt: Date.now(),
    };
    const ticket: IngressTicket = { ...base, checksum: this.checksumOf(base) };
    const file = this.fileFor(ticket.acceptedAt);
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(file, JSON.stringify(ticket) + '\n'); // 仅追加
    log.info(`IngressTicket ${ticket.ticketId} work=${ticket.workId} user=${ticket.username} kind=${ticket.kind}`);
    return ticket;
  }

  /** 按天读凭据（启动时扫描最近 N 天）：校验和不过的行隔离标记。 */
  private readDay(file: string): Array<IngressTicket | { damaged: true; line: string }> {
    try {
      const raw = fs.readFileSync(file, 'utf-8');
      return raw
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => {
          try {
            const t = JSON.parse(l) as IngressTicket;
            const { checksum, ...rest } = t;
            if (this.checksumOf(rest) !== checksum) return { damaged: true, line: l };
            return t;
          } catch {
            return { damaged: true, line: l };
          }
        });
    } catch {
      return [];
    }
  }

  /** 按 workId 查（重启后 Work 可发现）。扫描最近 days 天。 */
  find(workId: string, days = 7): IngressTicket | undefined {
    for (let i = 0; i < days; i++) {
      const ts = dayOffset(Date.now(), i);
      const items = this.readDay(this.fileFor(ts));
      for (const it of items) {
        if (!('damaged' in it) && it.workId === workId) return it;
      }
    }
    return undefined;
  }

  /**
   * 按用户查（列表/审计）。**新的在前。**
   *
   * 只按 acceptedAt 排是不够的：那是毫秒，同一毫秒里连着发两条票并不罕见（2026-09-10 全量并发跑时
   * 真撞上了——两条票时间戳相同，「新的在前」当场断错）。时间戳并列时 Array.sort 是稳定的，
   * 会保住读入顺序，而同一份日档里的读入顺序是**从旧到新**（每天一份 ndjson，逐行追加写），
   * 于是并列的那两条正好排反。所以并列时按读入次序**倒着**排。
   * 跨天不受影响也不需要考虑：时间戳并列只可能发生在同一毫秒，也就必然是同一份日档，
   * 而日档内的追加顺序就是时间顺序，后写的那条一定更新。
   * 这不只是让测试稳——用户翻自己的记录时，同一毫秒的两条本来也在反着显示。
   */
  findByUser(username: string, sinceMs: number, days = 7): IngressTicket[] {
    const out: Array<{ it: IngressTicket; seq: number }> = [];
    let seq = 0;
    for (let i = 0; i < days; i++) {
      const ts = dayOffset(Date.now(), i);
      for (const it of this.readDay(this.fileFor(ts))) {
        if (!('damaged' in it) && it.username === username && it.acceptedAt >= sinceMs) out.push({ it, seq: seq++ });
      }
    }
    return out
      .sort((a, b) => (b.it.acceptedAt - a.it.acceptedAt) || (b.seq - a.seq))
      .map((x) => x.it);
  }

  /** 损坏行统计（启动健康检查用）。 */
  countDamaged(days = 1): number {
    let n = 0;
    for (let i = 0; i < days; i++) {
      const ts = dayOffset(Date.now(), i);
      for (const it of this.readDay(this.fileFor(ts))) if ('damaged' in it) n++;
    }
    return n;
  }
}

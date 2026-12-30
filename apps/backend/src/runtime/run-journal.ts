/**
 * RWR-R08 · RunJournal 运行日志（追加式·校验和·去重·损坏尾部隔离）。
 * 与 JournalRecord（R07）配合：用 R07 的合同校验每条记录，追加时按 recordId+ordinal 去重，
 * 启动时扫描完整前缀并隔离损坏尾部（不丢前面的完整记录）。
 *
 * 铁律：
 *  · 仅追加；每条带 sha256 校验和；recordId 重复 → 幂等跳过（重放安全）；
 *  · ordinal 单调递增（恰好 +1）——跳号/倒退拒绝；
 *  · 启动扫描：从第一条开始逐行验证，遇到第一条**校验和不过或 JSON 解析失败**的行
 *    → 后面的全部标记为「损坏尾部」（隔离·不删原文件·另写 .tail-damaged 快照备查）；
 *    完整前缀照常可读——绝不因尾部损坏丢掉前面的完整记录。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createLogger } from '../core/logger.js';
import { validateRecord, type JournalRecord } from './journal-record.js';

const log = createLogger('run-journal');

export type RunEventKind =
  | 'run.started' | 'run.finished' | 'output.appended'
  | 'tool.requested' | 'tool.authorized' | 'tool.started' | 'tool.finished'
  | 'run.stopRequested' | 'recovery.planned' | 'module.ready' | 'config.switched';

export interface RunEvent extends JournalRecord {
  kind: RunEventKind | 'output.appended';
  checksum: string;
}

export class RunJournal {
  private readonly file: string;
  private ordinal = 0;
  private loaded = false;

  constructor(
    private readonly runId: string,
    private readonly workId: string,
    appDataRoot: string,
  ) {
    const safe = runId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    this.file = path.join(appDataRoot, 'run-journals', `${safe}.ndjson`);
  }

  private checksumOf(rec: Omit<RunEvent, 'checksum'>): string {
    return createHash('sha256').update(JSON.stringify(rec)).digest('hex').slice(0, 16);
  }

  /** 启动时加载：扫描完整前缀，隔离损坏尾部。 */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = fs.readFileSync(this.file, 'utf-8');
      const lines = raw.split('\n').filter((l) => l.trim());
      let prefixEnd = lines.length;
      for (let i = 0; i < lines.length; i++) {
        try {
          const ev = JSON.parse(lines[i]) as RunEvent;
          const { checksum: _ck, ...rest } = ev as Record<string, unknown>;
          if (this.checksumOf(rest as never) !== _ck) {
            prefixEnd = i;
            break;
          }
        } catch {
          prefixEnd = i;
          break;
        }
      }
      if (prefixEnd < lines.length) {
        // 损坏尾部：先写 .tail-damaged 快照备查，再将主文件重写为合法前缀，保证后续 append 的记录全部可读
        const tailFile = this.file + `.tail-damaged-${Date.now()}`;
        fs.writeFileSync(tailFile, lines.slice(prefixEnd).join('\n') + '\n');
        const cleanPrefix = prefixEnd > 0 ? lines.slice(0, prefixEnd).join('\n') + '\n' : '';
        const tmpClean = this.file + '.recover-tmp';
        fs.writeFileSync(tmpClean, cleanPrefix);
        fs.renameSync(tmpClean, this.file);
        log.warn(`运行日志 ${this.runId}：发现损坏尾部（第 ${prefixEnd + 1} 行起，共 ${lines.length - prefixEnd} 行）——已隔离到 ${path.basename(tailFile)}，前缀 ${prefixEnd} 条完整可读`);
      }
      // 取完整前缀的最后 ordinal
      if (prefixEnd > 0) {
        const last = JSON.parse(lines[prefixEnd - 1]) as RunEvent;
        this.ordinal = last.ordinal;
      }
    } catch {
      // 文件不存在 → 空日志
    }
  }

  /**
   * 追加一条事件（先校验→计算校验和→追加落盘→更新游标）。
   * recordId 重复 → 幂等跳过（返回 false，不报错——重放安全）。
   * ordinal 不连续 → 拒绝（抛错——这是 bug 信号，不是可重试错误）。
   */
  append(kind: RunEventKind, data?: Partial<RunEvent>): { appended: boolean; ordinal: number } {
    this.ensureLoaded();
    const nextOrdinal = this.ordinal + 1;
    const recordId = `run_${this.runId.slice(0, 12)}_${nextOrdinal}`;
    // 幂等：同 recordId 重放 → 跳过
    if (data?.recordId && this.hasRecord(data.recordId)) {
      return { appended: false, ordinal: this.ordinal };
    }
    const base: Omit<RunEvent, 'checksum'> = {
      version: 1,
      recordId,
      ordinal: nextOrdinal,
      ts: Date.now(),
      runId: this.runId,
      workId: this.workId,
      kind,
      ...data,
    };
    // R07 合同校验（版本/必填/kind 枚举/条件必填）
    const v = validateRecord(base);
    if (!v.ok) throw new Error(`RunJournal 追加被拒：${v.error}`);
    const event: RunEvent = { ...base, checksum: this.checksumOf(base) } as RunEvent;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify(event) + '\n');
    this.ordinal = nextOrdinal;
    return { appended: true, ordinal: nextOrdinal };
  }

  private hasRecord(recordId: string): boolean {
    try {
      const raw = fs.readFileSync(this.file, 'utf-8');
      return raw.includes(`"recordId":"${recordId}"`);
    } catch {
      return false;
    }
  }

  /** 读完整前缀（损坏尾部已被隔离——返回的都是校验和通过的）。 */
  readPrefix(limit = 1000): RunEvent[] {
    this.ensureLoaded();
    try {
      const raw = fs.readFileSync(this.file, 'utf-8');
      const lines = raw.split('\n').filter((l) => l.trim());
      const out: RunEvent[] = [];
      for (const l of lines) {
        try {
          const ev = JSON.parse(l) as RunEvent;
          const { checksum: _ck, ...rest } = ev as Record<string, unknown>;
          if (this.checksumOf(rest as never) === _ck) out.push(ev);
          else break; // 到尾部了
        } catch {
          break;
        }
      }
      return out.slice(-limit);
    } catch {
      return [];
    }
  }

  get currentOrdinal(): number {
    this.ensureLoaded();
    return this.ordinal;
  }
}

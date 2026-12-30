/**
 * 事实仓库·影子层（《知识库能力升级与优化方案》阶段1「事实地基」第三刀，用户 2026-08-23 明令开工）。
 *
 * 文档§5.1：「事实仓库：保存不可变原始对象和修订；支持导出、校验、恢复和重新解析」；
 * 文档§16.1 迁移步骤③：「新事实仓库以影子模式接收新增和更新事件，不影响旧查询」；
 * 文档§6.1：「文档每次实质变化产生新修订，旧修订只读保留」「任何引用都必须指向具体修订」；
 * 文档§12.2：「删除默认写入墓碑并进入回收区」。
 *
 * 本模块就是它的第一形态——**影子模式**（只接收事件、绝不参与查询，主链行为逐字节零回归）：
 *  · 事件溯源：KnowledgeStore 每个写路径（面板增删改/批量导入裁决/四条摄取链/对话入库）落盘成功后发出条目级事件，
 *    本层逐条追加进 JSONL 事件日志（`knowledge-facts/events.ndjson`）并维护内存态；重启重放即恢复。
 *  · 双层模型落地：来源文档（FactDoc·稳定标识=条目 id）＋ 文档修订（FactRevision·实质内容变化才生新修订、
 *    旧修订只读保留、内容指纹 sha256 可校验）＋ 知识单元（现阶每修订一单元·可稳定定位到「条目#第几版」，
 *    结构化分单元属阶段2，届时只新增派生修订、旧引用不漂移）。
 *  · 删除＝墓碑（deletedAt）：修订链完整保留——回收站/恢复演练的数据基础在此。
 *  · 一次性回填（§16.1 步骤②④的桌面形态）：对影子层建立前已存在的历史条目合成 create 事件（origin='backfill'），
 *    幂等（按 entryId 去重）；回填后 reconcile 对账必须闭合（缺失 0、指纹漂移 0）。
 *  · reconcile(store)＝对账：主库有而影子无 / 影子活文档主库已无 / 最新修订指纹与主库正文不一致，三类全部列明——
 *    绝不静默（文档铁律「已知静默丢失为零」）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createLogger } from '../core/logger.js';
import type { KnowledgeStore, KnowledgeFactEvent } from './store.js';

const log = createLogger('knowledge-facts');

/** 内容指纹（sha256 前 16 位十六进制·对账/去重/陈旧检测用）。 */
export function contentFingerprint(content: string): string {
  return createHash('sha256').update(content || '', 'utf8').digest('hex').slice(0, 16);
}

/** 文档修订：实质内容变化才产生；旧修订只读保留（§6.1/§12.1）。 */
export interface FactRevision {
  /** 第几版（从 1 起、严格递增）。 */
  seq: number;
  /** 本版正文指纹。 */
  fingerprint: string;
  /** 本版正文长度（字）。 */
  length: number;
  at: number;
  /** live＝运行期真实事件；backfill＝历史回填合成（§16.1 步骤④）。 */
  origin: 'live' | 'backfill';
}

/** 来源文档（稳定标识＝条目 id：改名/改标签不漂移·§6.1 规则1）。 */
export interface FactDoc {
  entryId: string;
  /** 角色空间（共享标准库也只是一个空间）。 */
  space: string;
  title: string;
  source?: string;
  createdAt: number;
  /** 修订链（只增不改；最新版在末尾）。 */
  revisions: FactRevision[];
  /** 删除墓碑（§12.2）：有值＝已删入回收区；修订链完整保留供恢复/对账。 */
  deletedAt?: number;
}

/** 知识单元（现阶每修订一单元；unitId＝条目#第几版，任何引用可指向具体修订与位置·§6.1 规则4）。 */
export interface FactUnit {
  unitId: string;
  entryId: string;
  revSeq: number;
  /** 结构路径（现阶整篇一节 '§1'；结构化分单元属阶段2）。 */
  path: string;
  start: number;
  end: number;
  fingerprint: string;
}

interface FactEventsFileLine {
  type: 'doc' | 'ev';
  doc?: FactDoc;
  ev?: KnowledgeFactEvent;
  origin?: 'backfill';
}

const COMPACT_THRESHOLD = 2000; // 事件行数超此值即压实成快照（每文档一行），日志不无限增长

export class KnowledgeFactStore {
  private readonly file: string;
  private needsSeparator = false;
  private readonly docs = new Map<string, FactDoc>();
  private eventLines = 0; // 距上次压实后追加的事件行数

  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'knowledge-facts', 'events.ndjson');
    this.replay();
  }

  /**
   * ★T110 热重载：一键恢复把 knowledge-facts/events.ndjson 整份换掉后，内存 docs 与盘上日志就各说各话了——
   * 之后每一次 handle() 都会往新日志上追加由旧内存态推出来的事件，影子层从此静默损坏。
   * 这里清空内存态、按盘上日志重放一遍。影子层一切异常自己扛、绝不抛给主链（与 handle 同口径）。
   */
  reload(): void {
    try {
      this.docs.clear();
      this.eventLines = 0;
      this.needsSeparator = false;
      this.replay();
      log.info(`事实仓库影子层已按盘上日志重放：${this.docs.size} 文档`);
    } catch (e) {
      log.warn(`事实仓库影子层重放失败（影子层·主链不受影响）：${(e as Error).message}`);
    }
  }

  /** 重放事件日志恢复内存态（损坏尾行跳过·绝不因半行崩掉启动）。 */
  private replay(): void {
    let raw = '';
    try {
      raw = fs.readFileSync(this.file, 'utf-8');
    } catch {
      return; // 还没有日志（首次启用）→ 空态
    }
    this.needsSeparator = raw.length > 0 && !raw.endsWith('\n');
    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      let rec: FactEventsFileLine;
      try {
        rec = JSON.parse(t) as FactEventsFileLine;
      } catch {
        continue; // 半行/坏行跳过（只影响影子层、绝不连累主链）
      }
      if (rec?.type === 'doc' && rec.doc?.entryId && Array.isArray(rec.doc.revisions)) {
        this.docs.set(rec.doc.entryId, rec.doc);
      } else if (rec?.type === 'ev' && rec.ev?.entryId && ['create', 'update', 'remove'].includes(rec.ev.kind)
          && (rec.ev.content === undefined || typeof rec.ev.content === 'string')) {
        this.apply(rec.ev, rec.origin === 'backfill');
        this.eventLines++; // 快照只算存量，不能让大库每追加一条都重写整份日志。
      }
    }
  }

  /** 追加成功才更新内存。保留每个事件一行，旧版也能读，批量导入时避免逐条开关文件。 */
  handle(ev: KnowledgeFactEvent): void {
    this.handleBatch([ev]);
  }

  handleBatch(events: readonly KnowledgeFactEvent[], backfill = false): void {
    let start = 0;
    while (start < events.length) {
      let end = start;
      try {
        let block = this.needsSeparator ? '\n' : '';
        // 单条正文可达 200 万字，不把整个知识库同时编码成一个字符串。
        while (end < events.length && end - start < 128 && block.length < 512 * 1024) {
          const row: FactEventsFileLine = { type: 'ev', ev: events[end++] };
          if (backfill) row.origin = 'backfill';
          block += JSON.stringify(row) + '\n';
        }
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.appendFileSync(this.file, block, 'utf-8');
        this.needsSeparator = false;
        this.eventLines += end - start;
        for (let i = start; i < end; i++) this.apply(events[i], backfill);
        if (this.eventLines > COMPACT_THRESHOLD) this.compact();
      } catch (e) {
        // 写到一半（如磁盘满）后，下一批独立起行，不能让半行吃掉第一条完整事件。
        this.needsSeparator = true;
        log.warn(`事实事件落盘失败（影子层·主链不受影响）：${(e as Error).message}`);
      }
      start = end;
    }
  }

  private apply(ev: KnowledgeFactEvent, backfill = false): void {
    const fp = ev.content !== undefined ? contentFingerprint(ev.content) : '';
    if (ev.kind === 'create') {
      if (this.docs.has(ev.entryId)) return; // 幂等：同一条目重复事件（重试/重放）不翻倍
      this.docs.set(ev.entryId, {
        entryId: ev.entryId,
        space: ev.username,
        title: ev.title || '',
        source: ev.source,
        createdAt: ev.at,
        revisions: [{ seq: 1, fingerprint: fp, length: ev.content?.length || 0, at: ev.at, origin: backfill ? 'backfill' : 'live' }],
      });
      return;
    }
    if (ev.kind === 'update') {
      let doc = this.docs.get(ev.entryId);
      if (!doc) {
        // 没赶上 create（如启用瞬间的竞态）→ 按当前状态补建，首版即所见（绝不丢事件）。
        doc = {
          entryId: ev.entryId,
          space: ev.username,
          title: ev.title || '',
          source: ev.source,
          createdAt: ev.at,
          revisions: [],
        };
        this.docs.set(ev.entryId, doc);
      }
      doc.title = ev.title || doc.title;
      doc.source = ev.source ?? doc.source;
      doc.space = ev.username;
      delete doc.deletedAt; // 更新即复活（理论上同 id 不会复用，防御性口径）
      const latest = doc.revisions[doc.revisions.length - 1];
      // §6.1 规则2：只有**实质内容变化**（指纹不同）才生新修订；改标题/标签/启停只是元数据触碰。
      if (!latest || latest.fingerprint !== fp) {
        doc.revisions.push({ seq: (latest?.seq || 0) + 1, fingerprint: fp, length: ev.content?.length || 0, at: ev.at, origin: 'live' });
      }
      return;
    }
    // remove → 墓碑（§12.2）：修订链保留、标删除时刻；没赶上 create 的用删除前正文补一版再立碑。
    let doc = this.docs.get(ev.entryId);
    if (!doc) {
      doc = {
        entryId: ev.entryId,
        space: ev.username,
        title: ev.title || '',
        source: ev.source,
        createdAt: ev.at,
        revisions: ev.content !== undefined ? [{ seq: 1, fingerprint: fp, length: ev.content.length, at: ev.at, origin: 'live' }] : [],
      };
      this.docs.set(ev.entryId, doc);
    }
    doc.deletedAt = ev.at;
  }

  /** 压实：把当前内存态写成「每文档一行」的快照（日志不无限增长；事件溯源语义不变——快照即全部状态）。 */
  private compact(): void {
    try {
      const lines: string[] = [];
      for (const doc of this.docs.values()) lines.push(JSON.stringify({ type: 'doc', doc } satisfies FactEventsFileLine));
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, lines.join('\n') + '\n', 'utf-8');
      fs.renameSync(tmp, this.file);
      this.eventLines = 0;
      this.needsSeparator = false;
    } catch (e) {
      log.warn(`事实日志压实失败（下次再试·不影响运行）：${(e as Error).message}`);
    }
  }

  /**
   * 一次性回填（§16.1 步骤②④的桌面形态）：对影子层建立前已存在的历史条目合成 create 事件。
   * 幂等（已有文档的条目跳过）；origin='backfill' 与运行期真实事件可区分。返回新回填条数。
   */
  async backfillFromStore(store: KnowledgeStore): Promise<number> {
    let added = 0;
    let sinceYield = 0;
    const pending: KnowledgeFactEvent[] = [];
    const flush = () => {
      const before = this.docs.size;
      this.handleBatch(pending, true);
      added += this.docs.size - before;
      pending.length = 0;
    };
    const all = store.snapshotAll();
    for (const [space, entries] of Object.entries(all)) {
      for (const e of entries) {
        // 大数据量回填分片让出事件循环（秒开方案：启动期健康探针/首屏请求不被冻结——曾有 60s 尖峰）
        if (++sinceYield >= 200) {
          flush();
          sinceYield = 0;
          await new Promise((r) => setImmediate(r));
        }
        if (this.docs.has(e.id)) continue;
        pending.push({
          kind: 'create',
          username: space,
          entryId: e.id,
          title: e.title,
          content: e.content,
          source: e.source,
          at: e.createdAt || Date.now(),
        });
      }
    }
    flush();
    if (added) log.info(`事实仓库影子层回填：${added} 条历史条目已建立首版修订（origin=backfill）`);
    return added;
  }

  /** 对账（§16.1「新旧数据对账闭合」/ 铁律「已知静默丢失为零」）：三类漂移全部列明，空＝闭合。 */
  reconcile(store: KnowledgeStore): { missingInFacts: string[]; extraLiveDocs: string[]; staleFingerprints: string[] } {
    const missingInFacts: string[] = [];
    const staleFingerprints: string[] = [];
    const all = store.snapshotAll();
    for (const entries of Object.values(all)) {
      for (const e of entries) {
        const doc = this.docs.get(e.id);
        if (!doc || doc.deletedAt) {
          missingInFacts.push(e.id);
          continue;
        }
        const latest = doc.revisions[doc.revisions.length - 1];
        if (!latest || latest.fingerprint !== contentFingerprint(e.content)) staleFingerprints.push(e.id);
      }
    }
    const extraLiveDocs: string[] = [];
    const liveIds = new Set<string>();
    for (const entries of Object.values(all)) for (const e of entries) liveIds.add(e.id);
    for (const doc of this.docs.values()) {
      if (!doc.deletedAt && !liveIds.has(doc.entryId)) extraLiveDocs.push(doc.entryId);
    }
    return { missingInFacts, extraLiveDocs, staleFingerprints };
  }

  /** 盘点（§16.1 步骤一·只读）：空间数/文档数/活文档/墓碑/修订总数。 */
  stats(): { spaces: number; docs: number; liveDocs: number; deletedDocs: number; revisions: number } {
    const spaces = new Set<string>();
    let liveDocs = 0;
    let deletedDocs = 0;
    let revisions = 0;
    for (const doc of this.docs.values()) {
      spaces.add(doc.space);
      revisions += doc.revisions.length;
      if (doc.deletedAt) deletedDocs++;
      else liveDocs++;
    }
    return { spaces: spaces.size, docs: this.docs.size, liveDocs, deletedDocs, revisions };
  }

  /** 查某条目的事实文档（含修订链与墓碑；诊断/未来「版本视图」的数据源）。 */
  docOf(entryId: string): FactDoc | undefined {
    return this.docs.get(entryId);
  }

  /** 知识单元视图（现阶每修订一单元·§6.1 可稳定定位；结构化分单元属阶段2，届时只新增派生修订）。 */
  unitsOf(entryId: string): FactUnit[] {
    const doc = this.docs.get(entryId);
    if (!doc) return [];
    return doc.revisions.map((r) => ({
      unitId: `${entryId}#r${r.seq}`,
      entryId,
      revSeq: r.seq,
      path: '§1',
      start: 0,
      end: r.length,
      fingerprint: r.fingerprint,
    }));
  }
}

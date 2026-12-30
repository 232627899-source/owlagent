import path from 'node:path';
import { clampStr } from '../core/strbits.js'; // 字符串裁剪原语（全后端归一·2026-08-25）
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('skills-audit');

/**
 * 技能「自动调用记录」（FR2 line192 / NFR「可解释·可观测·可审计」）：把**每一轮自动触发了哪些技能**
 * 留一份可回看的历史——用户事后能问「上周我问报价时，系统自动帮我调了哪些技能、有多确定」。
 *
 * 设计要点：
 *  - **独立文件** `<appDataRoot>/skill-audit.json`，与 skills.json 分家——recall/renderBlock 的对话热路径
 *    完全不碰它（只在「确有技能被自动应用」时追加一条），技能读写零拖累。
 *  - **隐私优先**：只留**当轮问题的前 80 字**（认得出"哪一轮"即可、绝不囤积用户完整原话）＋技能的
 *    名/置信度/理由；**绝不**记录技能指令正文、附件、模型回复。
 *  - **环形上限**：每个工作区最多留 MAX_ENTRIES 条，最新在前、超出截掉最老的——只读可观测，不无限增长。
 *  - **尽力而为**：record 永不把异常抛回对话主流程（审计写失败绝不能拖垮一次正常对话）。
 */
export interface SkillAuditSkill {
  /** 技能名（仅身份，绝不含指令正文）。 */
  name: string;
  /** 置信度档位（high/medium/pinned/low，与注入同一口径）；缺省空串。 */
  confidence: string;
  /** 为什么触发了它（可解释理由，绝不含指令正文）。 */
  reason: string;
}
export interface SkillAuditEntry {
  /** 触发时刻（毫秒）。 */
  at: number;
  /** 当轮用户问题（隐私：只留前 MAX_QUERY 字）。 */
  query: string;
  /** 本轮自动应用的技能（名/置信度/理由）。 */
  skills: SkillAuditSkill[];
  /** 成效账对账钥匙（2026-09-21·effect.ts）：这轮在哪个会话、前端给这条助手回复定的时间戳（T115 assistantAt）——与会话里那条消息的 👍/👎 精确对上。老条目没有。 */
  convId?: string;
  assistantAt?: number;
}
interface AuditFile {
  users: Record<string, SkillAuditEntry[]>;
}

/** 每个工作区最多留多少条自动调用记录（环形缓冲；最新在前、超出截掉最老的）。 */
const MAX_ENTRIES = 100;
/** 隐私截断：当轮问题只留前这么多字（认得出哪一轮即可，绝不囤积完整原话）。 */
const MAX_QUERY = 80;
/** 每条理由最多留这么多字（防个别超长理由把审计文件撑大）。 */
const MAX_REASON = 120;
/** 技能名最多留这么多字（与 store 的 MAX_NAME 一致量级，纯防御）。 */
const MAX_NAME = 40;


export class SkillAuditStore {
  private readonly file: string;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'skill-audit.json');
  }
  private load(): AuditFile {
    return readJsonSafe<AuditFile>(this.file, { users: {} });
  }
  private save(d: AuditFile): void {
    writeJsonAtomic(this.file, d);
  }

  /**
   * 记一条「本轮自动应用了这些技能」（FR2 可审计）。
   *  - skills 为空（本轮没有任何技能被自动应用）→ 不记（审计只留"真发生过自动调用"的轮次，不堆空行）。
   *  - query 截断到 MAX_QUERY、reason 截断到 MAX_REASON（隐私 + 防膨胀）。
   *  - 最新在前、每工作区环形上限 MAX_ENTRIES。
   *  - **尽力而为**：任何异常只记日志、绝不抛回对话主流程（审计写失败不能拖垮正常对话）。
   */
  record(
    workspaceKey: string,
    query: string,
    skills: Array<{ name?: string; confidence?: string; reason?: string }>,
    meta?: { convId?: unknown; assistantAt?: unknown },
  ): void {
    try {
      const ws = (workspaceKey || '').trim();
      if (!ws) return;
      // 成效账钥匙（2026-09-21）：会话 id + 前端给助手回复定的时间戳；形状不对就不记（老调用方不传＝老形状）
      const convId = typeof meta?.convId === 'string' && meta.convId.trim() ? meta.convId.trim().slice(0, 80) : undefined;
      const assistantAt = typeof meta?.assistantAt === 'number' && meta.assistantAt > 0 ? meta.assistantAt : undefined;
      const norm: SkillAuditSkill[] = (Array.isArray(skills) ? skills : [])
        .map((s) => ({
          name: clampStr(s?.name, MAX_NAME),
          confidence: clampStr(s?.confidence, 12),
          reason: clampStr(s?.reason, MAX_REASON),
        }))
        .filter((s) => s.name); // 没名字的丢掉（防御）
      if (!norm.length) return; // 本轮没有真被自动应用的技能 → 不记
      const entry: SkillAuditEntry = { at: Date.now(), query: clampStr(query, MAX_QUERY), skills: norm, ...(convId ? { convId } : {}), ...(assistantAt ? { assistantAt } : {}) };
      const d = this.load();
      const arr = (d.users[ws] ||= []);
      arr.unshift(entry); // 最新在前
      if (arr.length > MAX_ENTRIES) arr.length = MAX_ENTRIES; // 环形：截掉最老的
      this.save(d);
    } catch (e) {
      // 审计是「可观测」附加能力，绝不能因它写盘失败而中断一次正常对话——只告警、吞掉。
      log.warn('技能自动调用记录写入失败（不影响本次对话）：' + (e as Error).message);
    }
  }

  /**
   * 列出某工作区的自动调用记录（最新在前）。limit>0 时只回前 limit 条；否则全回（已被环形上限封顶）。
   * 返回副本，调用方改不动内部数组。
   */
  list(workspaceKey: string, limit?: number): SkillAuditEntry[] {
    const ws = (workspaceKey || '').trim();
    if (!ws) return [];
    const arr = this.load().users[ws] || [];
    const out = Array.isArray(arr) ? arr.slice() : [];
    return limit && limit > 0 ? out.slice(0, limit) : out;
  }
}

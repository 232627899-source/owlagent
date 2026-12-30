import path from 'node:path';
import { clampStr } from '../core/strbits.js'; // 字符串裁剪原语（全后端归一·2026-08-25）
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('studio-audit');

/**
 * 视频创作台「危险/高消耗动作留痕」（开发计划二期 2.6「操作留痕审计」）：把**每一次真正花了模型额度的智能动作**
 * （逐帧识图 / 剪辑推理 / 封面 / 海报 / 录音转字幕）留一份可回看的历史——用户/管理员事后能查「什么时候、
 * 对哪个工作区、做了哪个高消耗动作、约多少消耗」。
 *
 * 设计要点（与 skills/audit.ts 同一套做法，只留一处思路）：
 *  - **独立文件** `<appDataRoot>/studio-audit.json`，与工程存档分家——录制/剪辑热路径完全不碰它。
 *  - **隐私优先·净室红线**：只留「动作类型 + 一句人话消耗（如『逐帧识图 24 帧』）+ 时刻」；**绝不**记录任何素材
 *    （标题/帧 dataUrl/录音/字幕正文/模型回复）。action/detail 都是本模块自造的短描述，永不塞用户内容。
 *  - **环形上限**：每个工作区最多留 MAX_ENTRIES 条，最新在前、超出截掉最老的——只读可观测，不无限增长。
 *  - **尽力而为**：record 永不把异常抛回请求主流程（审计写失败绝不能拖垮一次正常出片）。
 */
export interface StudioAuditEntry {
  /** 触发时刻（毫秒）。 */
  at: number;
  /** 动作类型（本模块自造的短码：analyze/edit/cover/poster/subtitle 等，仅身份，绝不含素材）。 */
  action: string;
  /** 一句人话消耗提示（如「逐帧识图 24 帧」「剪辑推理 1 次」；绝不含素材正文）。 */
  detail: string;
}
interface AuditFile {
  users: Record<string, StudioAuditEntry[]>;
}

/** 每个工作区最多留多少条动作留痕（环形缓冲；最新在前、超出截掉最老的）。 */
const MAX_ENTRIES = 100;
/** 动作短码最多留这么多字（纯防御）。 */
const MAX_ACTION = 32;
/** 消耗提示最多留这么多字（认得出「做了啥、约多少」即可，绝不囤素材）。 */
const MAX_DETAIL = 80;


export class StudioAuditStore {
  private readonly file: string;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'studio-audit.json');
  }
  private load(): AuditFile {
    return readJsonSafe<AuditFile>(this.file, { users: {} });
  }
  private save(d: AuditFile): void {
    writeJsonAtomic(this.file, d);
  }

  /**
   * 记一条「本工作区刚做了一个高消耗智能动作」（2.6 可审计）。
   *  - action 为空 → 不记（防御）。
   *  - action 截断到 MAX_ACTION、detail 截断到 MAX_DETAIL（隐私 + 防膨胀）。
   *  - 最新在前、每工作区环形上限 MAX_ENTRIES。
   *  - **尽力而为**：任何异常只记日志、绝不抛回请求主流程（审计写失败不能拖垮正常出片）。
   */
  record(workspaceKey: string, action: string, detail?: string): void {
    try {
      const ws = (workspaceKey || '').trim();
      if (!ws) return;
      const act = clampStr(action, MAX_ACTION);
      if (!act) return; // 没动作码 → 不记
      const entry: StudioAuditEntry = { at: Date.now(), action: act, detail: clampStr(detail, MAX_DETAIL) };
      const d = this.load();
      const arr = (d.users[ws] ||= []);
      arr.unshift(entry); // 最新在前
      if (arr.length > MAX_ENTRIES) arr.length = MAX_ENTRIES; // 环形：截掉最老的
      this.save(d);
    } catch (e) {
      // 审计是「可观测」附加能力，绝不能因它写盘失败而中断一次正常出片——只告警、吞掉。
      log.warn('创作台动作留痕写入失败（不影响本次操作）：' + (e as Error).message);
    }
  }

  /**
   * 列出某工作区的动作留痕（最新在前）。limit>0 时只回前 limit 条；否则全回（已被环形上限封顶）。
   * 返回副本，调用方改不动内部数组。
   */
  list(workspaceKey: string, limit?: number): StudioAuditEntry[] {
    const ws = (workspaceKey || '').trim();
    if (!ws) return [];
    const arr = this.load().users[ws] || [];
    const out = Array.isArray(arr) ? arr.slice() : [];
    return limit && limit > 0 ? out.slice(0, limit) : out;
  }
}

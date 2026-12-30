import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('scheduled-inbox');

/**
 * 定时任务「到点结果送达对话」的收件箱（配合 06 篇 §四「任务/待办」·产出去向＝当前/新建对话窗口）：
 *
 * 背景（用户 2026-07-02 真机反馈）：在对话里发「五分钟后提醒我吃药」，到点结果只落进「定时任务」面板历史，
 * 用户还得跑去面板查——**正确的是直接在对话窗口提醒他**。到点结果已由执行器**权威**写进服务端会话库
 * （ConversationStore，刷新即在），但要让它在用户**正开着页面**时也能**当场弹出来**，就需要一个前端能轮询的
 * 「收件箱」：执行器投递时往这里塞一条，前端每隔些许秒来取、把消息**当场注入对话**并给个轻提示。
 *
 * 设计（用户铁律：极简·够用·零回归）：
 *  - 只是「实时提醒」的旁路，**权威副本永远在 ConversationStore**——收件箱丢了也绝不丢产出（下次刷新照样在）。
 *  - 按**工作区键**隔离（与会话库同口径，前端以自己的工作区键来取）。
 *  - 取即清（GET 拿走就删）：最简，且因权威副本在会话库，多标签页顶多少弹一次 toast，绝不丢消息。
 *  - 有上限、超限淘汰最旧（防长跑堆积）。
 */
export interface ScheduledDelivery {
  /** 目标对话 id（当前对话窗口＝原对话；新建对话窗口＝新生成的 id）。 */
  convId: string;
  /** 目标对话标题（新建时用作会话名；给「送到了哪条对话」的提示用）。 */
  title: string;
  /** 是否「新建对话窗口」（前端据此决定：往已有对话追加，还是把这条新对话加进列表）。 */
  isNew: boolean;
  /** 送达的消息正文（＝写进会话库那条的正文，含 ⏰ 前缀）。 */
  content: string;
  /** 随消息的图片同源 URL（如定时生成的海报）。 */
  images?: string[];
  /** 随消息的视频同源 URL（如定时生成的短片）——前端用 <video> 内联播放，与真人在对话窗口出片一模一样（用户 2026-07-12）。 */
  videos?: string[];
  /** 随消息的可下载文档卡片（如定时任务做的 Word/PPT/Excel/PDF）——与真人在对话窗口出稿一模一样（用户 2026-07-02）。 */
  docs?: Array<{ url: string; name: string; mime?: string; ext?: string }>;
  /** 与写进会话库那条消息**同一时刻**——前端据它与会话库里的消息去重，绝不重复显示。 */
  at: number;
  /** 来源任务（供轻提示文案：「定时任务『xx』已完成」）。 */
  jobId: string;
  jobName: string;
  /** 送达种类（缺省＝定时任务）：'threed'＝后台 3D 好了自动送回——前端据此把轻提示文案换成「3D 模型『xx』已生成」，
   *  别误报成「定时任务已完成」（用户 2026-07-10）。其余照旧走定时任务文案·零回归。
   *  ★T143 新增 'alert'＝系统告警（**无 convId**·前端渲染成页面顶部横幅而非对话消息，绝不混进对话）。 */
  kind?: string;
}

interface InboxFile {
  /** key = workspaceKey → 待取的送达列表（最早在前，先到先取）。 */
  boxes: Record<string, ScheduledDelivery[]>;
}

const MAX_PER_BOX = 50; // 单工作区待取上限（超限淘汰最旧，防长跑堆积）

export class ScheduledInbox {
  private readonly file: string;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'scheduled-inbox.json');
  }
  private load(): InboxFile {
    try {
      return readJsonSafe<InboxFile>(this.file, { boxes: {} });
    } catch (e) {
      log.warn('读取定时送达收件箱失败，降级为空：' + (e as Error).message);
      return { boxes: {} };
    }
  }
  private save(d: InboxFile): void {
    writeJsonAtomic(this.file, d);
  }

  /** 返回是否已落盘；带 dedupKey 的后台产物重试复用原通知，普通定时任务不去重。 */
  enqueue(workspaceKey: string, item: ScheduledDelivery & { dedupKey?: string }): boolean {
    try {
      if (!workspaceKey || (!item?.convId && item?.kind !== 'alert')) return false;
      const d = this.load();
      const box = (d.boxes[workspaceKey] ||= []);
      if (item.dedupKey && box.some((x) => (x as ScheduledDelivery & { dedupKey?: string }).dedupKey === item.dedupKey)) return true;
      box.push(item);
      while (box.length > MAX_PER_BOX) {
        const i = box.findIndex((x) => x.kind === 'alert');
        box.splice(i >= 0 ? i : 0, 1);
      }
      this.save(d);
      return true;
    } catch (e) {
      log.warn('定时送达入收件箱失败（不影响会话库权威副本）：' + (e as Error).message);
      return false;
    }
  }

  /** 取走某工作区**全部**待送达（取即清）。绝不抛——出岔返回空、绝不连累前端轮询。 */
  takeAll(workspaceKey: string): ScheduledDelivery[] {
    try {
      if (!workspaceKey) return [];
      const d = this.load();
      const box = d.boxes[workspaceKey];
      if (!box || !box.length) return [];
      delete d.boxes[workspaceKey];
      this.save(d);
      return box;
    } catch (e) {
      log.warn('取定时送达失败，降级为空：' + (e as Error).message);
      return [];
    }
  }
}

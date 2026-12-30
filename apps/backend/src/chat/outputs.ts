import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';
import { createLogger } from '../core/logger.js';
import { readReferenceJson, referenceArray, referenceObject, referenceUrl } from '../cleanup/reference-store.js';

const log = createLogger('chat-outputs');

/**
 * 生成产物的持久权威记录（对话 ↔ 生成图）。
 *
 * 背景（血泪：刷新/更新后图片丢失，反复修不好的根因）：
 * 生成图已无损落到硬盘（MediaStore，一人一目录），但「这张图属于哪个对话」这条链接，
 * 以前**只存在浏览器本地库**里。一旦浏览器没来得及把链接写盘（刷新/更新程序/关页），
 * 而服务端在飞作业又只在内存里留 5 分钟，链接就两头落空——图还在硬盘上，对话却成了空白。
 *
 * 解法：生成那一刻，服务端就把「用户/对话 → 图 URL + 时间」持久记到此处（与图同源、权威）。
 * 前端加载对话时回查这里，把「丢了链接的图」按时间补回对应的空助手消息——**自愈**，
 * 不再依赖浏览器是否及时写盘、不怕刷新/更新/重启/TTL 过期。
 *
 * 仅存「同源相对 URL」(/api/media/...) 这类小字符串，不存图本身（图在硬盘）。
 */
export interface OutputItem {
  url: string;
  mime?: string;
  at: number;
}
interface OutputsFile {
  // username -> convId -> 该对话已生成的图（按时间先后）
  users: Record<string, Record<string, OutputItem[]>>;
}

const MAX_PER_CONV = 200; // 单对话最多记录 N 张图引用，超出按最旧淘汰
const MAX_CONVS_PER_USER = 1000; // 单用户最多记录 N 个对话，超出按最久未活动淘汰

export class OutputStore {
  private readonly file: string;
  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'chat-outputs.json');
  }

  private load(): OutputsFile {
    try {
      return readJsonSafe<OutputsFile>(this.file, { users: {} });
    } catch (e) {
      // 此处是「恢复辅助」数据而非主数据，图本身在硬盘上：损坏时降级为空、绝不连累对话主流程。
      log.warn('读取生成产物记录失败，降级为空：' + (e as Error).message);
      return { users: {} };
    }
  }
  private save(d: OutputsFile): void {
    writeJsonAtomic(this.file, d);
  }

  /**
   * 记一条「某用户的某对话生成了某图」。生成落盘成功的那一刻调用——这是对话↔图的持久权威。
   * 失败不抛（绝不影响对话/生成主流程）。同 URL 去重。
   */
  record(username: string, convId: string, item: OutputItem): void {
    this.recordMany(username, [{ convId, item }]); // 单条即批量为 1 的批量（同一逻辑只留一处）
  }

  /**
   * 批量记「对话↔生成图」——load 一次、全部塞入、save 一次（用户 2026-08-23「刷新等八秒」根因②修复：
   * 原先 record() 逐条全量读+全量写盘，前端启动对账一次上报几百条图片 URL → O(N×文件) 磁盘 IO ≈ 7 秒；
   * 批量收口后整个对账一次落盘 ≈ 几十毫秒）。去重/淘汰语义与单条逐字节一致。
   */
  recordMany(username: string, entries: Array<{ convId: string; item: OutputItem }>): void {
    if (!username || !Array.isArray(entries) || !entries.length) return;
    try {
      const d = this.load();
      const byConv = (d.users[username] ||= {});
      let dirty = false;
      for (const { convId, item } of entries) {
        if (!convId || !item?.url) continue;
        const list = (byConv[convId] ||= []);
        if (list.some((x) => x.url === item.url)) continue; // 已记录过，去重
        list.push({ url: item.url, mime: item.mime, at: item.at || Date.now() });
        if (list.length > MAX_PER_CONV) list.splice(0, list.length - MAX_PER_CONV);
        dirty = true;
      }
      if (!dirty) return; // 全是重复 → 不动盘
      // 限制单用户对话数：超出按「最久未活动」淘汰，避免文件无限增长。
      const ids = Object.keys(byConv);
      if (ids.length > MAX_CONVS_PER_USER) {
        ids
          .map((id) => ({ id, last: byConv[id].reduce((mx, x) => Math.max(mx, x.at), 0) }))
          .sort((a, b) => a.last - b.last)
          .slice(0, ids.length - MAX_CONVS_PER_USER)
          .forEach((c) => delete byConv[c.id]);
      }
      this.save(d);
    } catch (e) {
      log.warn('记录生成产物失败（不影响生成）：' + (e as Error).message);
    }
  }

  /**
   * 取这些对话各自已生成的图引用（前端加载后据此把「丢了链接的图」补回对话）。
   * 不传 convIds → 返回该用户全部（前端通常按当前本地对话 id 列表精确查询）。
   */
  listFor(username: string, convIds?: string[]): Record<string, OutputItem[]> {
    const byConv = this.load().users[username] || {};
    // 只回**图片类**产物——本存储用途即"对话↔生成图"恢复。文档(pptx/docx/xlsx 等非 image/* mime)
    // 即便历史上被误记过也要滤掉，否则前端会把它当"丢失的图"补回、渲染成加载失败的占位图
    // （用户 2026-06-11：PPT 根本没图却弹"图片暂时无法加载"）。无 mime 的旧记录按图保留（向后兼容）。
    const isImg = (it: OutputItem) => !it.mime || it.mime.startsWith('image/');
    const out: Record<string, OutputItem[]> = {};
    const ids = convIds && convIds.length ? convIds : Object.keys(byConv);
    for (const id of ids) {
      const items = (byConv[id] || []).filter(isImg);
      if (items.length) out[id] = items;
    }
    return out;
  }

  /**
   * 全部用户、全部对话已记录的产物 URL（垃圾清理的**引用护栏**用·只读）。
   * 与 listFor 不同：这里**不滤 mime**——文档类记录同样是「这个文件还有人在用」的凭据，
   * 清理面板要靠它认出「删了就变死链」的文件。读不出 → 空数组（绝不因此拦下整个清理面板）。
   */
  allUrls(): string[] {
    try {
      const users = this.load().users || {};
      const out: string[] = [];
      for (const byConv of Object.values(users)) {
        for (const list of Object.values(byConv || {})) {
          for (const it of list || []) if (it?.url) out.push(it.url);
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  allUrlsForCleanup(): string[] {
    const data = referenceObject(readReferenceJson(this.file, { users: {} }), '产物记录');
    const users = referenceObject(data.users, '产物 users');
    const out: string[] = [];
    for (const [username, byConv] of Object.entries(users)) {
      for (const [convId, list] of Object.entries(referenceObject(byConv, `产物 ${username}`))) {
        for (const item of referenceArray(list, `产物 ${username}/${convId}`)) {
          const url = referenceObject(item, `产物 ${username}/${convId}`).url;
          if (url !== undefined) out.push(referenceUrl(url, `产物 ${username}/${convId}`));
        }
      }
    }
    return out;
  }
}

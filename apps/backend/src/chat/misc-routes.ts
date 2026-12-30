import { Router, type Response } from 'express';
import { existsSync, readFileSync, copyFileSync, statSync } from 'node:fs';
import { localSaveFailure, saveDeliveryCopy } from './delivery.js';
import { Readable } from 'node:stream';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { createLogger } from '../core/logger.js';
import { runEngineOnce } from '../core/engine-once.js'; // 一次性引擎子命令的统一骨架（2026-10-18 架构 S1）
import { assertPublicEndpoint } from '../bigdata/store.js'; // SSRF 收口（2026-08-28 体检）
import { outboundFetch } from '../core/outbound.js';
import { checkRead, checkWrite } from '../core/path-guard.js';
import { authorizeHttpFile } from '../core/http-file-auth.js';
import { resolveLocalSaveDir, type ChatJobManager } from './jobs.js';
import type { MediaStore } from '../media/store.js';
import { dataUrlToB64 } from './routes.js';
import { computeLineDiff, decodeDiffText } from './line-diff.js';
import { queryWorkspaceFiles } from './workspace-files.js';

const log = createLogger('misc-routes');

/**
 * 杂项路由族（/replace-logo 换 LOGO·/steer 中途补充·/revert-file 一键还原·/file-diff 改动对比·/workspace-files 文件检索·/download-video 无水印下载）
 * 与其独占引擎封装（runEngineDocedit/runEngineVideoparse）——
 * 2026-08-22 从 chat/routes.ts 等价拆出；行级差分已升级为 ./line-diff.ts 线性空间实现。
 */

/**
 * 调引擎 docedit 子命令：在**已有** docx 上原地替换一张图（LOGO），其它内容一字不动。
 * 子进程跑完即退；返回新 docx 的 {b64, member}。镜像 genDocxFromMarkdown 的 spawn 写法。
 */
function runEngineDocedit(
  client: Response,
  docxB64: string,
  imageB64: string,
  name: string,
): Promise<{ b64: string; member?: string }> {
  let result: { b64: string; member?: string } | undefined;
  return runEngineOnce<{ b64: string; member?: string }>({
    client, args: ['docedit'],
    payload: { op: 'replace_image', docx_b64: docxB64, image_b64: imageB64, name },
    timeoutMs: 10 * 60_000,
    label: 'engine·未生成文档',
    fallbackError: '未生成文档',
    onEvent: (ev) => {
      if (ev.type === 'file' && typeof ev.b64 === 'string') result = { b64: ev.b64, member: typeof ev.member === 'string' ? ev.member : undefined };
    },
    pick: () => result,
  });
}

/** 调引擎 videoparse 子命令：把分享文案/链接解析成**无水印直链** + 标题/作者（不下载、很快）。 */
function runEngineVideoparse(
  client: Response,
  link: string,
): Promise<{ url: string; title: string; author?: string; platform?: string; video_id?: string }> {
  type Info = { url: string; title: string; author?: string; platform?: string; video_id?: string };
  let result: Info | undefined;
  return runEngineOnce<Info>({
    client, args: ['videoparse'],
    payload: { link },
    timeoutMs: 10 * 60_000,
    label: 'engine·没解析出视频',
    fallbackError: '没解析出视频',
    onEvent: (ev) => {
      if (ev.type === 'videoinfo' && typeof ev.url === 'string') {
        result = {
          url: ev.url,
          title: typeof ev.title === 'string' ? ev.title : '视频',
          author: typeof ev.author === 'string' ? ev.author : undefined,
          platform: typeof ev.platform === 'string' ? ev.platform : undefined,
          video_id: typeof ev.video_id === 'string' ? ev.video_id : undefined,
        };
      }
    },
    pick: () => result,
  });
}

export function createMiscRouter(media: MediaStore | undefined, jobs: ChatJobManager): Router {
  const r = Router();

  /**
   * 替换 Word 文档里的 LOGO（用户 2026-06-12）：原地换图、**绝不重排版/不丢内容**——
   * 收原 docx + 新 LOGO 图（dataURL/b64）→ 引擎 docedit 只换那一张图 → 存媒体库(给下载) + 可存桌面。
   * 这才是"替换LOGO"该有的行为；旧做法是抽文字重生新 Word，把原图和大半内容毁掉（已废弃，改走此路）。
   */
  r.post('/replace-logo', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as {
      docxDataUrl?: string;
      imageDataUrl?: string;
      name?: string;
      saveTo?: string;
    };
    const docxB64 = dataUrlToB64(String(body.docxDataUrl || ''));
    const imageB64 = dataUrlToB64(String(body.imageDataUrl || ''));
    if (!docxB64) {
      res.status(400).json({ error: '没有收到原 Word 文档' });
      return;
    }
    if (!imageB64) {
      res.status(400).json({ error: '没有收到新的 LOGO 图片' });
      return;
    }
    const name =
      (String(body.name || '').trim() || '已替换LOGO').replace(/[\\/:*?"<>|\n\r\t]+/g, ' ').slice(0, 80) ||
      '已替换LOGO';
    try {
      const out = await runEngineDocedit(res, docxB64, imageB64, name);
      // 存媒体库（给前端下载链接，并随手写 .name 旁车——之后「发我微信」也带真实名）。
      const url = media
        ? media.saveFileB64(
            a.profileDir,
            out.b64,
            'docx',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            name,
          )
        : undefined;
      // 存本机（用户要"保存桌面"时）：本机存桌面、云端按「用户+角色专属文件夹」归档（不堆服务器桌面）。
      let savedPath: string | undefined;
      let saveNote: string | undefined; // 没存成时给用户看的原因
      const saved = body.saveTo
        ? resolveLocalSaveDir(body.saveTo, { username: a.username, workspaceKey: a.workspaceKey })
        : null;
      if (saved) {
        try {
          const src = (url && media?.resolveUrlToPath(url)) || Buffer.from(out.b64, 'base64');
          savedPath = await saveDeliveryCopy(saved, name, 'docx', src);
        } catch (e) {
          log.warn('替换LOGO存本机失败：' + (e as Error).message);
          if (saved.scope === 'desktop') saveNote = localSaveFailure(e, saved.dir);
        }
      }
      log.info(`用户 ${a.username} 替换文档 LOGO 成功（换 ${out.member || '?'}）`);
      res.json({ ok: true, url, name: `${name}.docx`, savedPath, saveNote, member: out.member });
    } catch (e) {
      if (res.destroyed) return;
      log.warn('替换LOGO失败：' + (e as Error).message);
      res.status(500).json({ ok: false, error: (e as Error).message });
    }
  });

  /** ★ 中途补充（用户 2026-07-31「随时补充不打断」）：干活中途把话递给正在跑的作业——
   *  作业还在跑 → 写进 steers/<jobId>.jsonl 由引擎逐轮读进思路；已结束 → alive:false 让前端退回正常发送。 */
  r.post('/steer', requireAuth, requirePermission('chat'), (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { jobId?: string; text?: string };
    const jobId = String(body.jobId || '').trim();
    const text = String(body.text || '').trim();
    if (!jobId || !text) {
      res.status(400).json({ error: '缺少 jobId 或补充内容' });
      return;
    }
    const out = jobs.steer(jobId, a.username, text.slice(0, 4000), a.workspaceKey);
    res.json(out);
  });

  /**
   * 一键还原（用户 2026-07-30「编程改错了能一键撤销」）：把「.覆盖前备份」恢复回原文件。
   *   前端 filesChanged 卡上有「还原」按钮（仅当 files_changed 事件带 backup 字段时才显示）→ 调这里把备份文件 copyFileSync 回原路径。
   *   备份按读、目标按写分别 canonical 验权；公开普通用户只还本人文件，本机/管理员保留三红线外的绝对路径能力。
   *   不删备份（还原后用户还能再改回来/手动删）。
   */
  r.post('/revert-file', requireAuth, requirePermission('chat'), (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { backup?: string; target?: string };
    const backup = String(body.backup || '').trim();
    const target = String(body.target || '').trim();
    if (!backup || !target) {
      res.status(400).json({ error: '缺 backup / target 路径' });
      return;
    }
    // 安全闸：备份文件名必须含「覆盖前备份」（防任意路径覆盖）
    if (!backup.includes('覆盖前备份')) {
      res.status(400).json({ error: '不是合法的覆盖前备份文件' });
      return;
    }
    const ownedB = authorizeHttpFile(a, backup, 'read', { filesRoot: media?.directory });
    if (!ownedB.ok) { res.status(403).json({ error: ownedB.error }); return; }
    const ownedT = authorizeHttpFile(a, target, 'write', { filesRoot: media?.directory });
    if (!ownedT.ok) { res.status(403).json({ error: ownedT.error }); return; }
    const backupPath = ownedB.path;
    const targetPath = ownedT.path;
    if (!existsSync(backupPath)) {
      res.status(404).json({ error: '备份文件不存在（可能已被清理）' });
      return;
    }
    const guardB = checkRead(backup);
    if (guardB) { res.status(403).json({ error: guardB + '：' + backup }); return; }
    const guardT = checkWrite(target);
    if (guardT) { res.status(403).json({ error: guardT + '：' + target }); return; }
    try {
      copyFileSync(backupPath, targetPath); // 覆盖前备份 → 覆盖回原路径（备份不删、用户可再次还原）
      res.json({ ok: true, restored: target, backupKept: backup });
    } catch (e) {
      res.status(500).json({ error: '还原失败：' + (e instanceof Error ? e.message : String(e)) });
    }
  });
  /**
   * 文件改动 diff 视图（用户 2026-07-30 优化点②）：把「.覆盖前备份」（原）与当前文件（新）按行对比，
   *   返回 { hunks: [{ type: 'del'|'add'|'same', lines: string[] }] }——前端弹 modal 按红/绿/灰显示。
   *   安全闸同 revert-file：备份文件名必须含「覆盖前备份」。两份文件都按 UTF-8 读（GBK 老文件也能 diff 出正确行）。
   *   行级 LCS diff（经典动态规划）：返回**全部**变更块（不分页不截断·5e 串接铁律）；>4MB 文件拒绝（防大文件撑爆）。
   */
  r.get('/file-diff', requireAuth, requirePermission('chat'), (req, res) => {
    const a = getAuth(res)!;
    const backup = String(req.query.backup || '').trim();
    const target = String(req.query.target || '').trim();
    if (!backup || !target) {
      res.status(400).json({ error: '缺 backup / target 路径' });
      return;
    }
    if (!backup.includes('覆盖前备份')) {
      res.status(400).json({ error: '不是合法的覆盖前备份文件' });
      return;
    }
    const ownedB = authorizeHttpFile(a, backup, 'read', { filesRoot: media?.directory });
    if (!ownedB.ok) { res.status(403).json({ error: ownedB.error }); return; }
    const ownedT = authorizeHttpFile(a, target, 'read', { filesRoot: media?.directory });
    if (!ownedT.ok) { res.status(403).json({ error: ownedT.error }); return; }
    const backupPath = ownedB.path;
    const targetPath = ownedT.path;
    if (!existsSync(backupPath)) {
      res.status(404).json({ error: '备份文件不存在（可能已被清理）' });
      return;
    }
    if (!existsSync(targetPath)) {
      res.status(404).json({ error: '当前文件不存在（可能已被删除）' });
      return;
    }
    const gB = checkRead(backup);
    if (gB) { res.status(403).json({ error: gB + '：' + backup }); return; }
    const gT = checkRead(target);
    if (gT) { res.status(403).json({ error: gT + '：' + target }); return; }
    const MAX_DIFF_BYTES = 4 * 1024 * 1024;
    try {
      const statB = statSync(backupPath);
      const statT = statSync(targetPath);
      if (statB.size > MAX_DIFF_BYTES || statT.size > MAX_DIFF_BYTES) {
        res.status(413).json({ error: '文件太大（>4MB），diff 视图不适合看这么大的文件；请直接打开对比' });
        return;
      }
      const oldText = decodeDiffText(readFileSync(backupPath));
      const newText = decodeDiffText(readFileSync(targetPath));
      res.json({ hunks: computeLineDiff(oldText, newText), backup, target });
    } catch (e) {
      res.status(500).json({ error: 'diff 失败：' + (e instanceof Error ? e.message : String(e)) });
    }
  });

  /**
   * 工作区工程文件快速检索（供输入框敲 `@` 时联想补全代码文件路径）：
   * 按会话工作区（或本机管理员开发目录）列出文本/源码文件并做子串与子序列评分，跳过敏感文件与依赖构建目录。
   */
  r.get('/workspace-files', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    try {
      const result = await queryWorkspaceFiles(a, {
        convId: typeof req.query.convId === 'string' ? req.query.convId : undefined,
        q: typeof req.query.q === 'string' ? req.query.q : undefined,
        dir: typeof req.query.dir === 'string' ? req.query.dir : undefined,
        limit: typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 30,
        filesRoot: media?.directory,
      });
      res.json(result);
    } catch (e) {
      res.status(500).json({ error: '文件列表读取失败：' + (e instanceof Error ? e.message : String(e)) });
    }
  });
  /**
   * 下载短视频**无水印**版（用户 2026-06-12：抖音/快手等）：引擎解析无水印直链 → 后端**流式**下载到媒体库
   * （不进内存）+ 可存桌面 → 回下载链接/桌面路径。替代 AI"涉及版权"的拒绝——这是用户自己要的素材下载。
   */
  r.post('/download-video', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { link?: string; saveTo?: string };
    const link = String(body.link || '').trim();
    if (!link) {
      res.status(400).json({ error: '没有视频链接' });
      return;
    }
    if (!media) {
      res.status(500).json({ ok: false, error: '媒体存储不可用' });
      return;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once('close', abort);
    try {
      const info = await runEngineVideoparse(res, link);
      const mobileUA =
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
      // SSRF 收口（2026-08-28 体检·与 bigdata 同源）：引擎解析出的 URL 可能指向内网/环回——拦截，防被诱导探测内网。
      const guard = assertPublicEndpoint(info.url);
      if (!guard.ok) {
        res.status(400).json({ ok: false, error: '视频链接指向内网/本地地址，出于安全不允许下载' });
        return;
      }
      let resp: Awaited<ReturnType<typeof outboundFetch>>;
      try {
        resp = await outboundFetch(
          info.url,
          {
            headers: { 'User-Agent': mobileUA },
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30 * 60_000)]), // 大视频留足窗口
          },
          { allowPrivate: false },
        );
      } catch (hopErr) {
        const msg = hopErr instanceof Error ? hopErr.message : String(hopErr);
        if (msg.includes('内网') || msg.includes('本地') || msg.includes('降级')) {
          res.status(400).json({ ok: false, error: '视频链接跳转到内网或不安全地址，出于安全不允许下载' });
          return;
        }
        throw hopErr;
      }
      if (!resp.ok || !resp.body) {
        // 用户不懂 HTTP 状态码——说人话 + 常见原因；码收进括号（诊断不丢）
        res.status(502).json({ ok: false, error: `视频没下载下来——链接可能已失效、或对方网站拒绝访问（${resp.status}）` });
        return;
      }
      const title = (info.title || '视频').replace(/[\\/:*?"<>|\n\r\t]+/g, ' ').slice(0, 80) || '视频';
      // 流式落盘（不进内存，容纳上百 MB）。
      const saved = await media.saveStream(
        a.profileDir,
        Readable.fromWeb(resp.body as Parameters<typeof Readable.fromWeb>[0]),
        { name: `${title}.mp4`, mime: 'video/mp4' },
      );
      // 存本机（用户要"保存桌面"时）：本机存桌面、云端按「用户+角色专属文件夹」归档（不堆服务器桌面）。
      let savedPath: string | undefined;
      let saveNote: string | undefined; // 没存成时给用户看的原因
      const dest = body.saveTo
        ? resolveLocalSaveDir(body.saveTo, { username: a.username, workspaceKey: a.workspaceKey })
        : null;
      if (dest) {
        try {
          savedPath = await saveDeliveryCopy(dest, title, 'mp4', saved.diskPath);
        } catch (e) {
          log.warn('视频存本机失败：' + (e as Error).message);
          if (dest.scope === 'desktop') saveNote = localSaveFailure(e, dest.dir);
        }
      }
      log.info(`用户 ${a.username} 下载无水印视频成功（${info.platform || '?'}，${saved.bytes} 字节）`);
      res.json({ ok: true, url: saved.url, name: `${title}.mp4`, savedPath, saveNote, title, author: info.author, bytes: saved.bytes });
    } catch (e) {
      if (res.destroyed) return;
      log.warn('下载视频失败：' + (e as Error).message);
      res.status(500).json({ ok: false, error: (e as Error).message });
    } finally {
      res.off('close', abort);
    }
  });

  return r;
}

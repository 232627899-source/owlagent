import { Router } from 'express';
import * as fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveAppDataRoot } from '../config/paths.js';
import { createLogger } from '../core/logger.js';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { runEngineTranslate, runEngineMd2Docx, buildProviders } from '../core/engine-run.js';
import type { ModelStore } from '../models/store.js';

const log = createLogger('translate');

// 兼容原有目录名。单独编码末尾的点，避免同一目录被 Windows 归一到其他工作区。
const workspaceSegment = (ws: string) => encodeURIComponent(ws || 'default').replace(/\.+$/, dots => '%2E'.repeat(dots.length));
const translateDocsDir = (ws: string) => path.join(resolveAppDataRoot(), 'translate-docs', workspaceSegment(ws));
const historyFile = (ws: string) => path.join(resolveAppDataRoot(), 'translate-history', workspaceSegment(ws) + '.json');
interface HistoryItem { at: number; src: string; dst: string; target: string }
const pending = new Map<string, Promise<void>>();

async function readHistory(fp: string): Promise<HistoryItem[]> {
  try {
    const items = JSON.parse(await fs.promises.readFile(fp, 'utf8'));
    if (Array.isArray(items)) return items;
    throw new Error('翻译历史格式无效');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

function appendTranslateHistory(ws: string, item: HistoryItem): Promise<void> {
  // 仅同一工作区的追加需要串行。使用同目录临时文件，保留读取失败或写入中断前的原记录。
  const fp = historyFile(ws);
  const done = (pending.get(fp) ?? Promise.resolve()).then(async () => {
    const items = await readHistory(fp);
    items.push(item);
    const tmp = fp + '.' + randomUUID() + '.tmp';
    await fs.promises.mkdir(path.dirname(fp), { recursive: true });
    try {
      await fs.promises.writeFile(tmp, JSON.stringify(items.slice(-2000)), { flag: 'wx', flush: true });
      await fs.promises.rename(tmp, fp);
    } finally {
      await fs.promises.unlink(tmp).catch(() => {});
    }
  }).catch(() => log.warn('翻译历史写入失败，已保留原记录')).finally(() => {
    if (pending.get(fp) === done) pending.delete(fp);
  });
  pending.set(fp, done);
  return done;
}

async function readTranslateHistory(ws: string) {
  const fp = historyFile(ws);
  await pending.get(fp);
  return readHistory(fp);
}

function csvField(value: string) {
  const text = String(value || '');
  const safe = /^[\s\uFEFF]*[=+@-]/.test(text) ? "'" + text : text;
  return '"' + safe.replace(/"/g, '""') + '"';
}

/**
 * 实时翻译路由族（/translate 流式翻译 + 历史记录/批量下载 + 翻译记录文档管理）——
 * 2026-08-22 从 chat/routes.ts 等价拆出（方案 7.7 第四片）：逐字节未动·原位挂载（r.use）·注册顺序不变。
 */
export function createTranslateRouter(store: ModelStore): Router {
  const r = Router();

  /**
   * 实时翻译（独立功能·用户 2026-08-04 明令「打开麦克风说话，实时显示翻译后的文字」）：
   * 面板把 VAD 切出的每一句（经 /asr 转出的文字）打到这里 → 引擎只回译文。
   * ★ 流式输出（用户 2026-08-05「不要一句一句实时翻译，要流式输出」）：NDJSON 逐行下推 {delta}…+{result}/{error}。
   * ★ 自动保存（用户 2026-08-05「每次翻译后自动保存，可以按照历史记录批量下载」）：翻完即存历史、随时批量下载。
   * target 省略＝中英互译（中文→English、其它→中文）；没配对话模型 → 如实 error（面板据实提示，绝不拿原文冒充译文）。
   */
  r.post('/translate', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { text?: string; target?: string; source?: string };
    if (typeof body.text !== 'string' || [body.source, body.target].some(v => v != null && typeof v !== 'string')) {
      res.status(400).json({ error: '请提供有效的待翻译文字和语言' });
      return;
    }
    const text = body.text.trim();
    const target = body.target?.trim() || undefined;
    const source = body.source?.trim() || undefined;
    if (!text) {
      res.status(400).json({ error: '没有要翻译的内容' });
      return;
    }
    if (text.length > 4000) {
      res.status(400).json({ error: '这段太长了（超 4000 字），请分短一点再翻' });
      return;
    }
    const selected = store.resolveTranslation(a.workspaceKey);
    const providers = selected ? [selected] : buildProviders(store, a.workspaceKey);
    if (!providers.length) {
      res.json({ error: '还没配好对话模型，暂时翻译不了（请先在「模型」里配一个可用模型）' });
      return;
    }
    // 流式 NDJSON：{delta:分片}×N + {result:全文} / {error}——面板逐字涌现、不等整句
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
    });
    const send = (obj: unknown) => {
      try {
        res.write(JSON.stringify(obj) + '\n');
      } catch { /* 客户端断开 */ }
    };
    const { data, error } = await runEngineTranslate(
      { providers, text, target, source },
      { timeoutMs: 60000, owner: a.username, client: res, onDelta: (d) => send({ delta: d }) },
    );
    if (res.destroyed) return;
    if (error || !data?.text) {
      send({ error: error || '翻译没出结果（模型暂不可用），稍后再试' });
      res.end();
      return;
    }
    const saved = appendTranslateHistory(a.workspaceKey, { at: Date.now(), src: text, dst: data.text, target: target || '中英互译' });
    send({ result: data.text });
    res.end();
    await saved;
  });

  r.get('/translate/history', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit || '100'), 10) || 100));
    const items = await readTranslateHistory(a.workspaceKey);
    res.json({ items: items.slice(-limit).reverse(), total: items.length });
  });

  // 批量下载（UTF-8 BOM CSV：Excel 双击打开不乱码）
  r.get('/translate/history/download', requireAuth, requirePermission('chat'), async (_req, res) => {
    const a = getAuth(res)!;
    const items = await readTranslateHistory(a.workspaceKey);
    const lines = ['时间,原文,译文,目标语言'];
    for (const it of items) {
      lines.push([csvField(new Date(it.at).toLocaleString('zh-CN')), csvField(it.src), csvField(it.dst), csvField(it.target)].join(','));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="translate-history.csv"');
    res.send('﻿' + lines.join('\r\n'));
  });

  // —— 翻译记录文档（用户 2026-08-05「保存按钮，把本次翻译的所有内容保存为一整个文档；每次保存在记录那里可以查看，
  //    可以点查看按钮查看保存的翻译内容，查看旁边有下载按钮；记录旁边的下载按钮去掉」）——
  r.param('id', (_req, res, next, id) => {
    if (/^[A-Za-z0-9_-]{1,80}$/.test(id)) return next();
    res.status(400).json({ error: '记录编号无效' });
  });

  r.post('/translate/docs', requireAuth, requirePermission('chat'), async (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { title?: string; markdown?: string; count?: number };
    const md = typeof body.markdown === 'string' ? body.markdown.trim() : '';
    if (!md) {
      res.status(400).json({ error: '没有要保存的内容' });
      return;
    }
    const title = (typeof body.title === 'string' ? body.title.trim() : '') || '实时翻译记录';
    const count = Number.isSafeInteger(body.count) && Number(body.count) > 0 ? body.count : 0;
    const { data, error } = await runEngineMd2Docx({ title, markdown: md }, { owner: a.username, client: res });
    if (res.destroyed) return;
    const bytes = data?.b64 && Buffer.from(data.b64, 'base64');
    if (error || !bytes || !bytes.length) {
      res.status(502).json({ error: error || '存 Word 没出结果' });
      return;
    }
    const id = randomUUID();
    const dir = translateDocsDir(a.workspaceKey);
    const file = path.join(dir, id + '.docx');
    const tmp = path.join(dir, id + '.pending');
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      // 完成 Word 后再发布索引，磁盘不足时不会留下可见的空记录。
      await fs.promises.writeFile(tmp, bytes, { flag: 'wx' });
      await fs.promises.rename(tmp, file);
      try {
        await fs.promises.writeFile(tmp, JSON.stringify({ id, at: Date.now(), title, count, markdown: md }), { flag: 'wx' });
        await fs.promises.rename(tmp, path.join(dir, id + '.json'));
      } catch (err) {
        await fs.promises.unlink(file).catch(() => {});
        throw err;
      }
      res.json({ ok: true, id, title });
    } catch {
      await fs.promises.unlink(tmp).catch(() => {});
      res.status(500).json({ error: '保存失败，请检查可用空间与写入权限' });
    }
  });

  r.get('/translate/docs', requireAuth, requirePermission('chat'), async (_req, res) => {
    const dir = translateDocsDir(getAuth(res)!.workspaceKey);
    const items: Array<Record<string, unknown>> = [];
    const files = await fs.promises.readdir(dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    const records = files.filter(fn => /^[\w-]+\.json$/.test(fn));
    for (let i = 0; i < records.length; i += 8) {
      await Promise.all(records.slice(i, i + 8).map(async fn => {
        try {
          const d = JSON.parse(await fs.promises.readFile(path.join(dir, fn), 'utf8'));
          if (d.id + '.json' === fn) items.push({ id: d.id, at: d.at, title: d.title, count: d.count });
        } catch { /* 单条坏记录不影响其他文件 */ }
      }));
    }
    items.sort((x, y) => Number(y.at) - Number(x.at) || String(x.id).localeCompare(String(y.id)));
    res.json({ items });
  });

  r.get('/translate/docs/:id/content', requireAuth, requirePermission('chat'), async (req, res) => {
    try {
      const file = path.join(translateDocsDir(getAuth(res)!.workspaceKey), req.params.id + '.json');
      const d = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      res.json({ title: d.title, markdown: d.markdown, at: d.at, count: d.count });
    } catch {
      res.status(404).json({ error: '这份记录不存在' });
    }
  });

  r.delete('/translate/docs/:id', requireAuth, requirePermission('chat'), async (req, res) => {
    const dir = translateDocsDir(getAuth(res)!.workspaceKey);
    let removed = false;
    for (const ext of ['.docx', '.json']) {
      try {
        await fs.promises.unlink(path.join(dir, req.params.id + ext));
        removed = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        res.status(500).json({ error: '记录正在使用或无法删除，请稍后再试' });
        return;
      }
    }
    res.json({ ok: true, removed });
  });

  r.get('/translate/docs/:id/download', requireAuth, requirePermission('chat'), async (req, res) => {
    const base = path.join(translateDocsDir(getAuth(res)!.workspaceKey), req.params.id);
    let name = '实时翻译记录.docx';
    try {
      const d = JSON.parse(await fs.promises.readFile(base + '.json', 'utf8'));
      const title = String(d.title || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().replace(/\.docx$/i, '');
      if (title) name = Array.from(title).slice(0, 112).join('') + '.docx';
    } catch { /* 旧记录缺少标题，仍可下载原件 */ }
    res.download(base + '.docx', name, { dotfiles: 'allow' }, err => {
      if (err && !res.headersSent) res.status(404).json({ error: '这份 Word 不存在' });
    });
  });

  return r;
}

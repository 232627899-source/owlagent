import { Router } from 'express';
import path from 'node:path';
import { requireAuth, denyWhenImpersonating, requireAdmin } from '../auth/middleware.js';
import type { AccountStore } from '../auth/accounts.js';
import type { CustomerStore, Customer } from './store.js';
import { planCustomerLinks, type LinkPlanItem } from './link.js';
import { stageHandoff, planHandoff, cleanupHandoff, applyHandoff } from './handoff.js';
import { invalidateAllStores, hotReloadWorkspaces } from '../storage/invalidate.js';
import { makePrivateTmp } from '../core/platform/private-tmp.js';

/**
 * 客户档案路由（T81·2026-09-04）：管理员写（增改删/一键补挂），全员可读列表（顶部客户筛选等要用）。
 * 口径与权限对齐 usage/all：客户=账号，档案管理仅管理员。
 */
export function createCustomersRouter(
  store: CustomerStore,
  accounts: AccountStore,
  handoffDeps?: { appDataRoot: string; personas: import('../personas/store.js').PersonaStore },
): Router {
  const r = Router();
  // 与用户管理同口径（模块F 红线）：代登态一律拒、仅管理员（读写都在这条上——档案是管理面数据）。
  // 档案当前仅管理面消费（用户管理/用量/交付物聚合），先整条管理员；将来普通用户要读自己所属客户再单独放开。
  r.use(requireAuth, denyWhenImpersonating, requireAdmin);

  r.get('/', requireAuth, (_req, res) => {
    res.json({ ok: true, customers: store.list() });
  });

  r.post('/', requireAuth, (req, res) => {
    try {
      const c = store.create((req.body || {}) as { name: string; industry?: string; contact?: string; note?: string });
      res.json({ ok: true, customer: c });
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  r.put('/:id', requireAuth, (req, res) => {
    try {
      const c = store.update(req.params.id, (req.body || {}) as Partial<Customer>);
      res.json({ ok: true, customer: c });
    } catch (e) {
      res.status(404).json({ error: (e as Error).message });
    }
  });

  r.delete('/:id', requireAuth, (req, res) => {
    try {
      const c = store.remove(req.params.id);
      // 挂在它上面的账号自动解链（账号不删·只清 customerId）
      for (const u of accounts.list()) {
        if (u.customerId === c.id) accounts.setCustomer(u.username, undefined);
      }
      res.json({ ok: true, customer: c });
    } catch (e) {
      res.status(404).json({ error: (e as Error).message });
    }
  });

  // 账号↔客户挂接总览（管理员）：一行一账号，带档案名
  r.get('/accounts', requireAuth, (_req, res) => {
    const cs = store.list();
    res.json({
      ok: true,
      accounts: accounts.list().map((u) => ({
        username: u.username,
        role: u.role,
        customerId: u.customerId || '',
        customerName: cs.find((c) => c.id === u.customerId)?.name || '',
      })),
    });
  });

  // 手动指定挂接（管理员）：把某账号挂到某客户（customerId 空=解链）
  r.put('/link/:username', requireAuth, (req, res) => {
    const customerId = String((req.body || {}).customerId || '').trim();
    if (customerId && !store.byId(customerId)) return res.status(404).json({ error: '客户不存在' });
    try {
      accounts.setCustomer(req.params.username, customerId || undefined);
      res.json({ ok: true });
    } catch (e) {
      res.status(404).json({ error: (e as Error).message });
    }
  });

  // 一键补挂（管理员）：dryRun=1 只出计划；缺省=按计划落盘（exact/fuzzy-unique 挂既有·none 建同名档案再挂·ambiguous 只列出不动）
  r.post('/link-auto', requireAuth, (req, res) => {
    const dryRun = !!((req.body || {}).dryRun);
    const plan: LinkPlanItem[] = planCustomerLinks(
      accounts.list().map((u) => ({ username: u.username, customerId: u.customerId, role: u.role })),
      store.list().map((c) => ({ id: c.id, name: c.name })),
    );
    let applied = 0;
    let created = 0;
    if (!dryRun) {
      for (const p of plan) {
        if (p.action === 'exact' || p.action === 'fuzzy-unique') {
          accounts.setCustomer(p.username, p.customerId);
          applied++;
        } else if (p.action === 'none' && p.customerName) {
          const c = store.create({ name: p.customerName });
          accounts.setCustomer(p.username, c.id);
          created++;
          applied++;
        }
      }
    }
    res.json({ ok: true, dryRun, applied, created, plan });
  });


  // 一键交接·导出（T82·2026-09-04）：把某客户名下全部数据打成 zip 下载（对话/图片产物/知识库含向量/记忆/技能/
  // 定时任务/媒体实体/交付物/客户档案）。全程只读源数据；包内 JSON 与本机 store 原生同形，新机导入=逐键 merge。
  // T134 交接预检（只读·管理员）：先告诉管理员这个包大概多大、要等多久，再决定点不点下载。
  // ★只提示、绝不预拒：多大都能导；本路由一个字节都不写、一条数据都不动（只 stat）。
  //   放在 '/handoff/:username' **之前**注册，避免路由匹配歧义。
  r.get('/handoff/:username/precheck', (req, res) => {
    if (!handoffDeps) return res.status(501).json({ error: '交接导出未配置（缺数据根/角色库）' });
    try {
      const p = planHandoff(req.params.username, { appDataRoot: handoffDeps.appDataRoot, personas: handoffDeps.personas, accounts, customers: store });
      res.json({ ok: true, ...p });
    } catch (e) {
      res.status(404).json({ error: (e as Error).message });
    }
  });

  r.get('/handoff/:username', async (req, res) => {
    if (!handoffDeps) return res.status(501).json({ error: '交接导出未配置（缺数据根/角色库）' });
    let staged: string | null = null;
    try {
      const { dir, manifest, extraFiles } = stageHandoff(req.params.username, { appDataRoot: handoffDeps.appDataRoot, personas: handoffDeps.personas, accounts, customers: store });
      staged = dir;
      const { collectFiles, zipFileListToChunks } = await import('../core/zip.js');
      // T134：暂存目录里只剩 JSON 清单与向量索引；媒体实体与交付物走 extraFiles **直读源盘**
      //   （既不占临时磁盘，也绕开了 collectFiles/backupExcluded 把 files/ 整棵丢掉的既有缺陷）。
      const files = collectFiles(dir);
      const list = [
        ...files.map((rel) => ({ name: `handoff-${manifest.username}/${rel}`, abs: path.join(dir, rel) })),
        ...extraFiles.map((f) => ({ name: `handoff-${manifest.username}/${f.name}`, abs: f.abs })),
      ];
      const p2 = (n: number): string => String(n).padStart(2, '0');
      const d = new Date(manifest.exportedAt);
      const name = `handoff-${req.params.username}-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}.zip`;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(name)}"`);
      // ★T134 背压 + 协作式让出：res.write 说「满了」就等 'drain'，否则每 4MB 主动让一次事件循环——
      //   ①几个 GB 的包不再整份堆进 socket 写缓冲（旧版丢弃 write 返回值 + 全同步读盘，事件循环一格不转）；
      //   ②导出期间 /api/health 等接口照常秒回；③客户端断开就立刻收手，不为死连接白读几 GB 磁盘。
      let sinceYield = 0;
      let aborted = false;
      res.on('close', () => { aborted = true; });
      const yieldNow = (): Promise<void> => new Promise((done) => setImmediate(done));
      const write = async (b: Buffer): Promise<void> => {
        if (aborted) throw new Error('客户端已断开，导出中止');
        if (!res.write(b)) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = (): void => { res.off('close', onClose); resolve(); };
            const onClose = (): void => { res.off('drain', onDrain); reject(new Error('客户端已断开，导出中止')); };
            res.once('drain', onDrain);
            res.once('close', onClose);
          });
        } else if ((sinceYield += b.length) >= 4 * 1024 * 1024) {
          sinceYield = 0;
          await yieldNow();
        }
      };
      await zipFileListToChunks(list, write, { tick: yieldNow });
      res.end(); // fileCount 在 manifest note 里对账（无 logger 依赖）
    } catch (e) {
      if (staged === null && !res.headersSent) return res.status(404).json({ error: (e as Error).message });
      res.destroy(new Error((e as Error).message)); // zip 头已写出：断开让浏览器如实报「下载不完整」
    } finally {
      if (staged) cleanupHandoff(staged);
    }
  });

  // 一键交接·导入（T82）：上传交接包 zip → 读 manifest → 建号（不存在则建·随机初始密码一次性返回）→
  // 各 store 子树逐键并入（目标已有同名键一律跳过·绝不覆盖）→ 媒体/向量/交付物落位（URL 段按新 profileDir 改写）。
  r.post('/handoff-import', async (req, res) => {
    if (!handoffDeps) return res.status(501).json({ error: '交接导入未配置（缺数据根/角色库）' });
    const { pipeline } = await import('node:stream/promises');
    const fsMod = await import('node:fs');
    let priv: ReturnType<typeof makePrivateTmp> | null = null;
    try {
      priv = makePrivateTmp('owl-handoff-in-'); // 交接包里是客户的全部资料：只许本人读（2026-12-23）
      const tmp = priv.file('handoff.zip');
      await pipeline(req, fsMod.createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
      // T104：先看体积再决定读不读——大包一个字节都不进内存（原先无条件 readFileSync 整包）。
      const st = fsMod.statSync(tmp);
      if (st.size < 22) return res.status(400).json({ error: '没收到包内容——请重新选择交接包 zip 再试' });
      const { maxArchiveBytes } = await import('../core/zip.js');
      // T134：zip 格式本身已无 4GB 天花板（zip64 落地），缺省也不再设上限——只有本机**主动**配了
      //   OWLAGENT_MAX_ARCHIVE 收窄才会命中这里，话术如实说清怎么放开。
      if (st.size > maxArchiveBytes()) {
        return res.status(400).json({ error: `交接包 ${(st.size / 1024 / 1024 / 1024).toFixed(1)}GB 超过本机配置的归档上限（OWLAGENT_MAX_ARCHIVE）——调大或清空该环境变量即可导入（zip 格式本身已支持 4GB 以上）` });
      }
      // 传路径而非字节：媒体/向量/交付物走流式落盘，几 GB 的交接包也不整份驻内存。
      // ★T110：落位后立刻热加载（知识库读缓存失效 + 该客户各工作区的向量索引从盘重读 + 影子事实层补齐）——
      //   运行中的进程当场就能用这批数据，回执才敢说「无需重启」。热加载没成就如实报，绝不假装。
      //   （导入不置恢复期旗标：它是「只增不覆盖」的并入，不存在半新半旧的读窗口。）
      const report = await applyHandoff(tmp, {
        appDataRoot: handoffDeps.appDataRoot,
        personas: handoffDeps.personas,
        accounts,
        customers: store,
        hotReload: async (keys) => {
          const r = await invalidateAllStores('交接包导入');
          await hotReloadWorkspaces(keys);
          if (r.failed.length) throw new Error(r.failed.map((f) => `${f.name}：${f.error}`).join('；'));
        },
      });
      res.json({
        ...report,
        note: report.hotLoaded
          ? '已热加载·无需重启'
          : `数据已导入；其中部分内存态没能热加载（${report.hotLoadNote || '原因未知'}）——重启一次程序即可完全生效`,
      });
    } catch (e) {
      if (!res.headersSent) res.status(400).json({ error: (e as Error).message });
    } finally {
      priv?.dispose();
    }
  });

  return r;
}

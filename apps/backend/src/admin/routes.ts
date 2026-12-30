import { Router, type Request, type Response, type NextFunction } from 'express';
import { requireAuth, getAuth, requireAdmin, extractToken } from '../auth/middleware.js';
import { type AuthService, toPublicUser } from '../auth/service.js';
import { createLogger } from '../core/logger.js';
import { remapMissingDrive } from '../core/drive-fallback.js';
import { makePrivateTmp, sweepPrivateTmp } from '../core/platform/private-tmp.js';
import { enterBackground } from '../runtime/inflight.js';

const log = createLogger('admin');

/**
 * 代登红线·防套娃（§8.3）：已处于代登态（impersonatedBy 有值）时拒绝再次发起代登 → 409。
 *   必须挂在 requireAdmin **之前**：代登态身份是「被代登的普通用户」(role=user)，若先过 requireAdmin 会被
 *   403「仅管理员可用」抢先误报，掩盖真正原因（你正在代登态、应先退出再切换）。与 users 路由
 *   「denyWhenImpersonating 先于 requireAdmin」同款口径——代登红线给更明确的信号、不被 requireAdmin 抢先误判。
 */
function denyNesting(_req: Request, res: Response, next: NextFunction): void {
  const a = getAuth(res);
  if (a?.impersonatedBy) {
    res.status(409).json({ error: '已在代登态，请先退出再切换目标' });
    return;
  }
  next();
}

/**
 * 模块 F·管理员免密代登（开发文档 §8）。
 *  · 进入：管理员免密切到某「普通用户」身份运行（签发代登令牌，绑定 管理员→目标；寿命同普通登录、边用边自动续期，好与被代登用户长期并行同时操作）。
 *  · 退出：销毁代登令牌，回到管理员自身。
 *  · 红线（§8.3）：只能代登**普通用户**（不可代登其他管理员，从根源杜绝借代登提权/横向移动）；
 *    不可代登自己；不可在代登态里再次发起代登（防套娃断链）；改密码/账户安全类端点在代登态被拒（denyWhenImpersonating）。
 *  · 留痕（§8.3）：进入/退出各记一条审计；代登态下其余写操作由全局 auditImpersonation 闸兜底，均不可关闭。
 * 切身份的动作只发生在唯一身份注入点 attachAuth（§8.1），本路由只负责签发/销毁令牌与校验、留痕。
 */
const STALE_TMP_MS = 6 * 3600_000;
/** 一键备份下载用的临时件：只认本产品自己起的名字，超过 6 小时才清（上次下到一半、进程被杀留下的）。
 *  现在的包放在私有临时目录里（sweepPrivateTmp 清）；这里认的是旧版本直接放在系统临时目录下的那种。 */
function sweepStaleBackupTmp(fsMod: typeof import('node:fs'), pathMod: typeof import('node:path'), dir: string): void {
  try {
    const now = Date.now();
    for (const n of fsMod.readdirSync(dir)) {
      if (!/^oa-backup-\d+-\d+\.zip$/.test(n)) continue;
      const f = pathMod.join(dir, n);
      try {
        const st = fsMod.statSync(f);
        if (st.isFile() && now - st.mtimeMs > STALE_TMP_MS) fsMod.unlinkSync(f);
      } catch { /* 正被别的进程用着 / 已经没了：跳过 */ }
    }
  } catch { /* 临时目录读不了：不影响备份本身 */ }
}

export function createAdminRouter(auth: AuthService, appDataRoot?: string): Router {
  const r = Router();

  // —— 一键备份全部数据（用户 2026-08-15）：把整个数据根流式打成 zip 下载（对话/密钥配置/知识库/记忆/媒体全在）。
  //    纯读零风险：只打包、绝不改任何用户数据；排除可再生项（logs/、.tmp-* 崩溃残留）。
  //    换电脑/重装/误删都有救——备份 zip 解开就是完整数据根，放回即可恢复。
  r.get('/backup', requireAuth, requireAdmin, async (_req, res) => {
    if (!appDataRoot) {
      res.status(500).json({ error: '数据根未配置，无法备份' });
      return;
    }
    if (!res.destroyed) res.once('close', enterBackground()); // 下载断了包就没用了，所以跟着连接走
    const stamp = new Date();
    const p = (n: number): string => String(n).padStart(2, '0');
    const name = `OwlAgent备份-${stamp.getFullYear()}${p(stamp.getMonth() + 1)}${p(stamp.getDate())}-${p(stamp.getHours())}${p(stamp.getMinutes())}.zip`;
    // ★2026-09-20：压缩整段交给**工作线程**（与每天的定时备份同一处真源 packZipFile），主线程照常转——
    //   此前这里是全同步打包（readFileSync + res.write），数据根一大就把事件循环按住：9/19 真机被一个 72GB 的
    //   旧副本撑到 20 分钟，后端被自己的事件循环看门狗当成卡死收走。先打到系统临时目录，打好了再把文件发下去：
    //   ①期间对话、四条长连接、健康探针一切照常；②打包失败时还没写响应头，能干净地回一句 JSON，
    //   而不是写了一半 zip 再断线；③带 Content-Length，浏览器这下有下载进度。
    const fsMod = await import('node:fs');
    const pathMod = await import('node:path');
    const osMod = await import('node:os');
    const { collectBackupEntries } = await import('../core/zip.js');
    const { activeVault } = await import('../core/vault.js');
    const { keyProtectionState, backupKeyFilter } = await import('./backup-key.js');
    const { packZipFile } = await import('./backup-scheduler.js');
    // 备份口令（2026-09-16）：设了口令且封存件就是本机这把钥时，明文主钥家族不进包（只带封存件）；没设 / 失效照旧全带。
    const keep = backupKeyFilter(keyProtectionState(appDataRoot, activeVault()?.kcv() ?? null));
    // 上次下到一半没收干净的（进程被杀）：过了 6 小时顺手清掉
    sweepStaleBackupTmp(fsMod, pathMod, osMod.tmpdir());
    sweepPrivateTmp('oa-backup-', STALE_TMP_MS);
    sweepPrivateTmp('oa-restore-', STALE_TMP_MS);
    let dropTmp = (): void => undefined;
    let tmpZip = '';
    let meta: { fileCount: number; totalBytes: number };
    try {
      const priv = makePrivateTmp('oa-backup-'); // 包里可能带主密钥：只许本人读（2026-12-23）
      dropTmp = priv.dispose;
      tmpZip = priv.file('backup.zip');
      meta = await packZipFile(collectBackupEntries(appDataRoot, keep ? { filter: keep } : undefined), tmpZip);
    } catch (e) {
      dropTmp();
      log.error('一键备份失败：' + (e as Error).message);
      res.status(500).json({ error: '打包没成功：' + (e as Error).message });
      return;
    }
    let size = 0;
    try {
      size = fsMod.statSync(tmpZip).size;
    } catch (e) {
      dropTmp();
      res.status(500).json({ error: '打好的备份读不回来：' + (e as Error).message });
      return;
    }
    log.info(`一键备份完成：${meta.fileCount} 个文件，共 ${Math.round(meta.totalBytes / 1024 / 1024)} MB（压缩后 ${Math.round(size / 1024 / 1024)} MB）`);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(name)}"`);
    res.setHeader('Content-Length', String(size));
    const stream = fsMod.createReadStream(tmpZip);
    stream.on('error', (e) => {
      // 发到一半读不动了：连接已写出 zip 头，只能断开让浏览器如实报「下载不完整」，绝不假装成功。
      log.error('一键备份发送失败：' + (e as Error).message);
      res.destroy(e);
    });
    res.on('close', () => { stream.destroy(); dropTmp(); }); // 下完了、或用户中途取消：临时件当场清掉
    stream.pipe(res);
  });

  // —— 一键恢复（用户 2026-08-15「备份后的文件怎么一键导入」）：上传「一键备份」的 zip → 恢复到数据根。
  //    安全三道闸：①先打一份「恢复前快照」存进 _restore-snapshots/（恢复错了随时能再换回去，只留最近 3 份）；
  //    ②逐文件 CRC 校验，任何不过整体中止、零改动；③只恢复核心数据文件（媒体/项目/浏览器库绝不碰）。
  //    ★T110：恢复落位后立刻热加载（知识库读缓存失效 + 向量索引整体重载 + 影子事实层重放），运行中的后端当场生效——
  //    回执从「需重启」改成「已热加载·无需重启」；哪件没刷成如实点名并请其重启一次（绝不假报）。
  r.post('/restore', requireAuth, requireAdmin, async (req, res) => {
    if (!appDataRoot) {
      res.status(500).json({ error: '数据根未配置，无法恢复' });
      return;
    }
    const { pipeline } = await import('node:stream/promises');
    const fsMod = await import('node:fs');
    const pathMod = await import('node:path');
    const { applyZipToDirectory, maxArchiveBytes, openZipSource } = await import('../core/zip.js');
    const { beginRestore, endRestore, invalidateAllStores } = await import('../storage/invalidate.js');
    const { flushAllConversations } = await import('../chat/conversations.js');
    // 1) 流式接包到临时文件（不整块驻留请求内存；体积上限走 maxArchiveBytes，缺省 3.8GB 与备份同口径、可配）
    let priv: ReturnType<typeof makePrivateTmp> | null = null;
    const leave = enterBackground(); // 包传完后关掉网页，恢复照样往下做，所以不看连接
    try {
      priv = makePrivateTmp('oa-restore-'); // 恢复包里可能带主密钥：只许本人读（2026-12-23）
      const tmp = priv.file('restore.zip');
      await pipeline(req, fsMod.createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
      const st = fsMod.statSync(tmp);
      if (st.size < 22) {
        res.status(400).json({ error: '没收到压缩包内容——请重新选择「一键备份」下载的 zip 再试' });
        return;
      }
      // T104：上限不再写死在这里——统一读 maxArchiveBytes()；整包**绝不再 readFileSync 进内存**，
      //       下面直接把路径交给流式恢复。
      // T134：zip64 落地后缺省已无 4GB 天花板，只有本机主动配了 OWLAGENT_MAX_ARCHIVE 收窄才会命中这里。
      if (st.size > maxArchiveBytes()) {
        res.status(400).json({ error: `包 ${(st.size / 1024 / 1024 / 1024).toFixed(1)}GB 超过本机配置的归档上限（OWLAGENT_MAX_ARCHIVE）——调大或清空该环境变量即可恢复（zip 格式本身已支持 4GB 以上）` });
        return;
      }
      // 1.5) 备份口令（2026-09-16）：先定下「钥匙怎么办」——包里只有加密后的钥匙、本机钥匙又对不上时要口令；
      //      没给 / 不对 / 封存件坏了一律在打快照之前就拒（数据根一字未动）。口令只经请求头进来，绝不进日志与回执。
      const { planRestoreKey } = await import('./backup-key.js');
      const { SEALED_KEY_FILE } = await import('../core/vault-seal.js');
      const { activeVault } = await import('../core/vault.js');
      const zsrc = openZipSource(tmp);
      let passphrase = '';
      try {
        passphrase = decodeURIComponent(String(req.headers['x-owlagent-backup-passphrase'] || ''));
      } catch {
        passphrase = ''; // 编码坏了按没给口令处理（下面如实回「要口令」）
      }
      const keyPlan = await planRestoreKey({
        names: zsrc.entries.map((e) => e.name),
        readSealed: async () => {
          const ent = zsrc.entries.find((e) => e.name === SEALED_KEY_FILE);
          return ent ? (await zsrc.readEntry(ent)).toString('utf-8') : null;
        },
        localKcv: activeVault()?.kcv() ?? null,
        passphrase,
        skipKey: req.headers['x-owlagent-restore-skip-key'] === '1',
      });
      if (keyPlan.mode === 'refuse') {
        res.status(400).json({ error: keyPlan.error, code: keyPlan.code });
        return;
      }
      // 2) 恢复前快照：把当前核心数据先备一份（恢复错了能再换回去）
      const snapDir = pathMod.join(appDataRoot, '_restore-snapshots');
      fsMod.mkdirSync(snapDir, { recursive: true });
      const old = fsMod.readdirSync(snapDir).filter((f) => f.endsWith('.zip')).sort();
      if (old.length >= 3) {
        for (const f of old.slice(0, old.length - 2)) {
          try {
            fsMod.unlinkSync(pathMod.join(snapDir, f));
          } catch { /* 删旧快照失败不拦恢复 */ }
        }
      }
      const d = new Date();
      const p2 = (n: number): string => String(n).padStart(2, '0');
      const snapName = `恢复前快照-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.zip`;
      // T104：快照边打边落盘——原先 snapChunks 数组 + Buffer.concat 会把整份快照（可达 GB 级）
      //   驻留内存两份，还撞 Buffer 的单块上限。改成写句柄逐块 writeSync：内存恒定（一块）。
      //   用同步写而非 createWriteStream：zipDirectoryToChunks 的 onChunk 是同步回调、其内部读盘本就是
      //   同步的（readSync/readFileSync），期间事件循环压根不转——挂流只会把块全堆进写缓冲，等于没省。
      const snapPath = pathMod.join(snapDir, snapName);
      let snapDone = false;
      // ★2026-09-20：快照也交给**工作线程**（与定时备份、一键备份同一处真源 packZipFile）——
      //   此前是主线程全同步打包，数据根一大就把事件循环按住十几分钟（9/19 真机教训，见一键备份那段注释）。
      try {
        const { collectBackupEntries: collectEntries } = await import('../core/zip.js');
        const { packZipFile } = await import('./backup-scheduler.js');
        await packZipFile(collectEntries(appDataRoot), snapPath);
        snapDone = true;
      } finally {
        // 打快照中途失败（如磁盘写满）→ 删掉半截包，绝不把损坏的「恢复前快照」留给用户误选
        if (!snapDone) try { fsMod.unlinkSync(snapPath); } catch { /* 尽力清理 */ }
      }
      // 3) 应用恢复（applyZipToDirectory 内含全部安全闸：路径安全/CRC 全过才落盘/核心锚点白名单/排除目录）
      //    T104：传**临时文件路径**而非整包字节——几 GB 的包也只按块流过，内存恒定。
      //    ★T110 落位段收口（三步顺序不许调换）：
      //      ① 落位**前**把会话库的防抖 pending 冲干净——ConversationStore 是 400ms 合并落盘，
      //         不冲的话那笔 pending 会在落位后 flush 出去，把刚恢复回来的 conversations.json 整份盖掉（真丢数据）；
      //      ② 落位那几秒置恢复期旗标：HTTP 写请求 409 请其稍后再试（读照常）。旗标**只罩这一段**——
      //         接包/快照/解包三段（可达二十分钟）照常允许写入，绝不把一次恢复变成二十分钟只读；
      //      ③ 落位完刷内存态，回执据实说「无需重启」还是「请重启一次」。
      const r = await applyZipToDirectory(tmp, appDataRoot, {
        inject: keyPlan.mode === 'unsealed' ? keyPlan.inject : undefined, // 备份口令：口令解开的主钥随包内文件同一批落位
        onCommitStart: () => {
          flushAllConversations(); // ① 绝不让防抖 pending 反盖恢复结果
          beginRestore(); // ②
        },
        onCommitEnd: () => endRestore(), // 成功/失败都清，绝不把系统卡在只读态
      });
      const hot = await invalidateAllStores('一键恢复', true); // ③
      const hotLoaded = hot.failed.length === 0;
      log.info(`一键恢复完成：${r.applied} 个文件（快照 ${snapName}；跳过 ${r.skipped.length} 个非核心条目；热加载 ${hot.ran.length} 件${hot.failed.length ? '·未刷成 ' + hot.failed.length + ' 件' : ''}）`);
      res.json({
        ok: true,
        applied: r.applied,
        snapshot: snapName,
        hotLoaded,
        // 备份口令：钥匙怎么处理的如实说（口令取回 / 用户明说不恢复→密钥要重填）；其余情形不带这个字段
        ...(keyPlan.mode === 'unsealed' ? { keyNote: '已用备份口令取回密钥。' } : keyPlan.mode === 'skipped' ? { keyNote: keyPlan.note } : {}),
        note: hotLoaded
          ? '已热加载·无需重启'
          : `数据已恢复；其中 ${hot.failed.map((f) => f.name).join('、')} 没能热加载（${hot.failed.map((f) => f.error).join('；')}）——重启一次程序即可完全生效`,
      });
    } catch (e) {
      log.error('一键恢复失败：' + (e as Error).message);
      // BUG-05：写到一半失败时绝不能谎称「未改动任何数据」——带上了已写入数就如实说，
      // 并指路刚打的「恢复前快照」（能把已改的文件换回去）。
      const applied = (e as Error & { appliedCount?: number }).appliedCount;
      // ★T110：写到一半才失败＝盘上确实换过一批文件了，内存态必须跟着刷一遍——
      //   知识库有 mtime 校验能自愈，向量索引与影子事实层没有，不刷就会拿着「换过的盘 + 没换的内存」继续跑。
      //   逐件容错、绝不抛（invalidateAllStores 自己收口），更不许把这一步的问题盖掉上面那句诚实回执。
      if (typeof applied === 'number' && applied > 0) await invalidateAllStores('一键恢复中途失败后收口', true);
      const honest = typeof applied === 'number' && applied > 0
        ? `恢复中途失败：已写入 ${applied} 个文件后中断（原因：${(e as Error).message}）。` +
          `刚自动留的「恢复前快照」在 设置→数据备份/_restore-snapshots，再执行一次恢复选它即可把已改的换回去。`
        : ((e as Error).message || '恢复没成功，未改动任何数据');
      res.status(400).json({ error: honest });
    } finally {
      priv?.dispose();
      leave();
    }
  });


  // —— T96 每日自动备份：设置 / 状态 / 立即备份 / 目录清点 / 旧包就地修复（全部仅管理员）——
  //    定时轮询由 bootstrap 的 60s 定时器驱动，本组端点只做「看和改」。
  const needRoot = (res: Response): boolean => {
    if (appDataRoot) return true;
    res.status(500).json({ error: '数据根未配置，无法备份' });
    return false;
  };

  // 新页面随操作带回上次读到的目录。老版本未发送该字段时，仍沿用原接口。
  function matchesBackupDir(req: Request, res: Response, dir: string): boolean {
    const expected = (req.body as { expectedDir?: unknown } | undefined)?.expectedDir;
    if (expected === undefined || expected === dir) return true;
    res.status(409).json({ code: 'BACKUP_DIR_CHANGED', error: '备份目录已变更。请核对最新目录后再操作。' });
    return false;
  }

  r.get('/backup/status', requireAuth, requireAdmin, async (_req, res) => {
    if (!needRoot(res)) return;
    const { backupStatus } = await import('./backup-scheduler.js');
    res.json(backupStatus(appDataRoot!));
  });

  r.put('/backup/settings', requireAuth, requireAdmin, async (req, res) => {
    if (!needRoot(res)) return;
    const { writeBackupSettings, validateTargetDir, readBackupSettings } = await import('./backup-scheduler.js');
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!matchesBackupDir(req, res, readBackupSettings(appDataRoot!).targetDir)) return;
    let driveNote = '';
    if (typeof body.targetDir === 'string' && body.targetDir.trim()) {
      const moved = remapMissingDrive(body.targetDir); // 这台电脑上没有那个盘 → 直接改用 C 盘同样的位置（2026-09-26）
      body.targetDir = moved.path;
      driveNote = moved.note;
      const bad = validateTargetDir(moved.path);
      if (bad) {
        res.status(400).json({ error: bad });
        return;
      }
    }
    const patch: Record<string, unknown> = {};
    for (const k of ['enabled', 'hour', 'minute', 'targetDir', 'keep', 'overdueDays', 'forceEveryDays', 'repoBundle', 'single']) {
      if (body[k] !== undefined) patch[k] = body[k];
    }
    const settings = writeBackupSettings(appDataRoot!, patch);
    log.info(`自动备份设置已更新：${settings.enabled ? '开' : '关'}·每天 ${settings.hour}:${String(settings.minute).padStart(2, '0')}·${settings.single ? '唯一备份（只留最新一份）' : `保留 ${settings.keep} 份`}·目录 ${settings.targetDir}`);
    res.json({ ok: true, settings: readBackupSettings(appDataRoot!), ...(driveNote ? { note: driveNote } : {}) });
  });

  // 管理员点了「立即备份」＝他就是要一份现在的包：force 跳过「数据未变则跳过」那条判据。
  r.post('/backup/run-now', requireAuth, requireAdmin, async (req, res) => {
    if (!needRoot(res)) return;
    const { runBackupOnce, readBackupSettings } = await import('./backup-scheduler.js');
    const settings = readBackupSettings(appDataRoot!);
    if (!matchesBackupDir(req, res, settings.targetDir)) return;
    const r2 = await runBackupOnce(appDataRoot!, { settings, reason: 'manual', force: true });
    res.json(r2);
  });

  // —— 备份口令（2026-09-16 用户拍板·可选）：设 / 换口令＝用口令把主钥封存成数据根里的 .vault-key.sealed.json，
  //    之后的备份包只带它、不带明文主钥；清掉＝删封存件，备份照旧带明文钥匙。
  //    口令只在请求体里、只参与这一次计算：绝不落盘、不进日志、不进回执。
  r.put('/backup/passphrase', requireAuth, requireAdmin, async (req, res) => {
    if (!needRoot(res)) return;
    const { activeVault } = await import('../core/vault.js');
    const { SEALED_KEY_FILE, PASSPHRASE_MIN_LEN } = await import('../core/vault-seal.js');
    const { writeJsonAtomic } = await import('../core/safe-store.js');
    const pathMod = await import('node:path');
    const raw = (req.body as { passphrase?: unknown } | undefined)?.passphrase;
    const passphrase = typeof raw === 'string' ? raw : '';
    const vault = activeVault();
    if (!vault) {
      res.status(500).json({ error: '保险库还没就位，没法设备份口令' });
      return;
    }
    if ([...passphrase].length < PASSPHRASE_MIN_LEN) {
      res.status(400).json({ error: `备份口令至少 ${PASSPHRASE_MIN_LEN} 个字` });
      return;
    }
    try {
      writeJsonAtomic(pathMod.join(appDataRoot!, SEALED_KEY_FILE), await vault.sealWith(passphrase), { secret: true });
      log.info('备份口令已设置：之后的备份包只带加密后的钥匙');
      res.json({ ok: true, keyProtection: 'sealed' });
    } catch (e) {
      res.status(500).json({ error: '备份口令没设成功：' + ((e as Error).message || '未知原因') });
    }
  });

  r.delete('/backup/passphrase', requireAuth, requireAdmin, async (_req, res) => {
    if (!needRoot(res)) return;
    const { SEALED_KEY_FILE } = await import('../core/vault-seal.js');
    const fsMod = await import('node:fs');
    const pathMod = await import('node:path');
    try {
      fsMod.rmSync(pathMod.join(appDataRoot!, SEALED_KEY_FILE), { force: true });
      log.info('备份口令已清掉：之后的备份照旧带明文钥匙');
      res.json({ ok: true, keyProtection: 'plain' });
    } catch (e) {
      res.status(500).json({ error: '备份口令没清掉：' + ((e as Error).message || '未知原因') });
    }
  });

  r.get('/backup/files', requireAuth, requireAdmin, async (_req, res) => {
    if (!needRoot(res)) return;
    const { readBackupSettings, listBackupFiles } = await import('./backup-scheduler.js');
    const s = readBackupSettings(appDataRoot!);
    res.json({ dir: s.targetDir, files: listBackupFiles(s.targetDir) });
  });

  // 删除备份文件（用户 2026-09-19：旧备份越攒越大占地方，界面上要能自己删）：只认本产品打的备份文件名、就在备份目录里的普通文件，
  //   别的名字 / 带路径的一律拒绝（逐个说明原因）；删完回最新的文件列表。界面先确认、说清删了恢复不了。
  r.post('/backup/delete', requireAuth, requireAdmin, async (req, res) => {
    if (!needRoot(res)) return;
    const { deleteBackupFiles, readBackupSettings, listBackupFiles } = await import('./backup-scheduler.js');
    const a = getAuth(res)!;
    if (!matchesBackupDir(req, res, readBackupSettings(appDataRoot!).targetDir)) return;
    const out = deleteBackupFiles(appDataRoot!, (req.body as { files?: unknown } | undefined)?.files);
    if (!out.ok) {
      res.status(400).json(out);
      return;
    }
    if (out.deleted.length) log.info(`管理员 ${a.username} 删除了 ${out.deleted.length} 个备份文件，腾出 ${Math.round(out.freedBytes / 1024 / 1024)}MB`);
    const dir = readBackupSettings(appDataRoot!).targetDir;
    res.json({ ...out, dir, files: listBackupFiles(dir) });
  });

  // 「唯一备份」打开那一刻：本实例的旧包当场只留最新一份（与到点轮转同一套护栏·正在备份时不动手）。
  r.post('/backup/keep-newest', requireAuth, requireAdmin, async (req, res) => {
    if (!needRoot(res)) return;
    const { keepNewestOnly, readBackupSettings, listBackupFiles } = await import('./backup-scheduler.js');
    const a = getAuth(res)!;
    const settings = readBackupSettings(appDataRoot!);
    if (!matchesBackupDir(req, res, settings.targetDir)) return;
    if (!settings.single) {
      res.status(409).json({ code: 'BACKUP_POLICY_CHANGED', error: '“仅留最新一份”未开启，未清理旧备份。' });
      return;
    }
    const out = keepNewestOnly(appDataRoot!);
    if (out.deleted.length) log.info(`管理员 ${a.username} 打开唯一备份：清掉 ${out.deleted.length} 个旧备份文件，腾出 ${Math.round(out.freedBytes / 1024 / 1024)}MB`);
    const dir = readBackupSettings(appDataRoot!).targetDir;
    res.json({ ...out, dir, files: listBackupFiles(dir) });
  });

  // —— 系统提醒（2026-09-20 用户：「类似这样的提醒，不要弹出了」）——
  //    以前这些提醒只有一条路：弹成页面顶部横幅，点掉就没了、刷新也找不回来（所谓「收件箱」其实就是那几条横幅）。
  //    现在给它一个安静的去处：这里列出当前全部提醒，界面收进「使用体验 → 系统提醒」；用户点「知道了」才消。
  //    **只是换地方显示，一条都不少**：产生提醒的判断、去重、通道推送全都一字未动。
  //    「知道了」＝**标记已读**，绝不是把条目删掉：条目和 24 小时去重记忆原样留着，
  //    否则同一个毛病（比如通道一直连不上）下一轮巡检就会当成新情况重新推一条微信——
  //    点一次「知道了」反而换来一条新推送。带 ?all=1 可以连看过的一起列出来（看过的不等于没发生过）。
  const alertView = (i: { key: string; level: string; text: string; at: number; firstAt: number; ackedAt?: number }) =>
    ({ key: i.key, level: i.level, text: i.text, at: i.at, firstAt: i.firstAt, ...(i.ackedAt ? { ackedAt: i.ackedAt } : {}) });

  r.get('/alerts', requireAuth, requireAdmin, async (req, res) => {
    const alerts = await import('../core/alerts.js');
    const all = String((req.query as { all?: unknown } | undefined)?.all ?? '') === '1';
    res.json({ issues: alerts.issues({ unackedOnly: !all }).map(alertView) });
  });

  r.post('/alerts/dismiss', requireAuth, requireAdmin, async (req, res) => {
    const key = String((req.body as { key?: unknown } | undefined)?.key ?? '').trim();
    if (!key) { res.status(400).json({ error: '请指定要消掉的提醒' }); return; }
    const alerts = await import('../core/alerts.js');
    alerts.ack(key);
    const a = getAuth(res)!;
    log.info(`管理员 ${a.username} 把系统提醒标为已读：${key}`);
    res.json({ ok: true, issues: alerts.issues({ unackedOnly: true }).map(alertView) });
  });

  // —— 网络自检（2026-09-20）：「连不上到底是谁的锅」一键重测。
  //    只对写死的几个目标握一次手（不发任何数据、不接受外部传进来的地址），回结构化结果 + 一句人话结论。
  r.get('/netcheck', requireAuth, requireAdmin, async (_req, res) => {
    const nc = await import('../core/netcheck.js');
    nc.resetNetCheckCache(); // 「再测一次」就得是真的重测
    const r2 = await nc.cachedNetCheck({ timeoutMs: 6000 });
    res.json(r2);
  });

  // 旧缺陷包就地修复：只补包尾 4 个字节的目录长度，包内数据一字节不动。
  //   绝不退化成「老包没救了、拿今天的数据重打一份」——那等于宣告历史状态作废。
  r.post('/backup/repair', requireAuth, requireAdmin, async (req, res) => {
    if (!needRoot(res)) return;
    const pathMod = await import('node:path');
    const { readBackupSettings, AUTO_RE, MANUAL_RE, repairOne } = await import('./backup-scheduler.js');
    const targetDir = readBackupSettings(appDataRoot!).targetDir;
    if (!matchesBackupDir(req, res, targetDir)) return;
    const raw = String((req.body as { file?: unknown } | undefined)?.file ?? '').trim();
    if (!raw) {
      res.status(400).json({ error: '请指定要修复的备份包' });
      return;
    }
    let abs: string;
    if (pathMod.isAbsolute(raw)) {
      if (!/\.zip$/i.test(raw)) {
        res.status(400).json({ error: '只能修复 .zip 备份包' });
        return;
      }
      abs = raw;
    } else {
      // 纯文件名：必须整条命中自动包/手动包正则（含 .. 或路径分隔符的一律挡在门外）
      if (!AUTO_RE.test(raw) && !MANUAL_RE.test(raw)) {
        res.status(400).json({ error: '这个文件名不像本产品打的备份包，为安全起见不处理' });
        return;
      }
      abs = pathMod.join(targetDir, raw);
    }
    try {
      res.json(repairOne(abs));
    } catch (e) {
      res.status(400).json({ error: (e as Error).message });
    }
  });

  // 进入代登：POST /api/admin/impersonate  { username: 目标普通用户 } → { ok, token, target, expiresAt }
  //   链路：requireAuth → denyNesting（防套娃·先于 requireAdmin）→ requireAdmin。
  //   denyNesting 先行，确保代登态再次发起得到明确的 409「请先退出」，而非被 requireAdmin 误报 403「仅管理员可用」。
  r.post('/impersonate', requireAuth, denyNesting, requireAdmin, (req, res) => {
    const a = getAuth(res)!;
    const target = String(req.body?.username ?? '').trim();
    if (!target) {
      res.status(400).json({ error: '请提供要代登的用户名' });
      return;
    }
    if (target === a.username) {
      res.status(400).json({ error: '不能代登自己' });
      return;
    }
    const acc = auth.accounts.findByUsername(target);
    if (!acc) {
      res.status(404).json({ error: '目标用户不存在' });
      return;
    }
    if (acc.role === 'admin') {
      res.status(403).json({ error: '不能代登其他管理员（仅可代登普通用户）' });
      return;
    }
    if (!auth.isUsable(acc)) {
      res.status(400).json({ error: '目标用户已停用或已过期，不能代登' });
      return;
    }
    const { token, expiresAt } = auth.tokens.issueImpersonation(a.username, target);
    // 强制留痕（§8.3）：进入代登（真实管理员 / 目标 / 到期；时间戳由 logger 自动加），不可关闭。
    log.info('代登·进入', { admin: a.username, target, expiresAt });
    res.json({ ok: true, token, target: toPublicUser(acc), expiresAt });
  });

  // 退出代登：POST /api/admin/impersonate/exit （须持代登令牌、处于代登态）→ 销毁该令牌、回到管理员自身。
  //   退出态身份是被代登的目标（role 可能非 admin），故**不挂 requireAdmin**——以「必须处于代登态」为闸。
  r.post('/impersonate/exit', requireAuth, (req, res) => {
    const a = getAuth(res)!;
    if (!a.impersonatedBy) {
      res.status(400).json({ error: '当前不在代登态' });
      return;
    }
    const token = extractToken(req);
    if (token) auth.tokens.revokeSession(token);
    // 强制留痕（§8.3）：退出代登。
    log.info('代登·退出', { admin: a.impersonatedBy, target: a.username });
    res.json({ ok: true });
  });

  return r;
}

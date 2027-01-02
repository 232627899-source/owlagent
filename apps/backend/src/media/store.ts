import path from 'node:path';
import { safeSeg as safeSegShared } from '../core/strbits.js'; // 2026-08-28 体检收口
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ensureDir, resolveAppDataRoot } from '../config/paths.js';
import { foldNameKey } from '../core/platform/fs-case.js';
import { MediaStorage } from './storage.js';

export interface ModelTransfer {
  readonly file: string;
  publish: (bytes: number, ext: string, mime: string, name: string, key: string) => Promise<string>;
  close: () => Promise<void>;
}

async function digestFile(filename: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}


/** 单个上传文件大小上限（流式落盘，不进内存）。默认 4GB，容纳"几个 G 的视频"；可 env 覆盖。 */
const DEFAULT_MAX_UPLOAD_BYTES = Number(process.env.OWLAGENT_MAX_UPLOAD_BYTES) || 4 * 1024 * 1024 * 1024;

/**
 * 图片最小字节数门槛：真实生成图都是几十 KB 以上；几十~几百字节的"图"是空图/损坏（模型偶发返回空内容）。
 * 低于此值的图片一律拒绝存盘、拒绝展示——免得硬盘留下 70 字节空图、前端显示坏图（血泪：发现过这种）。
 */
export const MIN_IMAGE_BYTES = 1024;

/** 旁车①「真实显示文件名」（<磁盘名>.name）——发微信/下载卡按原名展示。 */
export const NAME_SIDECAR_SUFFIX = '.name';
/** 旁车②「PPT 真源大纲」（<磁盘名>.source）——在线编辑优先读真源重渲。 */
export const SOURCE_SIDECAR_SUFFIX = '.source';
/**
 * ★旁车③「出生时刻」（<磁盘名>.t·T132）：空文件，自身 mtime＝这个**名字**诞生的那一刻。
 *
 * 为什么非它不可：同内容去重走的是**硬链接**，新名字与旧字节共用同一个 inode——而 mtime/ctime 都是
 * inode 级、**所有名字共享**。于是「今天 link 出来的新名字」看上去是 30 天前的旧货：
 * 「把刚做的发我微信」挑错文件、清理面板把刚做好的成品判成过期可删。
 * birthtime 在各平台对硬链接的语义并不一致（多数文件系统同样是 inode 级），不能拿来当 per-name 出生时刻，
 * 只有「每个名字自己的一份 0 字节旁车」才记得住。
 */
export const BORN_SIDECAR_SUFFIX = '.t';
/** 三种旁车后缀的**唯一真源**（删主文件时连带删、清理遍历时不独立成项）。 */
export const SIDECAR_SUFFIXES = [NAME_SIDECAR_SUFFIX, SOURCE_SIDECAR_SUFFIX, BORN_SIDECAR_SUFFIX] as const;

/** 这个**名字**的出生时刻＝max(文件自身 mtime, 出生旁车 mtime)。纯函数（cleanup 侧复用同一把尺，绝不各写一份）。 */
export function bornAtFrom(fileMtimeMs: number, sidecarMtimeMs: number): number {
  return Math.max(fileMtimeMs || 0, sidecarMtimeMs || 0);
}

/**
 * 这个名字是不是**某个真实存在的主文件**的旁车（而非产物本体）。
 *
 * ★铁律 0：判据必须带「同目录存在同名主文件」这一条——扩展名在本 store 是**净化**不是白名单
 * （regression-media 源码闸钉死「任何扩展名都放行」），用户真能落出 `<uuid>.t` 这样的产物；
 * 只按后缀一刀切会让这类文件「发不出去也下不到」＝把本来能做到的事变成做不到。
 * 而媒体库的磁盘名恒为 `<uuid>.<ext>`，真旁车的主文件（`<uuid>.<ext>`）必然同目录存在，
 * 用户上传出来的 `<uuid>.t` 则永远没有名为 `<uuid>` 的兄弟——两者天然分得开。
 *
 * @param hasSibling 同目录是否存在名为 base 的文件（调用方给：目录名 Set 查表 或 existsSync）
 * @returns 主文件名；不是旁车则 null
 */
export function sidecarOwnerOf(name: string, hasSibling: (base: string) => boolean): string | null {
  for (const suf of SIDECAR_SUFFIXES) {
    if (!name.endsWith(suf)) continue;
    const base = name.slice(0, -suf.length);
    if (base && hasSibling(base)) return base;
  }
  return null;
}

/**
 * 同源媒体 URL（`/api/media/<user>/<cat>/<file>`）解析——resolveByUrl / deleteByUrl / 清理引用集合
 * 共用这**一处**解析（同一逻辑只留一处真源）。
 * 只做解析、**不做任何安全判定**：属主闸 / 类目白名单 / basename 防穿越 / 旁车拒收全部原样留在各调用点，
 * 一道都没少、一道都没松。
 */
export function parseMediaUrl(url: string): { user: string; cat: string; name: string } | null {
  let pathname = url || '';
  try {
    pathname = new URL(url, 'http://x').pathname;
  } catch {
    /* 已是相对路径 → 原样用 */
  }
  const m = /^\/api\/media\/([^/]+)\/([^/]+)\/([^/?#]+)$/.exec(pathname);
  if (!m) return null;
  try {
    return { user: decodeURIComponent(m[1]), cat: decodeURIComponent(m[2]), name: decodeURIComponent(m[3]) };
  } catch {
    return null; // 坏转义 → 不认
  }
}

/** 引用保护按实际文件比较。磁盘不分大小写时（Windows、多数 macOS）两种写法是同一个文件，下载参数和 URL 编码也不改变文件。 */
export function mediaPathKey(relative: string): string {
  return foldNameKey(relative, process.env.OWLAGENT_FILES_ROOT || resolveAppDataRoot());
}

export function mediaReferenceKey(url: string): string | undefined {
  const p = parseMediaUrl(url);
  return p ? mediaPathKey(`${p.user}/${p.cat}/${p.name}`) : undefined;
}

/**
 * 可按 URL 反解(resolveByUrl) / 删除(deleteByUrl) / 流式落盘覆盖类目(saveStream) 的媒体类型白名单——
 * store 内三处共用这一处口径（同一逻辑只留一处）。scratch(临时WAV)/transcripts(转写缓存·含逐字稿)
 * 等服务端内部目录**绝不**在内：既不可对外托管、也不该被当产物反解/删除。
 * 注：guard.ts 另有一份下载托管专用的 SERVABLE_CATEGORIES（独立正向白名单·防裸 static），需与此保持一致。
 */
const MEDIA_CATEGORIES = new Set(['images', 'files', 'audio', 'video', 'recordings']);

/**
 * 媒体 / 产出文件的本地硬盘存储（按用户 + 文件类型分目录）。
 *
 * 目录结构：<文件根>/<用户专属目录>/<类型>/<uuid>.<ext>
 *   例：files/u-zhang-3f2a9c/images/9b1e….png
 *
 * 这样：①每个用户的产出文件互相隔离、归档清晰；②便于后续云端按用户算配额(如 ≤500MB)、
 * 定期清理过期文件，防止硬盘越积越满。文件根可由 OWLAGENT_FILES_ROOT 覆盖（云端可指向大容量卷）。
 * 路径以数据根锚定、可移植；对外用同源相对 URL（随域名走）。
 */
export class MediaStore {
  private readonly root: string;
  readonly storage: MediaStorage;
  constructor(appDataRoot: string) {
    this.root = process.env.OWLAGENT_FILES_ROOT
      ? path.resolve(process.env.OWLAGENT_FILES_ROOT)
      : path.join(appDataRoot, 'files');
    this.storage = new MediaStorage(this.root);
  }
  /** 供静态托管用的文件根绝对路径。 */
  get directory(): string {
    return this.root;
  }

  /**
   * 某用户专属目录的「安全目录名」——与 save/saveStream/resolveByUrl 落盘同一口径（safeSeg）。
   * 供下载安全闸（08#28 属主判定）把 URL 里的 user 段与请求者的真实目录名比对，越权即拒。
   */
  userSeg(profileDir: string): string {
    return this.safeSeg(profileDir, 'default');
  }

  /** 目录名净化：只留安全字符，绝不让其穿越目录（路径安全）。 */
  private safeSeg(s: string, fallback: string): string {
    return safeSegShared(s, fallback);
  }
  private category(mime?: string): string {
    if (mime?.startsWith('image/')) return 'images';
    if (mime?.startsWith('audio/')) return 'audio';
    if (mime?.startsWith('video/')) return 'video';
    return 'files';
  }

  /** 文件流和内存输入共享同一条发布路径。只把已经成功落盘的内容加入去重库。 */
  private putDedup(dir: string, diskName: string, source: Buffer | string): void {
    const target = path.join(dir, diskName);
    const hash = createHash('sha256');
    if (typeof source === 'string') {
      const fd = fs.openSync(source, 'r');
      try {
        const buf = Buffer.allocUnsafe(1024 * 1024);
        let n: number;
        while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
      } finally {
        fs.closeSync(fd);
      }
    } else {
      hash.update(source);
    }
    const contentDir = path.join(dir, '.content');
    const content = path.join(contentDir, hash.digest('hex').slice(0, 32));
    if (fs.existsSync(content)) {
      try {
        fs.linkSync(content, target);
        this.stampBorn(target);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
        // 内容被回收或当前磁盘不支持硬链接，仍可独立保存。
      }
    }

    let stagingDir = contentDir;
    try { ensureDir(contentDir); } catch { stagingDir = dir; }
    const tmp = path.join(stagingDir, `${path.basename(content)}.${process.pid}.${randomUUID()}.tmp`);
    try {
      if (typeof source === 'string') fs.copyFileSync(source, tmp, fs.constants.COPYFILE_EXCL);
      else fs.writeFileSync(tmp, source, { flag: 'wx' });
      try {
        fs.linkSync(tmp, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
        // 先独占目标名，避免并发重试覆盖已有交付物。只移动暂存文件，不再复制一份大文件。
        fs.closeSync(fs.openSync(target, 'wx'));
        try {
          fs.renameSync(tmp, target);
        } catch (moveError) {
          fs.rmSync(target, { force: true });
          throw moveError;
        }
        return;
      }
      try { fs.linkSync(tmp, content); } catch { /* 已有并发写入或缓存不可用，目标文件已完整发布。 */ }
    } catch (e) {
      throw this.storage.writeError(e);
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* 遗留临时文件由孤儿清理回收。 */ }
    }
  }

  /** 盖「出生时刻」旁车：空文件，自身 mtime＝现在。写失败绝不影响主存（bornAt 自动退回文件 mtime）。 */
  private stampBorn(target: string): void {
    try {
      fs.writeFileSync(target + BORN_SIDECAR_SUFFIX, '');
    } catch {
      /* 旁车写失败＝该名字退回按 inode mtime 计龄，主存与去重都不受影响 */
    }
  }

  /** 这个**名字**的出生时刻（毫秒）：max(文件 mtime, 出生旁车 mtime)。文件读不到 → 0。 */
  bornAt(diskPath: string): number {
    let mt = 0;
    try {
      mt = fs.statSync(diskPath).mtimeMs;
    } catch {
      return 0;
    }
    let side = 0;
    try {
      side = fs.statSync(diskPath + BORN_SIDECAR_SUFFIX).mtimeMs;
    } catch {
      /* 无旁车（首次落库 / 老文件）→ 就用文件 mtime */
    }
    return bornAtFrom(mt, side);
  }

  /**
   * ★内容库回收（T132）：删掉某个名字之后，如果那份字节再没有别的名字用了，就把 `.content` 里的副本也删掉。
   *
   * 性能闸：调用方只在**删前 nlink===2**（＝内容副本 + 本名字）时才叫它——删对话是逐个 URL 循环调用的
   * （conv-routes 一次能删几百个），没有这道闸就是 O(名字数 × 内容库) 的全扫。
   * 安全：按 **bigint ino** 精确匹配——Windows 上普通 `fs.Stats.ino` 是有损 Number（本机实测同一文件
   *   155092712169803330 vs 真值 …337），拿它匹配有概率匹到**另一个文件**并把它删掉。
   * 数据安全论证：只在副本自身 `nlink===1` 时才删——即便某些文件系统把 nlink 报错，删掉内容库副本也
   *   **永远不会丢用户数据**（字节由用户那些名字撑着），最坏结果只是「这份字节以后没法再去重」。
   * @returns 真正释放的字节数
   */
  private reclaimContentByIno(dir: string, ino: bigint): number {
    const contentDir = path.join(dir, '.content');
    let names: string[];
    try {
      names = fs.readdirSync(contentDir);
    } catch {
      return 0; // 没有内容库（这份没走去重）→ 无可回收
    }
    for (const n of names) {
      const p = path.join(contentDir, n);
      let st: fs.BigIntStats;
      try {
        st = fs.statSync(p, { bigint: true });
      } catch {
        continue;
      }
      if (st.ino !== ino) continue;
      if (st.nlink !== 1n) return 0; // 还有别的名字在用这份字节 → 绝不删
      try {
        fs.unlinkSync(p);
        return Number(st.size);
      } catch {
        return 0;
      }
    }
    return 0;
  }

  /**
   * ★内容库孤儿扫除（T132）：`.content` 里 nlink===1 的副本＝再没有任何名字引用它的字节，即纯垃圾。
   * 覆盖三种漏网：①进程被杀/断电导致 link 没做成；②老版本删文件时还没有回收逻辑；③绕过 deleteByUrl 的直删。
   * 顺带清掉崩溃遗留的 `<hash>.<pid>.<uuid>.tmp`（它们同样 nlink===1）。
   *
   * @param profileDir 只扫某用户；**不传＝全库扫**（启动期用这个——只扫一个用户等于别人的孤儿永远清不掉）
   * @param opts.minAgeMs 刚落库的副本留缓冲（默认 60s），避开仍在写入的临时文件；
   *   已发布的文件名与去重库独立，回收缓存不会删除用户文件。
   */
  sweepOrphanContent(profileDir?: string, opts: { minAgeMs?: number } = {}): { files: number; bytes: number } {
    const cutoff = Date.now() - (opts.minAgeMs ?? 60_000);
    let files = 0;
    let bytes = 0;
    let users: string[];
    if (profileDir) users = [this.safeSeg(profileDir, 'default')];
    else {
      try {
        users = fs.readdirSync(this.root);
      } catch {
        return { files, bytes };
      }
    }
    for (const user of users) {
      let cats: string[];
      try {
        cats = fs.readdirSync(path.join(this.root, user));
      } catch {
        continue; // 不是目录/读不到 → 跳过
      }
      for (const cat of cats) {
        const contentDir = path.join(this.root, user, cat, '.content');
        let names: string[];
        try {
          names = fs.readdirSync(contentDir);
        } catch {
          continue; // 该类目没开去重
        }
        for (const n of names) {
          try {
            const p = path.join(contentDir, n);
            const st = fs.statSync(p, { bigint: true });
            if (!st.isFile() || st.nlink !== 1n) continue; // 还有名字在用 → 绝不动
            if (Number(st.mtimeMs) > cutoff) continue; // 太新 → 留竞态缓冲
            fs.unlinkSync(p);
            files += 1;
            bytes += Number(st.size);
          } catch {
            /* 单个失败不连累整轮 */
          }
        }
      }
    }
    return { files, bytes };
  }

  /** 给本机 3D 子进程独立的原始文件通道。回执只接收长度和类型，不信任外部路径。 */
  async createModelTransfer(profileDir: string): Promise<ModelTransfer> {
    const user = this.safeSeg(profileDir, 'default');
    const home = path.join(this.root, user);
    this.storage.ensure(home);
    const stage = await fs.promises.mkdtemp(path.join(home, '.model-'));
    const file = path.join(stage, 'output.bin');
    const publish = async (bytes: number, ext: string, mime: string, name: string, key: string) => {
      const st = await fs.promises.lstat(file);
      if (!st.isFile() || st.nlink !== 1 || st.size !== bytes || !bytes || bytes > 800 * 1024 * 1024)
        throw new Error('模型文件不完整，已停止交付');
      const cat = this.category(mime);
      const dir = path.join(home, cat);
      this.storage.ensure(dir);
      const suffix = ext.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin';
      const diskName = 'task-' + createHash('sha256').update(key).digest('hex').slice(0, 32) + '.' + suffix;
      const target = path.join(dir, diskName);
      try {
        // 同一存储盘直接发布完整文件，避免复制数百 MB 并占用事件循环。
        await fs.promises.link(file, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          const prior = await fs.promises.lstat(target);
          if (!prior.isFile() || prior.size !== bytes || await digestFile(target) !== await digestFile(file))
            throw new Error('幂等保存键已对应不同文件，已拒绝覆盖');
        } else {
          // 不支持硬链接的卷沿用独占占位、同卷重命名的交付方式。
          const handle = await fs.promises.open(target, 'wx');
          await handle.close();
          try { await fs.promises.rename(file, target); }
          catch (e) {
            await fs.promises.unlink(target).catch(() => {});
            throw this.storage.writeError(e);
          }
        }
      }
      this.writeFileMetadata(dir, diskName, suffix, name);
      return '/api/media/' + user + '/' + cat + '/' + diskName;
    };
    return { file, publish, close: () => fs.promises.rm(stage, { recursive: true, force: true, maxRetries: 3 }) };
  }

  /**
   * 把磁盘上一份**现成文件**收进媒体库（files 类）——大文件（如批量图片打成的 zip）不进内存、走流式哈希去重。
   * 与 saveFileB64 同口径：uuid 落盘 + 「真实显示文件名」旁车（发微信/下载卡显示原名）。返回同源相对 URL。
   */
  saveFileFromPath(profileDir: string, srcPath: string, ext: string, mime: string, name?: string, sourceJson?: string): string {
    const user = this.safeSeg(profileDir, 'default');
    const cat = this.category(mime);
    const dir = path.join(this.root, user, cat);
    this.storage.ensure(dir);
    const safeExt = (ext || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin';
    const id = randomUUID();
    const diskName = `${id}.${safeExt}`;
    this.putDedup(dir, diskName, srcPath);
    this.writeFileMetadata(dir, diskName, safeExt, name, sourceJson);
    return `/api/media/${user}/${cat}/${diskName}`;
  }

  save(profileDir: string, b64: string, mime?: string): string {
    const buf = Buffer.from(b64 || '', 'base64');
    // 空图/损坏防线：图片太小（几十~几百字节）一律拒存，绝不让 70 字节空图落盘。
    if (mime?.startsWith('image/') && buf.length < MIN_IMAGE_BYTES) {
      throw new Error(`图片数据过小（${buf.length} 字节），疑似空图/损坏，已拒绝存盘`);
    }
    const user = this.safeSeg(profileDir, 'default');
    const cat = this.category(mime);
    const dir = path.join(this.root, user, cat);
    this.storage.ensure(dir);
    const ext = mime && /jpe?g/i.test(mime) ? 'jpg' : mime && /webp/i.test(mime) ? 'webp' : 'png';
    const id = randomUUID();
    this.putDedup(dir, `${id}.${ext}`, buf);
    return `/api/media/${user}/${cat}/${id}.${ext}`;
  }

  /**
   * 把 base64 文档（Word/Excel/PPT 等）按**显式扩展名**落到「用户专属目录/files」，返回同源相对 URL。
   * 与 save() 区别：扩展名不靠 MIME 猜、由调用方给定（docx/xlsx/pptx…），用于"交付物文件"。
   */
  saveFileB64(profileDir: string, b64: string, ext: string, mime?: string, name?: string, sourceJson?: string, idempotencyKey?: string): string {
    const buf = Buffer.from(b64 || '', 'base64');
    if (!buf.length) throw new Error('文档数据为空，已拒绝存盘');
    const user = this.safeSeg(profileDir, 'default');
    const cat = this.category(mime); // 文档类 MIME → 'files'
    const dir = path.join(this.root, user, cat);
    this.storage.ensure(dir);
    const safeExt = (ext || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin';
    const id = idempotencyKey ? `task-${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32)}` : randomUUID();
    const diskName = `${id}.${safeExt}`;
    const target = path.join(dir, diskName);
    if (idempotencyKey && fs.existsSync(target)) {
      const previous = fs.readFileSync(target);
      if (!previous.equals(buf)) throw new Error('幂等保存键已对应不同文件，已拒绝覆盖');
    } else {
      this.putDedup(dir, diskName, buf);
    }
    this.writeFileMetadata(dir, diskName, safeExt, name, sourceJson);
    return `/api/media/${user}/${cat}/${diskName}`;
  }

  /** 大文件和内嵌文件共用同一份显示名与可编辑大纲，避免打开大 PPT 时退回有损反读。 */
  private writeFileMetadata(dir: string, diskName: string, ext: string, name?: string, sourceJson?: string): void {
    const file = path.join(dir, diskName);
    const display = this.displayFileName(name, ext);
    if (display) {
      try { fs.writeFileSync(file + NAME_SIDECAR_SUFFIX, display, 'utf-8'); } catch { /* 不影响主文件下载 */ }
    }
    if (sourceJson) {
      try { fs.writeFileSync(file + SOURCE_SIDECAR_SUFFIX, sourceJson, 'utf-8'); } catch { /* 仍可从原件还原 */ }
    }
  }

  private displayFileName(name: string | undefined, safeExt: string): string | null {
    const base = (name || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').trim().slice(0, 120);
    if (!base) return null;
    return base.toLowerCase().endsWith('.' + safeExt) ? base : `${base}.${safeExt}`;
  }

  /**
   * 找该用户**最近生成**的一份产物（用于"把刚做的发到微信"）：在其专属目录下的
   * images/ 与 files/ 两个子目录里按 mtime 取最新的一个文件。images/ 里→kind='image'，files/ 里→'file'。
   * 目录不存在 / 没有任何文件 → 返回 null。纯标准库 fs，按用户隔离（this.root/<安全目录名>/）。
   */
  findLatest(
    profileDir: string,
  ): { diskPath: string; fileName: string; kind: 'image' | 'file' } | null {
    const user = this.safeSeg(profileDir, 'default');
    let best: { diskPath: string; fileName: string; kind: 'image' | 'file'; born: number } | null =
      null;
    for (const sub of ['images', 'files'] as const) {
      const dir = path.join(this.root, user, sub);
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue; // 子目录不存在 → 跳过
      }
      const nameSet = new Set(names);
      const kind: 'image' | 'file' = sub === 'images' ? 'image' : 'file';
      for (const name of names) {
        if (name.endsWith(NAME_SIDECAR_SUFFIX) || name.endsWith(SOURCE_SIDECAR_SUFFIX)) continue; // 旁车（显示名 / 真源大纲），非产物本体，跳过
        // 出生戳旁车同样不是产物；但判据带「同目录有同名主文件」——真名就叫 `<uuid>.t` 的产物照常发得出（铁律 0）。
        if (name.endsWith(BORN_SIDECAR_SUFFIX) && nameSet.has(name.slice(0, -BORN_SIDECAR_SUFFIX.length))) continue;
        const diskPath = path.join(dir, name);
        let st: fs.Stats;
        try {
          st = fs.statSync(diskPath);
        } catch {
          continue; // 读不到（已删/权限）→ 跳过
        }
        if (st.isDirectory()) continue; // 目录不当产物（.content 内容库·同字节去重的家）
        if (!st.isFile()) continue;
        // ★T132：同内容去重是硬链接，mtime 是 inode 级、**所有名字共享**——今天 link 出来的新名字
        //   会顶着 30 天前的 mtime。得按「出生时刻」（自身 mtime 与出生旁车取大）才挑得中真·刚做好的那份。
        let sideMs = 0;
        if (nameSet.has(name + BORN_SIDECAR_SUFFIX)) {
          try {
            sideMs = fs.statSync(diskPath + BORN_SIDECAR_SUFFIX).mtimeMs;
          } catch {
            /* 旁车刚被删 → 退回文件 mtime */
          }
        }
        const born = bornAtFrom(st.mtimeMs, sideMs);
        if (!best || born > best.born) best = { diskPath, fileName: name, kind, born };
      }
    }
    if (!best) return null;
    // 优先用旁车里的「真实显示文件名」（与对话记录一致）；没有旁车（老文件/图片）→回退磁盘名。
    let fileName = best.fileName;
    try {
      const sc = fs.readFileSync(best.diskPath + '.name', 'utf-8').trim();
      if (sc) fileName = sc;
    } catch {
      /* 无旁车 → 用磁盘名 */
    }
    return { diskPath: best.diskPath, fileName, kind: best.kind };
  }

  /**
   * 按**同源媒体 URL** 精确定位一份产物（用于"把『当前对话上方那份』发到微信"——前端明确指定哪份，
   * 不再全局取 mtime 最新，避免误发到别的对话里更晚生成的文件，用户踩过此坑）。
   *
   * 安全三关：①URL 里的用户段必须等于请求者自己的安全目录名（杜绝越权取他人文件）；
   *   ②类型段白名单（images/files/audio/video）；③磁盘名 basename 化 + 防 `..` 穿越、拒 `.name` 旁车。
   * 解析失败（格式不符/越权/文件不存在）一律返回 null，调用方回退 findLatest。
   */
  resolveByUrl(
    profileDir: string,
    url: string,
  ): { diskPath: string; fileName: string; kind: 'image' | 'file' } | null {
    const user = this.safeSeg(profileDir, 'default');
    const parsed = parseMediaUrl(url);
    if (!parsed) return null;
    const { user: urlUser, cat, name: rawName } = parsed;
    if (urlUser !== user) return null; // 越权：只能取自己目录下的文件
    if (!MEDIA_CATEGORIES.has(cat)) return null;
    const safeName = path.basename(rawName);
    if (safeName !== rawName || safeName.includes('..') || safeName.endsWith(NAME_SIDECAR_SUFFIX) || safeName.endsWith(SOURCE_SIDECAR_SUFFIX)) return null;
    const diskPath = path.join(this.root, user, cat, safeName);
    // ★T132：出生戳旁车是 0 字节内部文件，绝不能被当产物发出去；判据带「同目录有同名主文件」——
    //   真名就叫 `<uuid>.t` 的产物照常取得到（铁律 0：绝不把本来能做到的事变成做不到）。
    if (this.isBornSidecar(diskPath, safeName)) return null;
    try {
      if (!fs.statSync(diskPath).isFile()) return null;
    } catch {
      return null;
    }
    let fileName = safeName;
    try {
      const sc = fs.readFileSync(diskPath + '.name', 'utf-8').trim();
      if (sc) fileName = sc;
    } catch {
      /* 无旁车 → 用磁盘名 */
    }
    const kind: 'image' | 'file' = cat === 'images' ? 'image' : 'file';
    return { diskPath, fileName, kind };
  }

  /**
   * 删除一份**属于本人**的产物（我的交付物「删除」/ 对话被删时清理其文件副本，不留长期占盘）。
   * 安全同 resolveByUrl 三关：①URL 用户段＝请求者自己的安全目录名（杜绝删他人文件）；
   *   ②类型段白名单（images/files/audio/video）；③磁盘名 basename 化 + 防 `..` 穿越、拒 `.name` 旁车。
   * 幂等：文件本就不在也算成功（deleted=false）；越权/格式不符 → { ok:false }。连同 `<uuid>.<ext>.name` 旁车一并删。
   * 只在自己目录内按精确 URL 删单个文件，绝不递归、绝不删目录——把「删除」能力钉死在最小面。
   */
  deleteByUrl(profileDir: string, url: string): { ok: boolean; deleted: boolean } {
    const user = this.safeSeg(profileDir, 'default');
    const parsed = parseMediaUrl(url);
    if (!parsed) return { ok: false, deleted: false };
    const { user: urlUser, cat, name: rawName } = parsed;
    if (urlUser !== user) return { ok: false, deleted: false }; // 越权：只能删自己目录下的文件
    if (!MEDIA_CATEGORIES.has(cat)) return { ok: false, deleted: false };
    const safeName = path.basename(rawName);
    if (safeName !== rawName || safeName.includes('..') || safeName.endsWith(NAME_SIDECAR_SUFFIX) || safeName.endsWith(SOURCE_SIDECAR_SUFFIX)) return { ok: false, deleted: false };
    const diskPath = path.join(this.root, user, cat, safeName);
    if (this.isBornSidecar(diskPath, safeName)) return { ok: false, deleted: false }; // 出生戳旁车不是产物（口径同 resolveByUrl）
    // ★T132 内容库回收：删之前先记下 inode 与链接数（删完就查不到了）。
    //   只有 nlink===2（＝内容库副本 + 本名字）才可能让副本变成孤儿；其余情况根本不去扫内容库。
    let ino: bigint | null = null;
    let nlinkBefore = 0n;
    try {
      const pre = fs.statSync(diskPath, { bigint: true });
      ino = pre.ino;
      nlinkBefore = pre.nlink;
    } catch {
      /* 文件本就不在 → 下面按幂等成功走 */
    }
    let deleted = false;
    try {
      fs.unlinkSync(diskPath);
      deleted = true;
    } catch (e) {
      // 文件本就不在（ENOENT）＝幂等成功；权限等硬错才算失败（不抛、不拖垮整批删除）。
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT' || !this.storage.readable()) return { ok: false, deleted: false };
    }
    if (deleted && ino !== null && nlinkBefore === 2n) this.reclaimContentByIno(path.dirname(diskPath), ino);
    for (const suf of SIDECAR_SUFFIXES) {
      try {
        fs.unlinkSync(diskPath + suf); // 三种旁车（显示名 / 真源大纲 / 出生戳）一并清，别留孤儿
      } catch {
        /* 无旁车/已删 → 忽略 */
      }
    }
    return { ok: true, deleted };
  }

  /** 这个磁盘路径是不是「出生戳旁车」（`<主文件>.t` 且主文件真在同目录）。三处按 URL 取/删共用同一把尺。 */
  private isBornSidecar(diskPath: string, safeName: string): boolean {
    if (!safeName.endsWith(BORN_SIDECAR_SUFFIX)) return false;
    const base = safeName.slice(0, -BORN_SIDECAR_SUFFIX.length);
    if (!base) return false;
    return fs.existsSync(diskPath.slice(0, -BORN_SIDECAR_SUFFIX.length));
  }

  /** 该用户的临时中间产物目录（如预处理提取出的 WAV）——受管区内，处理后即删。 */
  scratchDir(profileDir: string): string {
    const dir = path.join(this.root, this.safeSeg(profileDir, 'default'), 'scratch');
    this.storage.ensure(dir);
    return dir;
  }

  /** ★启动期清 scratch 残留（2026-08-30 真机体检：461MB 转写分段 WAV 只增不减——「用完即删」的兜底
   *  只在成功/失败收尾时跑，进程被杀/断电就漏删）。分段是短命临时物，超过 maxAgeHours 的必是残留；
   *  只动 scratch 目录、绝不碰任何类别产物。返回清掉的文件数。 */
  purgeStaleScratch(maxAgeHours = 24): number {
    let removed = 0;
    const cutoff = Date.now() - maxAgeHours * 3600000;
    try {
      for (const user of fs.readdirSync(this.root)) {
        const dir = path.join(this.root, user, 'scratch');
        let names: string[];
        try {
          names = fs.readdirSync(dir);
        } catch {
          continue;
        }
        for (const name of names) {
          const fp = path.join(dir, name);
          try {
            const st = fs.statSync(fp);
            if (!st.isFile() || st.mtimeMs > cutoff) continue;
            fs.unlinkSync(fp);
            removed += 1;
          } catch {
            /* 单个失败不连累整轮 */
          }
        }
      }
    } catch {
      /* 清理失败绝不影响启动 */
    }
    return removed;
  }

  /** 从原始文件名/MIME 取一个安全扩展名（只留字母数字，默认 bin）。 */
  private extFor(name?: string, mime?: string): string {
    const fromName = (name || '').split('.').pop() || '';
    let ext = fromName && fromName !== name ? fromName : '';
    if (!ext && mime) {
      const m = mime.split('/').pop() || '';
      ext = m;
    }
    ext = ext.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
    return ext || 'bin';
  }

  /**
   * 流式落盘（大文件，如几个 G 的音视频）：边收边写、**绝不进内存**，超上限即中止并清掉半成品。
   * 返回同源相对 URL（给前端引用/播放）+ 绝对磁盘路径（给本机多模态服务按路径读取，不外发前端）。
   */
  async saveStream(
    profileDir: string,
    readable: Readable,
    opts: { name?: string; mime?: string; maxBytes?: number; category?: string; displayName?: string } = {},
  ): Promise<{ id: string; url: string; diskPath: string; bytes: number; category: string; ext: string }> {
    const user = this.safeSeg(profileDir, 'default');
    // category 默认由 MIME 推（image/audio/video/files）；调用方可显式覆盖（如录屏落 'recordings'），
    // 但只允许白名单类目——防把字节写进不可对外托管/不可删的目录（scratch/transcripts 等内部区）。
    let cat: string;
    if (opts.category) {
      if (!MEDIA_CATEGORIES.has(opts.category)) throw new Error(`非法的媒体类型段：${opts.category}`);
      cat = opts.category;
    } else {
      cat = this.category(opts.mime);
    }
    const ext = this.extFor(opts.name, opts.mime);
    const dir = path.join(this.root, user, cat);
    this.storage.ensure(dir);
    const id = randomUUID();
    const diskPath = path.join(dir, `${id}.${ext}`);
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_UPLOAD_BYTES;

    let bytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length;
        if (bytes > maxBytes) return cb(new Error(`文件超过上限（${Math.round(maxBytes / 1024 / 1024)}MB）`));
        cb(null, chunk);
      },
    });
    try {
      // pipeline 自动处理背压 + 出错时销毁各流；落盘失败/超限都会抛到 catch。
      await pipeline(readable, limiter, fs.createWriteStream(diskPath));
    } catch (e) {
      try {
        fs.unlinkSync(diskPath); // 清掉写了一半的残文件，绝不留垃圾
      } catch {
        /* 残文件不存在/已删，忽略 */
      }
      throw this.storage.writeError(e);
    }
    // 旁车「显示名」（可选）：磁盘名是 uuid，把人话名（如「屏幕录制 2026-07-15 14-30.webm」）记到 <uuid>.<ext>.name，
    // 供录像库/发文件时按原名展示（与 saveFileB64 同口径）。写失败不影响主存——回退用 uuid 名。
    if (opts.displayName) {
      try {
        fs.writeFileSync(diskPath + '.name', opts.displayName, 'utf-8');
      } catch {
        /* 旁车写失败不影响主存 */
      }
    }
    return { id, url: `/api/media/${user}/${cat}/${id}.${ext}`, diskPath, bytes, category: cat, ext };
  }

  /** 某用户「我的录像」目录的磁盘绝对路径（<文件根>/<用户>/recordings）——供面板告诉用户「录像存在哪」。 */
  recordingsDir(profileDir: string): string {
    const dir = path.join(this.root, this.safeSeg(profileDir, 'default'), 'recordings');
    this.storage.ensure(dir);
    return dir;
  }

  /**
   * 列出某用户「我的录像」目录下的全部录屏（供录屏创作面板的录像库展示）。
   * 每项＝同源 URL + 显示名（旁车优先·无则用磁盘名）+ 字节数 + 保存时刻（mtime 毫秒），按最新在前排。
   * 跳过 .name/.source 旁车与子目录；目录还不存在（没录过）→ 返回空数组，绝不抛错。
   */
  listRecordings(profileDir: string): Array<{ url: string; name: string; bytes: number; savedAt: number }> {
    const user = this.safeSeg(profileDir, 'default');
    const dir = path.join(this.root, user, 'recordings');
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return []; // 目录还不存在＝没录过
    }
    const nameSet = new Set(names);
    const out: Array<{ url: string; name: string; bytes: number; savedAt: number }> = [];
    for (const fname of names) {
      if (fname.endsWith(NAME_SIDECAR_SUFFIX) || fname.endsWith(SOURCE_SIDECAR_SUFFIX)) continue; // 旁车不当成录像列出
      // 录屏走 saveStream（不去重、正常不会有出生戳旁车）——这里只是把三种旁车的口径对齐，防以后谁给录屏加去重踩坑。
      if (fname.endsWith(BORN_SIDECAR_SUFFIX) && nameSet.has(fname.slice(0, -BORN_SIDECAR_SUFFIX.length))) continue;
      const diskPath = path.join(dir, fname);
      let st: fs.Stats;
      try {
        st = fs.statSync(diskPath);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      let display = fname;
      try {
        const sc = fs.readFileSync(diskPath + '.name', 'utf-8').trim();
        if (sc) display = sc;
      } catch {
        /* 无旁车 → 用磁盘名 */
      }
      out.push({ url: `/api/media/${user}/recordings/${fname}`, name: display, bytes: st.size, savedAt: st.mtimeMs });
    }
    out.sort((a, b) => b.savedAt - a.savedAt); // 最新在前
    return out;
  }

  /**
   * 转写缓存目录（断点续传用）：<文件根>/<用户>/transcripts/<媒体key>/
   * 里面放 seg_0000.txt…（每段转写结果）+ done.txt（整篇转写，全部段完成才写）。
   * 这样多文件批量转写"断了能续"：完成的文件读 done.txt 秒回、长文件读 seg_* 跳过已转段，绝不从头来。
   */
  transcriptCacheDir(profileDir: string, mediaKey: string): string {
    const user = this.safeSeg(profileDir, 'default');
    const key = this.safeSeg(mediaKey, 'm');
    const dir = path.join(this.root, user, 'transcripts', key);
    this.storage.ensure(dir);
    return dir;
  }

  /** 从同源媒体 URL 取一个稳定 key（即文件名去扩展名的 uuid），作为该媒体的转写缓存键。 */
  mediaKeyFromUrl(url: string): string {
    const last = (url || '').split('?')[0].split('/').pop() || '';
    const base = last.replace(/\.[a-z0-9]+$/i, '');
    return base || 'm';
  }

  /**
   * 把同源媒体 URL（/api/media/<user>/<cat>/<file>）反解回磁盘绝对路径，供服务端预处理读取。
   * 严格路径安全：解析结果必须仍在文件根内，否则返回 null（防目录穿越）。
   */
  resolveUrlToPath(url: string): string | null {
    const m = /^\/api\/media\/(.+)$/.exec((url || '').split('?')[0]);
    if (!m) return null;
    let rel: string;
    try {
      rel = decodeURIComponent(m[1]);
    } catch {
      return null; // 坏转义（%zz）原先会把异常直接抛给调用方 → 500；与下载闸同口径当「不认」处理
    }
    // ★T106：与 media/guard.ts 下载闸同一把尺——解码后仍含 `..` 或 `\0` 一律不认。
    //   原先只挡「逃出根外」、挡不住「根内横穿」：/api/media/<我>/../<他人>/video/x.mp4 解析后仍在根内，
    //   却把别人的产物反解了出来（预览代理、PPT 底图、外部通道回传全走这一处，修这里即全线受益）。
    //   零能力损失：落盘名恒为 `<uuid>.<ext>`（save/saveFileB64/saveFileFromPath/saveStream 四处 randomUUID），
    //   用户段与类目段都过 safeSeg，真实媒体名里不可能出现 `..`；下载闸早就同尺，不会出现「网页能下、服务端读不到」的错位。
    if (rel.includes('\0') || rel.includes('..')) return null;
    const abs = path.resolve(this.root, rel);
    const rootWithSep = this.root.endsWith(path.sep) ? this.root : this.root + path.sep;
    if (abs !== this.root && !abs.startsWith(rootWithSep)) return null; // 越界 → 拒绝
    return fs.existsSync(abs) ? abs : null;
  }

  /**
   * 旧版单目录属主反解：只覆盖 profileDir，不能表达本人其他角色别名、管理员或本机模式。
   * 新服务端读取统一走 media/access.ts（与下载闸同口径）；本方法保留给尚未迁移的旧调用，不能替代该授权上下文。
   */
  resolveOwnedUrl(profileDir: string, url: string): string | null {
    const p = this.resolveUrlToPath(url);
    if (!p) return null;
    return this.isOwnedPath(profileDir, p) ? p : null;
  }

  /** 属主边界（BUG-30）：解析出的磁盘路径是否落在该用户的媒体专属目录内（一人一目录）。 */
  isOwnedPath(profileDir: string, absPath: string): boolean {
    return this.isOwnedBySeg(this.safeSeg(profileDir, 'default'), absPath);
  }

  /**
   * ★T106：同一属主判定的「已知用户目录段」入口——媒体 cookie 鉴权分支（ownerFromToken）只拿得到 userSeg、
   * 拿不到 profileDir，此前只能退回「比对 URL 首段字符串」那种绕得开的写法。两个入口同一处实现。
   */
  isOwnedBySeg(userSeg: string, absPath: string): boolean {
    const userDir = path.resolve(this.root, this.safeSeg(userSeg, 'default'));
    const abs = path.resolve(absPath);
    return abs === userDir || abs.startsWith(userDir + path.sep);
  }
}

import fs from 'node:fs';
import { ensureDir } from '../config/paths.js';
import { createLogger } from '../core/logger.js';

const log = createLogger('media');
const CHECK_MS = 5_000;
const IO_CODES = new Set(['ENOENT', 'ENOTDIR', 'EEXIST', 'EISDIR', 'EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT', 'EIO', 'ENODEV', 'ENXIO', 'EBUSY', 'ELOOP', 'ESTALE', 'UNKNOWN']);

export class MediaStorageError extends Error {
  readonly code = 'MEDIA_STORAGE_UNAVAILABLE';
  constructor(cause?: unknown) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    super(code === 'ENOSPC' || code === 'EDQUOT' ? '附件存储空间不足，请腾出空间后重试。'
      : '附件目录暂时不可用。请检查存储盘、目录和读写权限后重试。', { cause });
  }
  body() {
    return { ok: false, code: this.code, error: this.message };
  }
}

/** 附件可以单独挂盘。保持原路径，断开时不换盘、不拆链接，主数据库仍按原规则启动。 */
export class MediaStorage {
  private online = true;
  private checkedAt = 0;
  private checking = false;
  private generation = 0;
  private linked = false;

  constructor(private readonly root: string) {
    try {
      // 记录启动时的链接。运行中若整个链接也被清理，不能由递归 mkdir 在原地悄悄改成本地目录。
      this.linked = !!fs.lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink();
      this.ensure(root);
    } catch (e) {
      if (e instanceof MediaStorageError) return;
      const code = (e as NodeJS.ErrnoException)?.code;
      if (!code || !IO_CODES.has(code)) throw e;
      this.update(false, code);
    }
  }

  private update(ok: boolean, code?: string): void {
    this.checkedAt = Date.now();
    this.generation++;
    if (this.online === ok) return;
    this.online = ok;
    if (ok) log.info('附件目录已恢复连接。');
    else log.warn('附件目录不可用，文字对话仍可继续。请检查存储盘、目录和读写权限。', { code });
  }

  /** 每次实际写入都按原位置重试，不必等下一次健康检查。 */
  ensure(dir: string): void {
    if (this.linked && !this.readable()) throw new MediaStorageError();
    try {
      ensureDir(dir);
      if (!this.online || this.checking || !this.checkedAt) this.update(true);
    } catch (e) {
      throw this.writeError(e, dir === this.root);
    }
  }

  /** 写入过程中断盘也不把系统路径或临时文件名发给用户。 */
  writeError(e: unknown, rootFailure = false): unknown {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (!code || !IO_CODES.has(code)) return e;
    if (rootFailure) this.update(false, code);
    else this.readable(); // 单个账号目录冲突不能使其他账号都收到离线提示。
    return new MediaStorageError(e);
  }

  readable(): boolean {
    try {
      if (fs.statSync(this.root).isDirectory()) return true;
      this.update(false, 'ENOTDIR');
    } catch (e) {
      this.update(false, (e as NodeJS.ErrnoException)?.code);
    }
    return false;
  }

  /** 只读探测，所有账号共用一次异步检查。迟到的结果不能覆盖刚刚成功的写入。 */
  available(): boolean {
    if (!this.checking && Date.now() - this.checkedAt >= CHECK_MS) {
      const version = this.generation;
      this.checking = true;
      void fs.promises.stat(this.root).then(async stat => {
        if (!stat.isDirectory()) return false;
        await fs.promises.access(this.root, fs.constants.R_OK | fs.constants.W_OK);
        return true;
      }).then(ok => {
        if (version === this.generation) this.update(ok);
      }, (e: NodeJS.ErrnoException) => {
        if (version === this.generation) this.update(false, e.code);
      }).finally(() => { this.checking = false; });
    }
    return this.online;
  }
}

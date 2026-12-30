import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { smartFetch } from '../core/proxy.js';
import { writeJsonAtomic } from '../core/safe-store.js';
import { createLogger } from '../core/logger.js';
import { PROGRAM_ROOT, isPublicMode } from '../config/paths.js';
import * as alerts from '../core/alerts.js';
import { installFacts, type InstallFacts } from '../runtime/install-guard.js';
import { readZipEntriesFromFile, extractZipEntryToFile, safeEntryName, type ZipEntry } from '../core/zip.js';

/**
 * 管理员手动检查时匿名读取发布页。旧版令牌和查询缓存不再使用。
 * 优先比较发布件的构建时间，旧版可按标签日期与附件时间判断。
 * Windows 下载后解压升级脚本，Linux 给出升级命令。macOS 用户按芯片选择便携包并手动升级。
 * 安装仍由用户启动，避免运行中的服务覆盖自身。
 */
const log = createLogger('update');

export const UPDATE_REPO = '232627899-source/owlagent';
const SETTINGS_FILE = 'update-settings.json';
const CHECK_TTL_MS = 60 * 60_000;

interface UpdateSettings {
  source?: string;
  automatic?: boolean;
  lastResult?: UpdateCheckResult;
  checkedFor?: string;
  notifiedTag?: string;
  /** 仅旧发布没有构建记录时，参考同日下载前的构建时间。 */
  downloaded?: { tag: string; asset: string; updatedAt: string; localBuildAt: string };
}

export interface ReleaseAsset {
  name: string;
  size: number;
  updatedAt: string;
  /** API 资产地址（带 Accept: application/octet-stream 才回文件） */
  apiUrl: string;
  /** 发布页登记的 SHA-256（十六进制小写；老发布没有） */
  sha256?: string;
}

/** 随发布件上传的构建记录 <件名>.build.json，打包时由 scripts/build-record.mjs 写。 */
interface BuildRecord {
  commit: string;
  builtAt: string;
  sha256?: string;
}

export type UpdateCheckResult =
  | {
      ok: true;
      checkedAt: number;
      latestTag: string;
      publishedAt: string;
      notes: string;
      assets: ReleaseAsset[];
      local: { buildAt?: string; version: string };
      newer: boolean;
      /** 本机这种部署形态该下哪一件（找不到＝发布页没有这一件） */
      pick?: string;
    }
  | { ok: false; checkedAt: number; reason: 'network' | 'http' | 'shape' | 'changed'; status?: number; error: string };

export interface DownloadStatus {
  state: 'idle' | 'downloading' | 'verifying' | 'extracting' | 'done' | 'error';
  tag?: string;
  asset?: string;
  received: number;
  total: number;
  /** 下好的 zip 完整路径 */
  file?: string;
  /** 解压出来的目录（里面有「一键升级」） */
  dir?: string;
  /** 解压出来的启动器名（找得到才有） */
  launcher?: string;
  /** Linux：装上这一版要运行的命令 */
  command?: string;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

/** 只要求「能发请求、回状态 / JSON / 字节流」：生产用 smartFetch，单测塞假发布页、不碰网络。 */
export type UpdateFetch = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal; redirect?: 'follow' }) => Promise<{
  status: number;
  ok: boolean;
  json(): Promise<unknown>;
  body: AsyncIterable<Uint8Array> | null;
}>;

const realFetch: UpdateFetch = async (url, init) => {
  const r = await smartFetch(url, init);
  return { status: r.status, ok: r.ok, json: () => r.json(), body: r.body };
};

export interface UpdateCheckerOptions {
  fetchImpl?: UpdateFetch;
  repo?: string;
  /** 本机构建信息（bootstrap 从 dist 入口文件 mtime 取，与 /api/version 同一口径） */
  localBuild?: () => { buildAt?: string; version: string };
  now?: () => number;
  /** 部署形态（缺省按公开模式判：公开模式＝云端） */
  deployment?: () => 'desktop' | 'cloud';
  /** Linux 上是怎么装的，决定升级命令怎么写（缺省看安装标记和容器标志，与启动器同一处判断） */
  install?: () => Pick<InstallFacts, 'serverInstall' | 'container'>;
  /** 本机系统与芯片（缺省取当前进程的） */
  platform?: string;
  arch?: string;
  /** 数据目录所在磁盘的剩余字节；取不到返回 null（那就不拦） */
  freeBytes?: (dir: string) => number | null;
  /** 连续收不到数据的超时，慢速下载每次收到数据后重新计时。 */
  idleTimeoutMs?: number;
}

/** 下载之外还要留的余量：别把数据盘写到一个字节都不剩。 */
const SPARE_BYTES = 200 * 1024 * 1024;

function freeBytesOf(dir: string): number | null {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

/** 写盘失败的原因说成人话；别的错误原样。 */
function diskReason(e: unknown, dir: string): string {
  const { code, message } = e as NodeJS.ErrnoException;
  if (code === 'ENOSPC' || code === 'EDQUOT') return `磁盘空间不够，没有下完。请给 ${dir} 所在的磁盘腾出空间后重试`;
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return `没有权限写入 ${dir}，没有下载。请检查这个文件夹的权限后重试`;
  return message || String(e);
}

/** 盘上这个文件是不是已经是包里的那一份。同一个标签会当天换件，只看大小认不出内容变了，所以连校验值一起比。 */
async function alreadyExtracted(file: string, e: ZipEntry): Promise<boolean> {
  try {
    if (fs.statSync(file).size !== e.uncompSize) return false;
    let crc = 0;
    for await (const chunk of fs.createReadStream(file)) crc = zlib.crc32(chunk as Buffer, crc) >>> 0;
    return crc === e.crc;
  } catch {
    return false;
  }
}

/** 升级包下好了、解压没地方放。和「没有下完」分开说：不用重新下载。 */
class ExtractSpaceError extends Error {
  constructor(detail: string) {
    super(`升级包已经下好，但解压时磁盘空间不够${detail}。请腾出空间后再点一次「下载升级包」，不用重新下载`);
  }
}

const TAG_RE = /^pkg-(\d{4})\.(\d{2})\.(\d{2})$/;

/** 与安装器使用相同的日期范围和精度。先检查原始日历，再应用时区，避免自动跨月。 */
function buildTicks(value: unknown): bigint | null {
  if (typeof value !== 'string' || value.length < 20 || value.length > 33) return null;
  const parts = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,7}))?(?:Z|([+-])(\d\d):(\d\d))$/i.exec(value);
  if (!parts) return null;
  const [year, month, day, hour, minute, second] = parts.slice(1, 7).map(Number);
  const [fraction = '', sign, hours = '0', minutes = '0'] = parts.slice(7);
  const offset = Number(hours) * 60 + Number(minutes);
  if (!year || hour > 23 || minute > 59 || second > 59 || Number(minutes) > 59 || offset > 840) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  date.setUTCHours(hour, minute - (sign === '-' ? -offset : offset), second, 0);
  if (date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) return null;
  return BigInt(date.getTime()) * 10000n + BigInt(fraction.padEnd(7, '0'));
}

function localDay(ticks: bigint): string {
  // BigInt 除法对负数向零截断。纪元前不足一毫秒的余数也要落在正确的日期。
  const ms = (ticks < 0n ? ticks - 9999n : ticks) / 10000n;
  const date = new Date(Number(ms) + 8 * 3600_000);
  return date.getUTCFullYear() <= 9999 ? date.toISOString().slice(0, 10) : '';
}

/** 标签按北京日期命名，不能直接截取构建记录中的日期。 */
export function beijingDate(iso: string): string {
  const t = buildTicks(iso);
  return t === null ? '' : localDay(t);
}

export function tagDate(tag: string): string {
  const m = TAG_RE.exec(tag || '');
  if (!m) return '';
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  return buildTicks(day + 'T00:00:00Z') === null ? '' : day;
}

/** 优先比较实际构建时刻。旧发布件没有构建记录时，才按标签和本机所需附件的时间判断。 */
function compareBuild(tag: string, asset: ReleaseAsset | undefined, localBuildAt?: string, record?: BuildRecord | null): boolean | string {
  const local = buildTicks(localBuildAt);
  if (local === null && localBuildAt !== undefined && localBuildAt !== '') return '本机构建日期无效，请核对安装包和构建记录。';
  if (record !== undefined) {
    const next = buildTicks(record?.builtAt);
    if (next === null) return '发布件的构建日期无效，请核对发布记录。';
    return local === null || next > local;
  }
  const day = tagDate(tag);
  if (!day) return TAG_RE.test(tag) ? '发布标签中的日期无效，请核对发布记录。' : false;
  if (local === null) return true; // 早期版本没有构建时间，保留原有提示。
  const mine = localDay(local);
  if (!mine) return '本机构建日期超出可比较范围，请核对安装包。';
  if (day !== mine) return day > mine;
  if (!asset) return false;
  const uploaded = buildTicks(asset.updatedAt);
  if (uploaded === null) return '发布附件的更新日期无效，请核对发布记录。';
  return uploaded - local > 30n * 60n * 10000000n;
}

/** 时间异常时不能宣称有新版。手动检查还会显示具体无法比较的原因。 */
export function isNewer(tag: string, asset: ReleaseAsset | undefined, localBuildAt?: string, record?: BuildRecord): boolean {
  return compareBuild(tag, asset, localBuildAt, record) === true;
}

/**
 * 精确匹配公开发布件，旧版客户端也不会选中新版附件。
 * macOS 便携包由用户手动升级，另行构建的原生磁盘映像也不参与自动下载。
 */
export function pickAssetName(deployment: 'desktop' | 'cloud', platform: string = process.platform, arch: string = process.arch): string {
  if (platform === 'linux' && (arch === 'x64' || arch === 'arm64')) return `OwlAgent-public-linux-${arch}.tar.gz`;
  if (platform !== 'win32') return '';
  return deployment === 'cloud' ? 'OwlAgent-public-cloud-server-upgrade.zip' : 'OwlAgent-public-upgrade.zip';
}

export class UpdateChecker {
  private readonly file: string;
  private readonly updatesDir: string;
  private generation = 0;
  private readonly fetchImpl: UpdateFetch;
  private readonly repo: string;
  private readonly localBuild: () => { buildAt?: string; version: string };
  private readonly now: () => number;
  private readonly deployment: () => 'desktop' | 'cloud';
  private readonly install: () => Pick<InstallFacts, 'serverInstall' | 'container'>;
  private readonly platform: string;
  private readonly arch: string;
  private readonly freeBytes: (dir: string) => number | null;
  private download: DownloadStatus = { state: 'idle', received: 0, total: 0 };
  private downloading = false;
  private readonly idleTimeoutMs: number;
  private preparing?: Promise<DownloadStatus>;
  private checking?: Promise<UpdateCheckResult>;

  constructor(appDataRoot: string, opts: UpdateCheckerOptions = {}) {
    this.file = path.join(appDataRoot, SETTINGS_FILE);
    this.updatesDir = path.join(appDataRoot, 'updates', 'public');
    this.fetchImpl = opts.fetchImpl ?? realFetch;
    this.repo = opts.repo ?? UPDATE_REPO;
    this.localBuild = opts.localBuild ?? (() => ({ version: '0.0.0' }));
    this.now = opts.now ?? Date.now;
    this.deployment = opts.deployment ?? (() => (isPublicMode() ? 'cloud' : 'desktop'));
    this.install = opts.install ?? (() => installFacts(PROGRAM_ROOT, appDataRoot));
    this.platform = opts.platform ?? process.platform;
    this.arch = opts.arch ?? process.arch;
    this.freeBytes = opts.freeBytes ?? freeBytesOf;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 120_000;
    this.clearLegacySettings();
  }

  private wanted(): string {
    return pickAssetName(this.deployment(), this.platform, this.arch);
  }

  /** 取发布件旁边的构建记录；旧版没有记录或网络不可用时按标签比较。读到无效日期时单独标记，不能遮盖错误。 */
  private async buildRecord(assets: ReleaseAsset[], want: string): Promise<BuildRecord | null | undefined | 'bad-digest'> {
    const side = assets.find((a) => a.name === `${want}.build.json` && a.size < 65_536);
    if (!side) return undefined;
    try {
      const resp = await this.fetchImpl(side.apiUrl, { headers: this.headers('application/octet-stream'), redirect: 'follow', signal: AbortSignal.timeout(20_000) });
      if (!resp.ok) return undefined;
      // 发布页提供了记录却无法解析时，不可按上传时间推断版本。
      let j: Partial<BuildRecord> | null;
      try { j = await resp.json() as Partial<BuildRecord> | null; } catch { return null; }
      if (!j || typeof j.builtAt !== 'string' || buildTicks(j.builtAt) === null) return null;
      if (j.sha256 != null && (typeof j.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(j.sha256))) return 'bad-digest';
      return { builtAt: j.builtAt, commit: typeof j.commit === 'string' ? j.commit : '', sha256: typeof j.sha256 === 'string' ? j.sha256.toLowerCase() : undefined };
    } catch {
      return undefined;
    }
  }

  private headers(accept: string): Record<string, string> {
    return { Accept: accept, 'User-Agent': 'OwlAgent-updater', 'X-GitHub-Api-Version': '2022-11-28' };
  }

  private assetUrl(url: unknown): url is string {
    const prefix = `https://api.github.com/repos/${this.repo}/releases/assets/`;
    return typeof url === 'string' && url.startsWith(prefix) && /^\d+$/.test(url.slice(prefix.length));
  }

  private get source(): string {
    return `public:${this.repo}`;
  }

  /** 只清理旧的更新记录，不解密令牌、不碰其他设置或已经下载的文件。 */
  clearLegacySettings(): boolean {
    try {
      if (!fs.existsSync(this.file)) return true;
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!s || typeof s !== 'object' || Array.isArray(s)) return false;
      if (s.source !== this.source || 'tokenEncrypted' in s) this.save({});
      return true;
    } catch {
      log.warn('旧更新记录未能清理，将忽略旧记录并仅使用公开更新。');
      return false;
    }
  }

  private load(): UpdateSettings {
    try {
      const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return s && s.source === this.source && !('tokenEncrypted' in s) ? s : {};
    } catch {
      return {};
    }
  }

  private save(s: UpdateSettings): void {
    writeJsonAtomic(this.file, { ...s, source: this.source }, { secret: true });
  }

  settings() {
    return {
      channel: 'public' as const, repo: this.repo, platform: this.platform, automatic: this.load().automatic === true,
      hasToken: false, // 旧浏览器只会看到没有令牌，不能继续提交令牌。
    };
  }

  setAutomatic(enabled: boolean): void {
    const s = this.load();
    if ((s.automatic === true) === enabled) return;
    this.save({ ...s, automatic: enabled });
    this.generation++;
    this.checking = undefined;
  }

  /** 磁盘缓存可能来自重启前的另一版本、部署方式或处理器架构。 */
  private current(s: UpdateSettings): UpdateCheckResult | undefined {
    const r = s.lastResult;
    if (!r || s.checkedFor !== this.wanted()) return;
    const age = this.now() - r.checkedAt;
    if (!Number.isFinite(age) || age < 0 || age >= CHECK_TTL_MS) return;
    if (!r.ok) return r;
    const local = this.localBuild();
    if (!r.local || r.local.version !== local.version || r.local.buildAt !== local.buildAt || !Array.isArray(r.assets)) return;
    if (r.pick && r.pick !== this.wanted()) return;
    if (r.assets.some(a => !a || !this.assetUrl(a.apiUrl))) return;
    return r;
  }

  lastResult(): UpdateCheckResult | undefined {
    return this.current(this.load());
  }

  deploymentKind(): 'desktop' | 'cloud' {
    return this.deployment();
  }

  /** 匿名检查公开发布页。一小时内复用已核对的结果，手动检查可强制刷新。 */
  async check(opts: { force?: boolean } = {}): Promise<UpdateCheckResult> {
    if (this.checking) return this.checking;
    const s = this.load();
    const cached = !opts.force && this.current(s);
    if (cached && cached.ok) return cached;
    const pending = this.checkRelease(this.generation);
    this.checking = pending;
    try { return await pending; }
    finally { if (this.checking === pending) this.checking = undefined; }
  }

  private async checkRelease(start: number): Promise<UpdateCheckResult> {
    const checkedAt = this.now();
    const want = this.wanted();
    const local = this.localBuild();
    let r: UpdateCheckResult;
    try {
      const resp = await this.fetchImpl(`https://api.github.com/repos/${this.repo}/releases/latest`, {
        headers: this.headers('application/vnd.github+json'),
        signal: AbortSignal.timeout(20_000),
      });
      if (!resp.ok) {
        const error = resp.status === 404 ? '尚未找到公开发布版本，请稍后重试。'
          : resp.status === 403 || resp.status === 429 ? 'GitHub 暂时限制了访问，请稍后重试或打开发布页。'
          : `GitHub 发布页返回 HTTP ${resp.status}，请稍后重试。`;
        r = { ok: false, checkedAt, reason: 'http', status: resp.status, error };
      } else {
        const j = (await resp.json()) as {
          tag_name?: string;
          published_at?: string;
          body?: string;
          assets?: Array<{ name?: string; size?: number; updated_at?: string; url?: string; digest?: string | null }>;
        };
        if (!j || typeof j.tag_name !== 'string') {
          r = { ok: false, checkedAt, reason: 'shape', error: '发布页返回的内容认不出（没有版本标签）' };
        } else {
          const assets: ReleaseAsset[] = (Array.isArray(j.assets) ? j.assets : [])
            .filter((a) => a && typeof a.name === 'string' && a.name.startsWith('OwlAgent-public-') && this.assetUrl(a.url))
            .map((a) => {
              const sha256 = /^sha256:([0-9a-f]{64})$/i.exec(a.digest || '')?.[1].toLowerCase();
              return { name: a.name as string, size: Number(a.size) || 0, updatedAt: a.updated_at || '', apiUrl: a.url as string, ...(sha256 ? { sha256 } : {}) };
            });
          if (start !== this.generation) {
            return { ok: false, checkedAt, reason: 'changed', error: '自动检查设置已更改，请重新检查更新。' };
          }
          const asset = assets.find((a) => a.name === want);
          const side = asset && (await this.buildRecord(assets, want));
          const record = side === 'bad-digest' ? undefined : side;
          if (asset && record?.sha256 && !asset.sha256) asset.sha256 = record.sha256;
          const got = this.load().downloaded;
          // 有明确构建时间时只看这次的实际比较。下载后还可能换回旧版或先装了中间版。
          const before = buildTicks(got?.localBuildAt), here = buildTicks(local.buildAt);
          const installed = record === undefined && !!asset && !!got && got.tag === j.tag_name
            && got.asset === want && !!asset.updatedAt && got.updatedAt === asset.updatedAt
            && before !== null && here !== null && here > before && localDay(here) === tagDate(j.tag_name);
          const conflict = side === 'bad-digest' || (record?.sha256 && asset?.sha256 && record.sha256 !== asset.sha256);
          const decision = conflict ? '安装包与构建记录的文件摘要不一致，请稍后重新检查更新。'
            : asset && !asset.sha256 ? '缺少公开升级包的 SHA-256 摘要，请稍后重新检查更新。'
            : asset ? compareBuild(j.tag_name, asset, local.buildAt, record) : false;
          r = typeof decision === 'string' ? { ok: false, checkedAt, reason: 'shape', error: decision } : {
            ok: true,
            checkedAt,
            latestTag: j.tag_name,
            publishedAt: typeof j.published_at === 'string' ? j.published_at : '',
            notes: typeof j.body === 'string' ? j.body.slice(0, 1200) : '',
            assets,
            local,
            newer: !installed && decision,
            pick: asset ? want : undefined,
          };
        }
      }
    } catch {
      r = { ok: false, checkedAt, reason: 'network', error: '无法连接 GitHub 发布页，请检查网络或代理设置后重试。' };
    }
    if (start !== this.generation) {
      return { ok: false, checkedAt, reason: 'changed', error: '自动检查设置已更改，请重新检查更新。' };
    }
    const s2 = this.load();
    const current = this.localBuild();
    if (this.wanted() !== want || current.version !== local.version || current.buildAt !== local.buildAt) {
      return { ok: false, checkedAt, reason: 'shape', error: '本机版本或部署方式已变更，请重新检查更新。' };
    }
    if (!this.downloading) this.download = { state: 'idle', received: 0, total: 0 };
    s2.checkedFor = want;
    s2.lastResult = r;
    this.save(s2);
    return r;
  }

  /** 只有管理员主动开启每日检查时才访问发布页。关闭后，连在途结果也不能触发新提醒。 */
  async patrol(): Promise<boolean> {
    if (this.load().automatic !== true) return false;
    const start = this.generation;
    const r = await this.check();
    if (start !== this.generation || this.load().automatic !== true) return false;
    if (!r.ok || !r.newer || !r.pick) return false; // 还没有这台机器能用的包：提醒了也装不了，等它上传了再说
    const s = this.load();
    if (s.notifiedTag === r.latestTag) return false;
    alerts.raise(
      'update:available',
      'info',
      `📦 有新版本 ${r.latestTag}（发布于 ${r.publishedAt.slice(0, 10)}）。到「设置 → 系统与版本」点「下载升级包」，下好后按页面上的说明安装；本机这一版构建于 ${(r.local.buildAt || '').slice(0, 10) || '未知'}。`,
      { fp: r.latestTag },
    );
    s.notifiedTag = r.latestTag;
    this.save(s);
    return true;
  }

  downloadStatus(): DownloadStatus {
    return { ...this.download };
  }

  /**
   * 下载本机形态对应的升级包：流式落盘到 updates/public/<标签>/<件名>.part → 字节数与发布页登记一致才改成正式名 → 解压出「一键升级」。
   * 同一时刻只跑一份；只复用已核对长度和摘要的缓存。返回启动后的状态（进度用 downloadStatus 轮询）。
   */
  async startDownload(): Promise<DownloadStatus> {
    if (this.downloading) return this.downloadStatus();
    if (this.preparing) return this.preparing;
    const pending = this.prepareDownload();
    this.preparing = pending;
    try { return await pending; }
    finally { this.preparing = undefined; }
  }

  private async prepareDownload(): Promise<DownloadStatus> {
    if (!this.wanted()) {
      this.download = { state: 'error', received: 0, total: 0, error: this.platform === 'darwin'
        ? '请从 GitHub 发布页下载与芯片匹配的 macOS 便携包，按说明手动升级。' : '暂无适用于这台设备的升级包。' };
      return this.downloadStatus();
    }
    const r = await this.check();
    if (!r.ok) {
      this.download = { state: 'error', received: 0, total: 0, error: r.error };
      return this.downloadStatus();
    }
    const want = this.wanted();
    const asset = r.assets.find((a) => a.name === want);
    if (!asset) {
      this.download = { state: 'error', received: 0, total: 0, tag: r.latestTag, error: `发布页 ${r.latestTag} 里还没有这台机器能用的安装包（${want}），请稍后再检查，或联系发布的人` };
      return this.downloadStatus();
    }
    const checked = this.current(this.load());
    if (!r.newer || r.pick !== want || !checked?.ok || checked.checkedAt !== r.checkedAt || checked.latestTag !== r.latestTag) {
      this.download = { state: 'error', received: 0, total: 0, error: '没有适用的新版升级包，请重新检查更新。' };
      return this.downloadStatus();
    }
    if (!Number.isSafeInteger(asset.size) || asset.size < 1 || !/^[a-z0-9][a-z0-9._+-]*$/i.test(r.latestTag)) {
      this.download = { state: 'error', received: 0, total: 0, error: '安装包大小或版本标签无效，请核对发布记录。' };
      return this.downloadStatus();
    }
    if (!asset.sha256 || !/^[0-9a-f]{64}$/i.test(asset.sha256) || !this.assetUrl(asset.apiUrl)) {
      this.download = { state: 'error', received: 0, total: 0, error: '无法核对公开升级包的来源或摘要，请稍后重新检查更新。' };
      return this.downloadStatus();
    }
    const dir = path.join(this.updatesDir, r.latestTag);
    const finalPath = path.join(dir, asset.name);
    this.downloading = true;
    this.download = { state: 'downloading', tag: r.latestTag, asset: asset.name, received: 0, total: asset.size, startedAt: this.now() };
    void this.runDownload(asset, dir, finalPath).finally(() => {
      this.downloading = false;
    });
    return this.downloadStatus();
  }

  private async canReuse(file: string, asset: ReleaseAsset): Promise<boolean> {
    if (asset.size <= 0 || !fs.existsSync(file)) return false;
    const st = fs.lstatSync(file);
    if (!st.isFile()) throw new Error('升级包缓存位置已有其他类型的文件，请先核对下载目录');
    if (st.size !== asset.size) return false;
    const expected = asset.sha256;
    if (!expected || !/^[0-9a-f]{64}$/i.test(expected)) return false;
    this.download = { ...this.download, state: 'verifying', received: st.size };
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex') === expected.toLowerCase();
  }

  /** 临时文件只属于本次请求。网络中断、核对失败或文件占用都不动原包。 */
  private async fetchArchive(asset: ReleaseAsset, finalPath: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.idleTimeoutMs);
    const tmp = finalPath + '.' + randomUUID() + '.part';
    let created = false;
    try {
      const resp = await this.fetchImpl(asset.apiUrl, { headers: this.headers('application/octet-stream'), redirect: 'follow', signal: controller.signal });
      if (!resp.ok || !resp.body) throw new Error(`发布页返回 ${resp.status}`);
      const hash = createHash('sha256');
      let received = 0;
      const meter = new Transform({
        transform: (chunk: Buffer, _enc, done) => {
          timer.refresh();
          received += chunk.length;
          if (received > asset.size) return done(new Error('下载的字节数超过发布页登记的大小，请重新检查更新。'));
          hash.update(chunk);
          this.download = { ...this.download, received };
          done(null, chunk);
        },
      });
      const handle = await fs.promises.open(tmp, 'wx', 0o600);
      created = true;
      try {
        await pipeline(resp.body, meter, handle.createWriteStream(), { signal: controller.signal });
      } finally {
        await handle.close();
      }
      clearTimeout(timer);
      this.download = { ...this.download, state: 'verifying', received };
      const got = fs.statSync(tmp).size;
      if (got !== asset.size) throw new Error(`下载的字节数（${got}）与发布页登记的（${asset.size}）对不上，请重新下载。`);
      const digest = hash.digest('hex');
      if (!asset.sha256 || digest !== asset.sha256.toLowerCase()) throw new Error('下载的内容与发布页登记的摘要对不上，请重新检查更新。');
      fs.renameSync(tmp, finalPath);
      created = false;
    } catch (error) {
      if (controller.signal.aborted) throw new Error('下载长时间没有进展，请检查网络后重试。');
      controller.abort();
      throw error;
    } finally {
      clearTimeout(timer);
      if (created) fs.rmSync(tmp, { force: true });
    }
  }

  private async runDownload(asset: ReleaseAsset, dir: string, finalPath: string): Promise<void> {
    try {
      fs.mkdirSync(dir, { recursive: true });
      // 同一个标签可能重新发布等长的附件。缓存必须匹配当前摘要才能交给安装器。
      if (await this.canReuse(finalPath, asset)) {
        this.download = { ...this.download, received: asset.size, file: finalPath, state: 'extracting' };
      } else {
        this.download = { ...this.download, state: 'downloading', received: 0 };
        const free = this.freeBytes(dir);
        if (free !== null && asset.size > 0 && free < asset.size + SPARE_BYTES) {
          throw new Error(`磁盘空间不够：升级包 ${Math.ceil(asset.size / 1048576)} MB，这个磁盘只剩 ${Math.floor(free / 1048576)} MB。请腾出空间后重试`);
        }
        await this.fetchArchive(asset, finalPath);
        this.download = { ...this.download, state: 'extracting', file: finalPath };
      }
      const out = finalPath.endsWith('.zip') ? await this.extract(finalPath, dir) : { dir };
      const command = this.platform === 'linux' ? this.installCommand(finalPath) : undefined;
      this.remember(asset);
      this.download = { ...this.download, state: 'done', file: finalPath, dir: out.dir, launcher: out.launcher, command, finishedAt: this.now() };
      log.info(`升级包已下好：${finalPath}（${asset.size} 字节，核对一致）${out.launcher ? '，已解压出 ' + out.launcher : ''}`);
    } catch (e) {
      const msg = diskReason(e, dir);
      this.download = { ...this.download, state: 'error', error: msg, finishedAt: this.now() };
      log.warn(`升级包下载失败：${msg}`);
    }
  }

  /**
   * Linux 装上这一版的命令。只有 install.sh --server 装的才有 owlagentctl，开着公开模式不等于有它。
   * 容器里没有命令可给：升级要先停掉正在跑的 OwlAgent，容器跟着就退出了，只能换镜像。
   */
  private installCommand(file: string): string | undefined {
    const { serverInstall, container } = this.install();
    const quoted = `'${file.replaceAll("'", `'\\''`)}'`;
    if (serverInstall) return `sudo owlagentctl upgrade ${quoted}`;
    if (container) return undefined;
    return `'${path.join(path.dirname(PROGRAM_ROOT), 'owlagent.sh').replaceAll("'", `'\\''`)}' upgrade ${quoted}`;
  }

  private remember(asset: ReleaseAsset): void {
    try {
      const s = this.load();
      s.downloaded = { tag: this.download.tag || '', asset: asset.name, updatedAt: asset.updatedAt, localBuildAt: this.localBuild().buildAt || '' };
      this.save(s);
    } catch (e) {
      log.warn(`没记下这次下载，升级后可能还会提示一次有新版：${(e as Error).message}`);
    }
  }

  /**
   * 解压升级包到同目录（条目名逐个过安全检查，绝不越出目录）；解不开只记原因、zip 照样留着。磁盘空间不够要抛出来，得让人知道该腾地方。
   * 上次已经解好的不重写、不算进要的空间，没解成时也不删：升级窗口可能正开着，在用这些文件。
   */
  private async extract(zipPath: string, dir: string): Promise<{ dir: string; launcher?: string }> {
    let launcher: string | undefined;
    const pending: Array<{
      e: ZipEntry; dest: string; tmp: string; original?: fs.Stats;
      backup?: string; placed?: boolean;
    }> = [];
    try {
      let need = 0;
      const checked = new Set<string>();
      for (const e of readZipEntriesFromFile(zipPath)) {
        if (!safeEntryName(e.name)) continue;
        const dest = path.join(dir, e.name);
        for (let p = path.dirname(dest); p !== dir && !checked.has(p); p = path.dirname(p)) {
          const folder = fs.lstatSync(p, { throwIfNoEntry: false });
          if (folder && !folder.isDirectory()) throw new Error('升级包解压目录已被其他文件占用。');
          checked.add(p);
        }
        const original = fs.lstatSync(dest, { throwIfNoEntry: false });
        if (original && !original.isFile()) throw new Error('升级包解压位置已有其他类型的文件。');
        if (/一键升级\.cmd$/i.test(e.name) && !launcher) launcher = dest;
        if (original && await alreadyExtracted(dest, e)) continue;
        const tmp = path.join(path.dirname(dest), '.' + randomUUID() + '.part');
        pending.push({ e, dest, tmp, original });
        need += e.uncompSize; // 换完之前必须留着上次的完整文件
      }
      const free = this.freeBytes(dir);
      if (need > 0 && free !== null && free < need + SPARE_BYTES) {
        throw new ExtractSpaceError(`：要留出约 ${Math.ceil((need + SPARE_BYTES) / 1048576)} MB，这个磁盘只剩 ${Math.floor(free / 1048576)} MB`);
      }
      // 先将所有变动文件解到临时位置。全部校验通过才切换，失败时按相反顺序还原。
      for (const item of pending) await extractZipEntryToFile(zipPath, item.e, item.tmp);
      for (const item of pending) {
        const { original, dest, tmp } = item;
        const now = fs.lstatSync(dest, { throwIfNoEntry: false });
        if (now?.ino !== original?.ino || now?.mtimeMs !== original?.mtimeMs || now?.size !== original?.size) {
          throw new Error('解压期间目录内容有变化，请关闭升级窗口后重试。');
        }
        if (original) {
          fs.renameSync(dest, tmp + '.old');
          item.backup = tmp + '.old';
        }
        fs.renameSync(tmp, dest);
        item.placed = true;
      }
      for (const { backup } of pending) {
        if (!backup) continue;
        try { fs.rmSync(backup); } catch (err) { log.warn('旧升级文件暂时无法移除', err); }
      }
    } catch (e) {
      let restoreError = false;
      for (const item of pending.reverse()) {
        try {
          if (item.backup) fs.renameSync(item.backup, item.dest);
          else if (item.placed) fs.rmSync(item.dest, { force: true });
        } catch (err) {
          restoreError = true;
          log.warn('旧升级文件未能自动还原，请保留下载目录', err);
        }
        if (!item.placed) {
          try { fs.rmSync(item.tmp, { force: true }); } catch (err) { log.warn('升级临时文件暂时无法移除', err); }
        }
      }
      if (restoreError) throw new Error('升级文件被占用，原文件未能全部恢复。请保留下载目录，关闭升级窗口后将原包解压到新目录。');
      if (e instanceof ExtractSpaceError) throw e;
      const { code, message } = e as NodeJS.ErrnoException;
      if (code === 'ENOSPC' || code === 'EDQUOT') throw new ExtractSpaceError('');
      log.warn(`升级包解压没成（zip 留着、可手动解压）：${message}`);
      return { dir };
    }
    return { dir, launcher };
  }
}

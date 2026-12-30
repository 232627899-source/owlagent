import fs from 'node:fs';
import path from 'node:path';
import { newId } from '../core/strbits.js';
import { readJsonSafe, writeJsonAtomic, DataCorruptionError } from '../core/safe-store.js';

/**
 * 视频创作台·工程存档（设计文档 §7.1 数据模型 + §7.2 结构化数据文件原子落盘·无独立数据库；开发计划一期 1.6/1.7）。
 *
 * 为什么这样存：
 *  - 工程＝一次创作的完整可编辑数据（画布 / 轨道 / 片段 / 字幕 / 全局参数），一工程一文件、按属主分目录，
 *    绝不引入任何独立数据库（与主系统「数据留本地·轻部署」一致）。
 *  - 写入走原子落盘（先写临时文件 → 整体改名替换），断电写一半也不损坏原文件；
 *    每次保存前把当前文件另存一份 `.bak` 副本，读到损坏时可回退到上一次成功保存的副本（§7.2）。
 *  - 按属主（与 media.userSeg 同一净化口径）分目录隔离：一个用户的工程只在自己目录里、彼此不可见不可改。
 *
 * 本文件只管「一个工程文件的增删查改 + 原子落盘 + 副本回退 + 属主隔离 + 体积/命名安全」；
 * 界面接线（新建 / 打开 / 保存 / 自动保存 / 列举 / 删除）在 studio/projects-routes.ts。
 * 服务端对画布/轨道/字幕的内部字段不深挖（前端 timeline 是这套可编辑数据的唯一权威），只做「信封 + 原子 + 隔离 + 上限」。
 */

export interface StudioProjectDoc {
  id: string;
  name: string;
  schema: number; // 数据模型版本（字段口径迁移用）
  canvas: Record<string, unknown>; // 画布：取向（源/横/竖/方）、装框（适应/填满）、分辨率基线
  tracks: unknown[]; // 轨道集合（视频/音频/文本/贴纸 → 片段）
  subtitles: unknown[]; // 字幕集合（带时间的可编辑字幕条）
  params: Record<string, unknown>; // 全局参数
  createdAt: number;
  updatedAt: number;
}

export interface StudioProjectSummary {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  bytes: number;
}

export interface StudioProjectContent {
  name?: unknown;
  canvas?: unknown;
  tracks?: unknown;
  subtitles?: unknown;
  params?: unknown;
}

export const STUDIO_PROJECT_SCHEMA = 1;
const MAX_NAME = 200;
const MAX_DOC_BYTES = 8 * 1024 * 1024; // 单个工程序列化上限（工程＝元数据+时间线引用·正常远小于此·防异常撑爆磁盘）
const MAX_PROJECTS_PER_OWNER = 500; // 单属主工程数上限（超上限拒绝新建·绝不自动删用户工程）

export type StudioProjectErrorCode = 'not_found' | 'too_large' | 'bad_input' | 'corrupt' | 'over_quota';

export class StudioProjectError extends Error {
  constructor(
    public readonly code: StudioProjectErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'StudioProjectError';
  }
}

// newId 已收口至 core/strbits（2026-08-28 体检·统一 6 位短ID）

/** 属主目录段净化（防穿越·与 media.userSeg 同净化口径的二次兜底：store 是安全边界·绝不信传入段已干净）。 */
function safeSeg(s: string): string {
  const t = (s || '').replace(/[^A-Za-z0-9._一-龥-]/g, '_').replace(/^\.+/, '');
  return t || 'default';
}

/** 工程 id 只允许本方生成口径的字符（防 :id 路径穿越）。 */
function isSafeId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

function clampName(v: unknown): string {
  const s = (typeof v === 'string' ? v : '').trim().slice(0, MAX_NAME);
  return s || '未命名工程';
}

export class StudioProjectStore {
  private readonly root: string;
  constructor(appDataRoot: string) {
    this.root = path.join(appDataRoot, 'studio-projects');
  }

  private ownerDir(ownerSeg: string): string {
    return path.join(this.root, safeSeg(ownerSeg));
  }
  private fileFor(ownerSeg: string, id: string): string {
    return path.join(this.ownerDir(ownerSeg), id + '.json');
  }
  private normObj(v: unknown): Record<string, unknown> {
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  }
  private normArr(v: unknown): unknown[] {
    return Array.isArray(v) ? v : [];
  }
  private assertSize(doc: StudioProjectDoc): void {
    const bytes = Buffer.byteLength(JSON.stringify(doc), 'utf-8');
    if (bytes > MAX_DOC_BYTES) {
      throw new StudioProjectError(
        'too_large',
        `工程数据过大（${(bytes / 1048576).toFixed(1)} MB，上限 ${(MAX_DOC_BYTES / 1048576) | 0} MB），请精简后再保存`,
      );
    }
  }

  /** 列举该属主目录下的工程 id（枚举目录·跳过 .bak/.tmp/.corrupt·§7.2「列举工程即枚举该用户目录」）。 */
  private idsIn(ownerSeg: string): string[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.ownerDir(ownerSeg));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const ids: string[] = [];
    for (const n of names) {
      if (!n.endsWith('.json')) continue; // 跳过 .json.bak / .json.tmp-* / .json.corrupt-*
      const id = n.slice(0, -'.json'.length);
      if (isSafeId(id)) ids.push(id);
    }
    return ids;
  }

  /** 新建工程（可带初始内容·缺省建空工程：横版画布、空轨道）。 */
  create(ownerSeg: string, input: StudioProjectContent): StudioProjectDoc {
    if (this.idsIn(ownerSeg).length >= MAX_PROJECTS_PER_OWNER) {
      throw new StudioProjectError(
        'over_quota',
        `工程数量已达上限（${MAX_PROJECTS_PER_OWNER}）·请先删除不用的工程再新建`,
      );
    }
    const now = Date.now();
    const canvas = this.normObj(input.canvas);
    const doc: StudioProjectDoc = {
      id: newId(),
      name: clampName(input.name),
      schema: STUDIO_PROJECT_SCHEMA,
      canvas: Object.keys(canvas).length ? canvas : { kind: 'landscape', fit: 'contain' },
      tracks: this.normArr(input.tracks),
      subtitles: this.normArr(input.subtitles),
      params: this.normObj(input.params),
      createdAt: now,
      updatedAt: now,
    };
    this.assertSize(doc);
    writeJsonAtomic(this.fileFor(ownerSeg, doc.id), doc);
    return doc;
  }

  /** 打开工程：读主文件；损坏则回退 `.bak` 副本；主备都坏则抛 corrupt（诚实告知·绝不当空）。不存在返回 null。 */
  get(ownerSeg: string, id: string): StudioProjectDoc | null {
    if (!isSafeId(id)) return null;
    const file = this.fileFor(ownerSeg, id);
    try {
      return readJsonSafe<StudioProjectDoc | null>(file, null);
    } catch (err) {
      if (err instanceof DataCorruptionError) {
        try {
          return JSON.parse(fs.readFileSync(file + '.bak', 'utf-8')) as StudioProjectDoc;
        } catch {
          throw new StudioProjectError('corrupt', '工程文件损坏，且没有可用的历史副本可恢复');
        }
      }
      throw err;
    }
  }

  /**
   * 保存（含自动保存·同一原子落盘）：先把当前主文件另存 `.bak`（保留前次成功副本），再原子写新内容。
   * 语义：前端提交完整工程状态落盘（§7.4）；未提供的字段以既有值兜底、绝不悄悄清空。
   * 已删除的工程不「复活」（保存到不存在的 id → not_found）；主文件损坏时允许前端拿完整状态覆盖恢复。
   */
  save(ownerSeg: string, id: string, input: StudioProjectContent): StudioProjectDoc {
    if (!isSafeId(id)) throw new StudioProjectError('not_found', '工程不存在');
    const file = this.fileFor(ownerSeg, id);
    let existing: StudioProjectDoc | null = null;
    let mainGood = false;
    try {
      existing = readJsonSafe<StudioProjectDoc | null>(file, null);
      mainGood = existing !== null; // 解析成功＝主文件完好（null＝ENOENT 文件不存在）
    } catch (err) {
      if (!(err instanceof DataCorruptionError)) throw err;
      // 主文件损坏：允许前端拿完整状态覆盖恢复；保留既有 .bak（不拿损坏内容盖掉上次好副本）。
    }
    if (!mainGood && !fs.existsSync(file)) {
      throw new StudioProjectError('not_found', '工程不存在或已被删除');
    }
    const now = Date.now();
    const canvas = input.canvas !== undefined ? this.normObj(input.canvas) : null;
    const doc: StudioProjectDoc = {
      id,
      name: input.name !== undefined ? clampName(input.name) : (existing?.name ?? '未命名工程'),
      schema: STUDIO_PROJECT_SCHEMA,
      canvas: canvas && Object.keys(canvas).length ? canvas : (existing?.canvas ?? { kind: 'landscape', fit: 'contain' }),
      tracks: input.tracks !== undefined ? this.normArr(input.tracks) : (existing?.tracks ?? []),
      subtitles: input.subtitles !== undefined ? this.normArr(input.subtitles) : (existing?.subtitles ?? []),
      params: input.params !== undefined ? this.normObj(input.params) : (existing?.params ?? {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.assertSize(doc);
    if (mainGood) {
      try {
        fs.copyFileSync(file, file + '.bak');
      } catch {
        /* 副本失败不阻断保存·主文件仍原子替换 */
      }
    }
    writeJsonAtomic(file, doc);
    return doc;
  }

  /** 列举我的工程（摘要·按更新时间倒序）。损坏的工程仍列出（尽量用 .bak）·绝不让一个坏文件把整张列表打没。 */
  list(ownerSeg: string): StudioProjectSummary[] {
    const out: StudioProjectSummary[] = [];
    for (const id of this.idsIn(ownerSeg)) {
      const file = this.fileFor(ownerSeg, id);
      let doc: StudioProjectDoc | null = null;
      try {
        doc = readJsonSafe<StudioProjectDoc | null>(file, null);
      } catch {
        try {
          doc = JSON.parse(fs.readFileSync(file + '.bak', 'utf-8')) as StudioProjectDoc;
        } catch {
          doc = null;
        }
      }
      let bytes = 0;
      try {
        bytes = fs.statSync(file).size;
      } catch {
        /* ignore */
      }
      out.push({
        id,
        name: doc?.name ?? '（无法读取的工程）',
        createdAt: doc?.createdAt ?? 0,
        updatedAt: doc?.updatedAt ?? 0,
        bytes,
      });
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out;
  }

  /** 删除我的工程（连同 .bak 副本）。幂等：不存在也回 false 不报错。 */
  remove(ownerSeg: string, id: string): boolean {
    if (!isSafeId(id)) return false;
    const file = this.fileFor(ownerSeg, id);
    let existed = false;
    try {
      fs.unlinkSync(file);
      existed = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    try {
      fs.unlinkSync(file + '.bak');
    } catch {
      /* 副本可能不存在 */
    }
    return existed;
  }
}

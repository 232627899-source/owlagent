/**
 * 三维动画格式 → 引擎负载（payload.animationFormat），以及「三维动画组件在不在」的现状。
 * 对话 / 定时任务 / 外部通道 / 接口服务四个入口都调这里的 resolveAnimationFormat——同一逻辑只留一处。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { MemoryStore } from '../memory/store.js';
import type { MediaStore } from '../media/store.js';
import { isMediaAccessDenied, mediaAccessForWorkspace, requireOwnedMediaUrl, type MediaAccess } from '../media/access.js';
import type { AnimationFormat } from '../memory/animation-format.js';
import { PROGRAM_ROOT, isPublicMode } from '../config/paths.js';
import { componentPath, installHint, toolCandidates } from '../media/tool-paths.js';
import { checkWrite } from '../core/path-guard.js';
import { engineWorkspaceBase } from '../core/engine-run.js';
import { platformHints } from '../core/platform/hints.js';
import { hexSafeSeg } from '../core/strbits.js';

/**
 * brandLogo＝「品牌风格」里有没有上传标志（图纸、参数表、展示片的角标与片尾、方案演示稿都用它；没有才用程序自带的）。
 * logoB64 只在品牌主题关着时带：主题开着，标志已经随品牌风格下发给引擎，这里不再带第二份。
 */
export type ResolvedAnimationFormat = AnimationFormat & { dataRoot: string; brandLogo: boolean; logoB64?: string };

const MAX_ANIMATION_LOGO_BYTES = 8 * 1024 * 1024;

/** 每个账号自带的三维动画工作目录：<数据根>/workspace/animation-<工作区键>（与定时任务 / 接口服务的私有目录同一口径，改名时一并挪）。 */
export function animationWorkspaceRoot(workspaceKey: string): string {
  return path.join(engineWorkspaceBase(process.env), 'animation-' + hexSafeSeg(workspaceKey));
}

/** 自定义工作目录能不能用：云端公开部署一律不许（多人共用一台服务器，不能让账号指到任意位置）。返回错误说明，空串＝可以。 */
export function animationWorkDirProblem(workDir: string): string {
  // eslint-disable-next-line no-control-regex
  const dir = String(workDir || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!dir) return '';
  if (isPublicMode()) return '云端版的三维动画工作目录固定在各自账号的数据目录里，不能另外指定。';
  if (dir.length > 260) return '工作目录路径太长（最多 260 个字符），请换一个更短的位置。';
  if (!path.isAbsolute(dir)) return `工作目录要写完整路径，比如 ${platformHints().animationDirExample}。`;
  const full = path.resolve(dir);
  const rel = path.relative(path.resolve(PROGRAM_ROOT), full);
  if (!rel || (!rel.startsWith('..') && !path.isAbsolute(rel))) return '工作目录不能放在 OwlAgent 自己的程序文件夹里（升级时会被替换），请换一个位置。';
  const guard = checkWrite(full);
  if (guard) return guard;
  try {
    fs.mkdirSync(full, { recursive: true });
    fs.accessSync(full, fs.constants.W_OK);
  } catch {
    return '这个位置建不了文件夹或写不进去，请换一个位置。';
  }
  return '';
}

/** 图片的后缀与类型按内容认，不信文件名——与引擎那头收标志时认的是同一批格式（别的格式引擎不收，图纸上会用自带的）。 */
function imageKind(head: Buffer): { ext: string; mime: string } | null {
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: 'png', mime: 'image/png' };
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (head.length >= 4 && head.subarray(0, 4).toString('latin1') === 'GIF8') return { ext: 'gif', mime: 'image/gif' };
  if (head.length >= 2 && head.subarray(0, 2).toString('latin1') === 'BM') return { ext: 'bmp', mime: 'image/bmp' };
  if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  return null;
}

function readHead(file: string): Buffer {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(16);
    return head.subarray(0, fs.readSync(fd, head, 0, 16, 0));
  } finally {
    fs.closeSync(fd);
  }
}

/** 「品牌风格」里上传的第一张标志的现状。problem：''＝能用；'big'＝太大不下发；'format'＝不是引擎认的图片格式。 */
interface BrandLogoFile { file: string; name: string; themeOn: boolean; size: number; mtimeMs: number; mime: string; problem: '' | 'big' | 'format' }

/**
 * 取「品牌风格」里上传的第一张标志——不看品牌主题开没开，与文档格式、视频格式取默认标志同一口径。
 * 下发给引擎、页签上写「用的是哪一张」、给页面取示例图，三处都从这里取，口径只有这一处。
 * 没上传 / 没有媒体库 / 文件读不到 → null；属主不符向上抛。
 */
function brandLogoFile(memory: MemoryStore, workspaceKey: string, media?: MediaStore, access?: MediaAccess): BrandLogoFile | null {
  try {
    const brand = memory.getBrandStyle(workspaceKey);
    const logo = brand.logos[0];
    const url = logo?.url || '';
    const file = url && media ? requireOwnedMediaUrl(media, url, access ?? mediaAccessForWorkspace(media, workspaceKey)) : null;
    if (!file) return null;
    const stat = fs.statSync(file);
    if (stat.size <= 0) return null;
    const kind = imageKind(readHead(file));
    return {
      file, name: String(logo?.name || '').slice(0, 120), themeOn: !!brand.enabled, size: stat.size, mtimeMs: stat.mtimeMs,
      mime: kind?.mime || '', problem: stat.size > MAX_ANIMATION_LOGO_BYTES ? 'big' : kind ? '' : 'format',
    };
  } catch (e) {
    if (isMediaAccessDenied(e)) throw e;
    return null; // 标志读不到只是这次用自带的，三维动画照常做
  }
}

export function resolveAnimationFormat(
  memory: MemoryStore,
  workspaceKey: string,
  media?: MediaStore,
  access?: MediaAccess,
): ResolvedAnimationFormat {
  const format = memory.animationFormats.get(workspaceKey);
  const workDir = isPublicMode() ? '' : format.workDir;
  const out: ResolvedAnimationFormat = {
    ...format, workDir, dataRoot: workDir ? path.resolve(workDir) : animationWorkspaceRoot(workspaceKey), brandLogo: false,
  };
  const logo = brandLogoFile(memory, workspaceKey, media, access);
  // 太大的不下发（引擎就用自带的）；格式认不认交给引擎判，它会在回执里如实说「不是能认的图片」。
  if (logo && logo.problem !== 'big') {
    out.brandLogo = true;
    try {
      if (!logo.themeOn) out.logoB64 = fs.readFileSync(logo.file).toString('base64');
    } catch {
      out.brandLogo = false;
    }
  }
  return out;
}

export interface AnimationRuntimeStatus {
  /** 三维动画组件（程序 + 渲染内核 + 素材）是否齐了。 */
  installed: boolean;
  /** 程序在、渲染内核缺（安装中断过，或只拷了程序文件夹）：能定格式，做不了动画。 */
  kernelMissing: boolean;
  /** 没齐时怎么补（按这台电脑的系统写）；齐了为空。 */
  hint: string;
  /** 组件自带的版本说明（一行）。 */
  note: string;
  /** 配音后的听写核对组件是否带着（没带也能配音）。 */
  listenModel: boolean;
  /** 现在实际用的工作目录。 */
  dataDir: string;
  /** 能不能自己指定工作目录（云端版不能）。 */
  customDirAllowed: boolean;
  /** 「品牌风格」里有没有上传标志（有就用它，没有用自带的）。 */
  brandLogo: boolean;
  /**
   * 图纸、参数表、展示片、方案 PPT 上实际用的是哪一张标志：
   *   source 'brand'＝「品牌风格」里上传的那张，'bundled'＝程序自带的，'none'＝两样都没有；
   *   name＝上传时的文件名；problem＝上传了却用不上的原因（'big' 太大 / 'format' 不是能用的图片格式），这时 source 是 bundled 或 none；
   *   rev＝这张图变了它就变（页面据此决定要不要重取示例图）。
   */
  logo: { source: 'brand' | 'bundled' | 'none'; name: string; problem: '' | 'big' | 'format'; rev: string };
  /** 没填公司 / 作者时资料上实际会署的名：工作目录里资料包的共用设置，没有就是程序自带的那一份。 */
  signature: { company: string; author: string; notice: string };
}

function animationHome(): string {
  return process.env.OWLAGENT_ANIMATION3D_HOME ? path.resolve(process.env.OWLAGENT_ANIMATION3D_HOME) : componentPath('engines/animation3d');
}

/** 渲染内核在不在（与引擎 animation3d.py 的 kernel 同一判据）。Windows 只认随包的；macOS / Linux 也认用户自己装的 5.2 版。 */
function kernelPresent(home: string): boolean {
  const runtime = path.join(home, 'runtime', 'blender');
  if (process.platform === 'win32') return fs.existsSync(path.join(runtime, 'blender.exe'));
  const bundled = [path.join(runtime, 'Blender.app/Contents/MacOS/Blender'), path.join(runtime, 'blender')];
  return [...bundled, ...toolCandidates('blender').map((item) => item.file)].some((file) => {
    try {
      const exe = fs.realpathSync(file);
      const dir = path.dirname(exe);
      const base = path.basename(dir) === 'MacOS' ? path.join(dir, '..', 'Resources') : dir;
      return fs.readdirSync(path.join(base, '5.2', 'python', 'bin')).some((name) => name.startsWith('python3'));
    } catch {
      return false;
    }
  });
}

/** 程序自带的那张标志（随包组件里出图用的那一张）；组件没带返回 null。 */
function bundledLogoFile(): string | null {
  const dir = path.join(animationHome(), 'lib', 'modelkit', 'logo');
  try {
    const name = fs.readdirSync(dir).filter((n) => /\.png$/i.test(n)).sort()[0];
    return name ? path.join(dir, name) : null;
  } catch {
    return null;
  }
}

/** 资料包共用的署名设置：先看工作目录里的那一份（用过以后以它为准），没有就看随包组件自带的。 */
function packSignature(dataRoot: string): AnimationRuntimeStatus['signature'] {
  for (const file of [path.join(dataRoot, '资料包', '设置.json'), path.join(animationHome(), 'seed', '资料包', '设置.json')]) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
      const text = (key: string): string => (typeof raw[key] === 'string' ? (raw[key] as string).slice(0, 200) : '');
      if (text('公司')) return { company: text('公司'), author: text('作者'), notice: text('图纸版权说明') };
    } catch {
      /* 这一份读不了就看下一份 */
    }
  }
  return { company: '', author: '', notice: '' };
}

/**
 * 页面做「效果示例」要的那张标志图：实际会用哪张就给哪张（「品牌风格」里上传的能用就给它，否则给程序自带的）。
 * 路径只来自属主核对过的媒体引用或随包组件的固定位置，不接受任何外来路径。
 */
export function animationLogoImage(memory: MemoryStore, workspaceKey: string, media?: MediaStore, access?: MediaAccess): { data: Buffer; mime: string } | null {
  const brand = brandLogoFile(memory, workspaceKey, media, access);
  try {
    if (brand && !brand.problem) return { data: fs.readFileSync(brand.file), mime: brand.mime };
    const bundled = bundledLogoFile();
    return bundled ? { data: fs.readFileSync(bundled), mime: 'image/png' } : null;
  } catch {
    return null;
  }
}

/** 只看文件在不在（不启动渲染内核——那要好几秒；显卡等细项由对话里的「体检」那一步报）。 */
export function animationRuntimeStatus(memory: MemoryStore, workspaceKey: string, media?: MediaStore, access?: MediaAccess): AnimationRuntimeStatus {
  const home = animationHome();
  const listen = process.env.OWLAGENT_ANIMATION3D_LISTEN ? path.resolve(process.env.OWLAGENT_ANIMATION3D_LISTEN) : componentPath('models/animation3d-listen');
  let note = '';
  let program = false;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(home, 'bundle.json'), 'utf8')) as { sourceNote?: unknown };
    program = fs.existsSync(path.join(home, 'app', 'jsfilm.py'));
    note = typeof manifest.sourceNote === 'string' ? manifest.sourceNote.slice(0, 120) : '';
  } catch {
    program = false;
  }
  const installed = program && kernelPresent(home);
  const format = memory.animationFormats.get(workspaceKey);
  const workDir = isPublicMode() ? '' : format.workDir;
  const dataRoot = workDir ? path.resolve(workDir) : animationWorkspaceRoot(workspaceKey);
  const brand = brandLogoFile(memory, workspaceKey, media, access);
  const usable = !!brand && !brand.problem;
  let brandLogo = false;
  if (brand && brand.problem !== 'big') {
    brandLogo = brand.themeOn ? true : fs.existsSync(brand.file);
  }
  const fallback: 'bundled' | 'none' = bundledLogoFile() ? 'bundled' : 'none';
  return {
    installed,
    kernelMissing: program && !installed,
    hint: installed ? '' : installHint('animation', '请安装「三维动画组件包」（解压后双击「一键安装」，装完不用重启）。'),
    note,
    listenModel: fs.existsSync(path.join(listen, 'pylib')) && fs.existsSync(path.join(listen, 'model')),
    dataDir: dataRoot,
    customDirAllowed: !isPublicMode(),
    brandLogo,
    logo: {
      source: usable ? 'brand' : fallback,
      name: brand?.name || '',
      problem: brand?.problem || '',
      rev: usable ? `brand-${brand.size}-${Math.round(brand.mtimeMs)}` : fallback,
    },
    signature: packSignature(dataRoot),
  };
}

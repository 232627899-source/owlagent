import path from 'node:path';
import fs from 'node:fs';
import type { BrowserContext, JSHandle, Page, Locator, Response as PlaywrightResponse } from 'playwright';
import { createLogger } from '../core/logger.js';
import { PROGRAM_ROOT } from '../config/paths.js';
import { canShowWindow, explainLaunchError, findBrowsers, linuxSandboxBlocker } from '../core/platform/browsers.js';
import { componentsDir } from '../core/platform/components-dir.js';
import { collectHiddenText, type HiddenSnippet } from './hidden-text.js';

type ChromiumApi = typeof import('playwright').chromium;
let chromiumApi: ChromiumApi | null = null;
let playwrightLoad: Promise<ChromiumApi> | null = null;

async function getChromium(): Promise<ChromiumApi> {
  if (chromiumApi) return chromiumApi;
  if (!playwrightLoad) {
    playwrightLoad = import('playwright')
      .then((module) => {
        chromiumApi = module.chromium;
        return chromiumApi;
      })
      .catch((error) => {
        playwrightLoad = null;
        throw error;
      });
  }
  return playwrightLoad;
}

const log = createLogger('browser');

type LaunchOptions = NonNullable<Parameters<ChromiumApi['launchPersistentContext']>[1]>;

/** 随包浏览器以程序根为锚。没带的用系统里装的 Edge、Chrome，最后试 Playwright 本地那份，不下载组件。 */
export async function launchBrowserContext(
  api: Pick<ChromiumApi, 'launchPersistentContext'>,
  profile: string,
  headed: boolean,
  options: LaunchOptions,
  root = PROGRAM_ROOT,
  platform: NodeJS.Platform = process.platform,
): Promise<BrowserContext> {
  if (platform !== 'win32') return launchPosixBrowser(api, profile, headed, options, root, platform);
  const engines: Array<[string, LaunchOptions]> = [];
  for (const folder of ['本地多模态/engines/chromium', 'vendor/chromium']) {
    const executablePath = path.join(root, folder, 'chrome.exe');
    if (fs.existsSync(executablePath)) engines.push(['随包 Chromium', { executablePath }]);
  }
  engines.push(['系统 Edge', { channel: 'msedge' }], ['系统 Chrome', { channel: 'chrome' }], ['本地 Chromium', {}]);
  for (const [name, target] of engines) {
    for (const headless of headed ? [false, true] : [true]) {
      const label = name + (headless ? '·无窗口' : '·真窗口');
      try {
        const ctx = await api.launchPersistentContext(profile, { ...options, ...target, headless });
        log.info('已启动内置浏览器（' + label + '）');
        return ctx;
      } catch (error) {
        log.warn(label + '启动失败，' + String(error).split('\n')[0]);
      }
    }
  }
  throw new Error('内置浏览器启动失败，请检查可选组件包是否已完整解压、浏览器是否被系统拦截，以及数据目录是否可写；或安装 Microsoft Edge、Google Chrome 其中一个再试。');
}

/**
 * 浏览器上次没正常退出时，资料目录里会留下一把写着「主机名-进程号」的锁。macOS 换个网络主机名就变，
 * 浏览器会以为是另一台电脑在用、拒绝启动。锁里的进程确实不在了才清掉；还活着就原样不动。
 */
export function clearStaleProfileLock(profile: string): void {
  try {
    const pid = Number(/-(\d+)$/.exec(fs.readlinkSync(path.join(profile, 'SingletonLock')))?.[1]);
    if (!Number.isInteger(pid) || pid <= 0) return;
    try {
      process.kill(pid, 0);
      return; // 还活着
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') return; // 没权限看也算活着
    }
    for (const n of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) fs.rmSync(path.join(profile, n), { force: true });
    log.info('清掉了内置浏览器上次异常退出留下的占用标记');
  } catch {
    /* 没有锁（正常情形） */
  }
}

/**
 * macOS / Linux：先用找得到的浏览器程序（顺序见 core/platform/browsers.ts），最后才试 Playwright 自己下载过的那份。
 * 与 Windows 不同的两处：能开沙箱就开（Windows 维持原样不动）；没有图形会话时不白试一次真窗口。
 */
async function launchPosixBrowser(
  api: Pick<ChromiumApi, 'launchPersistentContext'>,
  profile: string,
  headed: boolean,
  options: LaunchOptions,
  root: string,
  platform: NodeJS.Platform,
): Promise<BrowserContext> {
  clearStaleProfileLock(profile);
  const found = findBrowsers({ platform, bundleRoots: [componentsDir(), root], profile });
  const engines: Array<[string, LaunchOptions]> = found.targets.map((t) => [t.label, { executablePath: t.executablePath }]);
  engines.push(['本地 Chromium', {}]);
  const reasons = [...found.skipped];
  const modes = headed && canShowWindow(platform) ? [false, true] : [true];
  if (headed && modes.length === 1) log.info('没有检测到图形桌面，内置浏览器改用无窗口模式');
  for (const [name, target] of engines) {
    // Playwright 自己那份不知道装在哪，交给它启动时再看；系统的则先查清楚，免得白白失败一次
    const blocked = platform === 'linux' ? linuxSandboxBlocker(target.executablePath ?? '') : null;
    for (const headless of modes) {
      const label = name + (headless ? '·无窗口' : '·真窗口');
      for (const chromiumSandbox of blocked ? [false] : [true, false]) {
        try {
          const ctx = await api.launchPersistentContext(profile, { ...options, ...target, headless, chromiumSandbox });
          log.info(`已启动内置浏览器（${label}）`);
          if (!chromiumSandbox) log.warn(`内置浏览器这次没有开沙箱：${blocked || '这个浏览器在本机开着沙箱启动不了'}。功能不受影响，但不要用它打开来路不明的网页`);
          return ctx;
        } catch (error) {
          const raw = String((error as Error)?.message || error);
          log.warn(`${label}启动失败，${raw.split('\n')[0]}`);
          reasons.push(`${name}：${explainLaunchError(raw)}`);
          if (!/sandbox/i.test(raw)) break; // 与沙箱无关的失败，关掉沙箱也救不回来
        }
      }
    }
  }
  const why = found.targets.length ? [...new Set(reasons)].slice(0, 4).join('；') : found.skipped.join('；');
  throw new Error(
    found.targets.length
      ? `内置浏览器启动失败。${why}`
      : `没有找到能用的浏览器${why ? `（${why}）` : ''}。请安装 Google Chrome、Microsoft Edge、Brave 或 Chromium 其中一个，再试一次`,
  );
}

/** 无头浏览器要补成什么样子才前后一致：浏览器标识里写的是哪个系统，平台名和显卡串就必须是同一个系统。 */
export interface StealthProfile {
  platform: string;
  vendor: string;
  renderer: string;
  /** 只在页面真的报出软件渲染时才改显卡串（Windows 沿用原来的一律改）。 */
  onlySoftware: boolean;
}

export function stealthProfile(platform: NodeJS.Platform = process.platform, arch: string = process.arch): StealthProfile {
  if (platform === 'darwin') {
    return arch === 'arm64'
      ? { platform: 'MacIntel', vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)', onlySoftware: true }
      : { platform: 'MacIntel', vendor: 'Google Inc. (Intel Inc.)', renderer: 'ANGLE (Intel Inc., ANGLE Metal Renderer: Intel(R) UHD Graphics 630, Unspecified Version)', onlySoftware: true };
  }
  if (platform === 'linux') {
    return { platform: arch === 'arm64' ? 'Linux aarch64' : 'Linux x86_64', vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)', onlySoftware: true };
  }
  return { platform: 'Win32', vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', onlySoftware: false };
}

// scrollBy「真落定」判据（见 BrowserManager.settleScroll）：多久问一拍 / 滚动收尾（scrollend）后再静多久算停 / 内核没有 scrollend 时静多久算停 /
// 自己发的滚轮页面迟迟没收到（被页面拦掉或被浏览器合并）时最多等多久 / 总时限（再怪的页面也不卡着）。
const SETTLE_POLL_MS = 40;
const SETTLE_QUIET_MS = 60;
const SETTLE_QUIET_NO_END_MS = 250;
const SETTLE_UNSEEN_WHEEL_MS = 300;
const SETTLE_MAX_MS = 3000;

/** 一次 scrollBy 的「滚动记账」（活在页面里、由 watchScroll 挂上）：seq 给滚动 / 滚动收尾按发生顺序编号，scrollSeq > endSeq＝还有滚动没收尾。 */
type ScrollTally = { wheels: number; seq: number; scrollSeq: number; endSeq: number; lastAt: number; hasEnd: boolean; off: () => void };

// 「抓包自现」缓冲上限（绝不无限占内存·与 evalJs 单次回灌同量级）：最多条数 / 总字节 / 单条字节。
const CAP_MAX_ENTRIES = 200; // 最多留最近 200 条响应（满了丢最早的，保留最近的新数据）
const CAP_MAX_BYTES = 4_000_000; // 全部响应体总字节封顶（约 4MB）
const CAP_ENTRY_CAP = 200_000; // 单条响应体封顶（与 evalJs 一致：防超大 JSON 撑爆）
const CAP_SKIP_OVER = 8_000_000; // 单条响应 Content-Length 超此值（约 8MB）直接不接（抓包自现要的是接口 JSON、不是大文件）

/**
 * 篇18 §6「内置浏览器」（独立实例·与用户自己的浏览器完全隔离）：
 * 后端用 Playwright 驱动独立浏览器，优先使用随附 Chromium。**专属 user-data 目录**
 * （路径锚到应用数据根、可移植；与用户自己的 Edge 彻底分开：可同时开、互不影响、多用户各自隔离）、**无桌面窗口**（headless，绝不
 * 干扰用户自己用浏览器）；AI 经"操控浏览器"工具驱动它开网页/滚动/点击/输入/截图，右侧面板靠轮询截图实时呈现其画面。
 * **懒启动**：首次用到才拉起、省资源；登录态留在专属 profile 里（跨会话/重启持久）。启动时做轻量"正常化"（locale=zh-CN、
 * 去 webdriver 标记、UA 去 Headless 痕迹）让它更像普通浏览器；**绝不替任何站点过验证码**——验证码留给真人在面板里自己点。
 *
 * 注：headless 利于"不冒窗口"；抖音等强反自动化站点更挑剔，必要时 §6 后续阶段再上"有头离屏"等更强手段，
 * 本模块先把"独立·可控·可看·像真浏览器"的地基打稳。
 */
/** 输入落到了哪个框：how＝怎么对上的（placeholder / name＝按 into 对上；searchbox / first＝into 没对上、落到了搜索框 / 第一个可填的框；
 *  focus＝没给 into 或都没对上、往当前光标所在的框输）；label＝那个框的标签；matches＝对得上的框有几个（输进的是第 1 个）。 */
export interface TypedField {
  how: 'placeholder' | 'name' | 'searchbox' | 'first' | 'focus';
  label: string;
  matches: number;
}

/** 页面里一个输入框身上用得到的几样（后端不带浏览器的类型库，按用到的字段写）。 */
interface InputLike {
  labels?: ArrayLike<{ innerText: string }> | null;
  placeholder?: string;
  name?: string;
  id?: string;
  getAttribute(n: string): string | null;
}

/** 一个输入框给人看的名字：无障碍名 / 关联的 label / 提示文字 / name / id，取第一个有字的（最多 40 字）；取不到给空串。 */
async function fieldLabel(loc: Locator): Promise<string> {
  return loc
    .evaluate((e: InputLike) => {
      const lab = e.labels && e.labels[0] ? e.labels[0].innerText : '';
      return (e.getAttribute('aria-label') || lab || e.placeholder || e.name || e.id || '').trim().slice(0, 40);
    }, undefined, { timeout: 1000 })
    .catch(() => '');
}

export class BrowserManager {
  private ctx: BrowserContext | null = null;
  private page: Page | null = null;
  private launching: Promise<Page> | null = null;
  private readonly userDataDir: string;
  private readonly modeFile: string;
  private headed = false; // 真窗口模式：true=在桌面弹真浏览器窗口（零延迟、可手动操作）；false=无窗口（headless·云端/默认）
  // 「抓包自现」状态：把网页**自己**发出的（含它自家脚本现算签名的）请求所收到的响应悄悄接住——不破签名、只旁听它自己的返回。
  // 监听器在 ensure() 里对整个 context 挂一次（覆盖所有标签页），capOn=false 时**立即返回**、零开销 → 不用抓包时对普通操作分毫不影响。
  private capOn = false; // 是否正在抓包
  private capFilter = ''; // 只留 URL 含该子串的响应（空＝不筛）
  private capBuf: Array<{ url: string; status: number; body: string; requestBody?: string }> = []; // 已接住的响应（按到达顺序·GraphQL 站另带请求体供摸清接口形状）
  private capBytes = 0; // 缓冲里响应体总字节（对齐 CAP_MAX_BYTES）
  // ★T105 · 公开模式的「实例占用」（本地/桌面模式全程恒空、所有判定放行、行为逐字节不变）：
  //   全后端只有**一个**内置浏览器实例，谁在驱动它，它的画面 / 正文 / 可点元素 / 抓包缓冲 / 页内 JS 结果
  //   就都是谁的私料。故公开模式下「会动手」的端点只许占用者用，「会看到当前页」的端点只许占用者看。
  //   ★空闲超过 OWNER_IDLE_MS 自动释放——不然占用者一走开、别人就被永久锁死（本来能干的活变成干不了）。
  //   ★只有「动手」才认领 / 续占；「看画面」不认领也不续期——否则谁把面板挂在那儿轮询截图，
  //     就等于把浏览器一直占着，别人（含 AI）永远轮不到。
  private ownerSeg = '';
  private ownerAt = 0;

  constructor(appDataRoot: string) {
    // 路径锚到应用数据根（净室铁律：可移植、绝不写死）；与用户自己的 Chrome profile 完全分开。
    this.userDataDir = path.join(appDataRoot, 'browser-profile');
    this.modeFile = path.join(appDataRoot, 'browser-mode.json');
    try {
      this.headed = (JSON.parse(fs.readFileSync(this.modeFile, 'utf8')) as { headed?: boolean })?.headed === true;
    } catch {
      this.headed = false; // 默认无窗口：云端无桌面也能跑、不打扰用户
    }
  }

  /** 浏览器是否已起来。 */
  isUp(): boolean {
    return !!this.ctx && !!this.page;
  }

  /** 当前模式：headed=真窗口、up=浏览器是否已起。 */
  getMode(): { headed: boolean; up: boolean } {
    return { headed: this.headed, up: this.isUp() };
  }

  /** T105 · 现占用者与它已空闲多久（owner=''＝无主）。仅供路由判定与回执播报用。 */
  ownerInfo(): { owner: string; idleMs: number } {
    return { owner: this.ownerSeg, idleMs: this.ownerSeg ? Date.now() - this.ownerAt : 0 };
  }
  /** T105 · 「别人正占着吗」：无主 / 就是你 / 原占用者已空闲超时 → false（你可以用）；他人正在用 → true。
   *  纯只读判定，**不认领也不续期**——供「只看当前页」的端点用（挂着轮询截图不该把实例占住）。 */
  isOwnedByOther(seg: string, idleMs: number): boolean {
    if (!seg) return false; // 本地模式：不记占用，恒放行
    if (!this.ownerSeg || this.ownerSeg === seg) return false;
    return Date.now() - this.ownerAt < idleMs;
  }
  /** T105 · 认领 / 续占：无主、同一人、或原占用者已空闲超时 → 占住并刷新活跃时刻返回 true；他人正在用 → false。
   *  供「会动手 / 会改变当前页」的端点用。 */
  claimOwner(seg: string, idleMs: number): boolean {
    if (!seg) return true; // 本地模式：不记占用
    if (this.isOwnedByOther(seg, idleMs)) return false;
    this.ownerSeg = seg;
    this.ownerAt = Date.now();
    return true;
  }
  /** T105 · 释放占用（关浏览器 / 管理员接管时调）。 */
  releaseOwner(): void {
    this.ownerSeg = '';
    this.ownerAt = 0;
  }

  /** 切换 真窗口/无窗口：持久化 + 关掉当前浏览器（下次打开按新模式启动；切换前的登录态留在专属 profile 里、不丢）。 */
  async setHeaded(headed: boolean): Promise<void> {
    this.headed = !!headed;
    try {
      fs.writeFileSync(this.modeFile, JSON.stringify({ headed: this.headed }), 'utf8');
    } catch {
      /* 落盘失败忽略：本次会话仍按内存里的模式生效 */
    }
    await this.close(); // 关掉当前实例，下次 ensure() 按新模式（有/无窗口）重启
  }

  /** 懒启动独立浏览器（并发安全：同一次启动只跑一遍，多个请求并发也只拉起一个实例）。 */
  private ensure(): Promise<Page> {
    if (this.page && !this.page.isClosed()) return Promise.resolve(this.page);
    // 上下文还活着、只是当前页被关了（如标签全关）→ 用同一上下文里还开着的页 / 新开一页，**绝不重启整个浏览器**（同 profile 二次启动会冲突）。
    if (this.ctx) {
      const ctx = this.ctx;
      return (async () => {
        const open = ctx.pages().filter((p) => !p.isClosed());
        this.page = open.length ? open[open.length - 1] : await ctx.newPage();
        return this.page;
      })();
    }
    if (!this.launching) {
      this.launching = (async () => {
        const chromium = await getChromium();
        const baseOpts: LaunchOptions = {
          viewport: { width: 1280, height: 800 },
          locale: 'zh-CN',
          timezoneId: 'Asia/Shanghai',
          // 退出信号由后端自己统一处理（先落盘会话、再关浏览器，见 bootstrap 的登记）。组件默认会抢先关掉浏览器并以 130 退出，
          // 用过一次内置浏览器后按 Ctrl+C，后端的收尾就被截断了（2026-12-23 修）
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
          // 安全·低噪声·去自动化痕迹。**刻意不传 --disable-features**：那会整体覆盖 Playwright 的默认禁用项
          // （含保证 profile 持久化的 DestroyProfileOnBrowserClose），误伤"登录态跨重启保留"。下面都是独立开关、可安全叠加。
          args: [
            '--disable-blink-features=AutomationControlled', // 去掉 navigator.webdriver 自动化标记
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-background-networking',
            '--disable-sync',
            '--disable-default-apps',
            '--disable-component-update',
          ],
        };
        const ctx = await launchBrowserContext(chromium, this.userDataDir, this.headed, baseOpts);
        const page = ctx.pages()[0] || (await ctx.newPage());
        // 跟随新标签页：很多站点（如百度搜索结果）点链接是 target=_blank 新开 tab——不跟过去就像"点了没反应/打不开"。
        // 新 tab 一开就把它设为当前页（面板随即看到新页）；它被关掉则切回还开着的最后一页。
        ctx.on('page', (np) => {
          this.page = np;
          np.on('close', () => {
            if (this.page === np || this.page?.isClosed()) {
              const open = ctx.pages().filter((p) => !p.isClosed());
              this.page = open.length ? open[open.length - 1] : null;
            }
          });
        });
        // 「抓包自现」：对整个 context 挂一次响应监听（覆盖当前页 + 后开的所有标签页）。capOn=false 时立即返回、零开销——
        // 不开抓包时对一切照常操作分毫不影响；开了才把页面自己发的接口响应悄悄收进缓冲。绝不发起任何请求、绝不改动响应。
        ctx.on('response', (res) => this.onCapResponse(res));
        // 「正常化」浏览器指纹：无头浏览器天生带一批**机器人痕迹**——navigator.webdriver 为真、插件表为空、WebGL 渲染器叫
        // "SwiftShader/Google"、window.outerWidth 为 0、通知权限自相矛盾（permissions.query 报 prompt 但 Notification.permission 是 denied）…
        // 强反自动化站点（抖音等）一进门就靠这些把访客判成机器人 → 直接甩验证码 / 空白页，read/collect/看画面全无从谈起。
        // 这里在页面脚本跑之前，把这些**公开已知**的破绽补成"真实浏览器的样子"，让这类站至少肯把内容渲染出来（随后才有东西可抓）。
        // 铁律：每处都 try 兜底、且"**本来就正常就不动**"（只补真为 0 / 真为空的），普通站点分毫不受影响；WebGL 只改两个调试参数、真实渲染绝不碰；
        // **绝不替任何站点过验证码**——验证码仍留给真人在面板里点。诚实边界：这只治"进门被指纹拦"，抖音那类还叠了**带签名的接口 + 服务端行为分析**，
        // 光靠指纹伪装不够，那种仍需真人在面板里登录、再靠页面自身渲染 / 自身接口取数（后续可再上"抓包自现"接住页面自己发的已签名请求）。
        const looks = stealthProfile();
        try {
          await ctx.addInitScript((looks: StealthProfile) => {
            const g = globalThis as unknown as {
              navigator?: Record<string, unknown>;
              Notification?: { permission?: string };
              WebGLRenderingContext?: { prototype?: Record<string, unknown> };
              WebGL2RenderingContext?: { prototype?: Record<string, unknown> };
              chrome?: unknown;
              innerWidth?: number;
              innerHeight?: number;
              outerWidth?: number;
              outerHeight?: number;
            };
            const nav = g.navigator;
            const def = (obj: unknown, prop: string, getter: () => unknown): void => {
              try {
                Object.defineProperty(obj as object, prop, { get: getter, configurable: true });
              } catch {
                /* 某属性不可重定义 → 忽略，别让"正常化"把页面搞崩 */
              }
            };
            if (nav) {
              // ① 语言 + 去 webdriver 标记（与启动参数 --disable-blink-features=AutomationControlled 双保险）
              def(nav, 'languages', () => ['zh-CN', 'zh']);
              def(nav, 'webdriver', () => false);
              // ② CPU / 内存：无头有时报 0 / 缺失 → 只在缺失或过小时补一个常见值
              const hc = nav.hardwareConcurrency as number | undefined;
              if (!hc || hc < 2) def(nav, 'hardwareConcurrency', () => 8);
              if (!nav.deviceMemory) def(nav, 'deviceMemory', () => 8);
              // ③ 插件表：无头常为空（真浏览器至少带内置 PDF 查看器）→ 仅"空"时补一份常见清单
              const plugins = nav.plugins as { length?: number } | undefined;
              if (!plugins || !plugins.length) {
                const fake = [
                  { name: 'PDF Viewer', description: 'Portable Document Format', filename: 'internal-pdf-viewer' },
                  { name: 'Chrome PDF Viewer', description: 'Portable Document Format', filename: 'internal-pdf-viewer' },
                  { name: 'Chromium PDF Viewer', description: 'Portable Document Format', filename: 'internal-pdf-viewer' },
                  { name: 'Microsoft Edge PDF Viewer', description: 'Portable Document Format', filename: 'internal-pdf-viewer' },
                  { name: 'WebKit built-in PDF', description: 'Portable Document Format', filename: 'internal-pdf-viewer' },
                ];
                def(nav, 'plugins', () => fake);
              }
              // ④ 通知权限自相矛盾（无头经典破绽）→ 让 permissions.query 与 Notification.permission 一致
              try {
                const perms = nav.permissions as { query?: (p: { name?: string }) => Promise<unknown> } | undefined;
                if (perms && typeof perms.query === 'function') {
                  const orig = perms.query.bind(perms);
                  perms.query = (p: { name?: string }): Promise<unknown> => {
                    if (p && p.name === 'notifications') {
                      return Promise.resolve({ state: (g.Notification && g.Notification.permission) || 'default', onchange: null });
                    }
                    return orig(p);
                  };
                }
              } catch {
                /* 忽略 */
              }
            }
            // ⑤ WebGL 渲染器：无头报 "SwiftShader/Google" 是强特征 → 只改两个"未遮罩"调试参数、其余原样透传（绝不动真实渲染，免连累正常用 WebGL 的站点）
            try {
              const patch = (proto: Record<string, unknown> | undefined): void => {
                if (!proto) return;
                const orig = proto.getParameter as ((p: number) => unknown) | undefined;
                if (typeof orig !== 'function') return;
                proto.getParameter = function (this: unknown, p: number): unknown {
                  if (p === 37445 || p === 37446) { // UNMASKED_VENDOR_WEBGL / UNMASKED_RENDERER_WEBGL
                    const real = String(orig.call(this, 37446) ?? '');
                    if (!looks.onlySoftware || /swiftshader|llvmpipe|softpipe/i.test(real)) return p === 37445 ? looks.vendor : looks.renderer;
                  }
                  return orig.call(this, p);
                } as unknown as typeof proto.getParameter;
              };
              patch(g.WebGLRenderingContext && g.WebGLRenderingContext.prototype);
              patch(g.WebGL2RenderingContext && g.WebGL2RenderingContext.prototype);
            } catch {
              /* 忽略 */
            }
            // ⑥ 窗口外框尺寸：无头常为 0（真窗口 outer ≥ inner）→ 仅为 0 时补，按内框推算
            try {
              if (!g.outerWidth) def(g, 'outerWidth', () => g.innerWidth || 1280);
              if (!g.outerHeight) def(g, 'outerHeight', () => (g.innerHeight || 800) + 74);
            } catch {
              /* 忽略 */
            }
            // ⑦ chrome 运行时对象（很多检测只看 window.chrome 在不在）
            if (!g.chrome) g.chrome = { runtime: {} };
          }, looks);
          // 去掉 UA 里的 "Headless" 痕迹（按真实版本动态改、不写死版本号）：CDP 同时改 JS 与 HTTP 头的 UA。
          const rawUA = await page.evaluate(() => (globalThis as unknown as { navigator: { userAgent: string } }).navigator.userAgent);
          if (rawUA.includes('Headless')) {
            const cleanUA = rawUA.replace('HeadlessChrome', 'Chrome').replace('Headless', '');
            const cdp = await ctx.newCDPSession(page);
            await cdp.send('Network.setUserAgentOverride', {
              userAgent: cleanUA,
              acceptLanguage: 'zh-CN,zh;q=0.9',
              platform: looks.platform,
            });
          }
        } catch (e) {
          log.warn(`浏览器正常化跳过：${(e as Error).message.split('\n')[0]}`);
        }
        // 上下文若被外部关闭（崩溃/手动）→ 复位，下次调用自动重启；抓包状态一并清（浏览器都没了、旧缓冲留着也没意义）。
        ctx.on('close', () => {
          this.ctx = null;
          this.page = null;
          this.launching = null;
          this.capOn = false;
          this.capBuf = [];
          this.capBytes = 0;
        });
        this.ctx = ctx;
        this.page = page;
        return page;
      })();
      // 启动失败 → 清掉 launching，允许下次重试。
      this.launching.catch(() => {
        this.launching = null;
      });
    }
    return this.launching;
  }

  /** 打开网址（domcontentloaded 即返回，不死等所有资源）。 */
  async navigate(url: string): Promise<{ url: string; title: string }> {
    const page = await this.ensure();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    this.markNav(page);
    return { url: page.url(), title: await page.title().catch(() => '') };
  }

  /** 刚打开 / 跳转过（第一次读正文前要等页面稳定，见 settleAfterNav）。 */
  private lastNavAt = 0;
  private navUrl = '';
  private settledNavAt = 0;
  private markNav(page: Page): void {
    this.lastNavAt = Date.now();
    this.navUrl = page.url();
  }

  /**
   * 打开 / 跳转后第一次读正文前等页面稳定（2026-09-27 第三份本机自检 F-09：单页应用打开后还会自己跳路由、恢复上次的视图，
   * 立刻读到的是过渡页——三次读到三种页面）。先等网络静下来（≤3 秒），再每 250 毫秒量一次正文长度：打开后至少过了 0.7 秒、
   * 且前后两次差不到 2% 才算稳（最多等 4 秒）。稳不住照读、回执注明「可能还在变化」。每次打开只等这一回，之后照常读、不多等。
   */
  private async settleAfterNav(page: Page): Promise<boolean> {
    if (!this.lastNavAt || this.settledNavAt === this.lastNavAt || Date.now() - this.lastNavAt > 8000) return true;
    this.settledNavAt = this.lastNavAt;
    const t0 = Date.now();
    await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
    let prev = -1;
    while (Date.now() - t0 < 4000) {
      const n = (await page.innerText('body').catch(() => '')).length;
      if (prev >= 0 && Date.now() - this.lastNavAt >= 700 && Math.abs(n - prev) <= Math.max(20, prev * 0.02)) return true;
      prev = n;
      await page.waitForTimeout(250);
    }
    return false;
  }

  /** 后退 / 前进 / 刷新——面板的浏览器导航按钮（像真浏览器）。无历史可退/进时 goBack/goForward 返回 null、不报错。 */
  async goBack(): Promise<void> {
    const page = await this.ensure();
    const res = await page.goBack({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);
    // 退不动（本标签没有更早历史）且当前是"点链接开出来的新标签"（还有其它标签开着）→ 关掉它、回到上一个标签。
    // 我们的面板没有标签栏，这样"后退"在"点结果→新标签打开→想回到列表"的场景也符合直觉（关掉新页即回到来处）。
    if (res === null && page === this.page && !page.isClosed()) {
      const open = (this.ctx?.pages() || []).filter((p) => !p.isClosed());
      if (open.length > 1) {
        await page.close().catch(() => {});
        const rest = (this.ctx?.pages() || []).filter((p) => !p.isClosed());
        this.page = rest.length ? rest[rest.length - 1] : null;
      }
    }
    if (this.page && !this.page.isClosed()) this.markNav(this.page); // 退回去的页面第一次读同样先等它稳定（F-09）
  }
  async goForward(): Promise<void> {
    const page = await this.ensure();
    await page.goForward({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);
    this.markNav(page);
  }
  async reload(): Promise<void> {
    const page = await this.ensure();
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);
    this.markNav(page);
  }

  /** 截当前画面（PNG Buffer）——供右侧面板轮询呈现。 */
  async screenshot(): Promise<Buffer> {
    const page = await this.ensure();
    return page.screenshot({ type: 'png' });
  }

  /** 取当前页可见文本（供 AI"读网页"——抓评论/读正文的基础）。
   *  ★2026-09-12（rpa-browse-03）：分页化——offset/max 不传时行为与旧版逐字节一致（截断 10 万字防撑爆 stdout/上下文）；
   *  传了就按 [offset, offset+max) 切片并带回 total，长页后半段 AI 也读得到（回执注明还有多少没读、怎么续）。 */
  async getText(offset = 0, maxChars = 100000): Promise<{ text: string; total: number; hidden?: HiddenSnippet[]; unstable?: true; url?: string }> {
    const page = await this.ensure();
    const settled = await this.settleAfterNav(page); // 打开后第一次读：等页面稳定（F-09）
    const moved = this.lastNavAt && Date.now() - this.lastNavAt <= 12000 && page.url() !== this.navUrl ? { url: page.url() } : {};
    const t = await page.innerText('body').catch(() => '');
    const total = t.length;
    const off = Math.max(0, Math.min(Number.isFinite(offset) ? Math.floor(offset) : 0, total));
    const cap = Math.max(1000, Math.min(Number.isFinite(maxChars) ? Math.floor(maxChars) : 100000, 1000000));
    // 肉眼看不见、innerText 却照样返回的文字（白底白字 / 极小字 / 透明 / 挪到屏幕外）另列出来，由读网页的一方就地框出、
    //   提醒模型只当资料（2026-09-27 本机自检 F-05·提示注入最常见的藏法）。正文一个字不动；没有就不带这一项。
    const hidden = t ? await collectHiddenText(page) : [];
    return { text: t.slice(off, off + cap), total, ...(hidden.length ? { hidden } : {}), ...(settled ? {} : { unstable: true as const }), ...moved };
  }

  /** 列出本页"可点的"元素的可见文字（链接/按钮/标签等；**无可见文字的图标按钮**回退取其 aria-label/title 标签；**表单按钮型 input** 取其 value 标签）——供 AI 在复杂页面里先看清"有哪些能点的"、别瞎猜文字（缓解导航迷路）。 */
  async clickables(): Promise<string[]> {
    const page = await this.ensure();
    return page
      .evaluate(() => {
        type El = { tagName?: string; innerText?: string; getAttribute(name: string): string | null; getBoundingClientRect(): { width: number; height: number } };
        const win = globalThis as unknown as {
          document: { querySelectorAll(sel: string): ArrayLike<El> };
          getComputedStyle(el: El): { display: string; visibility: string } | null;
        };
        const doc = win.document;
        // 只列**真点得到的可见元素**——与 #492「按文字点优先点可见那份」是同一个"可点"概念的两半：
        // 列出来的必须与点得到的一致，否则 AI 会看到一个其实点不了的幽灵项、照着去点白费一次
        // （还会顺着 #493 兜底话术在"其实没有的文字"上打转）。响应式站点常把同一按钮渲染两份（手机版被 CSS 藏起来），
        // 那份藏起来的就该从清单里摘掉。
        // ⚠️易错点（#496 亲测踩过）：**不能**靠 `innerText` 空判来滤隐藏元素——元素**自身** display:none 时，innerText
        // 按 HTML 规范回退成 descendant text content（返回纯文本、**不是**空串），visibility:hidden 时更是照常有值。
        // 必须**显式判可见**：对齐 Playwright 的可见语义＝有非空渲染盒（宽高>0）且 computed display 非 none、visibility 非 hidden/collapse。
        const visible = (el: El): boolean => {
          const st = win.getComputedStyle(el);
          if (!st || st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const out: string[] = [];
        const seen = new Set<string>();
        const els = doc.querySelectorAll('a, button, input[type="submit"], input[type="button"], input[type="reset"], [role="button"], [role="link"], [role="tab"], [role="menuitem"]');
        for (let i = 0; i < els.length; i++) {
          const el = els[i];
          if (!visible(el)) continue;
          let t = String(el.innerText || '')
            .trim()
            .replace(/\s+/g, ' ');
          // 图标按钮/链接常**没有可见文字**（放大镜=搜索、箭头=下一页、X=关闭、汉堡=菜单），标签藏在 aria-label / title 里。
          // 只按 innerText 会把它们漏成空、列不出来 → AI 既看不到、也点不了一大类图标按钮。仅在"可见文字为空"时回退取无障碍标签，
          // 让这类无字图标也列进"可点清单"（与下面 clickText 现在也能按标签点它们对齐：**列得出＝点得到**、同一个"可点"概念的两半）。
          // 有可见文字的元素分毫不受影响（上一行已取到、不进这个回退）。
          if (!t) {
            t = String(el.getAttribute('aria-label') || el.getAttribute('title') || '')
              .trim()
              .replace(/\s+/g, ' ');
          }
          // 表单里的按钮型 <input>（type=submit/button/reset）没有 innerText、标签在 value 里（如 value="搜索"/"提交"/"登录"）——
          // 再回退取 value。搜索/登录表单大量用这种 input 按钮，clickText 已能按 value（无障碍名）点中它们（#506 的 getByRole button），
          // 这里让 clickables 也把它们列出来，补齐"列得出＝点得到"（否则 AI 在清单里看不到"搜索/提交"按钮、可能就不去点）。仅对 INPUT 取 value，普通按钮不受影响。
          if (!t && el.tagName === 'INPUT') {
            t = String(el.getAttribute('value') || '')
              .trim()
              .replace(/\s+/g, ' ');
          }
          if (t && t.length <= 24 && !seen.has(t)) {
            seen.add(t);
            out.push(t);
          }
          if (out.length >= 60) break;
        }
        return out;
      })
      .catch(() => [] as string[]);
  }

  /**
   * 列出本页"能填的"输入框的**可辨识标签**（文本类 input / textarea：优先 placeholder，其次无障碍名＝aria-label / 关联 <label> / title）——
   * 供 AI 填表 / 搜索前先看清"有哪些框能填、各自该填什么"、别瞎猜 into（与 clickables 列"能点的"是同一套思路的两半：**列得出＝填得到**）。
   * 为什么要它：AI 只能靠 typeText 的 into 定位输入框，而 into 得**猜** placeholder / 名字；猜错就打不进——偏偏 clickText 又点不中纯文本输入框
   * （它没有文字内容、角色是 textbox 不在 clickText 的角色集里），于是"猜错 into"时 AI 会真卡住。给它一份"有哪些框、各自标签是什么"的清单，
   * 就像 clickables 之于点击一样"别瞎猜"。**只列可见、且返回的标签正是 typeText 的 into 真能命中的那种**（getByPlaceholder 子串 /
   * getByRole textbox 无障碍名）——故凡列出来的都填得进去（列得出＝填得到）；没有任何可辨识标签的框（既无 placeholder 又无名）省略：
   * 它没有可当 into 的把手，AI 可不带 into 往当前焦点框输入。只列**文本录入类** input（text/search/email/tel/url/number/password 及无 type 默认文本），
   * 排除按钮 / 勾选 / 单选 / 文件 / 隐藏等非文本录入 input（那些不是"打字"的目标）。
   */
  async fillables(): Promise<string[]> {
    const page = await this.ensure();
    return page
      .evaluate(() => {
        type El = {
          tagName?: string;
          innerText?: string;
          getAttribute(name: string): string | null;
          getBoundingClientRect(): { width: number; height: number };
          closest(sel: string): El | null;
          querySelector?(sel: string): El | null;
          querySelectorAll?(sel: string): ArrayLike<El>;
          cloneNode?(deep: boolean): El;
          textContent?: string | null;
          remove?(): void;
        };
        const win = globalThis as unknown as {
          document: { querySelectorAll(sel: string): ArrayLike<El>; querySelector(sel: string): El | null };
          getComputedStyle(el: El): { display: string; visibility: string } | null;
          CSS?: { escape(s: string): string };
        };
        const doc = win.document;
        // 与 clickables 同一套「可见」判定（对齐 Playwright：有非空渲染盒 + computed display/visibility 正常）；同样绝不靠 innerText 空判滤隐藏。
        const visible = (el: El): boolean => {
          const st = win.getComputedStyle(el);
          if (!st || st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const norm = (s: string | null): string =>
          String(s || '')
            .trim()
            .replace(/\s+/g, ' ');
        // <label> 里还包着下拉框 / 多行框时，innerText 会把选项文字也拼进标签（「省份 江苏 湖北 安徽」·2026-09-27 本机自检 F-19）：
        //   这时拿一份拷贝去掉这些控件再取字；普通标签照旧取 innerText（逐字节不变）。拷贝不挂在页面上，页面分毫不动。
        const labText = (lab: El): string => {
          if (!lab.querySelector || !lab.cloneNode || !lab.querySelector('select, textarea, datalist')) return norm(lab.innerText || '');
          const c = lab.cloneNode(true);
          const kids = c.querySelectorAll ? c.querySelectorAll('select, textarea, datalist') : [];
          for (let k = kids.length - 1; k >= 0; k--) kids[k].remove?.();
          return norm(c.textContent || '');
        };
        // 只收 typeText 的 into 真能命中的可填框：文本类 input（含无 type 默认文本）+ textarea。
        const TEXT_TYPES = new Set(['text', 'search', 'email', 'tel', 'url', 'number', 'password', '']);
        const els = doc.querySelectorAll('input, textarea');
        const out: string[] = [];
        const seen = new Set<string>();
        for (let i = 0; i < els.length; i++) {
          const el = els[i];
          if ((el.tagName || '') === 'INPUT' && !TEXT_TYPES.has(norm(el.getAttribute('type')).toLowerCase())) continue;
          if (!visible(el)) continue;
          // 标签只取 typeText into 真能匹配的：placeholder（getByPlaceholder 子串）→ 无障碍名（aria-label / 关联 <label> / title·getByRole textbox {name}）。
          let t = norm(el.getAttribute('placeholder'));
          if (!t) t = norm(el.getAttribute('aria-label'));
          if (!t) {
            // 关联 <label>：label[for=id] 或包裹的 <label>（其文本进入该输入框的无障碍名，getByRole textbox {name} 认得）。
            const id = norm(el.getAttribute('id'));
            let lab: El | null = null;
            if (id && win.CSS && typeof win.CSS.escape === 'function') {
              try {
                lab = doc.querySelector('label[for="' + win.CSS.escape(id) + '"]');
              } catch {
                lab = null;
              }
            }
            if (!lab && typeof el.closest === 'function') lab = el.closest('label');
            if (lab) t = labText(lab);
          }
          if (!t) t = norm(el.getAttribute('title'));
          if (!t) continue; // 没有任何可当 into 的把手 → 不列（严守"列得出＝填得到"，绝不列一个其实 into 定位不到的幽灵框）
          if (t.length > 40) t = t.slice(0, 40); // 截断也无碍：into 是子串匹配、前缀仍命中同一个框
          if (!seen.has(t)) {
            seen.add(t);
            out.push(t);
          }
          if (out.length >= 40) break;
        }
        return out;
      })
      .catch(() => [] as string[]);
  }

  /**
   * 列出本页"能选的"原生下拉框（`<select>`）：每个下拉框的**可辨识标签** + 它的选项清单——供 AI 在筛选/排序前先看清
   * "有哪些下拉框、各自能选什么"，再用 chooseOption 去选（与 clickables / fillables 同一套思路：**列得出＝选得到**）。
   * 为什么单列一类：原生 `<select>` 展开后的 `<option>` 由**操作系统层**绘制、**不在网页 DOM 里**——clickText 的
   * getByText / getByRole 根本够不着那些选项（点不到），typeText 也打不进（它不是文本框）。于是"省份 / 城市 / 行业 / 排序"
   * 这类原生下拉筛选对 AI 是**真死角**。这里把每个可见、可用的 `<select>` 连同其选项一并列出，配合 chooseOption 用
   * 「下拉框标签 + 选项文字」去选（Playwright selectOption 走真实 input / change 事件，React / Vue 表单都认）。
   * **只列可见、可用（未 disabled）的**；标签取无障碍名（aria-label / 关联 `<label>` / title，下拉框没有 placeholder）；
   * **没有标签的下拉框也列**（chooseOption 可只按选项文字选它）。选项跳过 disabled / 空文本（占位「请选择」多是 disabled）、
   * 最多展示 50 个另报总数；下拉框最多列 20 个。
   */
  async selects(): Promise<Array<{ label: string; options: string[]; total: number }>> {
    const page = await this.ensure();
    return page
      .evaluate(() => {
        type Opt = { text?: string; value?: string; disabled?: boolean };
        type El = {
          innerText?: string;
          disabled?: boolean;
          getAttribute(name: string): string | null;
          getBoundingClientRect(): { width: number; height: number };
          closest(sel: string): El | null;
          querySelector?(sel: string): El | null;
          querySelectorAll?(sel: string): ArrayLike<El>;
          cloneNode?(deep: boolean): El;
          textContent?: string | null;
          remove?(): void;
          options?: ArrayLike<Opt>;
        };
        const win = globalThis as unknown as {
          document: { querySelectorAll(sel: string): ArrayLike<El>; querySelector(sel: string): El | null };
          getComputedStyle(el: El): { display: string; visibility: string } | null;
          CSS?: { escape(s: string): string };
        };
        const doc = win.document;
        // 与 clickables / fillables 同一套「可见」判定（对齐 Playwright：有非空渲染盒 + computed display / visibility 正常）。
        const visible = (el: El): boolean => {
          const st = win.getComputedStyle(el);
          if (!st || st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const norm = (s: string | null): string =>
          String(s || '')
            .trim()
            .replace(/\s+/g, ' ');
        // <label> 里还包着下拉框 / 多行框时，innerText 会把选项文字也拼进标签（「省份 江苏 湖北 安徽」·2026-09-27 本机自检 F-19）：
        //   这时拿一份拷贝去掉这些控件再取字；普通标签照旧取 innerText（逐字节不变）。拷贝不挂在页面上，页面分毫不动。
        const labText = (lab: El): string => {
          if (!lab.querySelector || !lab.cloneNode || !lab.querySelector('select, textarea, datalist')) return norm(lab.innerText || '');
          const c = lab.cloneNode(true);
          const kids = c.querySelectorAll ? c.querySelectorAll('select, textarea, datalist') : [];
          for (let k = kids.length - 1; k >= 0; k--) kids[k].remove?.();
          return norm(c.textContent || '');
        };
        const els = doc.querySelectorAll('select');
        const out: Array<{ label: string; options: string[]; total: number }> = [];
        for (let i = 0; i < els.length; i++) {
          const el = els[i];
          if (el.disabled) continue; // 禁用的下拉框选不了 → 不列（列得出＝选得到）
          if (!visible(el)) continue;
          // 标签：无障碍名（aria-label / 关联 <label> / title）——与 fillables 同一套（<select> 没有 placeholder）。
          let label = norm(el.getAttribute('aria-label'));
          if (!label) {
            const id = norm(el.getAttribute('id'));
            let lab: El | null = null;
            if (id && win.CSS && typeof win.CSS.escape === 'function') {
              try {
                lab = doc.querySelector('label[for="' + win.CSS.escape(id) + '"]');
              } catch {
                lab = null;
              }
            }
            if (!lab && typeof el.closest === 'function') lab = el.closest('label');
            if (lab) label = labText(lab);
          }
          if (!label) label = norm(el.getAttribute('title'));
          if (label.length > 40) label = label.slice(0, 40);
          // 选项：跳过 disabled 与空文本（占位「请选择」多是 disabled 或空值）；最多展示 50 个、另报总数。
          const opts: string[] = [];
          let total = 0;
          const optList = el.options;
          if (optList) {
            for (let j = 0; j < optList.length; j++) {
              const o = optList[j];
              if (o && o.disabled) continue;
              const txt = norm(o && o.text ? o.text : '');
              if (!txt) continue;
              total++;
              if (opts.length < 50) opts.push(txt);
            }
          }
          if (total === 0) continue; // 一个可选项都没有 → 不列
          out.push({ label, options: opts, total });
          if (out.length >= 20) break;
        }
        return out;
      })
      .catch(() => [] as Array<{ label: string; options: string[]; total: number }>);
  }

  /**
   * 在某个原生下拉框里**选中一个选项**（供 AI 操作"省份 / 城市 / 行业 / 排序"等原生 `<select>` 筛选）：into 给则先按标签
   * 锁定是哪个下拉框（与 selects 列出的标签对齐）、更精准；不给则在**全部**下拉框里按选项文字找。匹配优先级：
   * ① 选项**文字精确**等于 option → ② 选项 **value 精确**等于 option（都大小写不敏感）→ ③ 选项文字**含** option。
   * 命中后用 Playwright selectOption **按下标选**（避开文字 / 空白归一化漂移、且会派发真实 input / change 事件，
   * React / Vue 受控表单都认）。找不到就抛错（路由转成提示：先 action=selects 看清有哪些下拉框 / 选项）。
   * into 给了却一个标签都不匹配时**回落全体下拉框**（宽容，别因标签写法的细微差异整个选不了）。
   */
  async chooseOption(into: string, option: string): Promise<{ picked: string; label: string }> {
    const page = await this.ensure();
    const want = (option || '').trim();
    if (!want) throw new Error('要选择的选项为空');
    const intoT = (into || '').trim();
    const hit = await page.evaluate(
      (args: { into: string; option: string }) => {
        type Opt = { text?: string; value?: string; disabled?: boolean };
        type El = {
          innerText?: string;
          disabled?: boolean;
          getAttribute(name: string): string | null;
          getBoundingClientRect(): { width: number; height: number };
          closest(sel: string): El | null;
          querySelector?(sel: string): El | null;
          querySelectorAll?(sel: string): ArrayLike<El>;
          cloneNode?(deep: boolean): El;
          textContent?: string | null;
          remove?(): void;
          options?: ArrayLike<Opt>;
        };
        const win = globalThis as unknown as {
          document: { querySelectorAll(sel: string): ArrayLike<El>; querySelector(sel: string): El | null };
          getComputedStyle(el: El): { display: string; visibility: string } | null;
          CSS?: { escape(s: string): string };
        };
        const doc = win.document;
        const visible = (el: El): boolean => {
          const st = win.getComputedStyle(el);
          if (!st || st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const norm = (s: string | null): string =>
          String(s || '')
            .trim()
            .replace(/\s+/g, ' ');
        // <label> 里还包着下拉框 / 多行框时，innerText 会把选项文字也拼进标签（「省份 江苏 湖北 安徽」·2026-09-27 本机自检 F-19）：
        //   这时拿一份拷贝去掉这些控件再取字；普通标签照旧取 innerText（逐字节不变）。拷贝不挂在页面上，页面分毫不动。
        const labText = (lab: El): string => {
          if (!lab.querySelector || !lab.cloneNode || !lab.querySelector('select, textarea, datalist')) return norm(lab.innerText || '');
          const c = lab.cloneNode(true);
          const kids = c.querySelectorAll ? c.querySelectorAll('select, textarea, datalist') : [];
          for (let k = kids.length - 1; k >= 0; k--) kids[k].remove?.();
          return norm(c.textContent || '');
        };
        const labelOf = (el: El): string => {
          let label = norm(el.getAttribute('aria-label'));
          if (!label) {
            const id = norm(el.getAttribute('id'));
            let lab: El | null = null;
            if (id && win.CSS && typeof win.CSS.escape === 'function') {
              try {
                lab = doc.querySelector('label[for="' + win.CSS.escape(id) + '"]');
              } catch {
                lab = null;
              }
            }
            if (!lab && typeof el.closest === 'function') lab = el.closest('label');
            if (lab) label = labText(lab);
          }
          if (!label) label = norm(el.getAttribute('title'));
          return label;
        };
        const wantLow = args.option.trim().toLowerCase();
        const intoLow = args.into.trim().toLowerCase();
        const els = doc.querySelectorAll('select');
        // 收齐所有可见、可用的下拉框（idx＝在 querySelectorAll('select') 里的位置，与 Playwright locator('select').nth 对齐）。
        const all: Array<{ el: El; idx: number; label: string }> = [];
        for (let i = 0; i < els.length; i++) {
          const el = els[i];
          if (el.disabled || !visible(el)) continue;
          all.push({ el, idx: i, label: labelOf(el) });
        }
        // into 给了：先按标签（大小写不敏感、含即算）过滤；一个都不匹配则回落全体（宽容）。
        let cands = all;
        if (intoLow) {
          const matched = all.filter((c) => {
            const lab = c.label.toLowerCase();
            if (!lab) return false;
            return lab.includes(intoLow) || intoLow.includes(lab);
          });
          if (matched.length) cands = matched;
        }
        const tryFind = (
          pred: (o: Opt) => boolean,
        ): { selectIndex: number; optionIndex: number; label: string; optionText: string } | null => {
          for (const c of cands) {
            const optList = c.el.options;
            if (!optList) continue;
            for (let j = 0; j < optList.length; j++) {
              const o = optList[j];
              if (o && o.disabled) continue;
              if (pred(o)) {
                return { selectIndex: c.idx, optionIndex: j, label: c.label, optionText: norm(o && o.text ? o.text : '') };
              }
            }
          }
          return null;
        };
        return (
          tryFind((o) => norm(o && o.text ? o.text : '').toLowerCase() === wantLow) ||
          tryFind((o) => norm(o && o.value ? o.value : '').toLowerCase() === wantLow) ||
          tryFind((o) => norm(o && o.text ? o.text : '').toLowerCase().includes(wantLow)) ||
          null
        );
      },
      { into: intoT, option: want },
    );
    if (!hit) throw new Error('没找到可选项「' + want + '」' + (intoT ? '（下拉框：' + intoT + '）' : ''));
    // 按下标选：避开文字 / 空白归一化漂移；Playwright selectOption 会派发真实 input / change 事件（受控表单才认）。
    await page.locator('select').nth(hit.selectIndex).selectOption({ index: hit.optionIndex }, { timeout: 5000 });
    return { picked: hit.optionText || want, label: hit.label };
  }

  /**
   * 在当前页里**执行一段 JavaScript 并取回结果**（篇18§6 抓评论"高效打法"的地基）：AI 可在用户**已登录**的页面里
   * `fetch()` 平台"自己网页用的内部接口"（同源、自带登录 cookie、无需破解签名）拿结构化 JSON——比一屏屏滚动快几十倍、
   * 还能拿全二级/三级回复；也可注入"抓包自现"、读 DOM、弹进度浮层。
   * code 作为**表达式**经 CDP 求值（等同 DevTools 控制台，**不受页面 CSP 的 unsafe-eval 限制**；同源 fetch 仍受站点 connect-src 约束，
   * 但调的是页面自己也会调的接口、故放行）；可传返回值的 IIFE（如 `(async()=>{ …; return JSON.stringify(x); })()`），返回 Promise 会被等待。
   * 结果序列化为字符串（对象自动 JSON.stringify）；超 timeoutMs 中断并提示（数据可能已写进页面 window 状态、可再取，别急着重抓）。
   * **只用于读数据/收集/显示进度，绝不替任何站点解验证码、不自动提交付款/下单/删除**（护栏在引擎工具说明里向模型重申）。
   */
  async evalJs(code: string, timeoutMs = 55000): Promise<{ ok: boolean; result?: string; error?: string }> {
    const page = await this.ensure();
    const c = String(code || '');
    if (!c.trim()) return { ok: false, error: '没有可执行的代码' };
    const CAP = 200000; // 单次回灌封顶，防超大 JSON 撑爆上下文（引擎再按 max_out 收口）
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const out: unknown = await Promise.race([
        page.evaluate(c), // 字符串=表达式（CDP Runtime.evaluate、awaitPromise）——与控制台一致、绕过 CSP unsafe-eval
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('__EVAL_TIMEOUT__')), Math.max(2000, timeoutMs));
        }),
      ]);
      let s: string;
      if (out === undefined) s = '(执行完成，无返回值)';
      else if (out === null) s = 'null';
      else if (typeof out === 'string') s = out;
      else {
        try {
          s = JSON.stringify(out);
        } catch {
          s = String(out);
        }
      }
      return { ok: true, result: s.length > CAP ? s.slice(0, CAP) + '\n…（结果过长已截断，请在脚本里分批返回/减小 count，或写进 window.__* 再分次读取）' : s };
    } catch (e) {
      const msg = (e as Error).message || '';
      if (msg.includes('__EVAL_TIMEOUT__')) {
        return {
          ok: false,
          error:
            `执行超时（${Math.round(timeoutMs / 1000)}秒）。**超时≠数据丢了**——脚本若已把抓到的数据写进页面 window 状态（如 window.__c），可再执行一小段「读取 window.__c 并 JSON.stringify」的代码把它取出来，别急着从头重抓。`,
        };
      }
      return { ok: false, error: msg.split('\n')[0] || '页面脚本执行失败' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 当前页地址（同步·没开页面回空串）——路由里判「是不是本产品自己的界面」用，不必等标题。 */
  currentUrl(): string {
    return this.page ? this.page.url() : '';
  }

  /** 当前地址/标题/是否已起。 */
  async status(): Promise<{ up: boolean; url: string; title: string }> {
    if (!this.page) return { up: false, url: '', title: '' };
    return { up: true, url: this.page.url(), title: await this.page.title().catch(() => '') };
  }

  /**
   * 滚动（正=向下、负=向上，单位像素）——**分几段、带人手节奏地滚**，而不是一记大跳。
   * 为什么分段（#503）：① 无限滚动列表（抖音 / 企业名录 / 动态等）靠 scroll 事件 / IntersectionObserver 触发「加载更多」——一记大跳
   *   会被视口裁在**当前**这一屏的底部、往往只触发一批就到头了；分段滚、且每段之间留一小会儿，页面**边滚边把新内容补进来**，
   *   后面的段便能滚进新长出来的区域、在**一次 scroll 里连着触发好几批**（这正是「抓包自现」要的：页面自己多发几拨已签名请求、
   *   我们在旁边多接几拨）。② 匀速大跳是机器人特征，分段 + 微抖动更像真人手滚，少被强反自动化站点一眼盯上。
   * 契约：发出去的滚轮总量**精确等于 dy**、方向不变（实际滚多远由浏览器定：顶到页底又随即长高时浏览器会补滚，可能多出一截）；
   * **小滚动（不足一段）直接一次到位**（零回归、零额外延时）；**返回时这一轮滚动已落定**（见 settleScroll）。纯浏览、无对外后果。
   */
  async scrollBy(dy: number): Promise<void> {
    const page = await this.ensure();
    const total = Math.round(dy) || 0;
    if (total === 0) return;
    const dist = Math.abs(total);
    const STEP = 500; // 每段约 500px：够触发懒加载的 scroll / IntersectionObserver、又不过分细碎
    const watch = await this.watchScroll(page); // 先挂「滚动记账」再发滚轮：自己发的每一记、浏览器事后补滚的那截都看得见
    try {
      // 小滚动一次到位：零回归、零额外延时（默认单次 scroll dy=800 也才 2 段、约 +0.1 秒）。
      if (dist <= STEP) {
        await page.mouse.wheel(0, total);
        await this.settleScroll(page, watch, 1); // 等这记滚动**真的落定**再返回（wheel 只派发事件、不等滚到位；下游紧接着读会读到没滚的旧值）
        return;
      }
      const steps = Math.min(10, Math.ceil(dist / STEP)); // 超大 dy 也封顶 10 段，避免一次滚动拖太久
      const per = Math.round(total / steps); // 每段位移（带符号）
      let done = 0;
      let sent = 0;
      for (let i = 0; i < steps; i++) {
        const chunk = i === steps - 1 ? total - done : per; // 末段补足余量：累计**精确**等于 total
        try {
          await page.mouse.wheel(0, chunk);
        } catch (e) {
          if (i === 0) throw e; // 连第一段都滚不动＝真失败，照旧上抛（与原「单次 wheel 抛错」行为一致）
          break; // 中途页面跳转 / 卸载：已滚了一部分，优雅收尾即可（滚动本就是尽力而为、不该 502）
        }
        done += chunk;
        sent++;
        if (i < steps - 1) {
          // 80~170ms 人手节奏 + 给懒加载补内容的间隙（页面把新内容补进来后，下一段才好滚进新区域接着触发）。
          await page.waitForTimeout(80 + Math.floor(Math.random() * 90)).catch(() => {});
        }
      }
      await this.settleScroll(page, watch, sent); // 末段滚动落定再返回：保证「scrollBy 返回时页面已滚到位」，下游 read/collect/抓包 读到的就是滚完的状态
    } finally {
      await this.unwatchScroll(page, watch);
    }
  }

  /**
   * 挂上本轮 scrollBy 的「滚动记账」（页面侧闭包·不挂任何全局名·滚完即摘）：页面收到了几记滚轮、滚动与滚动结束（scrollend）谁在后
   * （按发生顺序编号）、最近一次动静在什么时刻。只认滚轮落点所在那条滚动链上的滚动——整页滚动一律算；页面别处的走马灯 / 自动轮播不算
   * （不然每滚一下都得陪它等满总时限）；落点已被虚拟列表回收时一律算（宁可多等、不漏等）。挂不上（页面正在跳转 / 卸载）返回 null。
   */
  private async watchScroll(page: Page): Promise<JSHandle<ScrollTally> | null> {
    return page
      .evaluateHandle(() => {
        type El = { nodeType?: number; isConnected?: boolean; contains?(other: unknown): boolean };
        type Listener = (e: { target: unknown }) => void;
        const win = globalThis as unknown as {
          addEventListener(type: string, fn: Listener, opt: { capture: boolean; passive: boolean }): void;
          removeEventListener(type: string, fn: Listener, capture: boolean): void;
        };
        const t: ScrollTally = { wheels: 0, seq: 0, scrollSeq: 0, endSeq: 0, lastAt: performance.now(), hasEnd: 'onscrollend' in globalThis, off: () => {} };
        let hit: El | null = null;
        const inChain = (target: unknown): boolean => {
          const el = target as El | null;
          if (!el || el.nodeType !== 1 || !hit || !hit.isConnected) return true;
          return typeof el.contains === 'function' && el.contains(hit);
        };
        const onWheel: Listener = (e) => {
          hit = e.target as El;
          t.wheels++;
          t.lastAt = performance.now();
        };
        const onScroll: Listener = (e) => {
          if (!inChain(e.target)) return;
          t.scrollSeq = ++t.seq;
          t.lastAt = performance.now();
        };
        const onEnd: Listener = (e) => {
          if (!inChain(e.target)) return;
          t.endSeq = ++t.seq;
          t.lastAt = performance.now();
        };
        const pairs: [string, Listener][] = [['wheel', onWheel], ['scroll', onScroll], ['scrollend', onEnd]];
        try {
          for (const [name, fn] of pairs) win.addEventListener(name, fn, { capture: true, passive: true });
        } catch {
          t.hasEnd = false; // 页面把 addEventListener 改坏了：记不了账，settleScroll 退回「静够一段」
        }
        t.off = () => {
          for (const [name, fn] of pairs) {
            try {
              win.removeEventListener(name, fn, true);
            } catch {
              /* ignore */
            }
          }
        };
        return t;
      })
      .catch(() => null);
  }

  /**
   * 等这一轮滚动**真的落定**再返回。`page.mouse.wheel` 只是**派发滚轮事件**、并不等页面滚到位就返回；紧接着读
   * scrollY / 抓包 / 采集，会读到**还没滚完**的状态。判停以浏览器自己的 `scrollend`（一段滚动整段收尾才发）为准，位置不变不算数——
   * 真机实证（2026-09-15·系统 Edge）：无限滚动页一记滚轮顶到当时的页底、页面随即长高时，浏览器会**停顿约 0.2 秒再把余下那截补滚完**，
   * 停顿里 scrollY 纹丝不动，旧判据「连续两拍不变」早早就交了；残余还会被带到紧接着打开的下一张页面上（小滚 300 滚出 545）。
   * 判停＝自己发的滚轮页面都收到了 + 最后一次滚动之后已有 scrollend + 再静一小会儿；开了 CSS `scroll-behavior: smooth` 的站点同样成立
   * （动画走完才发 scrollend）。页面正在跳转/卸载则立刻交；滚轮被页面拦掉或内核没有 scrollend 时退回「静够一段」；总时限封顶，绝不卡着。
   */
  private async settleScroll(page: Page, watch: JSHandle<ScrollTally> | null, sent: number): Promise<void> {
    if (!watch) return; // 记账都挂不上＝页面正在跳转/卸载：别卡着，直接交（滚动本就是尽力而为）
    const sentAt = Date.now();
    for (;;) {
      await page.waitForTimeout(SETTLE_POLL_MS).catch(() => {}); // 先让这一拍滚动落一点地再测（wheel 不等滚完就返回）
      let s: { wheels: number; pending: boolean; quietMs: number; hasEnd: boolean };
      try {
        s = await page.evaluate(
          (t: ScrollTally) => ({ wheels: t.wheels, pending: t.hasEnd && t.scrollSeq > t.endSeq, quietMs: performance.now() - t.lastAt, hasEnd: t.hasEnd }),
          watch,
        );
      } catch {
        return; // 页面在跳转/卸载：别卡着，直接交（滚动本就是尽力而为）
      }
      const waited = Date.now() - sentAt;
      const seen = s.wheels >= sent || waited >= SETTLE_UNSEEN_WHEEL_MS; // 滚轮被页面拦掉 / 被浏览器合并时不死等
      if (seen && !s.pending && s.quietMs >= (s.hasEnd ? SETTLE_QUIET_MS : SETTLE_QUIET_NO_END_MS)) return;
      if (waited >= SETTLE_MAX_MS) return; // 总时限：再怪的页面也不卡着
    }
  }

  /** 摘掉本轮「滚动记账」的监听、放掉句柄（页面已跳走时都是空操作）。 */
  private async unwatchScroll(page: Page, watch: JSHandle<ScrollTally> | null): Promise<void> {
    if (!watch) return;
    await page.evaluate((t: ScrollTally) => t.off(), watch).catch(() => {});
    await watch.dispose().catch(() => {});
  }

  /** 在视口坐标 (x,y) 处点击——供面板"点画面里的链接/按钮/输入框"转发（人工像用真浏览器一样操作）。 */
  async click(x: number, y: number): Promise<void> {
    const page = await this.ensure();
    await page.mouse.click(Math.round(x), Math.round(y));
  }

  /**
   * 鼠标按下 / 移动 / 松开（三件套）——供面板把人工的指针动作**如实分段转发**，从而支持
   * **拖拽**：解滑块验证、拖动选择文字、拖放等都靠它（按下→连续移动→松开，保留人手轨迹/节奏）。
   * 单纯一次"按下+松开"即等于一次点击，故面板用这套统一处理点击与拖拽。
   */
  async mouseDown(x: number, y: number): Promise<void> {
    const page = await this.ensure();
    await page.mouse.move(Math.round(x), Math.round(y));
    await page.mouse.down();
  }
  async mouseMove(x: number, y: number): Promise<void> {
    const page = await this.ensure();
    await page.mouse.move(Math.round(x), Math.round(y));
  }
  async mouseUp(x: number, y: number): Promise<void> {
    const page = await this.ensure();
    await page.mouse.move(Math.round(x), Math.round(y));
    await page.mouse.up();
  }

  /** 按文字点击元素（供 AI"操控浏览器"点「展开更多回复 / 加载更多 / 某链接」等——AI 用文字定位、不必算坐标）。
   *  先取第一个含该文字的**可见**元素点击；**没有可见文字匹配**时再按**无障碍标签**（aria-label/title）找一层——
   *  图标控件（按钮/链接/标签页/菜单项：放大镜=搜索、箭头=下一页、X=关闭、工具栏视图切换、菜单导出等）没有可见文字、只有标签，
   *  这层专为点它们（角色集合＝button/link/tab/menuitem，与 clickables 列的完全对齐＝列得出＝点得到）。都找不到 / 点不动 → 抛错（路由转成提示给 AI）。
   *  点链接若开新标签，已由 page 跟随逻辑切过去。点击**拟人化**（#505）：落点前先像真人一样把指针「移过去」（多次 mousemove + 略停），少被强反自动化站点当机器人。 */
  async clickText(text: string): Promise<void> {
    const page = await this.ensure();
    const t = (text || '').trim();
    if (!t) throw new Error('要点击的文字为空');
    // 先在**可见**元素里按【可见文字】点：响应式站点常把同一个「下一页 / 加载更多 / 展开」渲染两份（手机版 + 桌面版，
    // 其中一份被 CSS 隐藏），若按 DOM 顺序 .first() 锁到隐藏的那份，click 会一直等它可交互→超时——
    // 明明页面上另有个可见的能点。而「下一页 / 加载更多 / 展开」正是 AI 抓取时最常点的目标，这个死角会真误伤。
    const visibleMatches = page.getByText(t, { exact: false }).filter({ visible: true });
    // count() 是即时快照、不 auto-wait；有可见匹配就点可见的第一个（绝不再撞隐藏副本）。
    if (await visibleMatches.count()) {
      await this.humanClick(page, visibleMatches.first());
      return;
    }
    // 没有可见文字匹配 → 再按【无障碍标签】找：图标按钮/图标链接/图标标签页/图标菜单项（放大镜=搜索、箭头=下一页、X=关闭、
    // 汉堡=菜单、工具栏「网格/列表视图」切换、菜单里「导出表格」）往往**根本没有可见文字**、标签藏在 aria-label / title 里，
    // getByText 天生找不到；AI 却自然按这些标签叫它们（"搜索"/"下一页"/"网格视图"）。getByRole(…, {name}) 用**无障碍名**
    // （含 aria-label / title）作**大小写不敏感的子串匹配**、且只取**可见**那份——补上这层，AI 才点得到一大类无字图标控件。
    // **角色集合与 clickables 枚举的完全对齐**＝button / link / tab / menuitem（clickables 列的正是这四类角色，外加 a、input 按钮，
    // 其中 a→link、input 按钮→button 已由前两个角色覆盖）：这样凡 clickables「列得出」的无字图标控件，clickText 都「点得到」，
    // 彻底闭合 #506/#507 的**列得出＝点得到**——否则 role=tab / role=menuitem 会列得出却点不到（真死角、#508 亲测过）。
    // 零回归：有可见文字时上一步已命中、根本走不到这里；且用 Playwright 的角色定位、不把用户文字拼进选择器（无注入风险）。
    const byLabel = page
      .getByRole('button', { name: t })
      .or(page.getByRole('link', { name: t }))
      .or(page.getByRole('tab', { name: t }))
      .or(page.getByRole('menuitem', { name: t }))
      .filter({ visible: true });
    if (await byLabel.count()) {
      await this.humanClick(page, byLabel.first());
      return;
    }
    // 都没有可见匹配（如需先 hover 才显形、或整块暂隐）→ 退回原行为：尽力点 first（含隐藏、由 click 自身 auto-wait
    // 等它可交互），仍点不动再抛错给 AI。这样只在"真没有任何可见匹配"时才回退，常见页零回归、还多救回一类超时。
    await this.humanClick(page, page.getByText(t, { exact: false }).first());
  }

  /**
   * 拟人化点击：落点前先像真人一样把指针**移过去**（分几步、多次 mousemove 形成轨迹 + 到位略停），而不是瞬间就点。
   * 为什么（对付强反自动化站点）：「点击前没有任何 mousemove 轨迹」是很多风控一眼认定机器人的特征。全程 **best-effort**——
   * 拿不到位置 / 目标不在视口内就**直接跳过预移动**，最终仍走 `locator.click` 的完整可交互性校验（该滚进视口它照滚、
   * 该等可点它照等、点的还是元素中心）：所以既有的「只点可见那份 / 躲隐藏副本 / 点不动才抛错」行为一字不变、零回归。
   */
  private async humanClick(page: Page, target: Locator): Promise<void> {
    try {
      const box = await target.boundingBox({ timeout: 1500 });
      const vp = page.viewportSize();
      // 只在「拿得到包围盒、且整块就在当前视口内」时才预移动（避免对 display:none 的回退目标白等、也避免往视口外乱移）。
      if (
        box && vp && box.width > 0 && box.height > 0 &&
        box.x >= 0 && box.y >= 0 &&
        box.x + box.width <= vp.width && box.y + box.height <= vp.height
      ) {
        const tx = box.x + box.width * (0.35 + Math.random() * 0.3); // 落在框内偏中心的一个抖动点（不总是正中心、像真人）
        const ty = box.y + box.height * (0.35 + Math.random() * 0.3);
        await page.mouse.move(tx, ty, { steps: 4 + Math.floor(Math.random() * 4) }); // 分 4~7 步移过去（多次 mousemove·有轨迹）
        await page.waitForTimeout(40 + Math.floor(Math.random() * 80)).catch(() => {}); // 到位略停 40~120ms 再点（真人不瞬点）
      }
    } catch {
      /* 拿不到位置 / 元素还没稳定：无所谓，直接交给 locator.click 的完整校验 */
    }
    await target.click({ timeout: 5000 });
  }

  /** 在输入框里打字（供 AI 搜索 / 填表）：into 给则按 placeholder / 角色名 / searchbox **优先定位可见那份**输入框并聚焦，否则往当前焦点输入；
   *  enter=true 则输入后回车（提交搜索）。文字**逐片带人手节奏**地敲（拟人化、少被强反自动化站点当机器人）、每片仍用 insertText（不逐键、输入法友好·对中文安全）。 */
  async typeText(text: string, opts?: { enter?: boolean; into?: string }): Promise<TypedField> {
    const page = await this.ensure();
    const into = (opts?.into || '').trim();
    let focused = false; // into 是否真定位并聚焦到了某个具体输入框（决定要不要先清空再输入）
    // 输进了哪个框（2026-09-27 本机自检 F-18）：回执写明「按提示文字 / 名字对上的」还是「没对上、落到了搜索框 / 第一个可填的框」，
    //   对得上的有几个——原先回执只说「已输入」，into 猜错时其实悄悄落到了别的框。
    let field: TypedField = { how: 'focus', label: '', matches: 0 };
    if (into) {
      // 与 #496 clickText 同一个坑：响应式站点常把同一个搜索框渲染两份（手机版 + 桌面版，其一被 CSS 隐藏）。
      // 若按 DOM 顺序 .first() 锁到隐藏那份，click 会一直等它可交互→2.5 秒超时，四个定位挨个超时白等约十秒；
      // 更糟：四个都没聚焦成 → 落回「往当前焦点输入」且**不清空**，于是"搜完苹果再搜华为"又拼成「苹果公司华为公司」——
      // 恰恰是下面那段清空逻辑要消灭的 bug 借这个死角复活。故每个定位都**优先取可见那份**（.filter({ visible: true })）：
      // 常见单框页零回归（那一个框本就可见），响应式双份页则稳稳落到真能打字的那份。
      const cands: Array<[TypedField['how'], Locator]> = [
        ['placeholder', page.getByPlaceholder(into, { exact: false }).filter({ visible: true })],
        ['name', page.getByRole('textbox', { name: into }).filter({ visible: true })],
        ['searchbox', page.getByRole('searchbox').filter({ visible: true })],
        ['first', page.getByRole('textbox').filter({ visible: true })],
      ];
      for (const [how, all] of cands) {
        const c = all.first();
        try {
          await c.click({ timeout: 2500 });
          focused = true;
          field = { how, label: await fieldLabel(c), matches: await all.count().catch(() => 1) };
          break;
        } catch {
          /* 试下一个定位方式；都不中就往当前焦点输入 */
        }
      }
    }
    if (!focused) field.label = await fieldLabel(page.locator(':focus').first()).catch(() => '');
    // 命中并聚焦了某个具体输入框（into 定位成功）→ **先清空它再输入**：AI 说"往搜索框打字"要的是**替换**，
    // 不是接在旧关键词后面。否则同一个搜索框第二次搜（搜完"苹果公司"再搜"华为公司"）会变成"苹果公司华为公司"、
    // 结果全错——多次搜索抓取（搜 A→搜 B→搜 C…）是抓取常态，这是个会**悄悄污染每一次后续搜索**的真 bug。
    // 全选在 macOS 上是 Command+A（Control+A 只是把光标挪到行首，删掉的只有一个字），用随系统变的写法。
    // 全选+删最兼容（普通 input / textarea / contenteditable 都吃这套），且沿用键盘事件路径、不动既有 insertText 语义。
    // 只在"确实聚焦到了具体框（focused）"时清——没给 into、或没定位到框而落到当前焦点时，绝不乱清（保持原行为）。
    if (focused && text) {
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.press('Delete');
    }
    if (text) await this.humanInsert(page, text);
    if (opts?.enter) {
      // 敲完略顿一下再回车（真人是打完瞄一眼才提交，紧贴着「瞬间出全串+立刻回车」才是机器人）。
      await page.waitForTimeout(90 + Math.floor(Math.random() * 120)).catch(() => {});
      await page.keyboard.press('Enter');
    }
    return field;
  }

  /**
   * 拟人化把文字**逐片、带人手节奏**地敲进当前焦点框，而不是一次糊上整串。为什么（对付强反自动化站点）：
   * 一次性 insertText 整串＝所有字符**同一瞬间**冒出来，是很扎眼的机器人特征（真人是一个字一个字敲、横跨一两秒、
   * 每敲一下都在触发站点的联想/校验）。这里按**码点**切成小片（每片 1~2 个字·绝不把一个中文字 / emoji 的代理对劈成两半）、
   * 片间留 55~145ms 停顿，每片**仍走 insertText**（输入法友好、对中文安全——不逐键 keydown、不会被中文输入法拦）。
   * 长文本（>40 码点）真人多半是**粘贴**：整段一次插入、不硬拆逐片——既不慢死、也正符合真人粘贴的行为（弄巧成拙才是反效果）。
   */
  private async humanInsert(page: Page, text: string): Promise<void> {
    if (!text) return;
    const chars = Array.from(text); // 按码点切：绝不把一个中文字 / emoji（代理对）劈成两半
    if (chars.length > 40) {
      await page.keyboard.insertText(text); // 长文本按真人粘贴：整段一次插入（逐片敲反而慢死、也不像真人打长文）
      return;
    }
    let i = 0;
    while (i < chars.length) {
      const n = 1 + Math.floor(Math.random() * 2); // 每片 1~2 个字
      await page.keyboard.insertText(chars.slice(i, i + n).join(''));
      i += n;
      if (i < chars.length) {
        await page.waitForTimeout(55 + Math.floor(Math.random() * 90)).catch(() => {}); // 55~145ms 人手敲字节奏
      }
    }
  }

  /** 滚轮滚动（供面板在画面上直接滚）。 */
  async wheel(dx: number, dy: number): Promise<void> {
    const page = await this.ensure();
    await page.mouse.wheel(Math.round(dx) || 0, Math.round(dy) || 0);
  }

  /** 按一个键（含组合键）——供面板转发键盘：单字符直接输入字面、具名键/快捷键按下。 */
  async key(key: string, mods?: { ctrl?: boolean; shift?: boolean; alt?: boolean; meta?: boolean }): Promise<void> {
    const page = await this.ensure();
    if (!key) return;
    const m = mods || {};
    if (m.ctrl || m.alt || m.meta) {
      const parts: string[] = [];
      if (m.ctrl) parts.push('Control');
      if (m.alt) parts.push('Alt');
      if (m.meta) parts.push('Meta');
      if (m.shift) parts.push('Shift');
      parts.push(key);
      await page.keyboard.press(parts.join('+')); // 快捷键（如 Control+a / Control+c）
    } else if (key.length === 1) {
      await page.keyboard.type(key); // 字母/数字/符号/空格：直接输入字面（面板里 Shift 已把字符本身变好、无需再带修饰）
    } else {
      // 具名键（Enter / Backspace / Arrow* / Tab / Delete / Home / End / PageUp…·名称与浏览器 e.key 基本一致）。
      // **只按 Shift 时也要把 Shift 带上**：Shift+Tab 反向切焦点、Shift+方向/Home/End 选区、Shift+Enter 软换行——
      // 面板会如实转发 shift，而上面的组合分支只认 ctrl/alt/meta，会把"只有 Shift"的具名键组合漏成裸键
      //（Shift+Tab 退化成普通 Tab、键盘选区完全选不动）。故这里显式补上 Shift 前缀。
      await page.keyboard.press(m.shift ? 'Shift+' + key : key);
    }
  }

  /** 直接插入一段文字（绕过逐键，供中文/输入法/粘贴——面板里的"输入文字"框）。 */
  async insertText(text: string): Promise<void> {
    const page = await this.ensure();
    if (text) await page.keyboard.insertText(text);
  }

  /**
   * 「抓包自现」的响应处理器（context 级监听，每条响应回调一次）：抖音/快手这类站每次请求都带它自家脚本**现算的加密签名**、
   * 我们凑不出；但页面自己加载评论/列表时会**亲自发**这些带签名的请求——这里只在旁边把它**收到的响应体**悄悄收下，
   * 拿到结构化 JSON，一个签名都不用破。铁律：**绝不发起任何请求、绝不改动响应**（Playwright 的 response 事件是纯旁听）；
   * capOn=false 立即返回（零开销）；只收**文本/接口类**（json/xml/js/纯文本 或 xhr/fetch），图片/字体/样式/媒体/主文档一律不收；
   * 单条、总量、条数三重封顶，满仓丢最早的、绝不无限占内存；读 body 失败（重定向/已释放）静默忽略、绝不连累页面。
   */
  private onCapResponse(res: PlaywrightResponse): void {
    if (!this.capOn) return;
    let url = '';
    try {
      url = res.url();
    } catch {
      return;
    }
    if (!/^https?:/i.test(url)) return; // data:/blob: 之类不接
    if (this.capFilter && !url.includes(this.capFilter)) return;
    // 按资源类型快速筛：图片/字体/样式/媒体/主文档 HTML 一律不接（噪声 + 体积）；接口类（xhr/fetch）优先收。
    let rtype = '';
    try {
      rtype = res.request().resourceType();
    } catch {
      rtype = '';
    }
    if (rtype === 'image' || rtype === 'media' || rtype === 'font' || rtype === 'stylesheet' || rtype === 'document') return;
    let ctype = '';
    let clen = 0;
    try {
      const h = res.headers();
      ctype = String(h['content-type'] || '').toLowerCase();
      clen = Number(h['content-length'] || 0) || 0;
    } catch {
      ctype = '';
    }
    if (clen && clen > CAP_SKIP_OVER) return; // 超大响应不接
    if (ctype.startsWith('image/') || ctype.startsWith('font/') || ctype.startsWith('audio/') || ctype.startsWith('video/') || ctype.includes('text/css') || ctype.includes('text/html')) return;
    const textual =
      ctype.includes('json') || ctype.includes('javascript') || ctype.includes('xml') || ctype.includes('text/plain') || ctype.includes('ndjson') || ctype.includes('x-www-form-urlencoded');
    const isApi = rtype === 'xhr' || rtype === 'fetch'; // 有些接口不给/给怪 content-type，按资源类型兜底
    if (!textual && !isApi) return;
    // 读 body（异步、失败忽略）。读完再核对开关与上限——其间可能已 stop / 已满仓 / context 已关。
    res
      .text()
      .then((raw) => {
        if (!this.capOn) return;
        if (this.capBytes >= CAP_MAX_BYTES) return; // 总量已满：本条丢弃（已接住的更靠前、先保住）
        let body = String(raw || '');
        if (!body) return;
        if (body.length > CAP_ENTRY_CAP) body = body.slice(0, CAP_ENTRY_CAP) + '\n…(本条响应过长已截断)';
        // 满仓（条数到顶）→ 丢最早一条腾位置（抓取通常要"接着往后"的新数据）。
        while (this.capBuf.length >= CAP_MAX_ENTRIES) {
          const drop = this.capBuf.shift();
          if (drop) this.capBytes -= drop.body.length;
        }
        let status = 0;
        try {
          status = res.status();
        } catch {
          status = 0;
        }
        // 顺带记下**请求体**（封顶 4KB·不入总量账）：快手这类 GraphQL POST 站的「接口形状」（operationName/变量/游标字段）全在请求体里——
        //   确定性抓取器「先摸清接口」就靠它（用户 2026-07-21·只读旁、无对外后果）。
        let requestBody = '';
        try {
          const pb = res.request().postData();
          if (pb) requestBody = pb.length > 4096 ? pb.slice(0, 4096) : pb;
        } catch {
          requestBody = '';
        }
        this.capBuf.push({ url, status, body, ...(requestBody ? { requestBody } : {}) });
        this.capBytes += body.length;
      })
      .catch(() => {
        /* 读不到 body（重定向 / 无正文 / 已释放）→ 忽略 */
      });
  }

  /**
   * 开始「抓包自现」：清空旧缓冲、开始把网页自己发出的请求所收到的响应悄悄接住。
   * urlIncludes 给则只留 URL 含该子串的响应（**强烈建议给**，如抖音评论接口的 'comment'、动态列表的 'aweme'——只收关心的那类、更干净）。
   */
  async netCaptureStart(urlIncludes?: string): Promise<void> {
    await this.ensure(); // 确保浏览器已起（监听器已挂）
    this.capFilter = (urlIncludes || '').trim();
    this.capBuf = [];
    this.capBytes = 0;
    this.capOn = true;
  }

  /**
   * 读回已接住的响应（默认最近 50 条、最多 200）。urlIncludes 给则在已收的里再按子串筛。
   * **不清空缓冲**——可反复读 / 边收边读；缓冲是"全量留存、窗口读回"（对齐采集仓 chunk 的"存全、读一段"，绝不丢数据）。
   */
  async netCaptureRead(urlIncludes?: string, max = 50): Promise<{ on: boolean; filter: string; total: number; items: Array<{ url: string; status: number; body: string; requestBody?: string }> }> {
    const flt = (urlIncludes || '').trim();
    let items = this.capBuf;
    if (flt) items = items.filter((e) => e.url.includes(flt));
    const n = Math.max(1, Math.min(Math.round(max) || 50, CAP_MAX_ENTRIES));
    const tail = items.slice(-n).map((e) => ({ url: e.url, status: e.status, body: e.body, ...(e.requestBody ? { requestBody: e.requestBody } : {}) }));
    return { on: this.capOn, filter: this.capFilter, total: items.length, items: tail };
  }

  /** 停止「抓包自现」（缓冲**保留**、可再 read 取最后一批；下次 start 会清空重来）。 */
  async netCaptureStop(): Promise<{ total: number }> {
    this.capOn = false;
    return { total: this.capBuf.length };
  }

  /** 关闭浏览器、释放资源（下次调用会重新懒启动）。 */
  async close(): Promise<void> {
    if (!this.ctx && this.launching) await this.launching.catch(() => undefined); // 正在启动：等它起来再关，否则这一个就没人管了
    const ctx = this.ctx;
    this.ctx = null;
    this.page = null;
    this.launching = null;
    // 抓包状态一并清（整体释放：旧缓冲不再有意义，也别占内存）。
    this.capOn = false;
    this.capBuf = [];
    this.capBytes = 0;
    this.releaseOwner(); // T105：实例关掉即释放占用——下一位（含 AI）立刻能接手，绝不留一个没人用却锁着的实例
    try {
      await ctx?.close();
    } catch {
      /* 关闭失败忽略 */
    }
  }
}

import { isQuotedTranslation } from './fastlane.js';
// 交付落盘与文本装配族（2026-08-23 从 chat/jobs.ts 拆出）：引擎产物的「落到哪、叫什么、怎么拼进回复」——
// 交付目录解析（桌面/文件夹双口径）、转写逐字稿装配、待抽清单候选解析与回填、助手回复拼装（收尾段判停·绝不把
// 中途残句当完整答案发出）。纯装配逻辑（无 spawn/无路由）；jobs.ts 保留 ChatJobManager（引擎作业生命周期）并再导出。
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { sensitiveKinds } from '../memory/sensitive.js';
import os from 'node:os';
import path from 'node:path';
import { ensureDir, resolveAppDataRoot, resolveAgentDataRoot, PROGRAM_ROOT } from '../config/paths.js';
import { memoryExtraFromEvent, type MemoryStore } from '../memory/store.js';
import { mimeFromUrl } from '../media/media-preprocess.js';
import { foldPathKey } from '../core/platform/fs-case.js';
import { delocalizeHomePath, resolveUserDir } from '../core/platform/user-dirs.js';
import { isStartupPath } from '../core/path-guard.js';
import { clampFileName } from '../core/strbits.js';
import { lastUserText } from './jobs.js';
import type { ChatStdinMessage, MediaFile } from './jobs.js';

export interface LocalSaveTarget {
  dir: string;
  scope: 'desktop' | 'folder';
}

// 跨请求/跨进程也要独占创建。先判断文件是否存在再写会互相覆盖，原先第 100 份还会覆盖第 99 份。
function* copyNames(dir: string, name: string, ext: string) {
  const suffix = '.' + ext.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16);
  if (suffix === '.') throw new Error('文件格式为空');
  const clean = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').trim();
  const base = (clean.toLowerCase().endsWith(suffix) ? clean.slice(0, -suffix.length) : clean)
    .slice(0, 100).replace(/[. ]+$/, '') || '文档';
  for (let i = 1; i <= 128; i++) {
    yield path.join(dir, clampFileName(base + (i === 1 ? '' : ' (' + i + ')') + suffix));
  }
  yield path.join(dir, clampFileName(base + '-' + randomUUID() + suffix));
  throw new Error('无法分配可用文件名');
}

/** 聊天事件按顺序结算。同步保存后才能在文件卡片上发出最终路径。 */
export function saveDeliveryCopySync(dest: LocalSaveTarget, name: string, ext: string, source: string | Buffer): string | undefined {
  for (const target of copyNames(dest.dir, name, ext)) {
    try {
      if (typeof source === 'string') fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      else fs.writeFileSync(target, source, { flag: 'wx' });
      return dest.scope === 'desktop' ? target : undefined;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
}

/** 直接下载、编辑类接口可异步复制媒体库成品，无需再次解码整个文件。云端只归档，不返回服务器路径。 */
export async function saveDeliveryCopy(dest: LocalSaveTarget, name: string, ext: string, source: string | Buffer): Promise<string | undefined> {
  for (const target of copyNames(dest.dir, name, ext)) {
    try {
      if (typeof source === 'string') await fs.promises.copyFile(source, target, fs.constants.COPYFILE_EXCL);
      else await fs.promises.writeFile(target, source, { flag: 'wx' });
      return dest.scope === 'desktop' ? target : undefined;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
}

/**
 * 没能存到桌面 / 指定文件夹时给用户的一句话：说清原因、怎么办、文件现在在哪。
 * macOS 会单独管着「桌面」「文稿」「下载」，后台程序第一次写可能被拒，要用户去系统设置里放行。
 */
export function localSaveFailure(e: unknown, dir: string, platform: NodeJS.Platform = process.platform): string {
  const err = e as NodeJS.ErrnoException;
  const why =
    err.code === 'ENOSPC' || err.code === 'EDQUOT' ? '磁盘空间不够了'
    : (err.code === 'EPERM' || err.code === 'EACCES') && platform === 'darwin'
      ? 'macOS 没有允许 OwlAgent 写这个文件夹，请到「系统设置 → 隐私与安全性 → 文件与文件夹」里打开 OwlAgent 的权限，再让我存一次'
    : err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EROFS' ? '没有写入权限'
    : err.code === 'ENOENT' || err.code === 'ENOTDIR' ? '这个文件夹不存在'
    : err.message;
  return `没能存到 ${dir}：${why}。文件已经做好，可以从下载卡片取。`;
}

/** 目录名净化：只留安全字符、绝不穿越目录（与媒体库 safeSeg 同口径）。 */
function safeDirSeg(s: string, fallback: string): string {
  return (s || '').replace(/[^A-Za-z0-9._一-龥-]/g, '_').replace(/^\.+/, '') || fallback;
}

/**
 * 云部署版「用户 + 角色」专属交付文件夹：<应用数据根>/deliveries/<用户>/<角色>/。
 * 替代「存服务器桌面」——云端多用户共用一台机器、长期无人值守，文档全堆服务器桌面会越积越满（用户 2026-06-24）；
 * 改为按「用户名 → 角色键」两层归档，各归各、互不相扰。路径由 resolveAppDataRoot() 运行时解析（合路径可移植铁律），
 * 目录属本程序数据根、自建必可写，故必返回有效路径。角色键缺省＝用户名（与既有角色隔离口径一致）。
 */
export function resolveDeliveryDir(username: string, workspaceKey?: string): string {
  const user = safeDirSeg(username, 'user');
  const role = safeDirSeg(workspaceKey || username, user);
  return ensureDir(path.join(resolveAppDataRoot(), 'deliveries', user, role));
}

/**
 * 某用户交付目录的**上一层**（<应用数据根>/deliveries/<用户>/）——与 resolveDeliveryDir 同一把净化尺，
 * 但**只算路径、不建目录**。给「只读预检」这类场合用（T134 交接包预检：一个字节都不写、也不留空目录）。
 */
export function resolveDeliveryBase(username: string): string {
  return path.join(resolveAppDataRoot(), 'deliveries', safeDirSeg(username, 'user'));
}

/**
 * 把用户要的"保存位置"解析成**本机真实目录**——运行时按当前机器/账号/系统/部署形态动态解析，
 * 绝不写死任何具体路径（合"路径可移植"铁律：打包给同事、不同 OS、上云都得对）。
 * · 本机部署：认"桌面"→ 解析到本机桌面（Windows 先问注册表「桌面」已知文件夹，能处理 OneDrive 重定向/自定义位置，
 *   失败退 ~/Desktop / ~/OneDrive/Desktop；macOS 用 ~/Desktop；Linux 问系统的用户目录设置，中文系统多半是 ~/桌面——
 *   见 core/platform/user-dirs.ts）。只在目录**真实存在**时落地，scope='desktop'。
 * · 云部署（OWLAGENT_PUBLIC_MODE=1）：服务器桌面是全局共享、无人值守会被各用户文档沾满 → **不存桌面**，改存
 *   「用户+角色专属文件夹」（resolveDeliveryDir），scope='folder'。拿不到归属（owner.username 缺）→ null，
 *   宁可只给下载也绝不往服务器桌面乱堆。
 * `OWLAGENT_NO_LOCAL_SAVE=1` 可显式关闭一切本机落地。返回 null → 退化为仅提供下载。
 */
export function resolveLocalSaveDir(
  saveTo: string,
  owner?: { username?: string; workspaceKey?: string },
): LocalSaveTarget | null {
  if (!saveTo || process.env.OWLAGENT_NO_LOCAL_SAVE === '1') return null;
  // 云部署：一切本机落盘都重定向到「用户+角色专属文件夹」，绝不堆服务器、更不写服务器绝对路径。
  // 照旧只认「桌面」意图（非桌面意图在云端一律不落·零回归）；绝对路径是给本机用的、云端不认（不写服务器路径）。
  if (process.env.OWLAGENT_PUBLIC_MODE === '1') {
    if (!owner?.username) return null; // 无归属信息 → 不乱堆，仅下载
    if (!/桌面|desktop/i.test(saveTo)) return null;
    return { dir: resolveDeliveryDir(owner.username, owner.workspaceKey), scope: 'folder' };
  }
  // ★ 绝对路径（用户 2026-07-31 真机：编程素材 save_to 填项目绝对路径、结果被当「桌面」落到桌面根目录、
  //   项目文件夹里一张都没有）：绝对路径**照给的位置落**——只放行用户家目录以内（桌面/文档/项目夹），
  //   系统目录/程序目录一律拒（安全线不松）；「桌面」关键词照旧解析到本机桌面（零回归）。
  const home = path.resolve(os.homedir());
  // macOS / Linux 上习惯写 ~/Desktop/xx，照主目录展开
  const wanted = process.platform === 'win32' ? saveTo.trim() : saveTo.trim().replace(/^~(?=\/|$)/, () => home);
  if (/^([a-zA-Z]:[\\/]|\\\\|\/)/.test(wanted)) {
    if (!path.isAbsolute(wanted)) return null; // macOS / Linux 上给的却是 D:\ 这种盘符路径：这台机器没有这个位置，绝不当成相对路径乱落
    const abs = delocalizeHomePath(path.resolve(wanted));
    // 用归一后的路径比：解 8.3 短名与大小写差异（见 normalizeForCompare）。返回给用户的仍是 abs 原样写法。
    const absN = normalizeForCompare(abs);
    const homeN = normalizeForCompare(home);
    if (absN === homeN || absN.startsWith(homeN + path.sep)) {
      // ★security-1（2026-09-12 审查发现）：家目录以内也有一条「绝不落」的红线带——
      //   密钥/凭据目录（三条红线之首「密钥」）与产品自身数据根/证书目录（「产品自身」红线：文档混进
      //   会话库/保险库/证书区既污染又可能撞名覆盖）。桌面/文档/项目夹等普通位置照旧放行（能力不弱化），
      //   撞红线→返回 null 退化为仅下载，话术层自然不会声称已存。
      if (isLocalSaveDenied(abs, home)) return null;
      return { dir: abs, scope: 'desktop' };
    }
    return null; // 家目录以外（系统盘/程序目录/别台机器）→ 不乱写，仅下载
  }
  if (!/桌面|desktop/i.test(saveTo)) return null; // 仅认"桌面"意图，其它位置不本机落地（防乱写系统目录）
  // 本机部署：解析到本机桌面（同事自己电脑，桌面就是他要的）。
  const desktop = resolveUserDir('desktop');
  if (desktop) return { dir: desktop, scope: 'desktop' };
  return null;
}

/** ★security-1 红线带（2026-09-12）：家目录以内也绝不落的目录——密钥/凭据类 + 产品自身数据根/证书区。
 *  命中即返回 null（退化为仅下载）；命中判定含子目录，大小写按所在磁盘的真实行为判。 */
/**
 * 路径归一（判归属 / 判红线带专用）：先尽力 realpath（解 Windows 8.3 短名与软链、顺带纠正大小写），
 * 再按这块盘分不分大小写折叠（Windows、多数 macOS 磁盘不分）。**为什么必须 realpath**：C:\Users\RUNNER~1\… 与 C:\Users\runneradmin\… 是同一个目录的
 * 两种写法，只 path.resolve 会把它们判成两处——于是「存到桌面 / 存到指定文件夹」被静默拒掉（2026-10-18 审查：
 * CI 的 file-saved-path 就红在这里；真机用户名超过 8 字符同样会踩）。
 * 目标可能还不存在（用户新建的文件夹）→ 逐级往上找到最近一个存在的祖先，再把剩余段接回去。
 */
function realpathBestEffort(p: string): string {
  let cur = path.resolve(p);
  const tail: string[] = [];
  for (let i = 0; i < 16; i++) {
    try {
      return path.join(fs.realpathSync.native(cur), ...tail);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
  return path.resolve(p);
}

function normalizeForCompare(p: string): string {
  return foldPathKey(realpathBestEffort(p));
}

function isLocalSaveDenied(abs: string, home: string): boolean {
  const deny: string[] = [
    ...['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker'].map((d) => path.join(home, d)),
    resolveAppDataRoot(),
    resolveAgentDataRoot(),
    path.join(PROGRAM_ROOT, 'cert'),
    path.join(PROGRAM_ROOT, 'data'),
    // macOS / Linux 的钥匙串，以及放进去就会开机自动运行的目录
    ...['Library/Keychains', 'Library/LaunchAgents', '.local/share/keyrings', '.local/share/kwalletd', '.config/autostart', '.config/systemd'].map((d) => path.join(home, d)),
  ];
  // 各系统登录时会自动运行的位置（Windows 的“启动”文件夹也在内），清单只有 path-guard 那一份
  if (isStartupPath(abs) || isStartupPath(realpathBestEffort(abs))) return true;
  const target = normalizeForCompare(abs);
  for (const d of deny) {
    const dn = normalizeForCompare(d);
    if (target === dn || target.startsWith(dn + path.sep)) return true;
  }
  return false;
}

/**
 * 落地去向的人话：**按"实际落到哪"说，绝不在云端谎称"保存到桌面"**（云端其实归档到用户专属文件夹）。
 * desktop→"保存到桌面"；folder→"存到你的专属文件夹"；解析不到/关闭本机落地→空串（只下载、不声称落地）。
 * 取自 resolveLocalSaveDir(...).scope，把"做了却没落到桌面还说已存"这种假话从源头堵死（用户 2026-06-18 亲遇）。
 */
export function localSavePhrase(scope: 'desktop' | 'folder' | undefined): string {
  return scope === 'desktop' ? '保存到桌面' : scope === 'folder' ? '存到你的专属文件夹' : '';
}

function fileMime(f: MediaFile): string {
  return f.mime || (f.mediaUrl ? mimeFromUrl(f.mediaUrl) : '');
}

/**
 * 取**本轮**（最后一条 user 消息）里待转写的音/视频附件——判专线 / 收集转写**同一口径只此一处**（DRY）。
 * ⚠ 只认这一轮：前几轮上传过、早已转写过的音频**绝不能**再触发专线（用户 2026-07-03 真机坑：上一轮传录音出了
 *   Word，这一轮「根据上面的 Word 再做另一个文档」被误判成又要转写、把旧 Word 原样发回、没按新要求做）。
 *   病根＝旧口径扫的是整段历史（messages.some(...)），旧附件残留在历史里就永远命中；收口成只看本轮那条 user 消息。
 */
export function currentTurnAudioFiles(messages: ChatStdinMessage[]): { name: string; url: string; mime: string }[] {
  const turn = messages.findLast(m => m?.role === 'user');
  if (!turn || !Array.isArray(turn.files)) return [];
  const out: { name: string; url: string; mime: string }[] = [];
  for (const f of turn.files) {
    if (!f || !f.mediaUrl) continue;
    const mime = fileMime(f);
    if (/^(audio|video)/.test(mime)) out.push({ name: f.name || '录音', url: f.mediaUrl, mime });
  }
  return out;
}

/**
 * 会镜像进对话工作区的**文档类**扩展名——与引擎 tools._MIRROR_DOC_EXTS **逐字对齐**
 * （音频/视频/图片刻意不镜像：它们不是"能被接着加工的文稿"）。谁改一边、两边一起改。
 */
const MIRROR_DOC_EXTS = new Set([
  'docx', 'pptx', 'xlsx', 'pdf', 'doc', 'ppt', 'xls',
  'txt', 'md', 'csv', 'html', 'htm', 'rtf', 'json',
]);

/**
 * 把**后端自己生成**的对话交付物同名镜像进当前对话工作区（conv-<id>），供下一轮「据这份文件再做另一份」
 * 按显示名 read_file 命中（用户 2026-07-03 真机坑：逐字稿 Word 转写出来后让"根据以上 Word 做品牌定位"，
 * AI 找不到那份 Word——它由后端 genDocxFromMarkdown 直接生成、不走引擎 run_tool，引擎的
 * _mirror_output_docs_to_workspace 镜像不到它）。与引擎镜像**同口径**：
 *   · 仅在分配了对话工作区（OWLAGENT_FS_ROOT，即 fsRoot 非空）时才落；
 *   · 落盘名 = 下载卡片名（name）**逐字一致**，取纯文件名防路径分隔符/`..` 逃逸出工作区，缺扩展名才补上；
 *   · 只镜像文档类（MIRROR_DOC_EXTS）；同名覆盖（同一对话重名成品以最新为准）；全程吞异常绝不拖累正经交付。
 * 返回落盘绝对路径（成功）/ null（未落：无工作区、非文档、越界或异常）。抽成可导出纯函数，便于门禁直接验。
 */
export function mirrorBackendChatFileToWorkspace(
  fsRoot: string | undefined,
  name: string,
  ext: string,
  b64: string,
): string | null {
  try {
    const root = (fsRoot || '').trim();
    if (!root || !b64) return null;
    const e = String(ext || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!MIRROR_DOC_EXTS.has(e)) return null;
    let base = path.basename(String(name || '').replace(/\\/g, '/')).trim() || '成稿.' + e;
    if (!base.toLowerCase().endsWith('.' + e)) base += '.' + e;
    const dest = path.join(root, base);
    const rel = path.relative(root, dest);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null; // 双保险：落点必须在工作区根内
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(dest, Buffer.from(b64, 'base64'));
    return dest;
  } catch {
    return null; // 镜像是锦上添花，失败绝不影响正经交付
  }
}

/** 用户是否要求存到桌面。 */
export function wantsDesktop(messages: ChatStdinMessage[]): boolean {
  return /桌面|desktop/i.test(lastUserText(messages));
}

/** T127：记忆块里那一行交付偏好（后端 memory/delivery-pref.renderDeliveryLine 渲的）——与引擎 prompt.parse_delivery_preference 同一把尺。 */
const DELIVERY_PREF_RE = /【交付偏好】默认成\s*(docx|pdf|pptx|xlsx)\s*·\s*(存桌面|存交付文件夹|只给下载)(·首次)?/i;
/** 本轮用户是否明确不要落本机（「别存桌面」「只要下载」）——**当轮明令永远压过长期偏好**。 */
const NO_LOCAL_SAVE_RE = /(别|不要|不用|无需|甭)\s*(存|保存)\s*(到)?\s*(桌面|本机)|只\s*(给|要|需要)\s*下载/;

/**
 * T127·交付偏好的「存桌面」兜底：模型漏传 save_to 时，按用户的长期交付口径把文件落到桌面
 * （云端由 resolveLocalSaveDir 既有口径自动降级为专属交付文件夹，此处不另加分支）。
 * 返回 '桌面' 或 undefined；偏好本身是「只给下载」、或当轮明说「别存桌面/只要下载」→ undefined。
 */
export function deliveryDesktopFallback(memoryBlock: unknown, messages: ChatStdinMessage[]): string | undefined {
  const m = DELIVERY_PREF_RE.exec(typeof memoryBlock === 'string' ? memoryBlock : '');
  if (!m || m[2] === '只给下载') return undefined;
  if (NO_LOCAL_SAVE_RE.test(lastUserText(messages))) return undefined;
  return '桌面';
}

/** T127：本轮记忆块里的交付偏好行是否还带「·首次」（真出了文件后由 jobs.ts 回写 markDeliveryHinted，此后恒 false）。 */
export function deliveryHintIsFirst(memoryBlock: unknown): boolean {
  const m = DELIVERY_PREF_RE.exec(typeof memoryBlock === 'string' ? memoryBlock : '');
  return !!(m && m[3]);
}

/** 明确编辑原片或配乐时要把二进制素材交给当前对话。单纯听写、总结仍按原流程处理。 */
export function wantsMediaEditing(text: string): boolean {
  const t = text
    .replace(/(?:不要|不用|无需|别|不必)(?:做|再|进行)?(?:剪辑|剪切|混剪|配乐|剪视频|剪片|转场|裁切|变速)/g, '')
    .replace(/(?:剪辑|剪片|混剪)(?:教程|培训|课|技巧|方法|讲座|软件)/g, '');
  // 按素材操作识别，不能只因录音提到“音乐”或“剪辑课”就截走逐字稿。
  return /剪辑|混剪|剪片|剪切|剪成|剪出|剪一段|剪视频|拼接|裁切|裁剪|整车入镜|完整入镜|画中画|换画幅|横屏转|竖屏转|[加配]字幕|加转场|变速|调速|淡入|淡出|提取音轨|去掉原声|消音|静音版|转码|转格式|合成(?:视频|动画)/.test(t)
    || /(?:视频|动画).{0,12}(?:配乐|背景音)|(?:配上|加上|换上|换成|用作|作为|使用).{0,12}(?:配乐|音乐|BGM)|(?:配乐|音乐|BGM|音频).{0,16}(?:时长调整|循环|节拍|剪|延展|截取)/i.test(t)
    || /(?:截取|剪到|调到|调整|延长|延展|缩短|补足|补到|拉到|拉长|压缩|改成|改为|做成|循环|控制|截到|裁到|保留前|截前).{0,14}(?:时长|[\d一二两三四五六七八九十百]+\s*(?:秒|分|s\b))|\d+\s*秒(?:钟)?版/i.test(t)
    || /(?:查看|检查|探测).{0,8}(?:帧率|画幅|编码|分辨率|音轨)/.test(t)
    || /\b(?:trim|reframe|remux|retime|transcode|crossfade|edit|resize|crop|splice|soundtrack|ffprobe|loop|extend|shorten)\b/i.test(t);
}

/**
 * 是否走"逐字稿"专线（用户 2026-06-11）：带音/视频 + 明确要"转写/转成文字/提取文案/整理成 Word"，
 * 且**没有**要"总结/纪要/提炼"。命中 → 每个音频各自完整转成文字、各出一个 Word、转好一个就推一个
 * （不经主模型、不归纳、不合并；要总结时用户会明说，那才交主模型）。
 */
export function wantsVerbatimTranscript(messages: ChatStdinMessage[]): boolean {
  if (currentTurnAudioFiles(messages).length === 0) return false; // 只认本轮新带的音频；旧轮残留不再触发

  const t = messages.findLast(m => m?.role === 'user')?.content;
  if (typeof t !== 'string' || !t || wantsMediaEditing(t)) return false;
  if (/总结|摘要|纪要|提炼|归纳|要点|精简|概括|梗概|梳理重点|重点整理/.test(t)) return false; // 明确要总结 → 交主模型
  return (
    /转写|转成文字|转文字|转录|提取文字|提取文案|提取文稿|逐字稿|听写|文字记录|文稿|整理成文字|转成文本/.test(t) ||
    /(整理|生成|做|导出|输出|保存).{0,8}(word|文档|文字)/i.test(t)
  );
}

/**
 * 把一篇完整转写排成可读 Markdown 段落——**逐字保留、不删减不总结**（用户："还原音频里所有内容"）。
 * 只按句末标点/已有分段做分段；无标点的长段按长度软分，绝不丢字。返回正文（大标题由 docgen 的 title 给）。
 */
export function buildTranscriptMarkdown(base: string, transcript: string): string {
  const clean = transcript.replace(/\r/g, '');
  const blocks = clean.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  const paras: string[] = [];
  for (const block of blocks) {
    const sents = block.split(/(?<=[。！？!?…])/).map((s) => s.trim()).filter(Boolean);
    if (sents.length <= 1) {
      if (block.length > 140) for (let i = 0; i < block.length; i += 110) paras.push(block.slice(i, i + 110));
      else paras.push(block);
      continue;
    }
    let cur = '';
    let cnt = 0;
    for (const s of sents) {
      cur += s;
      cnt++;
      if (cnt >= 3 || cur.length >= 220) {
        paras.push(cur);
        cur = '';
        cnt = 0;
      }
    }
    if (cur.trim()) paras.push(cur);
  }
  const body = paras.join('\n\n') || clean;
  return `（以下为音频「${base}」的完整文字转写，逐字保留、未删减或总结。）\n\n${body}`;
}

// —— 记忆三b·会话后台自动提取：确定性核心抽成模块级纯函数（与订阅/子进程解耦，便于离线门禁逐字节钉死）——
//    引擎侧只产候选（autoextract.py，已 21 条门禁）；这里管「收候选→按同一张库去重→按 remember 同形状落库」。

/** 自动提取候选（与引擎 autoextract 候选、tools.memory_event 事件同形状；后端只多允许字段缺省）。 */
export interface ExtractCandidate {
  kind?: string;
  text?: string;
  important?: boolean;
  category?: string;
  rationale?: string;
  appliesWhen?: string;
  /** 时效 / 情境（2026-09-21·自动提炼也分类）：durable / situational / temporal；topic 那件事的短名；validUntil 到期说法。 */
  validity?: string;
  topic?: string;
  validUntil?: string;
}

/**
 * 「已经记住的」清单收束（纯函数·门禁友好）：把当前库里的记忆正文整理成一份**有界、去重、保序**的清单，
 * 随 auto-extract 子进程一起喂给引擎——提取模型据此「意思相同的、换个说法的同一件事也不再抽」，从源头掐掉语义近重复。
 *
 * 为什么要它：后端 filterUncovered 只按**字面 token 覆盖**去重，拦得住「一字不差」的重复，却拦不住
 * 「换个说法的同一件事」（如「百财菜卖有机白菜」vs「百财菜是做有机白菜的品牌」）——语义等价只有模型判得准，
 * 所以把已记内容明列给它。这里只负责**有界化**：去空白 → 按归一文本去重（忽略大小写/空白）→ 保序 →
 * 上限 150 条且累计 8000 字（与引擎侧 _KNOWN_MAX/_KNOWN_CAP 同口径），防长期积累把子进程输入撑爆。
 * 入参应已按「时近优先」排好序，故超上限截断＝留下的是最该拿来比对的近期记忆。
 */
export function boundedKnownTexts(texts: string[]): string[] {
  const KNOWN_MAX = 150;
  const KNOWN_CHAR_CAP = 8000;
  const seen = new Set<string>();
  const out: string[] = [];
  let total = 0;
  for (const raw of texts || []) {
    const t = typeof raw === 'string' ? raw.trim() : '';
    if (!t || sensitiveKinds(t).length) continue;
    const key = t.toLowerCase().replace(/\s+/g, '');
    if (seen.has(key)) continue;
    if (out.length && total + t.length > KNOWN_CHAR_CAP) break;
    seen.add(key);
    out.push(t);
    total += t.length + 1;
    if (out.length >= KNOWN_MAX) break;
  }
  return out;
}

/** 把 auto-extract 子进程 stdout 解析成候选数组：逐行找 {type:result, candidates:[...]}，坏行跳过、非数组当空。绝不抛。 */
export function parseExtractedCandidates(out: string): ExtractCandidate[] {
  let candidates: ExtractCandidate[] = [];
  for (const raw of (out || '').split('\n')) {
    const line = raw.trim();
    if (!line || !line.includes('"candidates"')) continue;
    try {
      const ev = JSON.parse(line) as { type?: string; candidates?: unknown };
      if (ev.type === 'result' && Array.isArray(ev.candidates)) candidates = ev.candidates as ExtractCandidate[];
    } catch {
      /* 坏行跳过 */
    }
  }
  return candidates;
}

/** 把本回合缓冲事件里的 delta 文本按序拼成助手回复全文（只认 delta，忽略文件/记忆/来源等其它事件）。纯函数。
 *  ★Z-01（2026-09-11）：见到 turn_reset 事件（快通道升级重跑时引擎发出）就把此前累的正文作废——
 *  那截是快通道被腰斩的半截话术，绝不再焊在重跑稿前面（真机曾拼出「…我这一轮没法执<think>」这种断头话）。 */
export function assembleAssistantReply(lines: string[], saveInterruption = false): string {
  let text = '';
  let notice = '';
  for (const line of lines || []) {
    if (line.includes('"turn_reset"')) {
      try {
        if ((JSON.parse(line) as { type?: string }).type === 'turn_reset') { text = ''; notice = ''; continue; }
      } catch { /* 坏行当普通行 */ }
    }
    if (!line.includes('"delta"') && !(saveInterruption && line.includes('"interrupted"'))) continue;
    try {
      const ev = JSON.parse(line) as { type?: string; text?: string; interrupted?: boolean; reason?: string };
      if (ev.type === 'delta' && typeof ev.text === 'string') text += ev.text;
      // 关闭页面后，历史也要能区分正常结束与半截结果。不把服务商报错或内部路径写进正文。
      if (saveInterruption && ev.type === 'error' && ev.interrupted === true) {
        // 只存一次，并保留最先识别的具体原因，避免停止进程时的后续事件覆盖它。
        if (ev.reason === 'model_idle') notice ||= '⚠️ 等待模型响应超时，本轮未完成。请核对已有结果后再继续。';
        else if (ev.reason === 'no_progress') notice ||= '⚠️ 任务长时间没有进展，已停止等待。请核对已有结果后再继续。';
        else notice ||= '⚠️ 处理程序中途退出，本轮未完成。请核对已经执行的操作后再继续。';
      }
    } catch {
      /* 坏行跳过 */
    }
  }
  return notice ? text + (text ? '\n\n' : '') + notice : text;
}

/** 文件交付时即可停止扫描，避免在每次计划交接时重新装配附件清单。 */
export function hasJobProduct(lines: string[]): boolean {
  return lines.some((line) => {
    if (!/"(?:image|video|file)"/.test(line)) return false;
    try { return ['image', 'video', 'file'].includes(JSON.parse(line)?.type); } catch { return false; }
  });
}

/**
 * 一轮作业的**产物清单**（从缓冲事件行里收）——与 assembleAssistantReply 同处、同一把尺：
 *  · images ← image 事件的 images[].url（没落盘的 b64 跳过：绝不把大 base64 塞进会话库）
 *  · videos ← video 事件的 url
 *  · docs   ← file 事件的 {url,name,mime,ext,savedPath}
 * 纯函数、坏行跳过、绝不抛。T115：jobs.ts 的「轮次完成」日志与「作业收尾权威落库」共用它（同一逻辑只留一处真源）。
 */
export function collectJobProducts(lines: string[]): {
  images: string[];
  videos: string[];
  docs: Array<{ url: string; name: string; mime?: string; ext?: string; savedPath?: string }>;
} {
  const images: string[] = [];
  const videos: string[] = [];
  const docs: Array<{ url: string; name: string; mime?: string; ext?: string; savedPath?: string }> = [];
  for (const line of lines || []) {
    // 便宜预筛：绝大多数行是 delta，不含这三个子串，避免逐行 JSON.parse
    if (!line.includes('"image"') && !line.includes('"video"') && !line.includes('"file"')) continue;
    try {
      const o = JSON.parse(line) as {
        type?: string; url?: string; name?: string; mime?: string; ext?: string; savedPath?: string;
        images?: Array<{ url?: string }>;
      };
      if (o.type === 'image' && Array.isArray(o.images)) {
        for (const im of o.images) if (im?.url) images.push(im.url);
      } else if (o.type === 'video' && o.url) {
        videos.push(o.url);
      } else if (o.type === 'file' && o.url) {
        docs.push({ url: o.url, name: o.name || '文档', mime: o.mime, ext: o.ext, savedPath: o.savedPath });
      }
    } catch {
      /* 坏行跳过 */
    }
  }
  return { images, videos, docs };
}

/** 推断口吻：模型从文件名、上下文里「推断 / 猜测」出来的，不是用户说过的事实（不当长期、不标重要）。 */
const INFERRED_RE = /推断|推测|猜测|估计|似乎|好像|大概|可能是|应该是|看起来是/;

/**
 * 后台自动提取的保守口径（2026-09-27 本机自检 F-02：提取模型没填时效时被当成长期，从别的对话里「推断」出的「用户是用户、
 * 项目是 OwlAgent」灌进了每一轮）：分不清长期还是一事一议的一律按一事一议（提取提示词与时效模块同一口径）——没标时效、或正文是
 * 推断口吻 → 只在这次对话里生效（别的对话里再提到那件事照样想得起来）；推断出来的不标重要。模型标明长期的、用户明说「记住」的照旧
 * 跨对话。只管后台自动提取；模型主动 remember 不走这里。没有会话键（绑不到那次对话）就原样不动。
 */
export function conservativeCandidate(c: ExtractCandidate, scoped: boolean): ExtractCandidate {
  const inferred = typeof c.text === 'string' && INFERRED_RE.test(c.text);
  const out = { ...c };
  if (inferred) out.important = false;
  if (scoped && (inferred || !out.validity)) out.validity = 'situational';
  return out;
}

/**
 * 去重后落库（两道闸·#436）：候选文本先过 memory.filterUncovered（字面 token 覆盖·拦「一字不差/子串」的重复）只留真新的，
 * 再逐条走 memory.addAuto——落库前多一道**近义重复写入闸**（与近义重复体检同口径·向量/双向 token·字面不同但意思相同的
 * 换个说法也不自动记；逐条 await·后一条看得见前一条刚落库的 → 连「本批内换说法的近义」也一并掐掉）。kind/important/
 * extra(category/rationale/appliesWhen) 经 memoryExtraFromEvent 与手动 remember **逐字节对齐**，只是自动记多这道近义闸。
 * 返回实际新增条数（被近义闸挡下的不计）。绝不抛（后台任务，任何异常都吞掉）。
 */
export async function applyExtractedCandidates(
  memory: MemoryStore,
  workspaceKey: string,
  candidates: ExtractCandidate[],
  scopeId?: string, // 2026-09-21：这批候选是在哪次对话里抽的——一事一议的记忆据此只在那次对话里生效
  task?: { readonly destroyed: boolean },
): Promise<number> {
  try {
    if (!Array.isArray(candidates) || !candidates.length) return 0;
    candidates = candidates.filter(c => c && typeof c.text === 'string' &&
      !sensitiveKinds([c.text, c.rationale, c.appliesWhen].join(' ')).length)
      .map(c => conservativeCandidate(c, !!scopeId));
    const texts = candidates.map((c) => (typeof c.text === 'string' ? c.text.trim() : '')).filter((t) => t);
    const fresh = new Set(memory.filterUncovered(workspaceKey, texts)); // 第一道：字面覆盖去重，只留库里尚未覆盖的真新条目
    if (!fresh.size) return 0;
    let added = 0;
    for (const c of candidates) {
      if (task?.destroyed) break;
      const text = typeof c.text === 'string' ? c.text.trim() : '';
      if (!text || !fresh.has(text)) continue;
      fresh.delete(text); // 同一句只记一次（防候选里偶有重复文本）
      // 第二道·近义重复写入闸：addAuto 落库前再判「意思相同的换个说法」，auto=true（会话后台自动提取的条目，面板标「自动记住」）。
      if (await memory.addAuto(workspaceKey, c.kind === 'preference' ? 'preference' : 'fact', text, !!c.important, { ...memoryExtraFromEvent(c), ...(scopeId ? { scopeId } : {}) }, task)) added++;
    }
    return added;
  } catch {
    return 0;
  }
}

// —— T121·交付口径识别（唯一真源）：与上面「自动提取链」并列的**确定性**旁路 ——
//    会话后台自动提取是可关的开关（用户关了就不跑），交付口径不能寄生在它上面；
//    这里是纯正则、每轮必跑、零模型开销。网页对话（chat/routes.ts）与全部外部通道（channels/gateway-reply.ts）
//    **共用这一处**，绝不各写一份。

/** 一条被认出的交付口径。text＝归一后的记忆正文（同义说法归一到同一句，天然去重）；persistent＝带「以后都/每次都」类长期词。 */
export interface DeliveryCaliber {
  text: string;
  persistent: boolean;
}

/** 「长期化」标志词：带这类词才入库；不带＝只在本轮生效（用户这句话本来就在当轮上下文里，模型看得见）。 */
const CALIBER_PERSIST_RE = /以后|今后|从今(?:以后|往后)|每次|每回|一律|长期|默认都|都要|统一按|记住/;

/**
 * 交付口径句式表。canon 刻意**含用户原话里的触发词**，这样：
 *   ① 同一意思的不同说法归一成同一条 → add() 的「冲突即更新」天然去重、不堆叠；
 *   ② 用户日后说「别再记着要成品了」时，既有 forget（覆盖率≥0.6）能匹配上，一句话就撤销。
 */
const CALIBER_RULES: Array<{ re: RegExp; canon: string | ((m: RegExpMatchArray) => string) }> = [
  { re: /一步一?步(?:地)?(?:做|来|走|执行|干)|逐步执行|按步骤一步一步/, canon: '交付口径：任务要一步一步做，逐步执行到底，不跳步、不一口气糊过去。' },
  { re: /要成品|给我成品|交成品|成品交付|不要半成品|别给半成品|不要过程稿|要完整成品/, canon: '交付口径：以后都要成品——交完整成品，不交半成品、不交过程稿。' },
  { re: /有目录(?:和|与|\+|＋)?正文|要目录(?:和|与|\+|＋)?正文|带目录的正文|目录(?:和|与|\+|＋)正文/, canon: '交付口径：长文成品要有目录，也要有完整正文，两样都不能缺。' },
  {
    re: /(?:不要|别|禁止|不许)\s*(?:再\s*)?(?:写|说|用)?\s*[「“"']?(.{0,12}?)[」”"']?\s*(?:这类|那种)?\s*(?:说辞|话术|套话|旁白|客套话)/,
    canon: (m) => `交付口径：不要「${(m[1] || '').trim() || '过程话术'}」这类说辞。`,
  },
  { re: /苹果手机(?:拍照|拍摄)?(?:的)?真实效果|iphone\s*(?:实拍|拍照)|真实实拍(?:效果|质感)/i, canon: '交付口径：出图要苹果手机拍照那种真实自然的效果，不要塑料感。' },
  { re: /中国人面孔|中国人长相|华人面孔|亚洲面孔|要中国人/, canon: '交付口径：出图里的人物一律用中国人面孔。' },
];

/** 一轮最多认 3 条（防一句长文本刷爆记忆库）。 */
const CALIBER_MAX_PER_TURN = 3;

/**
 * 从当轮用户文本识别交付口径。**纯函数·门禁可逐字节钉死**。
 * 命中句式但没有「以后都/每次都/一律」类长期词 → persistent=false（调用方不入库，只在本会话生效）。
 */
export function detectDeliveryCalibers(userText: string): DeliveryCaliber[] {
  const t = (userText || '').trim();
  if (!t) return [];
  const persistent = CALIBER_PERSIST_RE.test(t);
  const out: DeliveryCaliber[] = [];
  const seen = new Set<string>();
  for (const rule of CALIBER_RULES) {
    const m = t.match(rule.re);
    if (!m) continue;
    const text = (typeof rule.canon === 'function' ? rule.canon(m) : rule.canon).trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push({ text, persistent });
    if (out.length >= CALIBER_MAX_PER_TURN) break;
  }
  return out;
}

/**
 * 把当轮认出的**长期**交付口径落进工作区记忆：kind='preference'、category='delivery'、important=true、auto=true。
 *   · important=true → 注入择优时「重要条目始终补回」、存储超上限时优先保留（复用既有机制，见 pickForContext/add）；
 *   · 走 addAuto 而非 add：带既有「近义重复写入闸」，同一口径换个说法不重复记；auto=true 由 addAuto 内部置（面板可核对可删）；
 *   · 用户随时可用既有 forget（「别再记着要成品了」）一句撤销。
 * 返回真正新增的条数。**绝不抛**（记忆写入失败绝不连累这一轮对话）。
 * 快路径：先纯正则判有没有命中，没命中直接返回 0 —— 热路径零 IO、零 await 开销。
 */
export async function persistDeliveryCalibers(memory: MemoryStore, workspaceKey: string, userText: string): Promise<number> {
  try {
    if (isQuotedTranslation(userText)) return 0;
    const hits = detectDeliveryCalibers(userText).filter((c) => c.persistent);
    if (!hits.length) return 0;
    let added = 0;
    for (const c of hits) if (await memory.addAuto(workspaceKey, 'preference', c.text, true, { category: 'delivery' })) added++;
    return added;
  } catch {
    return 0;
  }
}

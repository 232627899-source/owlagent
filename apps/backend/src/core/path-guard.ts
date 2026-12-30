/**
 * 路径安全闸（后端 HTTP 端点用·黑盒报告 BUG-18/19）——与引擎 fsafety 同一套三红线语义：
 *   ① 密钥/凭据类文件：读写都拒；② 系统目录：写拒；③ 产品自身目录：写拒。
 * 用户定调「除三红线外本机文件全权」——本闸**只拦三红线**，不锁受管根、不伤正常体验。
 * 所有判定前先 canonicalize（resolve + realpath 解软链/.. 逃逸），判定基于解析后的真实路径。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROGRAM_ROOT, resolveAppDataRoot, resolveAgentDataRoot } from '../config/paths.js';

// ★ T102 两端唯一真源：engine/owlagent_engine/sensitive_paths.json（引擎 fsafety.py 读同一份编译）。
//   SENSITIVE_FALLBACK 是同内容兜底——真源读不到 / 坏了绝不让红线消失（fail-safe）；
//   两者一致由 test/security/sensitive-paths-parity.test.ts 逐条钉死。
const SENSITIVE_FALLBACK =
  '\\.vault-key|/models\\.json|(?:^|/)\\.env(?:\\.[^/]*)?$|(?:^|/)\\.ssh(?:/|$)|id_rsa|id_ed25519|id_ecdsa|id_dsa|\\.pem$|\\.pfx$|\\.p12$|(?:^|/)[^/]*\\.key$|/secrets?(?:/|$)|credential|/\\.aws(?:/|$)|(?:^|/)\\.azure(?:/|$)|(?:^|/)\\.config/gh(?:/|$)|(?:^|/)\\.s3cfg$|(?:^|/)\\.boto$|/\\.npmrc$|/\\.git-credentials$|/\\.netrc$|(?:^|/)\\.pgpass$|(?:^|/)\\.my\\.cnf$|/\\.kube/config|/\\.(?:zsh|bash|sh|python|node_repl|psql|mysql|redis|sqlite)_history$|/\\.local/share/fish/fish_history$|(?:^|/)\\.gnupg(?:/|$)|(?:^|/)secring\\.gpg$|(?:^|/)\\.htpasswd$|\\.ppk$|(?:^|/)\\.pypirc$|/\\.docker/config\\.json$|(?:^|/)\\.dockercfg$|/cookies\\.sqlite|/login\\s*data|/key[0-9]\\.db|/logins\\.json|/etc/(?:passwd|shadow|sudoers)|/windows/system32|/windows/syswow64|/\\$recycle\\.bin|\\.token$|/library/keychains(?:/|$)|\\.keychain(?:-db)?$|\\.binarycookies$|/(?:default|guest profile|profile [0-9]+|network)/cookies(?:-journal)?$|/library/messages/chat\\.db|/var/db/dslocal(?:/|$)|/etc/(?:master\\.passwd|gshadow|security/opasswd|krb5\\.keytab)|/etc/ssh/ssh_host_[^/]*_key$|/\\.local/share/(?:keyrings|kwalletd)(?:/|$)|(?:^|/)\\.password-store(?:/|$)|(?:^|/)\\.config/gcloud(?:/|$)|(?:^|/)proc/(?:self|thread-self|[0-9]+)/(?:task/[0-9]+/)?(?:environ|mem)$|/proc/kcore$|/dev/(?:mem|kmem)$|/psreadline/[^/]*_history\\.txt$|/_netrc$|/github cli/hosts\\.yml$|/postgresql/pgpass\\.conf$|/appdata/roaming/gcloud(?:/|$)';
/** 写红线几份清单的兜底（与真源 systemWritePatterns / rootHomePatterns / startupPatterns / windowsStartupPatterns 同内容·门禁钉死）。 */
const SYSTEM_WRITE_FALLBACK =
  '^[a-z]:/windows(?:/|$)|^[a-z]:/program files(?: \\(x86\\))?(?:/|$)|^[a-z]:/programdata/microsoft/windows/start menu/programs/startup(?:/|$)|^/(?:private/)?(?:system|usr|bin|sbin|lib|lib32|lib64|libx32|boot|proc|sys|dev|etc)(?:/|$)|^/(?:private/)?var/(?:db|at|root|spool/(?:cron|at)|lib/(?:dpkg|rpm|systemd|pacman))(?:/|$)|^/run/(?:systemd|udev)(?:/|$)|^/library/(?:system|extensions|systemextensions|launchdaemons|launchagents|startupitems|keychains|privilegedhelpertools|security|frameworks|directoryservices|managed preferences|preferences/systemconfiguration)(?:/|$)';
const ROOT_HOME_FALLBACK = '^/root(?:/|$)';
const STARTUP_FALLBACK =
  '/library/(?:launchagents|launchdaemons)(?:/|$)|/\\.config/(?:autostart|systemd/user|environment\\.d)(?:/|$)|/\\.(?:zshrc|zprofile|zshenv|zlogin|zlogout|bashrc|bash_profile|bash_login|bash_logout|bash_aliases|profile|xprofile|xinitrc|xsessionrc|pam_environment)$|/\\.config/fish/(?:config\\.fish$|conf\\.d/)|/\\.config/powershell/(?:[^/]*_)?profile\\.ps1$';
const WINDOWS_STARTUP_FALLBACK =
  '/(?:start menu|startm~[0-9])/programs/startup(?:/|$)|/(?:my documents|documents|我的文档|文档)/(?:windows)?powershell/(?:[^/]*_)?profile\\.ps1$';
/** 供门禁比对：兜底必须与真源逐字一致。 */
export const WRITE_GUARD_FALLBACK = {
  systemWritePatterns: SYSTEM_WRITE_FALLBACK, rootHomePatterns: ROOT_HOME_FALLBACK, startupPatterns: STARTUP_FALLBACK,
  windowsStartupPatterns: WINDOWS_STARTUP_FALLBACK,
} as const;
/** 数据根里的库文件兜底清单（与真源 dataRootFiles 同内容·门禁钉死）。 */
const DATA_ROOT_FILES_FALLBACK = [
  'initial-admin-password.txt', 'users.json', 'sessions.json', 'login-locks.json',
  'gateway-access.json', 'proxy-config.json', 'vpn-config.json', 'backend-guard.json',
  'channels.json', 'bigdata.json', 'apiservice.json', 'mcp.json', 'browser-internal-token',
];

/** 敏感清单真源路径（安装包与开发树同一布局：<程序根>/engine/owlagent_engine/）。 */
export const SENSITIVE_SPEC_FILE = path.join(PROGRAM_ROOT, 'engine', 'owlagent_engine', 'sensitive_paths.json');

interface GuardSpec { source: string; dataRootFiles: string[]; dataRootEnabled: boolean; systemWrite: string; rootHome: string; startup: string; windowsStartup: string }

function loadSpec(): GuardSpec {
  try {
    const raw = JSON.parse(fs.readFileSync(SENSITIVE_SPEC_FILE, 'utf8')) as {
      patterns?: unknown; dataRootFiles?: unknown; dataRootFilesEnabled?: unknown;
      systemWritePatterns?: unknown; rootHomePatterns?: unknown; startupPatterns?: unknown; windowsStartupPatterns?: unknown;
    };
    const joined = (value: unknown, fallback: string): string =>
      (Array.isArray(value) ? value.map(String).filter((s) => s.trim()).join('|') : '') || fallback;
    const pats = Array.isArray(raw.patterns) ? raw.patterns.map(String).filter((s) => s.trim()) : [];
    const files = Array.isArray(raw.dataRootFiles) ? raw.dataRootFiles.map(String).filter((s) => s.trim()) : [];
    if (!pats.length) throw new Error('patterns 为空');
    return {
      source: pats.join('|'),
      dataRootFiles: files.length ? files : DATA_ROOT_FILES_FALLBACK,
      dataRootEnabled: raw.dataRootFilesEnabled === undefined ? true : !!raw.dataRootFilesEnabled,
      systemWrite: joined(raw.systemWritePatterns, SYSTEM_WRITE_FALLBACK),
      rootHome: joined(raw.rootHomePatterns, ROOT_HOME_FALLBACK),
      startup: joined(raw.startupPatterns, STARTUP_FALLBACK),
      windowsStartup: joined(raw.windowsStartupPatterns, WINDOWS_STARTUP_FALLBACK),
    };
  } catch {
    // 真源缺失/损坏＝退回兜底，绝不放行（红线只能加强不能消失）
    return {
      source: SENSITIVE_FALLBACK, dataRootFiles: DATA_ROOT_FILES_FALLBACK, dataRootEnabled: true,
      systemWrite: SYSTEM_WRITE_FALLBACK, rootHome: ROOT_HOME_FALLBACK, startup: STARTUP_FALLBACK, windowsStartup: WINDOWS_STARTUP_FALLBACK,
    };
  }
}

const SPEC = loadSpec();
// 与引擎 fsafety._SENSITIVE 同口径（统一正斜杠小写比对）：密钥/凭据/系统要害——读不写都拦。
const SENSITIVE = new RegExp('(?:' + SPEC.source + ')', 'i');
/** 供门禁与其他模块复用的数据根库文件清单（只读快照）。 */
export const DATA_ROOT_FILES: readonly string[] = SPEC.dataRootFiles;

// 写专用系统红线（与引擎 _SYSTEM_WRITE / _ROOT_HOME / _STARTUP 读同一份清单，不再各写一遍）
const SYSTEM_WRITE = new RegExp('(?:' + SPEC.systemWrite + ')', 'i');
const ROOT_HOME = new RegExp('(?:' + SPEC.rootHome + ')', 'i');
const STARTUP = new RegExp('^(?:' + SPEC.startup + ')', 'i');
const WINDOWS_STARTUP = new RegExp('(?:' + SPEC.windowsStartup + ')', 'i');

/** 解析成真实绝对路径；目标不存在时解析最近真实祖先，再拼回余量，防不存在叶子经链接逃逸。 */
export function canonicalize(p: string): string {
  const abs = path.resolve(String(p || ''));
  let current = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length ? path.join(real, ...tail) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return abs;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * 只用来比较的写法：统一斜杠、大小写和长得一样的字符。macOS 的磁盘把 users.json 和 uſers.json（ſ 是另一个字符）
 * 当成同一个文件，toLowerCase 却认不出来；转成大写再转小写就能折到一起。最前面多转一次小写，是因为大写的 ẞ 直接转大写不会变成 SS。与引擎 pathfold.fold 同口径。
 */
function posix(p: string): string {
  return p.replace(/\\/g, '/').normalize('NFC').toLowerCase().toUpperCase().toLowerCase().normalize('NFC');
}

/** 纯谓词：与引擎 fsafety.is_sensitive 的**正则部分**同口径（不做 realpath，喂什么判什么）。 */
export function isSensitivePath(p: string): boolean {
  return SENSITIVE.test(posix(p));
}

/**
 * 系统目录（只挡写）。root 的主目录：当前用户自己就是 root 时放行（云服务器、容器）。与引擎 fsafety._in_system_dir 同口径。
 * 开头的多个斜杠：macOS / Linux 上 //etc 就是 /etc，要并成一个；Windows 上 //主机/共享 是网络盘，两个斜杠必须保留——
 * 并掉的话，名叫 dev、system 的主机就被当成 /dev、/system，用户往那里存文件会报「系统目录」。platform 只供测试传入。
 */
export function isSystemWritePath(p: string, platform: NodeJS.Platform = process.platform): boolean {
  // \\\\?\\C:\\… 就是 C:\\…、\\\\?\\UNC\\主机 就是 \\\\主机，换个写法绕不过去（与引擎 _posix_low 同口径）
  const trimmed = posix(p).replace(/\/+$/, '').replace(/^\/\/[?.]\/(?:unc\/|(?=[a-z]:))/, (m) => (m.endsWith('unc/') ? '//' : ''));
  const low = (platform === 'win32' ? trimmed : trimmed.replace(/^\/\/+/, '/')) || '/';
  return SYSTEM_WRITE.test(low) || (ROOT_HOME.test(low) && !ROOT_HOME.test(posix(os.homedir())));
}

/** 「登录时自动运行」的位置：macOS / Linux 看当前用户主目录里的，Windows 看“启动”文件夹和 PowerShell 的 profile.ps1。与引擎 fsafety.is_startup_file 同口径。platform 只供测试传入。 */
export function isStartupPath(p: string, platform: NodeJS.Platform = process.platform): boolean {
  const low = posix(p);
  if (platform === 'win32') return WINDOWS_STARTUP.test(low);
  return [os.homedir(), canonicalize(os.homedir())].some((dir) => {
    const home = posix(dir).replace(/\/+$/, '');
    return !!home && low.startsWith(home + '/') && STARTUP.test(low.slice(home.length));
  });
}

/** 安装包里任何时候都不许写的部分：macOS 的整个 .app（写了签名就作废）、Linux 包里与 app 并排的 runtime。与引擎 fsafety._bundle_prefixes 同口径。 */
function bundlePrefix(): string {
  for (let dir = PROGRAM_ROOT; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (/\.app$/i.test(dir) && fs.existsSync(path.join(dir, 'Contents'))) return posix(dir);
  }
  const runtime = path.join(path.dirname(PROGRAM_ROOT), 'runtime');
  return process.platform !== 'win32' && path.basename(PROGRAM_ROOT) === 'app' && fs.existsSync(runtime) ? posix(canonicalize(runtime)) : '';
}
const BUNDLE_PREFIX = bundlePrefix();

/** 目录比对键：绝对化 + realpath（解软链）+ 统一正斜杠 + 去尾斜杠 + 小写（与引擎 fsafety._dir_key 同一把尺）。 */
function dirKey(p: string): string {
  return posix(canonicalize(p)).replace(/\/+$/, '');
}

/**
 * 产品数据根里的**库文件**（账号库/会话库/令牌/网络凭据/渠道密钥…）：
 * 按「文件名相等 **且** 所在目录就是数据根」拦，只认数据根的**直接子文件**——
 * 用户自己项目里的同名文件（D:/proj/users.json）与数据根**子目录**里的同名文件都绝不误伤。
 * 与引擎 fsafety.is_sensitive_data_root 同口径（两端逐条相等由 parity 门禁钉死）。
 * 真源 sensitive_paths.json 里 dataRootFilesEnabled=false ＝整层关闭（一处开关）。
 */
export function isSensitiveDataRootFile(p: string, dataRoot?: string): boolean {
  if (!SPEC.dataRootEnabled) return false;
  // 先 canonicalize：软链 / .. 逃逸都解开再判——否则「在自己目录里做个软链指向 <数据根>/users.json」就绕过去了。
  const abs = canonicalize(String(p || ''));
  const name = posix(path.basename(abs));
  if (!DATA_ROOT_FILES.some((f) => f.toLowerCase() === name)) return false;
  let roots: string[];
  try {
    // 两个数据根都认（应用数据根 + 智能体数据根）——与引擎 fsafety._data_roots 拿到的
    // OWLAGENT_DATA_ROOTS 是同一份清单（engineSpawnConfig 就是用这两个值拼的），两端同一把尺。
    roots = dataRoot ? [dirKey(dataRoot)] : [dirKey(resolveAppDataRoot()), dirKey(resolveAgentDataRoot())];
  } catch {
    return false;
  }
  const parent = dirKey(path.dirname(abs));
  return roots.includes(parent);
}

/**
 * macOS 自带的 Keynote 演示文稿缺省也是 .key 后缀，会被当成私钥拦下。照样拦，只是把原因和办法说清楚。
 * 放在括号里：有的调用方会在后面接「：路径」。与引擎 fsafety 里的是同一句话。platform 只供测试传入。
 */
export function keynoteHint(p: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin' && posix(p).endsWith('.key') ? '（.key 也是私钥文件的后缀，所以 Keynote 演示文稿目前也会被拦。请先在 Keynote 里导出成 pptx 或 PDF。）' : '';
}

/** 读红线：命中密钥/凭据/要害 / 数据根库文件 → 返回人话错误；否则 null 放行。 */
export function checkRead(p: string): string | null {
  const real = posix(canonicalize(p));
  if (SENSITIVE.test(real)) return `这是密钥/凭据类敏感文件，按安全红线不能读${keynoteHint(real)}`;
  if (isSensitiveDataRootFile(p)) return '这是本产品的账号/会话/凭据库文件，按安全红线不能读';
  return null;
}

/** 写红线：密钥/凭据 + 数据根库文件 + 系统目录 + 产品自身 → 人话错误；否则 null 放行。 */
export function checkWrite(p: string): string | null {
  const real = posix(canonicalize(p));
  if (SENSITIVE.test(real)) return `这是密钥/凭据类敏感文件，按安全红线不能写${keynoteHint(real)}`;
  if (isSensitiveDataRootFile(p)) return '这是本产品的账号/会话/凭据库文件，按安全红线不能写';
  // macOS / Linux 上原始写法也过一遍（/etc 是指向 /private/etc 的链接，两种写法都得认）
  if (isSystemWritePath(real) || (process.platform !== 'win32' && isSystemWritePath(path.resolve(String(p || ''))))) {
    return '这是系统目录/程序安装目录，按安全红线不能写';
  }
  if (isStartupPath(real) || isStartupPath(path.resolve(String(p || '')))) return '这是登录时会自动运行的启动项/启动文件，按安全红线不能直接写';
  for (const root of [posix(PROGRAM_ROOT).replace(/\/$/, ''), posix(canonicalize(PROGRAM_ROOT)).replace(/\/$/, ''), BUNDLE_PREFIX]) {
    if (root && (real === root || real.startsWith(root + '/'))) return '这是 OwlAgent 产品自身目录，按安全红线不能写';
  }
  return null;
}

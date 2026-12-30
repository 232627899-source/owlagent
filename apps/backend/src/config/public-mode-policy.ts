/**
 * T102 · 公开模式（OWLAGENT_PUBLIC_MODE=1，云服务器部署）高危位**真实缺省**集中清单。
 *
 * 本文件**不改任何缺省**、也不参与任何放行判定——它只把散在各处的口径汇成一张可对账的表：
 * README「安全先行」段、日后的安全审计、以及「要不要给某位同事开某个口子」的讨论都吃这一张表。
 * 真源仍在各自的 where 所指处；改口径先改那里，再回来把这张表改对。
 *
 * ★ 命名纪律（别踩）：这里的能力位一律以**字符串**出现（flag: 'allow_fs_read'），绝不写成对象键——
 *   test/regression-security.test.ts 的全 src 扫描按「能力位名紧跟冒号」的字面抓赋值点，
 *   写成键（哪怕只出现在注释里）都会被判成未门控赋值而当场红灯。
 */

/** 公开模式下某个高危位对「普通同事」的真实缺省。 */
export type PublicModeDefault =
  | 'off' /** 恒关 */
  | 'by-permission' /** 按用户管理里的权限位（普通同事默认值见 note） */
  | 'scoped-roots' /** 开着，但落点被能力卡收进本人目录 */
  | 'refused'; /** 该入口在公开模式下一律婉拒 */

export interface PublicModeCap {
  /** 能力位名（引擎 payload 里的字段名，或「能力卡 / 入口」这类非布尔约束的名字）。 */
  flag: string;
  /** 公开模式下普通同事的真实缺省。 */
  defaultForUser: PublicModeDefault;
  /** 一句人话，README 与审计直接引用。 */
  note: string;
  /** 真源位置（改口径先改那里）。 */
  where: string;
}

export const PUBLIC_MODE_CAPS: readonly PublicModeCap[] = [
  { flag: 'allow_shell', defaultForUser: 'by-permission', note: '跑命令：按 terminal 权限（普通同事默认关）', where: 'chat/routes.ts payload' },
  { flag: 'allow_fs_write', defaultForUser: 'by-permission', note: '写/删文件：按 terminal 权限（默认关）；开了也只落本人四个目录（能力卡）', where: 'chat/routes.ts payload + runtime/capability-permit.ts' },
  { flag: 'allow_fs_read', defaultForUser: 'scoped-roots', note: '读文件：按 files 权限开工具（默认开），但范围限本人工作区/交付夹/上传暂存/媒体库；数据根敏感库两端拒', where: 'runtime/capability-permit.ts + engine fsafety.resolve_for_read' },
  { flag: 'allow_operate', defaultForUser: 'by-permission', note: '操作电脑：按 operate_computer 权限 + 会话开关双闸（默认关）', where: 'chat/routes.ts payload' },
  { flag: 'allow_browser', defaultForUser: 'by-permission', note: '操作浏览器：按 browser 权限（默认关）', where: 'chat/routes.ts payload' },
  { flag: 'rpa.browse', defaultForUser: 'refused', note: '浏览服务器文件夹：公开模式一律婉拒', where: 'rpa/routes.ts 目录浏览端点' },
  { flag: 'kbtask.localFolder', defaultForUser: 'refused', note: '本机文件夹整理：公开模式婉拒（改走上传暂存）', where: 'kbtask/routes.ts' },
  { flag: 'kbcompile.localFolder', defaultForUser: 'refused', note: '知识整理选本机路径：公开模式婉拒', where: 'kbcompile/routes.ts' },
  { flag: 'materials.localFolder', defaultForUser: 'refused', note: '资料整理选本机路径：公开模式婉拒', where: 'materials/routes.ts' },
  { flag: 'chatlog.localDb', defaultForUser: 'refused', note: '聊天记录本机库：公开模式婉拒', where: 'chatlog/routes.ts' },
  { flag: 'dycrawl.destDir', defaultForUser: 'scoped-roots', note: '视频评论抓取的保存目录：公开模式忽略传入路径、按主页指纹落到本人交付夹（不婉拒·抓取能力不减·成品仍走下载卡）；本地模式照给的位置落、只过三红线', where: 'browser/routes.ts POST /dycrawl' },
  { flag: 'harvest.workspace', defaultForUser: 'scoped-roots', note: '采集仓（抓评论等长任务的临时工作台）：公开模式按**账号**分区落盘，同名任务互不可见（越权读到 0 字 / 越权清只能清自己那把）；管理员可带 ?owner=<账号> 接管；本地模式不分区、路径与改造前逐字节一致', where: 'browser/harvest.ts 分区 + browser/routes.ts harvestScope' },
  { flag: 'browser.instanceOwner', defaultForUser: 'scoped-roots', note: '内置浏览器实例（全后端只一个）：公开模式下「会看到 / 会改变当前页」的端点只许占用者用；不是拒绝而是排队（202 带还要等多久），占用者空闲满 10 分钟自动释放、管理员随时接管；只看画面不认领也不续期；本地模式恒不判、行为逐字节不变', where: 'browser/manager.ts 占用者 + browser/routes.ts 中间件' },
  { flag: 'logs.serverFiles', defaultForUser: 'refused', note: '服务器日志文件：公开模式婉拒', where: 'logs/routes.ts' },
  { flag: 'staticToken', defaultForUser: 'off', note: '静态令牌：公开模式禁用、强制登录', where: 'auth/service.ts AuthService.publicMode' },
  { flag: 'admin.mustChangePassword', defaultForUser: 'off', note: '内置管理员首登强制改密（改密即清掉明文初始密码文件）；本地桌面模式不打断', where: 'models/routes.ts GET /state + auth/accounts.ts updateUser' },
];

/**
 * 数据根敏感库这一层的开关位置（**一处可关**）：
 * engine/owlagent_engine/sensitive_paths.json 里的 `dataRootFilesEnabled`。
 * 置 false ＝ 后端 core/path-guard 与引擎 fsafety 同时不再把数据根里的账号库/会话库/凭据库判为敏感，
 * 口径回到 T102 之前（那时它们只有 models.json / .vault-key / .token 被焊死）。
 * ★ 这一层对**所有角色**生效（含本地桌面版管理员）——is_sensitive 是全局纯函数、不认角色；
 *   等价路径仍在：用户管理面板、代理设置、网络设置照旧可看可改，人用资源管理器打开文件也完全不受影响。
 */
export const DATA_ROOT_SENSITIVE_SWITCH =
  'engine/owlagent_engine/sensitive_paths.json → dataRootFilesEnabled';

/** README「安全先行」段与审计共用的一句话口径（改口径先改这里，README 跟着改）。 */
export const PUBLIC_MODE_READ_SCOPE_NOTE =
  '公开模式下普通同事读文件限于本人工作区、本人交付文件夹、本人上传暂存区与本人媒体目录；服务器数据根里的账号、会话、凭据等敏感库两端一律拒；管理员全权。';

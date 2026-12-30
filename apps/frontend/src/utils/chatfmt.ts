import { ui as uiText } from '../i18n/ui.js';
/**
 * 对话页展示格式化族（2026-08-23 从 ChatHome.vue 等价拆出·纯函数）：
 * 工具中文名/图标（TOOL_LABELS/TOOL_ICONS 映射）/ 工具运行中状态文案（toolStatus·长任务立预期）/
 * 技能置信度人话标签（skillConfLabel）/ http 链接判定（isHttpUrl）/ 计划步骤状态图标和说法（stepIcon/stepLabel）。
 * 模板与逻辑侧经 import 使用，行为逐字节零回归；独立单测见 test/chatfmt.test.ts。
 */
import { ICONS } from './icons';

const TOOL_LABELS: Record<string, string> = {
  web_search: '联网搜索',
  search_pro_dataset: '查专业数据集',
  doubao_search: '豆包搜索',
  web_fetch: '抓取网页',
  parse_video_link: '解析视频链接',
  clarify: '向你提问',
  load_rules: '查做事规则', // 2026-09-23 按需规则包
  consult_models: '多模型会诊',
  delegate_task: '子代理并行',
  deep_think: '循环深度思考',
  remember: '记住',
  update_profile: '更新你的档案',
  forget: '忘记',
  make_image: '生成图片',
  edit_image: '修改图片',
  make_video: '生成视频',
  showcase_animation: '示例三维动画',
  showcase_promo: '示例宣传片',
  probe_media: '读取媒体信息',
  trim_video: '处理音视频',
  rig_vehicle: '装配车轮与底盘',
  make_3d: '生成 3D 模型',
  propose_plans: '给方案',
  make_music: '生成音乐',
  make_speech: '合成语音',
  fetch_media_task: '取回成品',
  make_document: '生成文档',
  inspect_document: '文档质检',
  transform_document: '转换文档',
  merge_documents: '合并文档',
  split_document: '拆分文档',
  translate_pdf_keep_layout: '翻译 PDF',
  make_knowledge_base_doc: '汇编知识库',
  create_scheduled_task: '建定时任务',
  manage_todo: '管理待办',
  create_skill: '新增技能',
  add_to_knowledge: '存入知识库',
  search_knowledge: '查知识库', // 2026-09-21 干活中途查知识库
  read_knowledge_entry: '读知识库资料',
  organize_folder_to_knowledge: '整理资料入库',
  organize_materials: '整理资料',
  organize_chat_records: '整理聊天记录',
  cancel_knowledge_task: '取消整理',
  find_kp_contacts: '查决策人联系方式',
  list_dir: '查看目录',
  read_folder: '通读文件夹',
  read_file: '读取文件',
  search_files: '搜索文件',
  write_file: '保存文件',
  edit_file: '修改文件',
  edit_document: '编辑文档',
  copy_file: '复制文件',
  delete_file: '删除文件',
  send_file: '发送文件下载',
  coding_plan: '任务计划',
  rpa_list_flows: '查看流程',
  rpa_run_flow: '执行流程',
  rpa_generate_flow: '创建流程',
  rpa_analyze_failure: '诊断流程',
  rpa_run_status: '流程运行汇总',
  system_checkup: '系统体检',
  run_command: '执行命令',
  browser: '操控浏览器',
  harvest: '采集存档',
  video_comments: '抓取视频评论',
  list_windows: '看打开的窗口',
  list_elements: '认屏幕控件',
  deploy_local_model: '部署本地模型',
  cutout_image: '抠图',
  cutout_batch: '批量抠图',
  observe_screen: '看屏幕画面',
  operate_computer: '操作电脑',
  read_chat: '读聊天对话',
};
const TOOL_ICONS: Record<string, string> = {
  web_search: ICONS.browser,
  search_pro_dataset: ICONS.chart,
  doubao_search: ICONS.search,
  web_fetch: ICONS.search,
  parse_video_link: ICONS.film,
  deploy_local_model: ICONS.download,
  cutout_image: ICONS.scissors,
  cutout_batch: ICONS.scissors,
  clarify: ICONS.question,
  load_rules: ICONS.book,
  consult_models: ICONS.models,
  delegate_task: ICONS.group,
  deep_think: ICONS.expert,
  remember: ICONS.history,
  update_profile: ICONS.users,
  forget: ICONS.trash,
  make_image: ICONS.palette,
  edit_image: ICONS.edit,
  make_video: ICONS.studio,
  showcase_animation: ICONS.film,
  showcase_promo: ICONS.studio,
  probe_media: ICONS.search,
  trim_video: ICONS.scissors,
  rig_vehicle: ICONS.gear,
  make_3d: ICONS.cube,
  propose_plans: ICONS.todo,
  make_music: ICONS.audio,
  make_speech: ICONS.voice,
  fetch_media_task: ICONS.download,
  make_document: ICONS.files,
  inspect_document: ICONS.files,
  edit_document: ICONS.edit,
  transform_document: ICONS.convert,
  merge_documents: ICONS.link,
  split_document: ICONS.scissors,
  translate_pdf_keep_layout: ICONS.translate,
  make_knowledge_base_doc: ICONS.book,
  create_scheduled_task: ICONS.clock,
  manage_todo: ICONS.check,
  create_skill: ICONS.skill,
  add_to_knowledge: ICONS.book,
  search_knowledge: ICONS.search,
  read_knowledge_entry: ICONS.book,
  organize_folder_to_knowledge: ICONS.folder,
  organize_materials: ICONS.collect,
  organize_chat_records: ICONS.chat,
  cancel_knowledge_task: ICONS.stop,
  find_kp_contacts: ICONS.leads,
  list_dir: ICONS.folder,
  read_folder: ICONS.folder,
  read_file: ICONS.files,
  search_files: ICONS.search,
  write_file: ICONS.files,
  edit_file: ICONS.edit,
  copy_file: ICONS.copy,
  delete_file: ICONS.trash,
  send_file: ICONS.download,
  coding_plan: ICONS.todo,
  rpa_list_flows: ICONS.todo,
  rpa_run_flow: ICONS.play,
  rpa_generate_flow: ICONS.wrench,
  rpa_analyze_failure: ICONS.search,
  rpa_run_status: ICONS.chart,
  system_checkup: ICONS.wave,
  run_command: ICONS.terminal,
  browser: ICONS.browser,
  harvest: ICONS.collect,
  video_comments: ICONS.chat,
  list_windows: ICONS.window,
  list_elements: ICONS.target,
  observe_screen: ICONS.eye,
  operate_computer: ICONS.pointer,
  read_chat: ICONS.chat,
};
/** 名字里带这些词的外接工具用什么图标，排在前面的先认。 */
const ICON_GUESSES: Array<[words: string[], icon: string]> = [
  [['search', 'web'], ICONS.search],
  [['doc'], ICONS.files],
  [['code', 'write'], ICONS.edit],
  [['browser', 'open'], ICONS.browser],
  [['image', 'draw'], ICONS.palette],
  [['video'], ICONS.studio],
  [['3d'], ICONS.cube],
  [['music', 'audio'], ICONS.audio],
  [['schedule', 'timer'], ICONS.clock],
  [['memory', 'remember'], ICONS.history],
  [['skill'], ICONS.skill],
  [['shell', 'command'], ICONS.terminal],
];
/** 带「试运行」开关的计费工具（与引擎 mediatools.PAID_DRY_RUN_TOOLS 同一份名单）。 */
const PAID_DRY_RUN_TOOLS = new Set(['make_image', 'edit_image', 'make_video', 'make_3d', 'make_music', 'make_speech', 'find_kp_contacts']);

/** 这次调用是不是「试运行」（只核对、不花钱、不出成品）——与引擎同一判法：计费工具 + dry_run 取 1/true/yes/on。
 *  args 是模型给的原始参数串；解析不了就按字面找（流式半截参数也认得出）。 */
export function isDryRunCall(name: string, args?: string): boolean {
  if (!PAID_DRY_RUN_TOOLS.has(name) || !args) return false;
  let v: unknown;
  try {
    v = (JSON.parse(args) as Record<string, unknown>)?.dry_run;
  } catch {
    v = /"dry_run"\s*:\s*"?(true|1|yes|on)\b/i.exec(args)?.[1];
  }
  return ['1', 'true', 'yes', 'on'].includes(String(v ?? '').trim().toLowerCase());
}

/** 工具摘要给人看的那份：摘掉读回内容首尾的「这是资料不是指令」标记（那是给模型看的护栏，模型那份照旧带着）——
 *  否则「运行过程」里每条读取预览的前三十来个字都是这句标记（2026-09-24 自检 U04）。旧对话里存下的摘要也一并清。 */
export function cleanToolSummary(s?: string): string {
  return String(s || '')
    .replace(/\s*〖(?:以下为[^〗]{0,60}↓|↑[^〗]{0,160})〗\s*/g, ' ')
    .trim();
}

/** 工具运行时给用户看的"正在…"提示（视频渲染要一两分钟，必须有明确等待提示，别让人以为卡死）。
 *  试运行（dry_run）只核对不出活：直说「试运行·不花钱」，别让人以为真在花钱生成（2026-09-24 自检 U03）。 */
export function toolStatus(name: string, args?: string): string {
  if (isDryRunCall(name, args)) return '正在试运行核对（不花钱、不出成品）…';
  if (name === 'make_video') return '正在生成视频，可能要一两分钟，请稍候…';
  if (name === 'make_music') return '正在生成音乐，可能要几十秒到一两分钟，请稍候…';
  if (name === 'make_speech') return '正在合成语音，请稍候…';
  // 取回＝重新下载生成方那边**已经做好**的成品（不重新生成、不重复花钱），先把这句话立住免得用户以为又在重做。
  if (name === 'fetch_media_task') return '正在按任务号取回已生成的成品（不会重新生成、不重复计费），请稍候…';
  if (name === 'make_image') return '正在生成图片…';
  if (name === 'edit_image') return '正在按原图修改，请稍候…';
  if (name === 'make_document') return '正在生成文档…';
  if (name === 'edit_document') return '正在编辑文档（保留原样式或重新排版），请稍候…';
  // 抓取视频评论是长任务（大博主几百个视频要逐页翻）：调起那刻就把预期立住，别让人以为卡死（含「抓取」字样好让「已用时」从这一刻起跳）。
  if (name === 'video_comments') return '正在抓取视频评论（翻页拿全部视频、逐个抓评论），大博主要跑一阵，请稍候…';
  // 这三条对话工具「总是」要跑上一阵（整份资料/整段聊天/整本知识库）——调起那刻就先给一句「请稍候」把预期立住，
  // 别让人对着一个工具气泡干猜要等多久；且每句都含被 isTimedStatus 认住的词（归集/精炼/提炼·章节·编写），
  // 好让「已用时」从调起这一刻就开始跳（与 make_video 等媒体工具同一套路），而非干等到引擎第一条进度才亮。
  if (name === 'organize_materials') return '正在整理微信资料（归集、抽成文字稿），要跑一会儿，请稍候…';
  if (name === 'organize_chat_records') return '正在整理微信聊天记录（取钥解密、逐会话精炼成稿），可能要几分钟，请稍候…';
  if (name === 'make_knowledge_base_doc') return '正在汇编知识库（逐份提炼、规划章节、逐章编写成稿），可能要几分钟，请稍候…';
  // ★2026-07-05（#459）同一套路再补三条「总要跑一阵、且被 isTimedStatus 认作长阶段」的对话工具——它们此前也落进
  // return ''、调起到引擎第一条进度之间干挂着：多模型会诊（几个模型并行作答再综合）、PDF 就地翻译（大 / 扫描件要先
  // 载入判版式、再逐页翻或 OCR 叠字）、整篇文档逐段转换（先抽正文切段、再逐段翻 / 校对 / 润色）。每句都含被 isTimedStatus
  // 认住的词（会诊 / 翻译 PDF / 逐段），好让「已用时」从调起这一刻就跳；措辞刻意不写死「要几分钟」——小 PDF / 短文也可能很快、别过报。
  if (name === 'consult_models') return '正在多模型会诊（同时问几个大模型、再综合共识与分歧），请稍候…';
  // 子代理并行：要 spawn 多个子引擎并行跑子任务、各产中间稿再汇总——调起那刻立住预期（含「并行」好让已用时起跳）。
  if (name === 'delegate_task') return '正在派多个子代理并行处理子任务（各自产中间稿后汇总），可能要一两分钟，请稍候…';
  if (name === 'translate_pdf_keep_layout') return '正在翻译 PDF（保留原版式），请稍候…';
  if (name === 'transform_document') return '正在逐段转换整篇文档（整本翻译 / 校对 / 润色），请稍候…';
  return '';
}
// Status values are also used by the timer. Only localize known phrases at the display boundary.
const builtInProgress = new Set([
  ...Object.keys(TOOL_LABELS).map((key) => toolStatus(key)).filter(Boolean),
  '正在试运行核对（不花钱、不出成品）…',
  '继续生成中…',
]);
export function progressLabel(status: string): string {
  return builtInProgress.has(status) ? uiText(status) : status;
}

export function toolLabel(name: string): string {
  return Object.hasOwn(TOOL_LABELS, name) ? uiText(TOOL_LABELS[name]) : name;
}
/** 工具图标（线条图形，用 v-html 放进页面）。返回的永远是上面写死的图形，工具名只拿来查表。
 *  表里没有的多半是外接工具，按名字猜个大类，猜不出给扳手。 */
export function toolIcon(name: string): string {
  if (Object.hasOwn(TOOL_ICONS, name)) return TOOL_ICONS[name];
  const n = (name || '').toLowerCase();
  return ICON_GUESSES.find(([words]) => words.some((w) => n.includes(w)))?.[1] || ICONS.wrench;
}

/** 技能徽章的计数（2026-09-24 自检 P05/U05）：有只列名字的就写清「3 条全文 + 13 条只列名字」——此前一律报「16」，
 *  看着像 16 条全文都塞给了 AI，其实多数只列了名字、AI 要用时才取全文。没有只列名字的照旧只报总数（零回归）。 */
export function skillsCountText(list?: Array<{ nameOnly?: boolean }>): string {
  const all = list?.length || 0;
  const names = (list || []).filter((s) => s.nameOnly).length;
  return names ? uiText('{0} 条全文 + {1} 条只列名字', [all - names, names]) : String(all);
}

/** 自动触发「置信度」档位 → 人话标签（开发文档 §五「判定…输出置信度与一句话理由」）：让用户一眼知道"系统有多确定该用它"。
 *  high=高度相关（强命中）、medium=相关（命中）、pinned=常驻（本轮没真命中、只因置顶恒在）、low=弱相关。空/未知→不显示。 */
export function skillConfLabel(c?: string): string {
  return c === 'high' ? uiText('高度相关') : c === 'medium' ? uiText('相关') : c === 'pinned' ? uiText('常驻') : c === 'low' ? uiText('弱相关') : '';
}

/** 联网来源是否为可点开的 http(s) 链接（用户主动点击在新标签打开；非自动跳转）。 */
export function isHttpUrl(s: string): boolean {
  return /^https?:\/\//i.test((s || '').trim());
}

/** 步骤状态图标（进度面板用）。unchecked＝运行收尾时仍未收口、后端落定的「未完成·需核对」（OA-20260819-01）。 */
const STEP_ICONS: Record<string, string> = { done: ICONS.check, doing: ICONS.convert, failed: ICONS.close, skip: ICONS.skip, unchecked: ICONS.warn };
export const stepIcon = (status: string): string => (Object.hasOwn(STEP_ICONS, status) ? STEP_ICONS[status] : ICONS.clock);
/** 步骤状态的说法：图标的读屏名字和悬停提示。 */
const STEP_LABELS: Record<string, string> = { get done() { return uiText('完成'); }, get failed() { return uiText('失败'); }, get doing() { return uiText('进行中'); }, get unchecked() { return uiText('待核对'); }, get skip() { return uiText('跳过'); } };
export const stepLabel = (status: string): string => (Object.hasOwn(STEP_LABELS, status) ? STEP_LABELS[status] : uiText('等待执行'));

// —— 2026-08-24 第二批随迁（ChatHome 等价拆出·同为展示/逻辑纯函数）：任务分类标签 / 北京时间生成时间 /
//    素材分类计数 / 步骤耗时 / 子代理总耗时 / 失败置顶 / 下载卡同名去重 / 工作台聚合判定·标题·标题行 / 计划冻结总耗时。 ——
import { fmtElapsed } from './timedStatus';
import { changeCount } from './changeLedger';
import type { ViewMessage } from './conversation';

export function classifyTask(userText: string): string {
  const t = userText; // 已小写；中文不受 toLowerCase 影响
  if (/ppt|幻灯|演示文/.test(t)) return '做 PPT';
  if (/excel|表格|报表/.test(t)) return '做表格';
  if (/word|文档|整理|纪要|会议记录|报告|总结|逐字稿/.test(t)) return '整理文档';
  if (/音频|录音|转写|视频|字幕/.test(t)) return '音视频';
  if (/线索|查一|查下|查个|搜索|联网|资料|检索/.test(t)) return '查线索';
  if (/配图|海报|画一|画个|生成图|图片|插画/.test(t)) return '生成图片';
  return '其它';
}

/** 对话与通道记录共用的中文字数。流式更新直接显示整数，不插入千分位。 */
export function fmtCount(n: number): string {
  return String(n);
}

/**
 * 这段回复正文里有没有 Markdown 表格（有就同时给「导出 Excel」——表格导出成 Word 会退化成文字表，Excel 才是真表格）。
 * 对话页与外部通道记录页共用这一份判据，口径与引擎导出 Excel 认表格一致（engine/owlagent_engine/docgen_xlsx.py
 * _parse_xlsx_sections + docgen._is_table_sep）：表头行含竖线、下一行是分隔行（去掉两侧竖线后只剩 - : | 空格且至少一个 -），
 * 表头带外侧竖线、或分隔行里带竖线的无边框表都算；标题行不算；成对代码围栏里的不算。
 * 2026-09-17 修：此前的判据只认「只有一列」的分隔行（| --- |），两列以上的常见表格（| --- | --- |）一律认不出，按钮几乎从不出现。
 * 按正文记住结论（有界、最近最少用的先丢）：列表每刷新一次都会给每条已完成回复问一遍，正文没变就不再整段扫描。
 * 只有已完成的回复会问到它（按钮栏生成完才出现），正在出字那条不会把缓存冲掉。
 */
function isTableSepLine(line: string): boolean {
  const s = line.trim().replace(/^\|+|\|+$/g, '');
  return !!s && /^[-:| ]+$/.test(s) && s.includes('-');
}
function scanMarkdownTable(c: string): boolean {
  const lines = c.replace(/\r\n?/g, '\n').split('\n');
  const honorFences = lines.filter((l) => l.trim().startsWith('```')).length % 2 === 0; // 落单的 ``` 不进代码态（同引擎）
  let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    if (s.startsWith('```')) {
      if (honorFences) inCode = !inCode;
      continue;
    }
    if (inCode || !s || /^#{1,6}\s+/.test(s)) continue;
    const next = lines[i + 1] ?? '';
    if (s.includes('|') && isTableSepLine(next) && (s.startsWith('|') || next.includes('|'))) return true;
  }
  return false;
}
const TABLE_CHECK_CACHE_MAX = 300;
const tableCheckCache = new Map<string, boolean>();
export function hasMarkdownTableText(text: string): boolean {
  const c = text || '';
  const hit = tableCheckCache.get(c);
  if (hit !== undefined) {
    tableCheckCache.delete(c);
    tableCheckCache.set(c, hit); // 挪到末尾＝最近用过
    return hit;
  }
  const yes = scanMarkdownTable(c);
  tableCheckCache.set(c, yes);
  if (tableCheckCache.size > TABLE_CHECK_CACHE_MAX) {
    const oldest = tableCheckCache.keys().next().value; // 插入序第一个＝最久没用
    if (oldest !== undefined) tableCheckCache.delete(oldest);
  }
  return yes;
}

/** 生成时间（北京时间，到秒）。 */
export function fmtTime(at?: number): string {
  if (!at) return '';
  const d = new Date(at + 8 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

export function mediaKindText(byKind: Record<string, number> | undefined, total: number): string {
  if (!byKind || !Object.keys(byKind).length) return uiText('生成素材 {0} 个', [total]);
  const names: Record<string, string> = { image: uiText('图'), audio: uiText('音'), video: uiText('视频') };
  return (uiText('素材') + ' ') + Object.entries(byKind).map(([k, n]) => `${names[k] || k} ${n}`).join(' · ');
}

// ② 步骤耗时显示（用户 2026-08-01）：doing 步骤显示「已 N 分钟」
export function elapsedText(since: number): string {
  const mins = Math.max(1, Math.round((Date.now() / 1000 - Number(since)) / 60));
  return mins >= 60 ? uiText('已 {0} 小时 {1} 分钟', [Math.floor(mins / 60), mins % 60]) : uiText('已 {0} 分钟', [mins]);
}

export function delegateTotalElapsed(m: ViewMessage): string {
  const ts = m.delegateProgress || [];
  if (!ts.length || ts.some((t) => t.status === 'doing')) return '';
  const es = ts.map((t) => t.elapsed).filter((e): e is number => typeof e === 'number' && e > 0);
  if (!es.length) return '';
  return fmtElapsed(Math.max(...es) * 1000);
}

// ① 终端卡失败置顶（用户 2026-08-01）：验收先看失败——非零退出码的命令排最前，原相对顺序不动
export function failedFirst<T extends { code: number }>(runs: T[]): T[] {
  return [...runs].sort((a, b) => (a.code !== 0 ? 0 : 1) - (b.code !== 0 ? 0 : 1));
}

// 终端卡一条命令一行（2026-09-26 用户：云端「终端 · 13 条命令挤在一起看不清了」）：失败的默认展开、成功的默认收起，点那一行切换
export function shellOpen(r: { code: number; open?: boolean }): boolean {
  return r.open ?? r.code !== 0;
}

export function shellFailCount(runs: Array<{ code: number }>): number {
  return runs.filter((r) => r.code !== 0).length;
}

/** 文件卡片和侧栏使用同一个下载名。 */
export function documentName(d: { name: string; ext?: string }): string {
  return d.ext && !d.name.toLowerCase().endsWith('.' + d.ext.toLowerCase()) ? d.name + '.' + d.ext : d.name;
}

export function hasWorkFailure(m: ViewMessage): boolean {
  return !!(m.shellRuns?.some(r => r.code !== 0) || m.codingVerify?.ok === false ||
    m.codingSummary?.failed || m.codingPlan?.some(s => s.status === 'failed') ||
    m.delegateProgress?.some(t => t.status === 'failed'));
}

export function needsReview(m: ViewMessage, generating = false): boolean {
  return hasWorkFailure(m) || !!m.codingPlan?.some(s => effectivePlanStatus(s.status, generating) === 'unchecked');
}

/** 同一条回复中的同名文件保留最后一次生成的版本。 */
export function displayDocs(m: ViewMessage): NonNullable<ViewMessage['docs']> {
  const docs = m.docs || [];
  const lastIdx = new Map<string, number>();
  docs.forEach((d, i) => lastIdx.set(documentName(d), i));
  return docs.filter((d, i) => lastIdx.get(documentName(d)) === i);
}

export function shouldShowEmptyNote(m: ViewMessage, generating: boolean): boolean {
  return !generating && !m.content && !m.status && !m.pending
    && !m.images?.length && !m.videos?.length && !m.docs?.length
    && !m.tools?.length && !m.filesChanged?.length && !m.shellRuns?.length
    && !m.delegateProgress?.length && !m.plans && !m.confirm;
}

// ③ 工作台聚合卡（用户 2026-08-01）：三卡（计划/改动/终端）收进一个可折叠容器
export function hasWorkbench(m: ViewMessage): boolean {
  return !!(m.codingSummary || m.codingPlan?.length || m.codingVerify?.cmd || m.delegateProgress?.length ||
    m.filesChanged?.length || m.shellRuns?.length);
}
// 2026-08-14 工作台标题按「是否真编程任务」定，不再看「有没有文件改动」——
//   办公任务（整理文档/改表格）也会产文件改动，一见改动就叫「编程工作台」名不符实（用户真机点出）。
//   判据用**后端的编程意图识别**（m.coding.signal，按用户原话判定、不受技能词污染、不靠模型自觉传 kind）：
//   有 signal＝真编程任务才叫「编程工作台」；没有（办公/文档/表格任务）一律「任务工作台」。
export function workbenchTitle(m: ViewMessage): string {
  return (m.coding && m.coding.signal) ? uiText('编程工作台') : uiText('任务工作台');
}
export function workbenchMeta(m: ViewMessage, generating = false): string {
  const parts: string[] = [];
  if (m.codingPlan && m.codingPlan.length) {
    const done = m.codingPlan.filter((s) => s.status === 'done').length;
    const unchecked = m.codingPlan.filter((s) => effectivePlanStatus(s.status, generating) === 'unchecked').length;
    parts.push(uiText('计划 {0}/{1} 步{2}', [done, m.codingPlan.length, unchecked ? `（${unchecked} 步需核对）` : ''])); // 需核对＝收尾时仍未收口，如实亮出不凑 6/6
  }
  const changes = changeCount(m);
  if (changes) parts.push(uiText('改动 {0} 个文件', [changes]));
  if (m.shellRuns && m.shellRuns.length) {
    const bad = m.shellRuns.filter((r) => r.code !== 0).length;
    parts.push(uiText('命令 {0} 条{1}', [m.shellRuns.length, bad ? `（${bad} 条失败）` : '']));
  }
  return parts.join(' · ');
}

/** 计划卡的冻结总耗时（黑盒 OA-20260819-01）：运行收尾落了 ended_at 才有——
 *  「共用时 X」两端都是持久化终态，刷新/切换会话后照原样显示、绝不重新计时。还在跑（无 ended_at）→ 不显示。 */
export function planFrozenElapsed(m: ViewMessage): string {
  if (!m.codingPlanEndedAt || !m.codingPlanStartedAt) return '';
  const sec = m.codingPlanEndedAt - m.codingPlanStartedAt;
  if (!Number.isFinite(sec) || sec < 0) return '';
  if (sec < 3600) return fmtElapsed(sec * 1000);
  const days = Math.floor(sec / 86400);
  return (days ? days + uiText('天') : '') + Math.floor(sec % 86400 / 3600) + uiText('小时') + Math.floor(sec % 3600 / 60) + uiText('分');
}

/**
 * 2026-10-19（审查 P1-4）：**收尾未收口的安全网**（纯函数·显示层）。
 * 病根：后端本该在收尾时把 doing/pending 落成 unchecked，实测有一条路径没落上，计划卡于是永远转圈。
 * 口径：只在「这条消息已经不在生成中」时才降级——生成中一律原样（还在干就是还在干）；
 *   只动 doing/pending，done/failed/skip 一个都不碰；数据一个字节不改，后端修好后自然不再触发。
 */
export function effectivePlanStatus(status: string, generating: boolean): string {
  if (!generating && (status === 'doing' || status === 'pending')) return 'unchecked';
  return status;
}

/** 与 effectivePlanStatus 配套的注释：降级成 unchecked 且原本没写 note 时补一句「未完成·需核对」。 */
export function effectivePlanNote(status: string, note: string | undefined, generating: boolean): string {
  const eff = effectivePlanStatus(status, generating);
  if (eff === 'unchecked' && !String(note || '').trim()) return uiText('未完成·需核对');
  return String(note || '');
}

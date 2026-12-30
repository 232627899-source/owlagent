/**
 * 工具/插件纳管·权威目录（用户 2026-07-04·#437）：把引擎内置的**全部**工具都罗列出来，按「用户看得懂的能力单元」
 * 分组，供插件页展示、按角色开关、恢复出厂。
 *
 * 设计要点（安全先行·只减不增）：
 *  1) 目录是**权威静态清单**——每个能力单元（unit）映射到 1 个或多个引擎工具真名（engine tool id）。前端只认 unit，
 *     后端把「某角色关掉的 unit」摊平成一串引擎工具真名（disabled_tools）随 payload 下发；引擎把这些真名从**暴露给
 *     模型的工具清单**里剔除（tools.py set_disabled_tools）。
 *  2) 只做减法：关一个工具 = 让它更少暴露，绝不放开任何被授权门（allow_*）/媒体配置关着的高危/未配工具。
 *     故这套「按角色开关」在网页对话、外部通道、定时任务三处都能安全套用（无人值守处也只会让工具更少）。
 *  3) 覆盖完整：CATALOG 必须覆盖 tools.py TOOLS 里的每一个工具（有门禁测试兜底：漏了一个就红灯提醒同步）。
 *     动态 MCP 工具不在此静态目录内——它们由「MCP 服务」面板单独管理（用户启用哪个 server 就暴露哪些外部工具）。
 */

/** 风险档：safe 安全常用 / medium 涉及隐私或外部计费（看本机文件·看屏幕·查线索）/ high 高危（改删文件·操作电脑·运行命令·操作浏览器）。 */
export type ToolRisk = 'safe' | 'medium' | 'high';

export interface ToolUnit {
  /** 稳定单元 id（前端存「关掉了哪些」用这个；绝不可随便改，改了老配置会对不上）。 */
  id: string;
  /** 中文能力名（如「制作文档」「操作电脑」）。 */
  label: string;
  /** 一句话中文说明（面向不懂技术的用户）。 */
  desc: string;
  /** 分组（插件页按这个把能力归类展示）。 */
  category: string;
  /** 风险档（UI 给高危单元标醒目徽章）。 */
  risk: ToolRisk;
  /** 该单元映射到的引擎工具真名（关掉此单元＝把这些名字都塞进 disabled_tools）。 */
  tools: string[];
  /** RWR-S03 能力声明：该单元需要的资源段（fs=文件 / net=网络 / proc=子进程）——供能力授予与审计展示。 */
  caps?: string[];
}

/**
 * 权威能力目录（覆盖 tools.py 全部内置工具）。顺序＝插件页展示顺序（同类相邻、越安全越靠前）。
 */
export const TOOL_CATALOG: ToolUnit[] = [
  // ── 文档处理 ──
  { id: 'doc_make', label: '制作文档', desc: '生成 Word / Excel / PPT 等文档', category: '文档处理', risk: 'safe', tools: ['make_document'] },
  { id: 'doc_inspect', label: '文档渲染质检', desc: '只读检查 Word / PPT 的实际页数、目录页码、空白页、字号与文字和 LOGO 的辨识度', category: '文档处理', risk: 'medium', tools: ['inspect_document'], caps: ['fs'] },
  { id: 'doc_transform', label: '转换改写文档', desc: '把已有文档转换格式或改写重排', category: '文档处理', risk: 'safe', tools: ['transform_document'] },
  { id: 'doc_merge', label: '合并多份文档', desc: '把多份同类型文档合并成一份（Excel 汇总 / PDF 拼一册 / Word 拼一份）', category: '文档处理', risk: 'safe', tools: ['merge_documents'] },
  { id: 'doc_split', label: '拆分文档', desc: '把一份大文档拆成多份（Excel 按列分组拆 / PDF 按页拆 / Word 按章节拆）', category: '文档处理', risk: 'safe', tools: ['split_document'] },
  { id: 'pdf_translate', label: '翻译 PDF（保留版式）', desc: '把 PDF 翻译成中文并原样保留图片排版', category: '文档处理', risk: 'safe', tools: ['translate_pdf_keep_layout'] },

  // ── 知识库整理 ──
  { id: 'kb_compile', label: '汇编知识库文档', desc: '把资料分章扩写成销售 / 产品 / 服务知识库长文', category: '知识库整理', risk: 'safe', tools: ['make_knowledge_base_doc'] },
  { id: 'knowledge_search', label: '干活中途查知识库', desc: 'AI 写到一半发现要另一份资料时，自己去查你的知识库、按条读原文（只读·与开头预取同一份检索）', category: '知识库整理', risk: 'safe', tools: ['search_knowledge', 'read_knowledge_entry'] },
  { id: 'knowledge_add', label: '存入知识库', desc: '把内容或本机文件夹整理进你的知识库', category: '知识库整理', risk: 'medium', tools: ['add_to_knowledge', 'organize_folder_to_knowledge', 'cancel_knowledge_task'] },
  { id: 'wechat_chat_organize', label: '整理微信聊天记录', desc: '把微信聊天记录整理成 Word 档案', category: '知识库整理', risk: 'safe', tools: ['organize_chat_records'], caps: ['proc'] },
  { id: 'wechat_materials_organize', label: '整理微信资料', desc: '归集硬盘上的微信明文资料并分类去重', category: '知识库整理', risk: 'safe', tools: ['organize_materials'], caps: ['proc'] },

  // ── 媒体生成 ──
  { id: 'media_image', label: '生成图片', desc: '按描述作图（需先配好生图模型）', category: '媒体生成', risk: 'safe', tools: ['make_image'] },
  { id: 'media_image_edit', label: '修改图片', desc: '按对话里的原图改图：换背景/改局部/改文字，点名不变的部分不重绘', category: '媒体生成', risk: 'safe', tools: ['edit_image'] },
  { id: 'local_model_deploy', label: '部署本地模型', desc: '经 Ollama 下载并登记本地大模型（自部署·免密钥）', category: '媒体生成', risk: 'medium', tools: ['deploy_local_model'], caps: ['proc'] },
  { id: 'image_cutout', label: '抠图', desc: '把对话里最近一张图抠成透明背景（免配置）', category: '媒体生成', risk: 'safe', tools: ['cutout_image'] },
  { id: 'image_cutout_batch', label: '批量抠图', desc: '把一个文件夹的图片全抠成透明背景（存「抠图」子夹）', category: '媒体生成', risk: 'medium', tools: ['cutout_batch'] },
  { id: 'media_video', label: '生成视频', desc: '文生视频 / 图生视频（需先配好视频模型）', category: '媒体生成', risk: 'safe', tools: ['make_video'] },
  { id: 'showcase_animation', label: '三维动画（需外部素材包）', desc: '给一个机器人型号和参数表，用内置的渲染内核做整套产品资料：CAD 图、二维图、效果图、三维模型、三维动画、参数表、方案 PPT、说明，也可以只做其中一样；另能做剧情片。预览自检无误后自动渲染出成片', category: '媒体生成', risk: 'medium', tools: ['showcase_animation'], caps: ['fs', 'proc'] },
  { id: 'showcase_promo', label: '宣传片（需外部模板）', desc: '使用中英文宣传模板、官方参考成片复用、素材登记、环境检查与宣传片生成（仅明确选择示例模板时启用）', category: '媒体生成', risk: 'medium', tools: ['showcase_promo'], caps: ['fs', 'proc'] },
  { id: 'media_3d', label: '生成 3D 模型', desc: '按文字或参考图生成三维模型。需要在模型配置中分配三维模型', category: '媒体生成', risk: 'safe', tools: ['make_3d'] },
  { id: 'media_rig', label: '车轮与底盘', desc: '装配工业车辆 GLB，检查轮组和底盘，在本机拍摄直行或转弯动画', category: '媒体生成', risk: 'medium', tools: ['rig_vehicle'], caps: ['fs', 'proc'] },
  { id: 'media_music', label: '生成音乐', desc: '按主题作曲或写歌，可指定配乐时长。需要配置音乐模型', category: '媒体生成', risk: 'safe', tools: ['make_music'] },
  { id: 'media_speech', label: '生成语音 / 朗读', desc: '把文字合成语音朗读（需先配好语音模型）', category: '媒体生成', risk: 'safe', tools: ['make_speech'] },
  { id: 'media_fetch_task', label: '取回媒体成品', desc: '按任务号把「已生成但没下载回来」的图/视频/语音/音乐取回（不重新生成、不重复花钱）', category: '媒体生成', risk: 'safe', tools: ['fetch_media_task'] },
  { id: 'media_process', label: '音视频处理', desc: '拼接镜头、添加转场和字幕、调整配乐时长与音量，检查主体入镜并保留原件', category: '媒体生成', risk: 'medium', tools: ['probe_media', 'trim_video'], caps: ['fs', 'proc'] },

  // ── 联网与检索 ──
  { id: 'web_search', label: '联网搜索', desc: '上网搜索最新信息', category: '联网与检索', risk: 'safe', tools: ['web_search'], caps: ['net'] },
  { id: 'search_pro_dataset', label: '查专业数据集', desc: '遇证券 / 财务 / 工商 / 风险 / 学术等专业问题，到火山方舟套餐的专业数据集检索权威数据（需先配套餐密钥）', category: '联网与检索', risk: 'safe', tools: ['search_pro_dataset'], caps: ['net'] },
  { id: 'doubao_search', label: '豆包联网搜索', desc: '需要最新资料 / 实时信息时，用火山方舟套餐的豆包搜索联网检索、带回标题链接摘要（需先配套餐密钥）', category: '联网与检索', risk: 'safe', tools: ['doubao_search'], caps: ['net'] },
  { id: 'web_fetch', label: '抓取网页内容', desc: '打开网页读取其中的正文内容', category: '联网与检索', risk: 'safe', tools: ['web_fetch'], caps: ['net'] },
  { id: 'video_link_parse', label: '解析短视频链接', desc: '解析抖音 / 快手等短视频分享链接', category: '联网与检索', risk: 'safe', tools: ['parse_video_link'], caps: ['net'] },
  { id: 'leads', label: '查客户线索', desc: '按行业地区查企业老板 / 关键人联系方式（走计费接口）', category: '联网与检索', risk: 'medium', tools: ['find_kp_contacts'] },

  // ── 操作浏览器 ──
  { id: 'browser', label: '操作浏览器', desc: '让 AI 打开内置浏览器点选、翻页、成批采集网页；抓抖音/快手博主全部视频评论走确定性快车道（摸清接口→游标翻页→按评论 id 去重→逐视频落 md→汇总成 Word）', category: '操作浏览器', risk: 'high', tools: ['browser', 'harvest', 'video_comments'], caps: ['net', 'proc'] },

  // ── 本机文件 ──
  { id: 'file_send', label: '发送文件下载', desc: '把脚本 / 工具刚产出、躺在对话工作区里的文件发给你下载', category: '本机文件', risk: 'safe', tools: ['send_file'] },
  { id: 'file_read', label: '读取本机文件', desc: '列目录、读文件、搜文件内容（只看不改）', category: '本机文件', risk: 'medium', tools: ['list_dir', 'read_file', 'search_files', 'read_folder'], caps: ['fs'] },
  { id: 'file_write', label: '写改删本机文件', desc: '新建 / 修改 / 复制 / 删除本机文件，以及编辑已有 Word/Excel/PPT/PDF/文本文档（增删改重排）', category: '本机文件', risk: 'high', tools: ['write_file', 'edit_file', 'edit_document', 'copy_file', 'delete_file'], caps: ['fs'] },

  // ── 操作电脑与命令 ──
  { id: 'screen_read', label: '看屏幕 · 认窗口', desc: '看屏幕、认窗口和控件、读聊天窗（只看不动手）', category: '操作电脑与命令', risk: 'medium', tools: ['list_windows', 'list_elements', 'observe_screen', 'read_chat'] },
  { id: 'operate_computer', label: '操作电脑', desc: '真替你点击 / 打字 / 按键操作电脑', category: '操作电脑与命令', risk: 'high', tools: ['operate_computer'] },
  { id: 'run_command', label: '运行命令', desc: '在本机运行命令行 / 跑代码（编程能力）', category: '操作电脑与命令', risk: 'high', tools: ['run_command'], caps: ['proc'] },

  // ── 助手与自动化 ──
  { id: 'task_plan', label: '任务计划卡', desc: '多步任务（编程/办公通用）挂出可见的步骤计划并实时更新进度', category: '助手与自动化', risk: 'safe', tools: ['coding_plan'] },
  { id: 'memory', label: '记忆与待办', desc: '记住关于你的事实与偏好、帮你记待办', category: '助手与自动化', risk: 'safe', tools: ['remember', 'update_profile', 'forget', 'manage_todo'] },
  { id: 'scheduling', label: '自建定时任务', desc: '让 AI 按你的话主动建定时任务', category: '助手与自动化', risk: 'safe', tools: ['create_scheduled_task'] },
  { id: 'skill_creation', label: '自建技能', desc: '让 AI 把常用工作流沉淀成可复用技能', category: '助手与自动化', risk: 'safe', tools: ['create_skill'] },
  { id: 'consult_models', label: '多模型会诊', desc: '同一问题多个模型交叉会诊后给更稳的答案', category: '助手与自动化', risk: 'safe', tools: ['consult_models'] },
  { id: 'delegate_task', label: '子代理并行', desc: '把多个相互独立的子任务派给子代理并行处理、各自产中间稿后汇总成你要的成品格式', category: '助手与自动化', risk: 'safe', tools: ['delegate_task'] },
  { id: 'clarify', label: '追问澄清', desc: '需求不清时先反问一句把话问明白', category: '助手与自动化', risk: 'safe', tools: ['clarify'] },
  { id: 'rules_load', label: '按需查做事规则', desc: '做 PPT、设计海报、批量抓取、编程这类活时，AI 自己调出那一类的详细做法再动手（只读·和话题相关的系统会自动附上）', category: '助手与自动化', risk: 'safe', tools: ['load_rules'] },
  { id: 'plans', label: '方案选择', desc: '复杂且需求不明确的任务，先给三个方案（含推荐）让你点选后再执行，30 秒不选自动执行推荐方案', category: '助手与自动化', risk: 'safe', tools: ['propose_plans'] },
  { id: 'rpa_run', label: '执行 RPA 流程', desc: '在对话里直接跑已有流程（逐步真做·可带变量·未授权动作如实失败）', category: '助手与自动化', risk: 'medium', tools: ['rpa_run_flow'] },
  { id: 'rpa_manage', label: '查看 / 创建 / 诊断 RPA 流程', desc: '列出流程、按描述生成流程草稿、取失败账分析原因给修复建议', category: '助手与自动化', risk: 'safe', tools: ['rpa_list_flows', 'rpa_generate_flow', 'rpa_analyze_failure', 'rpa_run_status'] },
  { id: 'system_checkup', label: '系统体检', desc: '管理员让 AI 自检或查系统状态时，一次看清版本与最近修了什么、运行状况、近几天报错、各模型快慢、数据健康（只读·不改任何东西）', category: '助手与自动化', risk: 'safe', tools: ['system_checkup'] },
];

/** 所有合法单元 id 的集合（校验前端传来的 id 用，未知 id 一律忽略）。 */
const UNIT_IDS = new Set(TOOL_CATALOG.map((u) => u.id));

/** 单元 id → 该单元包含的引擎工具真名。 */
const UNIT_TO_TOOLS = new Map(TOOL_CATALOG.map((u) => [u.id, u.tools] as const));

/** 目录里出现过的**全部**引擎工具真名（去重）。门禁用它比对 tools.py，确保无遗漏、无编造。 */
export function allCatalogToolIds(): string[] {
  const out = new Set<string>();
  for (const u of TOOL_CATALOG) for (const t of u.tools) out.add(t);
  return [...out];
}

/** 只保留合法、去重后的单元 id 列表（丢弃未知 / 非串）。 */
export function sanitizeUnitIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return [];
  const out: string[] = [];
  for (const x of ids) {
    if (typeof x === 'string' && UNIT_IDS.has(x) && !out.includes(x)) out.push(x);
  }
  return out;
}

/**
 * 把「关掉的能力单元 id」摊平成一串**引擎工具真名**（disabled_tools 用）。
 * 未知 id 自动忽略；去重。空进空出（零回归）。
 */
export function unitsToEngineTools(disabledUnitIds: unknown): string[] {
  const ids = sanitizeUnitIds(disabledUnitIds);
  const out = new Set<string>();
  for (const id of ids) {
    for (const t of UNIT_TO_TOOLS.get(id) || []) out.add(t);
  }
  return [...out];
}

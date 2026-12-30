/**
 * 工具·说明书 + 可调安全参数（用户 2026-07-05·#438 Part C）。
 *
 * 用户要「管理员点开每个工具，能看到它运行的所有逻辑和具体运作过程，能编辑提示词 / 参数，能恢复出厂」，
 * 前提是**不能把现有工具改坏**（出厂设置都是用户调好的）。故本模块分两层：
 *
 *   ① 运作过程（steps）——**每个**能力单元都写一段面向不懂技术用户的诚实说明，管理员一点「编辑」就看得到。
 *   ② 可调安全参数（knobs）——只对「怎么填都不会把版面 / 生成搞坏」的项开放：
 *        · 制作文档 make_document：默认中文字体、Word 标题三级配色（纯字体 / 纯颜色，绝不碰确定性排版 / 字号 / 密度）。
 *        · 生成图片 make_image：每张图追加的统一风格·画质要求、简易生图模型的描述字数上限（夹在安全区间）。
 *      其余工具的关键参数（PPT 字号 / 版式 / 23 套主题、各类确定性流水线）**刻意不开放**——诚实标注「已锁定」，
 *      而不是假装能改。这既满足「能看运作过程 + 能调安全项 + 能恢复出厂」，又守住「绝不改坏」。
 *
 * 安全边界：knob 只是「出厂参数覆盖」，全局一份（管理员为所有人重调工具的出厂表现，非按角色）。所有值都在
 * 后端 + 引擎两侧各校验一遍（hex / 字数 / 范围），脏值一律丢回出厂；缺省 / 没调 → 逐字节零回归。
 */

/** knob 类型：color 六位十六进制颜色 / font 字体名 / text 一段文本 / int 整数（带上下限）。 */
export type KnobKind = 'color' | 'font' | 'text' | 'int';

export interface ToolKnob {
  /** 稳定键（存储 + 前端绑定用；绝不可改，改了老配置对不上）。 */
  key: string;
  /** 中文名。 */
  label: string;
  /** 一句话中文说明（面向不懂技术的用户）。 */
  desc: string;
  /** 类型。 */
  kind: KnobKind;
  /** 落进引擎负载的路径（点分；默认＝key）。如 Word 二级标题色 key=word_h2、path=word.h2。 */
  path?: string;
  /** 出厂默认（展示 + 「恢复出厂」预览）。 */
  factory: string | number;
  /** int 下限。 */
  min?: number;
  /** int 上限 / text·font 字数上限。 */
  max?: number;
}

export interface ToolSpec {
  /** 运作过程（产品语言·诚实·3~5 句）。 */
  steps: string[];
  /** 有可调项时＝这些 knob 落到哪个引擎工具真名（make_document / make_image）。 */
  engineTool?: string;
  /** 可调安全参数（空＝此工具无可调项）。 */
  knobs: ToolKnob[];
  /** 无可调项时的诚实说明（为什么不开放改）。 */
  locked?: string;
}

/** 无可调项工具的统一诚实说明（不假装能改·守「绝不改坏」）。 */
const LOCKED =
  '这个工具的运行参数已经调试好并锁定，以保证稳定可靠、不被改坏，暂不开放修改。你可以在上方查看它完整的运作过程。';

/** 制作文档的可调项：默认中文字体 + Word 标题三级配色（纯安全项）。 */
const DOC_KNOBS: ToolKnob[] = [
  {
    key: 'font',
    label: '默认中文字体',
    desc: '生成 Word / Excel / PPT 时标题与正文使用的中文字体；留空＝用出厂默认字体。',
    kind: 'font',
    factory: 'Noto Sans SC Light',
    max: 60,
  },
  {
    key: 'word_h1',
    label: 'Word 一级标题颜色',
    desc: '仅影响 Word 文档一级标题（及整篇大标题）的颜色；Excel / PPT 不受影响。',
    kind: 'color',
    path: 'word.h1',
    factory: '1F3864',
  },
  {
    key: 'word_h2',
    label: 'Word 二级标题颜色',
    desc: '仅影响 Word 文档二级标题的颜色；Excel / PPT 不受影响。',
    kind: 'color',
    path: 'word.h2',
    factory: '1E4A92',
  },
  {
    key: 'word_h3',
    label: 'Word 三级标题颜色',
    desc: '仅影响 Word 文档三级标题的颜色；Excel / PPT 不受影响。',
    kind: 'color',
    path: 'word.h3',
    factory: 'C8951A',
  },
];

/** 生成图片的可调项：统一风格追加语。 */
const IMAGE_KNOBS: ToolKnob[] = [
  {
    key: 'style_suffix',
    label: '统一出图风格 / 画质要求',
    desc: '每张图在 AI 写好的画面描述之后，统一追加的风格或画质要求；留空＝不追加。',
    kind: 'text',
    factory: '',
    max: 2000,
  },
];

/**
 * 每个能力单元的说明书（key＝catalog.ts 的 unit id）。运作过程人人（管理员）看得懂；knob 只在两处安全工具开放。
 */
export const TOOL_SPECS: Record<string, ToolSpec> = {
  // ── 文档处理 ──
  doc_make: {
    steps: [
      '你说要什么文档，AI 先把内容理清楚、列好条理。',
      '按 Word / Excel / PPT 各自的专业排版规则排成成品（标题分级、表格、页眉页脚等）。',
      'PPT 会按内容自动挑深浅主题、配数据卡与图示，做到专业又不单调。',
      '生成好交给你一份可下载、可继续编辑的文档。',
    ],
    engineTool: 'make_document',
    knobs: DOC_KNOBS,
  },
  doc_inspect: {
    steps: [
      '你指定一份已有的 Word / PPT，AI 只读取它，不修改原件。',
      '用随包 LibreOffice 转成 PDF，再用 Poppler 读出真实页数、逐页文字和页面图片。',
      'Word 核对空白页与疑似孤行页；PPT 检查已知的小字号、低对比文字及 LOGO 与底色过近。',
      '给出自动检查证据；无法确定的字体属性会标为待复核，不冒充人工逐页审美验收。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  doc_transform: {
    steps: [
      '你给一份已有文档，说要转成什么格式或怎么改写重排。',
      'AI 读懂原文，按你的要求重新组织内容。',
      '生成一份新的文档交给你下载。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  doc_merge: {
    steps: [
      '你给一个文件夹或多份同类型文档（Excel / PDF / Word），说要合并成一份。',
      'AI 按类型合并：Excel 表头一致就纵向汇总、加「来源」列追溯；PDF 逐页拼一册；Word 按源文件分节拼一份。',
      '原样拼接（绝不摘要改写），合并好的成品交给你下载；哪份读不了会如实告知、不影响其余的。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  doc_split: {
    steps: [
      '你给一份大文档，说要怎么拆：Excel 按某列的值分组、PDF 按页码、Word 按章节。',
      'AI 按你说的方式拆成多份（Excel 拆成几个表 / PDF 拆成几段 / Word 拆成几章）。',
      '原样切分（绝不丢内容），拆出的每一份都交给你下载；没法拆会如实说原因。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  pdf_translate: {
    steps: [
      '你上传一份 PDF，说翻译成中文并保留原样。',
      'AI 逐段翻译文字，图片、图表、排版原样不动。',
      '扫描件 / 图纸会先识别文字，再把译文用醒目颜色叠在原图上对照。',
      '生成一份和原件版式一致的 PDF 交给你。',
    ],
    knobs: [],
    locked: LOCKED,
  },

  // ── 知识库整理 ──
  kb_compile: {
    steps: [
      '你指定资料和知识库类型（销售 / 产品 / 服务等）。',
      'AI 先列出整本书的章节提纲。',
      '逐章扩写，撑成一本长文（可达十万字），全程有兜底不半途而废。',
      '生成一份 Word 知识库交给你下载。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  knowledge_search: {
    steps: [
      'AI 干活中途觉得手头资料不够（写到某一节要另一份资料、你提到的型号 / 客户 / 政策不在开头预取里）。',
      '它凭这一轮的检索票回来查你的知识库：走的就是开头预取那同一条检索（同一份风险过滤、只看本角色的库 + 你订阅的共享库）。',
      '查到就拿到资料块和条目号；要看全文再按条目一段一段翻页读（不限总量）。查不到如实说没有，绝不编。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  knowledge_add: {
    steps: [
      '你把一段内容或一个文件夹交给 AI。',
      'AI 把资料整理、切成可检索的条目，存进你的知识库。',
      '之后对话时能自动引用这些资料作答。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  wechat_chat_organize: {
    steps: [
      '定位并读取本机的微信聊天记录。',
      '按联系人 / 群整理成条理清晰的档案。',
      '生成 Word 档案交给你下载。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  wechat_materials_organize: {
    steps: [
      '归集硬盘上微信留下的明文资料（图片 / 文件等）。',
      '按类别分好、去掉重复，敏感内容不收。',
      '整理成一个干净的资料夹交给你。',
    ],
    knobs: [],
    locked: LOCKED,
  },

  // ── 媒体生成 ──
  media_image: {
    steps: [
      'AI 先把你的要求写成一段详细的画面描述。',
      '按你配置好的生图模型作图。',
      '需要时自动叠加 LOGO / 二维码。',
      '生成图片回填到对话里。',
    ],
    engineTool: 'make_image',
    knobs: IMAGE_KNOBS,
  },
  media_image_edit: {
    steps: [
      'AI 把「怎么改 + 什么必须保持不变」整理成修改指令。',
      '把对话里的原图连同指令一起交给生图模型的图生图/编辑端。',
      '你点名不变的部分（产品主体/人物/LOGO）不会被重新绘制。',
      '改好的图片回填到对话里；改图失败如实说明原因与替代出路，绝不凭空重画冒充。',
    ],
    engineTool: 'edit_image',
    knobs: [],
    locked: LOCKED,
  },
  image_cutout_batch: {
    steps: [
      '把指定文件夹里的图片逐张过一遍（PNG/JPG/WebP）。',
      '逐张按边缘主色容差抠成透明背景（抠不出的跳过并如实说明）。',
      '抠好的存进该文件夹下的「抠图」子夹，原名加「-抠图」尾。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  image_cutout: {
    steps: [
      '取对话里最近一张图（你刚上传的、或刚生成的）。',
      '按边缘主色容差把背景抠成透明（立绘形态校验，背景大图不硬抠）。',
      '抠好的透明背景 PNG 做成下载卡片发回。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  local_model_deploy: {
    steps: [
      '先检查本机有没有装 Ollama（本地模型运行环境），没装就如实给你下载指引。',
      '有的话用 ollama pull 把模型拉到本机（几个 GB，支持断点续拉）。',
      '拉取完成后自动登记进你的模型列表（Ollama 本地服务商·免密钥）。',
      '登记后在「模型设置」里即见即用，可当对话/编程模型。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  media_video: {
    steps: [
      'AI 把你的要求写成视频描述。',
      '按你配置好的视频模型生成（文生视频或图生视频）。',
      '要求全程入镜时，检查固定机位的静音镜头，必要时截取完整片段并调整播放速度。无法确认时保留原片并提示。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  showcase_animation: {
    steps: [
      '用户要给机器人型号做产品资料（整套或其中一样）、做三维动画或产品展示动画时启用；渲染内核、依赖库和素材都随系统内置，不用另装。',
      '一套资料八样：CAD 图、二维图、效果图、三维模型、三维动画、参数表、方案 PPT、说明；按用户给的型号和参数表建模型并逐项核对，要整套就按顺序全做，只要一样就只做那一样。剧情片则从样板改场景、镜头和文字。',
      '先检查（必须 0 个问题）、出小尺寸预览并自己核对，无误就自动正式渲染出成片；设置里可以改成渲染前先问。可中断后接着做。',
      '参数只用用户给的资料，不编造；改场景脚本只在开放了运行命令的对话里允许，其余对话只能改文字和参数。',
      '成片、预览、图纸、效果图等新产出回填到对话；没做成时如实转述原因和下一步。',
    ],
    engineTool: 'showcase_animation',
    knobs: [],
    locked: LOCKED,
  },
  showcase_promo: {
    steps: [
      '只有明确选择示例模板时才启用，先核对模板、语音模型、素材与 FFmpeg 是否齐备。',
      '按中英文、横竖版和时长模板登记真实素材，生成镜头、字幕、配乐与封面，并逐项检查。',
      '复用官方参考成片时会明确标注，不冒充本次重新渲染；缺模型或素材时如实说明，不假装已生成。',
      '生成的成片、字幕和封面按原文件名交付；已嵌入的同款 LOGO 不重复叠加。',
    ],
    engineTool: 'showcase_promo',
    knobs: [],
    locked: LOCKED,
  },
  media_3d: {
    steps: [
      'AI 把你的要求写成 3D 建模描述（图生3D 会先取用你给的那张图）。',
      '使用「模型配置」中分配的三维模型，按文字或参考图生成文件。',
      '要求搬运车轮组独立运动时，对适配的 GLB 重建底盘并加入直行动画。展示模型不用于加工。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  media_rig: {
    steps: [
      '从当前对话或已授权目录读取你指定的 GLB 模型，在本机识别车轮和车头方向。',
      '支持低矮四轮或六轮搬运车单体，也支持车轮分件的叉车、牵引车和举升车。压缩模型需要三维动画组件。',
      '车轮按各自行程滚动，可指定直行、转弯、S 弯和悬挂响应。可拍整车、底盘或轮组特写。预览需三维动画组件，拍摄视频还需音视频处理组件。',
      '可导出带行驶动画的展示模型，原件不变。无法确认轮位时会说明原因，不会再次请求付费建模。',
    ],
    engineTool: 'rig_vehicle',
    knobs: [],
    locked: LOCKED,
  },
  media_music: {
    steps: [
      'AI 按你的主题写好歌词 / 曲风描述。',
      '按你配置好的音乐模型作曲。',
      '有明确时长时，用音视频组件核对并调整配乐。人声可能被截断或无法校准时保留原曲并提示。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  media_speech: {
    steps: [
      '把文字交给你配置好的语音模型合成朗读。',
      '生成语音回填，可在对话里直接播放。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  media_fetch_task: {
    steps: [
      '图 / 视频 / 语音 / 音乐「已经生成好了，但下载回本地失败」时，报错里会带一串任务号。',
      '你说一句「取回 xxx」，AI 就拿这个任务号去问生成方要成品地址，把原件重新下载回来。',
      '取回的是**上一次那份原件**——绝不重新生成、不重复计费；成品还没做完时会如实说「还在生成中」，过一会儿再取。',
      '取回的成品照旧回填到对话里，并自动存进项目素材夹。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  media_process: {
    steps: [
      'AI 先读取本对话已有或你明确授权的音视频，用 FFprobe 核实真实格式、时长、编码、画幅与音轨。',
      '可一次拼接 12 个镜头，单独选片段、变速、调原声音量或转场，添加章节标题与字幕。调整配乐时长，可压低音乐保留原声，也可换掉原声。原件不变。',
      '重新打开成片，检查时长、画面和音轨能否完整解码。构图和剪辑效果请在预览中确认。',
    ],
    knobs: [],
    locked: LOCKED,
  },

  // ── 联网与检索 ──
  web_search: {
    steps: ['按你的问题上网搜索最新信息。', '把搜到的要点汇总返回给你。'],
    knobs: [],
    locked: LOCKED,
  },
  search_pro_dataset: {
    steps: [
      '遇到证券 / 基金 / 上市公司财务、企业工商、司法风险、学术论文等专业问题时自动调用。',
      '连火山方舟套餐的专业数据集（远程服务），按你的问题检索权威结构化数据，比普通联网搜索更准。',
      '把检索到的数据汇总返回给你。',
      '需先在「模型 → 搜索 → 数据集」开启、并配好火山方舟套餐专属密钥才生效；没配就不会调用（如实不假装）。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  doubao_search: {
    steps: [
      '遇到需要查最新资料、找实时信息的问题时自动调用。',
      '用火山方舟套餐的豆包搜索联网检索，带回「标题 + 链接 + 摘要」，并把搜到的网页登记进答案下方的「联网」依据来源。',
      '把搜到的要点汇总返回给你。',
      '需先在「模型 → 搜索 → 搜索引擎」开启、并配好火山方舟套餐专属密钥才生效；没配就不会调用（如实不假装）。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  web_fetch: {
    steps: ['打开你给的网页地址。', '读取其中的正文内容返回给你。'],
    knobs: [],
    locked: LOCKED,
  },
  video_link_parse: {
    steps: ['你给一个抖音 / 快手等分享链接。', 'AI 解析出其中的视频信息返回。'],
    knobs: [],
    locked: LOCKED,
  },
  leads: {
    steps: [
      '你说清行业、地区等条件。',
      '走计费接口查企业老板 / 关键人的联系方式（手机号优先）。',
      '整理成名单交给你。',
    ],
    knobs: [],
    locked: LOCKED,
  },

  // ── 操作浏览器 ──
  browser: {
    steps: [
      'AI 打开内置浏览器。',
      '按任务点选、翻页、成批采集网页内容。',
      '属高危能力，需你在用户管理里授予权限才可用。',
    ],
    knobs: [],
    locked: LOCKED,
  },

  // ── 本机文件 ──
  file_send: {
    steps: [
      '脚本或其它工具在对话工作区里产出了文件（如导出的 Excel、打包好的压缩包）。',
      '把这个文件读出来，做成一张下载卡片发给你，点开即可下载。',
      '只发对话工作区内的文件，不会去碰工作区之外的本机文件。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  file_read: {
    steps: ['按你的要求列目录、读文件、搜文件内容。', '只看不改，把结果返回给你。'],
    knobs: [],
    locked: LOCKED,
  },
  file_write: {
    steps: [
      '按你的要求新建 / 修改 / 复制 / 删除本机文件，也可以编辑已有 Word / Excel / PPT / PDF / Markdown 文档。',
      '文档小改走就地精修保留原样式，大改走重排重生成；覆盖前自动备份，原件可还原。',
      '删除前先放进回收站可找回，属高危能力，需你在用户管理里授予权限才可用。',
    ],
    knobs: [],
    locked: LOCKED,
  },

  // ── 操作电脑与命令 ──
  screen_read: {
    steps: ['看屏幕、认出窗口和界面控件、读聊天窗内容。', '只看不动手，把看到的返回给你。'],
    knobs: [],
    locked: LOCKED,
  },
  operate_computer: {
    steps: [
      '真替你点击 / 打字 / 按键操作电脑。',
      '改动类动作逐个走确认，急停等硬红线拦死。',
      '属高危能力，需你在用户管理里授予权限、并在会话里显式打开开关才可用。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  run_command: {
    steps: [
      '在本机运行命令行 / 跑代码。',
      '写的 Python 脚本默认用本系统自带的那套 Python（常用库都齐）；另装的库单独放，不动系统自己的。',
      '只读 / 安全命令自动执行，会改删或跑代码的一律先等你确认。',
      '属高危能力，需你在用户管理里授予权限才可用。',
    ],
    knobs: [],
    locked: LOCKED,
  },

  // ── 助手与自动化 ──
  task_plan: {
    steps: [
      'AI 接到两步以上的任务（编程/办公通用）时，先把整份计划挂出来（2~12 步）。',
      '你能实时看到它做到哪一步、每步成败；它会按真实进展逐步更新。',
      '收尾必带验证：编程任务真跑测试，办公任务读回生成的成品逐份核对，绝不空口说完成。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  memory: {
    steps: ['记住关于你的事实与偏好、帮你记待办。', '之后对话时自动想起、用得上。'],
    knobs: [],
    locked: LOCKED,
  },
  scheduling: {
    steps: ['你用一句话说清要定时做什么。', 'AI 帮你建好定时任务，到点自动执行。'],
    knobs: [],
    locked: LOCKED,
  },
  skill_creation: {
    steps: ['把你常用的工作流沉淀成一个可复用技能。', '之后一句话就能复用。'],
    knobs: [],
    locked: LOCKED,
  },
  consult_models: {
    steps: ['把同一个问题交给多个模型交叉会诊。', '汇总出更稳妥的答案。'],
    knobs: [],
    locked: LOCKED,
  },
  delegate_task: {
    steps: [
      '你把一件能拆成几个相互独立子任务的事交给它（如「这三个文件夹各自整理」「分头调研三方面再汇总」「同时写这三个页面组件」）。',
      '它把各子任务同时派给多个子代理并行处理，各自先产出中间稿（markdown），失败互不连累，工作台里能看到每个子任务的实时进度。',
      '编程类子任务会各自在隔离工作区写代码，跑完自动合并回项目（同名冲突改名保留两份，绝不覆盖你已有的文件）；你指定了成品格式（Word / Excel / PPT / PDF）时，子任务一跑完系统就把中间稿自动汇总转成该格式成品发下载卡片——成品必然产出。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  clarify: {
    steps: ['需求不清楚时，AI 先反问一句把话问明白，再动手。'],
    knobs: [],
    locked: LOCKED,
  },
  rules_load: {
    steps: [
      '做 PPT、设计海报、分析短视频链接、编程、网页批量抓取这几类活，各有一大段详细做法；平时不每轮都带，你一提到相关的事系统就自动附上。',
      'AI 做到一半发现要用、这一轮又没附上，就自己把那一段调出来看（原文一个字不少），看完再动手。',
      '一句话碰上很多技能时，排在后面的几条先只列名字；AI 真要照某条做，也用它调出那条技能的全文（连同它的专属知识库）。只读、不花钱。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  plans: {
    steps: [
      '你提出复杂且需求不明确的任务（如「帮我做个宣传方案」）时，AI 先给出三个真正不同路数的方案（各自怎么做、产出什么、大概多久），并标出推荐方案。',
      '界面上出现方案卡：点一个方案、或自己写一句「按我的来」；30 秒不选，系统自动执行推荐方案。',
      '选定后 AI 直接照选中的方案执行，不再反问。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  rpa_run: {
    steps: [
      '你在对话里说「跑一下 XX 流程」，AI 先看清系统里有哪些流程。',
      '调用执行工具逐步真做（打开页面、点按钮、输入、读写文件），要带参数（网址、账号等）就一并传。',
      '每步自动对照成功条件判定；哪个动作的权限没开会在那一步如实失败并写明原因，绝不假装成功；含审批步骤会暂停等你确认。',
      '跑完把关键结果简短告诉你；每一次执行都留运行历史，失败了随时可查账复盘。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  rpa_manage: {
    steps: [
      '查看：对话里问「有哪些流程」，AI 列出名称、状态、步数和最近一次跑的结果。',
      '创建：你说「帮我做一个流程：每天……」，AI 把操作拆成一步步的流程草稿存好，先试跑给你看，满意再到 RPA 面板微调、测试、发布。',
      '诊断：你问「那个流程怎么失败了」，AI 取出逐步失败账、分析原因（定位器失效 / 权限没开 / 参数不对）并给具体修复建议。',
    ],
    knobs: [],
    locked: LOCKED,
  },
  system_checkup: {
    steps: [
      '只有管理员的对话里才有这件工具：你让 AI 自检、查系统状态、查最近哪里出错时，它先调一次体检拿总账。',
      '体检只读：这是哪一版、最近修了什么；运行状况与没解决的提醒；近几天报错按句式归类计数（网络、时区、连不上的通道按约定只计数不展开）；会话里哪里原地打转、哪里漏了程序原文；各模型快慢；数据哪里不健康。',
      '摘录里的密钥、手机号一律打码；不改任何东西、不调模型、不联网。AI 再按它点名的文件去读原始记录深挖。',
    ],
    knobs: [],
    locked: LOCKED,
  },
};

// ============ 引擎工具 ←→ knob 映射（仅可编辑工具） ============
const KNOBS_BY_ENGINE = new Map<string, ToolKnob[]>();
for (const spec of Object.values(TOOL_SPECS)) {
  if (spec.engineTool && spec.knobs.length) KNOBS_BY_ENGINE.set(spec.engineTool, spec.knobs);
}

/** 该引擎工具是否开放覆盖（v1：make_document / make_image）。 */
export function isEditableEngineTool(id: unknown): id is string {
  return typeof id === 'string' && KNOBS_BY_ENGINE.has(id);
}

/** 该引擎工具的 knob 定义（非可编辑工具→空数组）。 */
export function knobsForEngineTool(id: string): ToolKnob[] {
  return KNOBS_BY_ENGINE.get(id) || [];
}

/** 全部可编辑的引擎工具真名（门禁 / 遍历用）。 */
export function editableEngineTools(): string[] {
  return [...KNOBS_BY_ENGINE.keys()];
}

// ============ 校验（镜像引擎·脏值一律丢·防脏数据落盘 / 下发） ============
function normHex6(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().replace(/^#/, '').toUpperCase();
  return /^[0-9A-F]{6}$/.test(s) ? s : null;
}

function cleanText(v: unknown, maxLen: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, maxLen) : null;
}

/**
 * 净化某工具一份「扁平」覆盖补丁：逐 knob 按类型校验，只留合法值（顺带把颜色规整成 6 位大写十六进制）。
 * 非可编辑工具 / 非对象 / 全脏 → 空对象（＝该工具回出厂）。
 */
export function sanitizeOverrideFlat(engineTool: string, raw: unknown): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  const knobs = knobsForEngineTool(engineTool);
  if (!knobs.length || !raw || typeof raw !== 'object') return out;
  const src = raw as Record<string, unknown>;
  for (const k of knobs) {
    const v = src[k.key];
    if (v === undefined || v === null) continue;
    if (k.kind === 'color') {
      const h = normHex6(v);
      if (h) out[k.key] = h;
    } else if (k.kind === 'font') {
      const s = cleanText(v, k.max ?? 60);
      if (s) out[k.key] = s;
    } else if (k.kind === 'text') {
      const s = cleanText(v, k.max ?? 2000);
      if (s) out[k.key] = s;
    } else if (k.kind === 'int') {
      // 只收整数并夹在 [min,max]；布尔在 JS 里不是 number，typeof 即挡掉。
      if (typeof v === 'number' && Number.isInteger(v) && v >= (k.min ?? -Infinity) && v <= (k.max ?? Infinity)) {
        out[k.key] = v;
      }
    }
  }
  return out;
}

function setPath(obj: Record<string, unknown>, dotted: string, value: unknown): void {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (typeof cur[p] !== 'object' || cur[p] === null) cur[p] = {};
    cur = cur[p] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

/**
 * 把「按工具存的扁平覆盖」组装成**引擎负载形状**（make_document 的 word_* 收进 word:{h1,h2,h3}）。
 * 只认可编辑工具的合法 knob；某工具没有任何有效值→不出现在结果里；全空→{}（引擎收到＝全出厂·零回归）。
 */
export function overridesToEnginePayload(
  flatByTool: Record<string, Record<string, string | number>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const engineTool of editableEngineTools()) {
    const flat = flatByTool?.[engineTool];
    if (!flat || typeof flat !== 'object') continue;
    const node: Record<string, unknown> = {};
    for (const k of knobsForEngineTool(engineTool)) {
      const v = flat[k.key];
      if (v === undefined || v === null) continue;
      setPath(node, k.path || k.key, v);
    }
    if (Object.keys(node).length) out[engineTool] = node;
  }
  return out;
}

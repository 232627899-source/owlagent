/**
 * 快通道意图分类（阶段2·固定前缀模块化·用户 2026-08-24 批准「固定前缀模块化」）。
 *
 * 原则（文档 §4.1「能力不删除、只改变默认装载时机」）：
 *  · 规则驱动、**高召回宁可错进完整通道**——任何工具/文件/外部动作/编程/联网查询/续作信号都进完整通道（能力全开、零回归）；
 *  · 只有确定无需工具的轻问答（解释/总结/翻译/写文字/闲聊/分析想法）才进快通道——核心提示（~2K 取代 ~40K）+ 不暴露工具，
 *    每轮省约 38K 字符预填充；误进快通道的兜底＝模型会如实说「这需要用完整功能」，用户重发或说「完整功能」即回全通道。
 * 纯函数零依赖、可离线单测。
 */

import { routingZh } from '../core/routing-zh.js';

export interface FastLaneInput {
  /** 本轮用户消息（routing 文本，已去技能前缀）。 */
  text: string;
  /** 本轮带文件/图片附件。 */
  hasAttachments: boolean;
  /** 编程链已识别（chooseProvidersForTurn 的 codingMode）。 */
  codingMode: boolean;
  /** 视频意图（wantsVideo）。 */
  wantsVideo: boolean;
  /** 3D 意图（wantsThreed）。 */
  wantsThreed: boolean;
  /** 抠图意图（wantsCutout）。 */
  wantsCutout: boolean;
  /** 上一轮 AI 回复文本（识别「应允承上」：上轮 AI 提议做工具类产出、本轮只回「可以/好的」——任务在上一轮）。 */
  prevAssistantText?: string;
}

/** 完整通道信号（命中任一即完整通道·能力全开）。刻意宁宽勿漏：拿不准一律完整通道。 */
const FULL_SIGNALS: RegExp[] = [
  // —— 文件/文档/媒体产出（make_document/make_image/make_video/make_music/make_speech 类）——
  /ppt|幻灯|演示文稿|keynote/i,
  /word|excel|xlsx|docx|csv|pdf|markdown\s*文件/i,
  /(整理|写|做|生成|出|汇编|导出|下载|保存|存)的?.{0,8}(文档|文件|手册|电子书|表格|幻灯|课件|报告书|知识库)/,
  /(做|生成|出|画|设计|制作)的?.{0,4}(视频|短片|影片|动画|海报|宣传图|图片|封面|音乐|歌曲|音频|语音|文档|表格|文件)/i,
  // —— 产出动词与产出名词放宽距离（2026-09-01 云端真机：「设计一张品牌宣传海报」中间隔「一张品牌宣传」6 字
  //   超出上面 4 字限制被误判轻问答·答非所问）：动词后 12 字内出现产出名词即完整通道。
  //   只放宽「有明确产出动词」的句子——纯讨论（这张海报好看吗）没有产出动词，不受影响仍走快通道。
  //   2026-09-27 自检深挖（会话日志）：「帮我设计一张owlagent的品牌海报」里英文品牌名占了 8 个字、超出 12 字被误判轻问答——
  //   一串英文字母 / 数字按 1 个字算；「设计出来 / 设计成」也是要产出。
  //   英文串整段一口吃（先行断言 + 反向引用＝原子组）：绝不会因为一长串字母回溯爆炸。
  /(做|生成|出|画|设计|制作|弄)的?(?:(?=([A-Za-z0-9_.-]+))\2|[^A-Za-z0-9_.-]){0,12}(海报|宣传图|宣传海报|封面图|横幅|易拉宝|名片|展架|单页|三折页|邀请函|贺卡|插图|配图|壁纸|头像|表情包|logo|图标|banner|二维码)/i,
  /设计(出来|成)/,
  // —— 合成/拼接类（把 A 和 B 合成/拼一起）：与「做一张」同族（2026-09-01 排查补·正反两语序）——
  /(合成|拼接|拼合|拼).{0,6}(图|照片|图片|海报|视频|音频|歌|文档|表格|文件)/,
  /(视频|音频|图片|照片|文档|表格|文件|歌曲|音乐).{0,4}(合成|拼接|拼合|拼)/,
  // —— 网站/网页/游戏/小程序（编程类产出·此前「做个网站/小游戏」会漏进快通道）——
  /(做|生成|写|开发|搭建|弄|编)的?.{0,8}(网站|官网|网页|小游戏|小程序|游戏|应用|界面)/,
  // —— 转写/提取/克隆/配音（音视频处理类·与念出来/朗读同族）——
  /转写|听写|提取.{0,4}(文字|字幕|音频|音频|内容)|克隆.{0,4}(声音|音色)|配.{0,2}(音|乐)|谱曲|作曲/,
  /(做|生成|出|画|设计)个?(视频|海报|图|音乐|歌|文档|文件)/,
  /来一?(首|段|个)?.{0,2}(歌|曲|音乐)/,
  /画一?(张|幅|个)?.{0,2}图/,
  /抠图|去背景|字幕|剪辑|混剪|调色|渲染|语音识别|压缩.{0,4}视频|转.{0,2}格式|转换格式|念出来|读出来|朗读|转语音|转成语音/,
  // —— 催促动词+语气词（2026-08-31 用户真机「画出来呀/画吧」被误判闲聊进快通道→没工具画不了）：——
  //   能力动词直接挂语气词，多半是在催上一轮说好的产出——必须回完整通道（任务在上一轮）。
  /(画|做|写|生成|制作|设计|剪|裁|念|朗读|翻译|搜|查|跑|发送|导出|保存|下载|整理|分析)(出来|一下|好|完|成)?[吧呀啊咯嘛呐]/,
  // —— 联网/查询（web_search/doubao/数据集类）——
  /搜索|搜一下|搜搜|联网|查一下|查询|检索|新闻|热搜|最新消息|最近.{0,6}(新闻|消息|事|动态|进展)|最近怎么样|天气(怎么样|如何|预报|冷不冷|热不热|下雨|下雪)|股价|汇率|比分|快递|机票|彩票|开奖|疫情/,
  // —— 编程/命令/操作（run_command/operate/browser/coding 类）——
  /代码|编程|程序|调试|单元测试|编译|重构|报错|bug\b|脚本|命令行|运行|执行|安装|部署|爬取|爬虫|抓取|采集|分析.{0,10}(数据|日志|报告|文件)|操作电脑|控制电脑|浏览器|打开网页|点一下|输入框|截图|屏幕|窗口|控件/i,
  // 口语的「装 / 下载」（2026-09-18·群聊接快通道时补：「把本地模型装上」「下载个 qwen 模型」只认得「安装 / 部署」时会先进轻量轮、
  //   再自动升级重跑，白绕一圈）——要么点名装 / 下的是模型 / 软件 / 插件 / 驱动，要么是「把 / 帮我 … 装上 / 下下来」这种动手句式；
  //   「装修」「假装」「服装」之类不沾这两种结构，仍走快通道。
  /(装|下载|拉取)(上|好|一下|个|下来)?.{0,24}(模型|软件|插件|驱动)|(把|给我|帮我|替我).{0,12}(装|下载|拉)(上|好|一下|个|下来)/,
  // —— 系统能力（定时/待办/知识库/记忆/微信/线索/RPA/技能）——
  /定时|提醒|待办|知识库|记忆|记住|微信|发消息|发我|发送|邮件|邮箱|电话|联系人|联系方式|线索|企业.{0,4}(信息|老板|电话)|客户.{0,4}(信息|联系方式)|流程|rpa|回放|录制|技能/i,
  // —— 续作/修改（承上轮工具任务）——
  /继续|接着做|恢复(?:上次|任务|工作)|再来一|再做一|重做|重新做|换一个|改一下|改改|优化一下|调整|补充|改.{0,4}(风格|样式|排版|配色|字体)|换成|换掉|改成|改为|去掉|去除|抠掉/,
  // —— 方案/选择/子代理（propose_plans/delegate_task/consult_models 类）——
  /方案|选择|选哪|怎么选|推荐|建议|几个.{0,4}(选|方|思|路|做）)|对比|比较|优缺点|利弊|子代理|并行处理|会诊|多模型/,
  // —— 文件操作动词（2026-09-11 快通道量化探针实测漏判：「新建一个文件」「改名为」「列一下目录」全漏进快通道）——
  /(新建|创建|建一|改名|重命名|删除|删掉|移动|复制|拷贝|列出|列一下|列一列|罗列|清点).{0,10}(文件|目录|文件夹|文档|表格|照片|图片)/,
  /(列|看|查)(一下|一列|看)?.{0,6}(目录|文件列表|文件)/,
  // —— 名词在前动词在后（「把报告删掉」「这个文件复制一份」类尾置动词）——
  /(文件|文档|表格|报告|照片|图片|目录).{0,6}(删掉|删除|清掉|清理|移动|复制|拷贝|改名|重命名|挪|备份)/,
  // —— 画 + 量词（「画一只猫/画只小狗」类：画后面跟量词几乎必是要产出图；无量词的「画饼/书画」不受影响）——
  /画[一俩几]?(只|个|张|幅|点|些|头|条|群|朵|座|幅)/,
  // —— 带扩展名的具体文件名（「a.txt」「报告.docx」：消息里出现具体文件名，多半要对它动手）——
  /[\w一-鿿][\w一-鿿-]{0,39}\.(txt|md|docx?|xlsx?|xls|pptx?|ppt|pdf|csv|png|jpe?g|gif|webp|mp3|mp4|wav|zip|rar|7z|json|py|js|ts|html?|xml)\b/i,
  // —— 文件读取/路径 ——
  /读一下|读取|读.{0,2}(文件|文档|目录)|打开.{0,4}(文件|文档|目录|文件夹)|文件夹|目录下|桌面|回收站|[A-Za-z]:[\\/]|~\//,
  // —— 点名工具/完整功能 ——
  /工具|完整功能|全功能/,
  // —— 3D / 动起来（2026-09-18·外部通道接快通道时补：网页对话靠「配了 3D / 视频模型才判」的意图门兜着，
  //   通道那一侧不另判意图，全靠这张表——「把刚才那张做成手办」「让它动起来」不能漏进无工具轻量轮）——
  /\b3d\b|三维|手办|建模|立体模型|动起来|做成.{0,4}(视频|动画|动图|gif)/i,
  // —— 成篇长产出（T127·交付偏好默认成文件）：这类活儿要出成品文件，快通道不暴露工具＝根本出不了。
  //   刻意要求「产出动词 + 10 字内长产出名词」这层结构：纯讨论（「分析一下我这个想法」「帮我总结一下这段话」）
  //   没有动词-名词这层结构，仍走快通道，不误伤轻问答。
  /(做|写|出|生成|整理|梳理|拟|起草|编写|编|制定|规划|设计|搞)一?(份|套|篇|个|版|稿|张)?[^。！？\n]{0,10}(报告|方案|规划|计划书|策划|定位|手册|白皮书|说明书|总结|纪要|复盘|调研|标书|简历|论文|教程|指南|大纲|预算|制度|流程|培训|课程|分析)/,
];

/** 简短应允（可以/好的/行/嗯/开始吧/就这样/按你来…）：本身无任务词——是否进完整通道取决于上一轮说了什么。 */
const SHORT_AFFIRMATIVE =
  /^(可以|好的?|行|嗯+|ok|没问题|就这样|按你(说|的|决定)?|你(来|决)定|看着办|开始[吧做]?|来吧|要得|随便|都可以|拜托了?|麻烦了?)[，,。.!！~～\s]*(吧|呀|啊|咯|嘛)?[，,。.!！~～\s]*$/i;
/** 只回了一个（或一串）编号来选方案（2026-09-18）：「2」「选第二个」「1-2，2-1」——外部通道 / 定时任务里 AI 给的是编号文字方案，
 *  用户回数字即选；它和「可以」一样本身没任务词，上一轮提过产出时必须回完整通道（否则先进轻量轮、再自动升级重跑，白绕一圈）。 */
const PLAN_PICK =
  /^(选|就|要|用)?\s*第?\s*[一二三四五六七八九十\d]{1,2}\s*(个|条|项|号|种|套|版)?(\s*[-—~～,，、和与]\s*第?\s*[一二三四五六七八九十\d]{1,2}\s*(个|条|项|号|种|套|版)?)*\s*(吧|呀|啊|哈)?[。.!！~～\s]*$/;
/** 上一轮 AI 回复里的「工具类产出提议/承诺」信号：本轮应允承上时必须回完整通道（能力在上一轮，本条分类器看不见）。
 *  单字动词必须带量词（画一张/做一份/写一篇/出一版）——裸「做/出/写」在闲聊句里太常见（「出去走走」「做朋友」）会误伤。 */
const PREV_CAPABILITY_OFFER =
  /海报|宣传图|图片|照片|视频|短片|动画|文档|文件|表格|幻灯|ppt|课件|手册|电子书|音乐|歌曲|语音|方案|计划|报告|封面|logo|生成|制作|设计|整理|分析|抠图|剪辑|画[一张幅个版]|做[一个张份套]|写[一篇份个]|出[一个张份套版稿]|搜索|查询|爬取|抓取/i;

// 仅当引号外只剩翻译指令时才把引号内整段视作原文。附件、实际交付或追加动作仍保留完整工具。
const QUOTED_TEXT = /『[^『』]+』|「[^「」]+」|“[^“”]+”|‘[^‘’]+’|"[^"\n]+"/g;
const QUOTED_TRANSLATION = /^(?:请|帮我|麻烦你?)?(?:仅|只)?(?:将|把)?(?:下面|以下|这段|这句|这条)?的?(?:内容|话|文字|句子|说明|原文)?[，,：:\s]*(?:翻译|译)(?:为|成|到)?\s*((?:简体|繁体)?[\u4e00-\u9fff]{1,5}(?:语|文))[，,。.!！?？：:\s]*$/;
export function quotedTranslation(text: string): { target: string; text: string } | undefined {
  if (!/翻[译譯]|[译譯](?:成|为|為)/.test(text)) return;
  const quotes = text.match(QUOTED_TEXT);
  if (quotes?.length !== 1) return;
  const original = quotes[0].slice(1, -1);
  if (!original.trim()) return;
  const outside = text.replace(quotes[0], '').trim();
  const request = routingZh(outside)
    .replace(/^(?:操作说明|说明书?|原文|文中|资料|他|她|客户|对方|文档|这句|消息)(?:中|里)?(?:说|写道|写着|提到)[：:]?\s*[，,。]\s*/, '')
    .replace(/[，,。\s]*(?:请)?(?:只(?:需|要)?(?:给出?|输出|返回|保留)(?:翻译结果|译文)|(?:无需|不用|不需要|不要|禁止)(?:使用|调用)(?:任何)?工具)[。.!！\s]*$/, '');
  const target = request.match(QUOTED_TRANSLATION)?.[1];
  return target ? { target, text: original } : undefined;
}
export function isQuotedTranslation(text: string): boolean {
  return !!quotedTranslation(text);
}

// 自动交付只能依据当前这句话。引用、否定和询问仍交给对话模型，不触发直接发送或转换。
export function deliveryIntent(text: string) {
  const inactive = { wechat: false, pdf: false, desktop: false };
  if (!/微信|pdf/i.test(text) || isQuotedTranslation(text)) return inactive;
  const visible = text.replace(QUOTED_TEXT, ' ').replace(/《[^《》]+》/g, ' ').replace(/`[^`]*`/g, ' ').trim();
  const t = routingZh(visible);
  if (/如何|怎么|怎样|为什么|是否|能不能|可不可以|能否|要不要|假如|如果|假设|举例|示例|比如|例如|是什么意思|[吗么呢？?]\s*[。!！]?\s*$/.test(t)) return inactive;
  const negated = /(?:不(?:要|用|必|能|可|许|准|该|需要|得)|禁止|严禁|取消|别|无需|暂缓|拒绝|避免|停止|莫|勿)[^，,。；;！？!?\n]{0,32}$|不(?:再|自动)?$/;
  const affirmative = (match: RegExp) => {
    const pos = t.search(match);
    if (pos < 0) return false;
    const lead = t.slice(Math.max(0, pos - 32), pos);
    return !negated.test(lead) && !/(?:不要执行|不要操作|只(?:是|需)?(?:问|解释|说明|翻译))/.test(t);
  };
  // 词表只能帮忙识别疑问、否定，不能把其他表述自动升级为外发指令。
  const send = /(?:发(?:送)?|推送?|转发?)(?:到|去|给|至)?(?:我的?)?微信|微信发(?:给|我)/;
  const wechat = send.test(visible) && !/(?:不要发|别发|不用发|无需发|取消发送|禁止发送|先不发|暂不发|不发了)/.test(t) && affirmative(send);
  const pdf = /这个|那个|这份|那份|刚|上(?:面|方|个)|之前|前面|ppt|幻灯|演示/i.test(t)
    && affirmative(/(?:转换?|转成|转为|转化成?|做成|改成|导出|存成|存为|另存为)[^。\n]{0,5}pdf/i);
  return { wechat, pdf, desktop: pdf && affirmative(/桌面|desktop/i) };
}

export function needsCapabilityBrief(fastLane: boolean, text: string): boolean {
  if (!fastLane) return true;
  if (isQuotedTranslation(text)) return false;
  return /能做|能干|会做|你会|能否|能不能|能帮|可以帮|能为我|可不可以|你可以|能用|可用|支持|功能|能力|插件|模型配置|配置的模型|有哪些模型|what can you|can you|capabilit|plugins?|available models/i.test(routingZh(text));
}

export function isPosterDesignRequest(text: string): boolean {
  const t = routingZh((text || '').trim());
  if (!t || !/(海报|poster)/i.test(t) || isQuotedTranslation(t)) return false;
  if (/报告|文档|论文|分析|调研|课件|手册|word|ppt|excel|pdf/i.test(t)) return false;
  if (/发.{0,6}微信|微信.{0,6}发/i.test(t)) return false;
  return /(设计|制作|生成|做|画|出|重画|重做|修改|优化|design|create|make|generate)[^。！？\n]{0,100}(海报|poster)/i.test(t)
    || /(把|将|对)[^。！？\n]{0,30}(海报|poster)[^。！？\n]{0,30}(改|修改|重画|重做|优化)/i.test(t);
}

/**
 * 本轮是否进快通道（true＝轻量直答：核心提示 + 不暴露工具）。
 * 任何附件/编程/视频/3D/抠图/完整通道信号 → false（完整通道，能力全开、与改造前逐字节一致）。
 */
export function classifyFastLane(i: FastLaneInput): boolean {
  if (i.hasAttachments || i.codingMode || i.wantsVideo || i.wantsThreed || i.wantsCutout) return false;
  const t = routingZh((i.text || '').trim());
  if (!t) return false; // 空消息不作快通道（保守：空内容按完整通道处理）
  // “不需要调用工具”本身不能触发工具加载。仅忽略独立的否定短语，仍检查其余任务和附件。
  const intent = t.replace(/(^|[，,。.!！?？；;\n])\s*(?:请)?(?:不需要|无需|不要|不用|禁止)(?:使用|调用)(?:任何)?工具(?=\s*[，,。.!！?？；;\n]|\s*$)/g, '$1');
  if (isQuotedTranslation(intent)) return true;
  // “介绍交付流程”是知识问答。“创建流程”“运行流程”“把流程做成 PPT”仍需完整工具。
  const instruction = /^(?:请|帮我)?(?:用[一两二三四五六七八九十\d]{1,2}句话?)?(?:简单|简要|简短)?(?:介绍|解释|说明|讲讲|说说)(?:一下)?[^。；，、,;\n]{1,30}流程[。？！?!]?$/.test(intent)
    ? intent.slice(0, intent.lastIndexOf('流程')) : intent;
  for (const re of FULL_SIGNALS) if (re.test(instruction)) return false;
  // 应允承上（2026-08-31 用户真机「可以，画吧」三连没画出海报）：本条只是「可以/好的」式应允，
  //   而上一轮 AI 提过工具类产出（海报/文档/方案…）→ 任务是承上一轮的，必须回完整通道。
  //   上一轮纯闲聊时的「好的」不受影响（PREV_CAPABILITY_OFFER 不命中 → 仍快通道，省预填充）。
  if (i.prevAssistantText && (SHORT_AFFIRMATIVE.test(t) || PLAN_PICK.test(t)) && PREV_CAPABILITY_OFFER.test(routingZh(i.prevAssistantText))) return false;
  return true;
}

/**
 * 外部通道这一轮进不进快通道（2026-09-18·与网页对话同一套判据）：本轮带附件（含从通道历史回挂的图 / 文档）、
 * 手动点了技能，一律完整通道；上一轮 AI 回复用来识别「可以 / 回个编号选方案」这类承上的应答。
 * 通道不另判视频 / 3D / 抠图意图（那几条在网页对话里要看有没有配对应模型），全靠 FULL_SIGNALS 兜着。
 * 误进快通道的兜底与网页对话相同：模型以「这条需要完整功能」收尾 → 引擎作废半截、自动用完整功能重跑。
 */
export function classifyChannelFastLane(i: {
  text: string;
  messages: ReadonlyArray<{ role?: string; content?: unknown; images?: unknown; files?: unknown }>;
  manualSkills?: boolean;
}): boolean {
  if (i.manualSkills) return false;
  const hasAttachments = i.messages.some(
    (m) => (Array.isArray(m.images) && m.images.length > 0) || (Array.isArray(m.files) && m.files.length > 0),
  );
  let prevAssistantText = '';
  for (let k = i.messages.length - 1; k >= 0; k--) {
    const m = i.messages[k];
    if (m?.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) {
      prevAssistantText = m.content;
      break;
    }
  }
  return classifyFastLane({ text: i.text, hasAttachments, codingMode: false, wantsVideo: false, wantsThreed: false, wantsCutout: false, prevAssistantText });
}

/**
 * 群聊这一轮成员回复进不进快通道（2026-09-18·与网页对话 / 外部通道同一套判据）：按触发这一轮的那条消息判
 * （群聊只收文字、没有附件）；上一条 AI 成员的发言用来识别「可以 / 回个编号」这类承上的应答。
 * 没有触发消息 → 完整功能（classifyFastLane 自己兜着）。误进快通道的兜底同上：模型以「这条需要完整功能」收尾 → 引擎作废半截、自动用完整功能重跑。
 */
export function classifyGroupFastLane(triggerText: string, prevAiText: string): boolean {
  return classifyFastLane({ text: triggerText, hasAttachments: false, codingMode: false, wantsVideo: false, wantsThreed: false, wantsCutout: false, prevAssistantText: prevAiText });
}

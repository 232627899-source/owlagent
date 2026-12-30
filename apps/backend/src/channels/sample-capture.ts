/**
 * 外部通道「真样本采集口」（C25·2026-09-06）——**默认一个字节都不写**。
 *
 * 为什么要它：企微/飞书的入站帧结构大半是真机反推来的，仓库里能拿来做契约回归的只有手搓在测试正文里的字面量；
 * 现有的「字段名校准日志」只打**键名**或 300 字截断，复原不出一条完整的帧，因此
 * 「新见到一种真机形态」这件事只能靠改测试代码来吸收，而不是加一行样本。
 * 这里补上那条口子：命中开关时把整条入站帧**保形脱敏**后 append 成 JSONL，采完直接往 fixtures 里追加。
 *
 * 三条硬规矩（都是本文件存在的前提）：
 *  ① **默认关**：没设 OWLAGENT_CHANNEL_SAMPLE_DIR 就直接返回，不建目录、不落文件、不打日志。
 *     采样口默认开＝往真实数据根写用户正文，既违反「生产日志零新增」也踩隐私红线。
 *  ② **只写环境变量点名的那个目录**，绝不碰数据根。
 *  ③ **保形脱敏，字段一个不删**：标识/密钥/正文一律换成**同长度、同字符类**的假值
 *     （43 位的 aeskey 仍是 43 位、https:// 前缀保留、中文正文换成等长占位字）。
 *     删字段等于把契约测试要测的结构掏空——那是把闸做成空壳，比不采还糟。
 *
 * ★ 2026-09-06 返工（对抗式复核抓到的两条实测缺陷，均已改）：
 *  · **嵌套 JSON 串**：飞书把全部语义装在 `content` 这个**字符串**里（`"{\"text\":\"你好\"}"`）。
 *    老实现按字符逐个换类，把它打成 `"{\"xxxx\":\"样样\"}"`——键名 `text` 一起被换掉，
 *    脱出来的样本喂给 parseFeishuInbound 只得空文本，等于拿真机时间换一条新的假绿。
 *    现在：字符串本身能 JSON.parse 出对象/数组时，**先解析、按结构递归脱敏、再序列化回字符串**，键名一律保留。
 *  · **黑名单 → 白名单**：老实现按「敏感键名枚举」决定要不要换，未列名的短标识（实测 `tenant_key`＝16 位真实租户标识）
 *    原样落盘。现在反过来：**除结构性字段（枚举/标签，值本身是形状的一部分）外，一切字符串默认都换**。
 *    这条是「白名单优于黑名单」的项目原则，也是安全红线只能加强不能放松。
 *    ——为了不因此弱化样本的契约价值（未登记的枚举字段被换掉就没法按类型分支解析），
 *      白名单同时收两条口子：`STRUCTURAL_KEYS` 明单 + 「键名以 _type 结尾」+ `STRUCTURAL_VALUES` 平台词表。
 *      三条都够不着的新枚举，第一次给它写 expect 时补一行进明单即可（这一行就在下面，改起来是一分钟的事）。
 *
 * ★ 2026-09-06 第 2 轮返工（对抗式复核在上一轮的改法里又抓到两条，均已改）：
 *  · **严尺与脱敏器口径打架**：契约测试自己抄了一份「什么算已脱敏」的判定，只抄到 STRUCTURAL_KEYS 与 `/_type$/`，
 *    漏了这里刻意保留的另外三条（URL 的 `https://` 前缀、内嵌 JSON 的键名、`STRUCTURAL_VALUES` 词表）。
 *    于是真脱敏产物一追进 fixtures 就**当场假红**（实测：企微带 url 的帧、飞书任何一条消息全中）。
 *    现在两把尺共用一处真源＝本文件导出的 `looksScrubbed()`，脱敏器放行什么，尺子就放行什么。
 *  · **用户自己粘的 JSON 正文被当成平台结构放行**：上一轮「字符串能 JSON.parse 出对象就按结构递归」这条
 *    对**谁写的 JSON** 一视同仁，实测开发者在群里贴的 `{"手机号":…,"apiKey":…,"客户姓名":…}` 三个键名
 *    一字未改地落了盘，`[13800001111]` 里的裸号码也原样留着（数字本来就当结构不脱）——那是上一轮**新增**的净损失。
 *    现在加一道「认得出才按结构走」的闸（见 `isRecognizedPlatformPayload`）：认不出就退回「整串按正文换」，
 *    也就是上一轮之前的行为，一个字都不会外泄；飞书那条主力通道照旧解析得动。
 *
 * ★ 2026-09-06 第 3 轮返工：前两轮的修法都是「把点名的场景补上」，换个场景就复现。这一轮改成先立**不变量**，
 *   再让实现去满足它（不变量本身在契约测试里逐条钉住，见 channel-inbound.test.ts 的 ⑭e/⑭f/⑭g）：
 *
 *   · **不变量 A｜键名不为值背书**：一个字符串原样保留，必须由**值自身**过关——
 *     (A1) 值落在 `STRUCTURAL_VALUES` 闭合词表里（任何层都算）；或
 *     (A2) 它在**信封层**、挂在结构性键下、且长得像「协议记号」（`looksProtocolToken`：纯 ASCII、无空白、
 *          不超 40 字、没有 ≥7 位数字串、也不是高熵标识）。
 *     其余一律换。这一轮要堵的洞就是：含中文 / 含空格 / 是长号码 / 是高熵标识的值，
 *     只要挂在结构性键下就能原样落盘。
 *     ——★口径校正（第 6 轮）：这条**不是**「这类值再也不可能落盘」的总断言。字符串这条路上仍有
 *       两处按名单放行：`STRUCTURAL_VALUES` 平台词表（由契约⑭j 逐个成员上锁）与 @ 占位符白名单
 *       （由本轮的「必须被空白夹着 + 数字预算」封住，靠它至多带出 8 位分散的数字）。
 *       名单之外才是「一律换」。
 *     ——上一轮的病根：`if (isStructuralKey(k)) return v;` 是**整值原样返回**，于是用户粘的
 *       `{"status":"客户张三已签约","type":"内部机密","template":"…13800001111","lang":"合同号 BJ-…"}`
 *       因为键名恰好全是 status/type/template/lang 这十来个常见英文词，值一个字都没换就落了盘，
 *       而那一行抬头写着「真机采样·已脱敏」；严尺照抄了同一条，追进 fixtures 还全绿。
 *     ——为什么 A2 只在信封层：信封的**键与值都是平台自己构造的**（用户敲的字一律装在字符串载荷里），
 *       而 `cmd` / `eventtype` 这类枚举是无穷集（平台随时会加新值），把它们写死成词表就等于
 *       「新形态一采回来就认不出」——采样口存在的理由正是采到还没见过的新形态，那是弱化能力。
 *       用形状（而不是名单）放行，既保住新枚举，又挡住人写的东西。
 *
 *   · **不变量 B｜长数字是数据不是结构**：≥7 位的数字（手机号 / QQ / 证件号 / 卡号都在这条线之上）
 *     一律换成**同位数的占位数** `10^(n-1)`——量级这项形状留着，具体值一个都不留。任何层一视同仁：
 *     字符串型的时间戳本来就被换成 `0000000000000`，数字型却原样落盘，那本身就是口径不一致。
 *     （位数怎么数见第 4 轮返工那条：整数位与小数位一起数。）
 *
 *   · **不变量 C｜识别只看形状不看内容**：「这段内嵌 JSON 是不是认得出的平台载荷」只由
 *     ①顶层是对象 ②每个键名都在协议名单里 决定，**与值长什么样无关**。
 *     ——上一轮在这里加了「不许有 ≥7 位裸数字」，结果**真平台载荷**只因带了个大数字就整体认不出来：
 *       飞书 media 帧的 `duration` 是毫秒（16 分 40 秒以上的视频就到 7 位）、`file_size` 上兆也是 7 位，
 *       一认不出就退回「整串按正文换」，键名被打烂，吐出来的**连合法 JSON 都不是**（`0000000` 前导零），
 *       `pickFeishuFileMeta` 得空、`parseFeishuInbound` 得空——又一条「看着绿、其实什么都没验」的样本。
 *       长数字该防的是它自己外泄，那件事归不变量 B 在脱敏时办，与「这段是不是平台载荷」是两回事。
 *
 *   · **不变量 D｜认得出就必须仍是合法 JSON**：凡 `isRecognizedPlatformPayload` 为真的内嵌载荷，
 *     脱敏产物必须 `JSON.parse` 得动、键名逐字不变（由 C 保证不会掉进破坏性兜底，由递归实现保证结构完好）。
 *
 * ★ 2026-09-06 第 4 轮返工（收口轮·三条收紧，对抗式复核在第 3 轮的实现里又打穿了三类）：
 *  · **@ 占位符白名单封顶位数**：老写法 `@_user_\d+` 不限位数，`@_user_` 就成了一张万能通行证——
 *    实测 19 位卡号、18 位证件号跟在它后面一个字符都没换就落了盘，脱敏器与严尺两把尺同时放行。
 *    现在只认「`@_user_` 后至多 3 位数字」与 `@_all`；后面还跟着数字的**整个记号都不算占位符**，照常按正文换。
 *  · **数位要把小数位一起数**：老写法先 `Math.floor` 再数整数部分，小数点后面因此是一整片**免检区**
 *    （`0.13800001111` 实测原样落盘、两道闸全放行）。现在按「整数位 + 小数位」总和过线。
 *  · **「这条形态还没登记」必须当场可见**（判在契约⓪c，本文件这边导出 `isSampleProtocolKey` 供其取同一份名单）：
 *    键名一个都没登记的载荷会退回「整串按正文换」，键名被打成 `xxxxxxxx`——样本进了仓库却什么都解析不出，
 *    而且一声不吭（实测飞书 system / todo / merge_forward 三种无附件形态全中）。
 *    采样口存在的全部理由就是采到还没见过的新形态，「没登记」得当场红并提示补一行，不能静默降级成废样本。
 *
 * ★ 2026-09-06 第 5 轮返工：前四轮的修法都对，但它们都是**枚举出来的**，所以总能被换个写法绕过。
 *   这一轮把三处「认得出才换 / 长得像就放」的枚举式判据换成**默认拒绝**。
 *   ——★口径校正（第 6 轮）：当时这里写的是「判据本身覆盖全集」，**那句话当时就不成立**：
 *     覆盖整个码点空间的只有**字符级**那一档（不变量 G，由契约⑭i 的 111 万码点扫描量着）；
 *     字符之上还有三处按名单放行的口子——@ 占位符、`STRUCTURAL_VALUES` 词表、键名，
 *     第 5 轮只收了前两处的一半，第 6 轮才把它们各自封上并逐条写清封到哪儿。
 *
 *   · **不变量 G｜脱敏按 Unicode 类别工作，覆盖整个码点空间**。老 `maskChar` 只认三类字符
 *     （ASCII 数字、ASCII 字母、CJK 基本区 `[一-鿿]`），其余**一律原样穿过**；严尺 `isMaskedText` 镜像了
 *     同一个盲区，所以永远看不见。实测：全角 `１３８００００１１１１`、阿拉伯-印度 `١٣٨٠٠٠٠١١١١`、
 *     日文假名、西里尔、CJK 扩展 A（㐖）/ 扩展 B（𠮷，人名常用字）全部逐字落盘，两把尺零告警。
 *     现在改成按 Unicode 属性分档：`\p{Nd}`（**任何书写系统**的十进制数字）换成它自己那组的「零」、
 *     `\p{L}` 等一切承载内容的类别换成同宽度的占位字符，**只有标点 `\p{P}`、空白、以及 ASCII 符号
 *     （`+ = < > | ~ $ ^` 这些真正的协议语法）原样保留**。口径是「凡是能承载身份/内容的字符一律换，
 *     换不动的才留」，而不是「认得出的才换」——**单个码点**的去处只有这两处，没有第三种。
 *     ——这句只管**字符级**这一层：整段跳过字符分类器的白名单（@ 占位符、平台词表）不在它的射程里，
 *       那两处各自由第 6 轮的空白夹持＋数字预算、以及契约⑭j 的逐成员上锁管着。
 *
 *   · **不变量 H｜两把尺是同一把**。严尺不再自己写一份「什么算已脱敏」，而是直接判**脱敏器的不动点**：
 *     `looksScrubbed(s) ⇔ scrub(s) === s`。脱敏器换什么、留什么，尺子自动跟着走，
 *     **值**这一半不会再分叉——前两轮的盲区全是「测试端自己抄了一半」造成的，这一轮把「能抄一半」这件事去掉。
 *     ——★口径校正（第 6 轮）：当时写的是「结构上不可能再分叉」，而复核在测试端又找出**第三把尺**：
 *       契约⑭e 里「≥7 位连号必须整串同一个字符」是手写的另一条判据，会对脱敏器自己的合法产物假红
 *       （跨书写系统写的号码脱完是各自书写系统的零，`００…٠٠…` 就被它判红）。已改成从分类器推出来
 *       （每个数字必须是 `maskSampleText` 的不动点＝它自己那组的零）。「不可能分叉」只在**判据只有一处真源**
 *       时成立，所以第 6 轮把键名那一半也一并按同一个写法导出（`maskSampleKeyName` / `looksScrubbedKeyName`）。
 *
 *   · **不变量 I｜信封层的放行也收成词表**。老实现在信封层用 `looksProtocolToken`（形状判据）放行结构性键的值，
 *     而形状判不出「这串是枚举还是人写的」：实测 `{status:"138-0000-1111"}`、`{status:"6222.0212.3456.7890"}`
 *     逐字落盘，`110101-19900307-4567` 反倒因为有 8 位连号被脱掉——**拦不拦全看用户怎么打分隔符**。
 *     现在信封层与内嵌层同一条规矩：值确实落在 `STRUCTURAL_VALUES` 闭合词表里才原样放行，词表外一律换。
 *     ——为了不因此弱化能力（`cmd` 被换掉 ⇒ `parseFrame` 认不出捕获到的帧 ⇒ 整条企微采样通道作废），
 *       词表同时补齐两条通道**信封层的协议记号**（解析器真正 branch 的那些）；没登记的新枚举照旧被换掉，
 *       但由契约⓪e 当场判红并提示补一行——与「没登记的新形态要当场可见」是同一副药。
 *
 * ★ 2026-09-06 第 6 轮返工（收口轮·复核只剩三条，逐条照做）：
 *
 *   · **@ 占位符白名单是唯一活着的枚举式豁免，而它能被重复拼接**。第 4 轮把 `@_user_\d+` 收成 `\d{1,3}`
 *     只堵了「一个记号里塞长号码」。实测（真 `captureInbound` 落盘）：
 *     `我的号 @_user_138@_user_000@_user_111@_user_1 记一下` 落盘后数字逐字保留、`looksScrubbed` 判 true，
 *     而手机号原文 grep 与「≥7 位连号」两条体检都因为数字被记号隔开而漏；18 位证件号同样能整条带出。
 *     修法＝按真机上的实情把模式收严（占位符永远被空白或串首尾夹着、绝不与另一个占位符相邻）
 *     ＋**把记号里的数字一律换成同长的 0**。详见下面 `MENTION_TOKEN` 与 `maskSameShape`。
 *     （中间试过「每串发一份数字预算」，第 7 轮被打回：预算是**按字符串**发的，而富文本正文本来就是多段，
 *     每段各拿一份，跨段拼起来照样是完整号码——归零与「分几段写」无关，才是完备的那一档。）
 *
 *   · **信封层从不判键名**（不变量 J）。内嵌层专门立了两道闸管「键名可能不是平台写的」，信封层一道都没有：
 *     实测 `{action:{form_value:{"客户张三的手机":"13800001111"}}}` → 值变成 `00000000000`，
 *     键名逐字落盘，两道闸全静默。今天两处采样口拿到的信封都是平台自造的，所以这条**没有活路径**，
 *     但平台哪天下发一个以用户标识为键的 map 就会静默外泄。现在键名与值走同一条「默认拒绝」：
 *     判不出「这有可能是平台协议字段名」就按正文换（见 `keyCanBeProtocolField`）。
 *     ——★**已知缺口**（写在这儿，不假装没有）：短、低熵、纯 ASCII 的用户标识当键名时（如 `lisi002`）
 *       与真字段名分不开，运行时会原样落盘；契约⓪b 那把键名严尺量的就是本文件的判据，所以**它也不红**。
 *       这一档今天靠的是「没有活路径」（两处采样口拿到的信封都是平台自造的），不是靠闸拦住的。
 *       要连它也拦住，就得把信封层键名收成闭合名单（默认拒绝），代价是**平台新加的字段名会被打烂**
 *       ——那正是采样口存在的理由（采到还没见过的新形态），所以没这么做；真要收，得用户点头。
 *
 *   · **测试端那把第三尺已删**：⑭e 的「≥7 位连号必须整串同一个字符」不是从脱敏器推出来的，
 *     会对合法产物假红（跨书写系统的号码脱完是各自书写系统的零）。改成从分类器推：
 *     串里每个数字都必须是 `maskSampleText` 的不动点（＝它自己那组的零）。
 *
 * 与现有的字段名校准日志**并存不替换**：那几处日志一行不动，这里是纯新增的一条能力。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 开关：设成一个目录路径才采样；不设＝彻底关（默认）。 */
const ENV_DIR = 'OWLAGENT_CHANNEL_SAMPLE_DIR';
/** 单条样本的字节上限：一条帧再大也不该把磁盘写满（超了如实标 truncated，绝不静默丢字段）。 */
const MAX_SAMPLE_BYTES = 256 * 1024;

/**
 * 正文类键名：内容本身要换掉，但**长度与字符类保持**（中文换「样」、英文换 x、数字换 0）。
 * 与「结构性白名单」的区别：这几个键即便值恰好落在平台词表里也必须换（用户完全可能就发了「text」两个字）。
 */
const CONTENT_KEYS = new Set(['content', 'text', 'recognition', 'asr', 'speech_text', 'title', 'desc', 'description', 'file_name', 'filename', 'name', 'nickname', 'nick_name']);

/**
 * ★结构性键名白名单：这些键的**值本身就是形状**（消息类型/事件类型/标签/协议枚举），
 * 换掉就没法按类型分支解析，样本也就失去了契约价值。除此之外的字符串一律换（默认拒绝）。
 * 注意刻意**不收** errmsg：平台错误串有可能把令牌回显进来，宁可换掉——解析分支从来不看它。
 */
const STRUCTURAL_KEYS = new Set([
  'cmd', 'type', 'tag', 'schema', 'template', 'mode',
  'msgtype', 'msg_type', 'message_type', 'chattype', 'chat_type', 'eventtype', 'event_type',
  'lang', 'language', 'locale', 'rating', 'status', 'state',
  'text_align', 'text_size', 'wide_screen_mode', 'update_multi',
]);
/** 键名以这些后缀结尾的也算结构性（sender_type / id_type / receive_id_type…都是枚举）。 */
const STRUCTURAL_KEY_SUFFIX = /_type$/;
/**
 * 平台枚举词表：**值**落在这里的字符串原样保留，不管它挂在哪个键下。
 * 全是固定的协议词汇，不可能是任何人的身份标识——这是「换得更狠」与「样本仍可解析」的两全那一半：
 * 新协议字段哪怕键名没登记，只要值是这些词，形状照样保得住。
 */
const STRUCTURAL_VALUES = new Set([
  'text', 'image', 'file', 'audio', 'video', 'voice', 'post', 'media', 'markdown', 'sticker', 'system', 'interactive', 'mixed', 'link',
  'single', 'group', 'p2p', 'groupchat', 'private',
  'like', 'dislike', 'up', 'down', 'none', 'ok', 'success', 'fail', 'error',
  'button', 'div', 'action', 'note', 'hr', 'img', 'a', 'at', 'plain_text', 'lark_md',
  'primary', 'default', 'danger', 'laser', 'blue', 'red', 'grey', 'green',
  'true', 'false',
  // ★2026-09-06 第 5 轮（终局轮）补：两条通道**信封层的协议记号**。
  // 上一轮靠 looksProtocolToken 这条「长得像协议词就放行」的形状判据兜住它们，而形状判据分不出
  // 「这串是枚举还是人写的」——实测带分隔符的号码（138-0000-1111 / 6222.0212.3456.7890）原样落盘。
  // 形状判据既然堵不住，就换成词表登记（默认拒绝）；而这几个词是**解析器真正 branch 的那些**，
  // 不登记的话捕获到的帧连 parseFrame 都认不出（cmd 一被换掉 isMsgCallback 就恒假），整条企微采样通道作废。
  'aibot_msg_callback', 'aibot_event_callback',
  'enter_chat', 'feedback_event', 'template_card_event', 'disconnected_event',
  // 另一条通道的消息类型枚举（真机可见的几种无附件形态，登记了样本才留得住类型分支）
  'merge_forward', 'todo', 'share_chat', 'share_user', 'location', 'folder',
  '2.0', // 卡片协议版本号：平台常量，不是任何人的数据
]);

/**
 * ★@ 占位符原样保留：飞书群消息正文里的 `@_user_1` / `@_all` 是**位置记号**不是身份
 * （真实身份在 mentions[].id 里，那个照换不误）。把它一起换掉会让「@ 占位符要剥干净」这条契约
 * 在真机样本上永远测不到——保住它既不泄任何东西，又让样本继续能验那条分支。
 *
 * ★2026-09-06 第 4 轮返工（收口轮）：位数**必须封顶**。
 * 老写法 `@_user_\d+` 对位数不设限，于是 `@_user_` 成了一张万能通行证——
 * 实测 `@_user_6222021234567890123`（19 位卡号形态）、`@_user_110101199003074567`（18 位证件号形态）
 * 一个字符都没换就落了盘，脱敏器与严尺**两把尺同时放行**，追进 fixtures 后契约 26/26 还全绿。
 * 真机上的占位符就是 `@_user_1 … @_user_N`（N 是这条消息里第几个被 @ 的人，三位数已经是极夸张的群），
 * 所以白名单收成「至多 3 位数字」。后面还跟着数字的**整个记号都不算占位符**，照常按正文脱敏
 * （`@_user_622…` 里那 3 位也一并换掉——留 3 位就等于给号码开了个 3 位的窗）。
 *
 * ★2026-09-06 第 6 轮返工：上一轮只堵了「**一个**记号里塞长号码」，没堵「**多个**记号首尾相接」。
 * 实测（真 captureInbound 落盘）：`我的号 @_user_138@_user_000@_user_111@_user_1 记一下`
 * 落盘后数字 138 / 000 / 111 / 1 逐字保留、`looksScrubbed` 判 true，而手机号原文 grep 与
 * 「≥7 位连号」两条体检都因为数字被记号隔开而漏；18 位证件号同样能整条带出。
 * 现在按真机上的实情把模式收严——**占位符永远被空白或串首尾夹着，绝不与另一个占位符相邻**：
 *  · 前后都必须是空白或串的边界（`(?<![^\p{White_Space}])` / `(?![^\p{White_Space}])`）：
 *    首尾相接、或拿 `-` `.` 之类当分隔符串起来的写法一律不再算占位符，整段按正文换；
 *  · 再把记号里的**数字一律换成同长的 0**（第 7 轮返工）：这一条与「分几段写」无关，
 *    所以跨段拼接也拼不出任何号码；而且它是纯函数（处处同一结果、标准幂等），
 *    正文与 `mentions[].key` 照旧对得上，严尺＝脱敏器的不动点这条也照旧成立。
 *    ——中间试过「每串发一份数字预算」，第 7 轮被打回：预算按**字符串**发，而飞书富文本正文是多段 text、
 *      企微 mixed 是多条 msg_item，每段各拿一份，复核走真落盘拼出了 11 位手机号与 18 位证件号，两把尺全静默。
 *    ——已知代价（有意为之）：脱完分不出 `@_user_1` 与 `@_user_2`。那个序号本来就对应到 `mentions` 里的真人，
 *      脱掉它才对；样本要的是**形状与条数**，这两样一个没少。
 */
/** 占位符模式的**唯一真源**：脱敏器（maskSameShape）与严尺（looksScrubbed）都从这里取，改一处两边一起走。 */
const MENTION_TOKEN_CORE = '@_user_\\d{1,3}|@_all';
/**
 * 「被空白或串首尾夹着」的占位符。两侧用**否定式**写（`(?<![^\s])`＝前面要么是空白要么就是串首），
 * 这样 `@_user_1234` 会在回溯到 `@_user_123` / `@_user_12` / `@_user_1` 时被后面那个数字一路顶掉，
 * 而 `@_user_138@_user_000` 的第一个记号被后面的 `@` 顶掉、第二个记号被前面的 `8` 顶掉——两个都换。
 */
const MENTION_TOKEN = new RegExp(`(?<![^\\p{White_Space}])(?:${MENTION_TOKEN_CORE})(?![^\\p{White_Space}])`, 'gu');

/**
 * ★不变量 G｜脱敏按 **Unicode 类别**工作，判据覆盖整个码点空间（2026-09-06 第 5 轮·终局轮）。
 *
 * 老写法按「枚举字符类」工作——只认 ASCII 数字、ASCII 字母、CJK 基本区 `[一-鿿]`，其余一律原样穿过。
 * 那是一份名单，所以总能换个写法绕过，实测四类全中：全角数字 `１３８００００１１１１`、
 * 阿拉伯-印度数字 `١٣٨٠٠٠٠١١١١`、日文假名 / 西里尔、CJK 扩展 A（㐖）与扩展 B（𠮷，人名常用字）
 * 逐字落盘，而严尺镜像了同一个盲区所以零告警。
 *
 * 现在把码点空间**划成两半**，没有第三种去处：
 *  · **留**＝`\p{White_Space}` ∪ `\p{P}`（标点，含全角的「，。、《》」）∪ ASCII 范围内的 `\p{S}`
 *    （`+ = < > | ~ $ ^` 反引号——URL / JSON / base64 里真正的协议语法）。这些字符不含字母也不含数字，
 *    承载不了身份或内容，却是「URL 三段主机、路径两级、JSON 花括号」这些**契约要测的形状**本身。
 *  · **换**＝其余全部（字母、任何书写系统的数字、组合符、非 ASCII 符号与表情、格式控制符……）。
 *    连零宽字符也换：零宽串本来就能把一串号码藏成肉眼不可见的一段。
 */
const RE_KEEP_AS_IS = /[\p{White_Space}\p{P}]/u;
/** ASCII 范围内的符号（`+ = < > | ~ $ ^` 与反引号）：协议语法，留；同样的类别出了 ASCII 就是内容（表情、各种记号），换。 */
const RE_SYMBOL = /\p{S}/u;
/** 十进制数字（**任何**书写系统）。Unicode 保证 `Nd` 十个数字在码位上连续成组，下面的「找组首」正是靠这条。 */
const RE_DECIMAL_DIGIT = /^\p{Nd}$/u;
/** 非 ASCII 的 BMP 占位字（假名 / 西里尔 / 谚文 / CJK 各扩展的 BMP 部分都换成它，占 1 个 UTF-16 单元）。 */
const PLACEHOLDER_BMP = '样';
/** 星形面（cp > 0xFFFF）的占位字：占 2 个 UTF-16 单元，换掉 𠮷 这类字时**长度一字不差**（保形的前提）。 */
const PLACEHOLDER_ASTRAL = '\u{20000}';

/**
 * 一个十进制数字所在那一组的「零」。Unicode 对 `Nd` 有硬约束：每一组十个数字**码位连续、从 0 排到 9**，
 * 所以先往回走到这一整段连续数字的段首，再对 10 取余就拿到它是几，减掉就是组首。
 * 这样 `１３８…` → `０００…`、`١٣٨…` → `٠٠٠…`：**每一种书写系统都换成它自己的零**，
 * 既不改宽度也不改书写系统，而且「零」本身就是自己那组的零 ⇒ 天然幂等。
 *
 * ★为什么要「先找段首再取余」而不是「往回走至多 9 步」：全码点扫描（契约⑭i）当场打出来的——
 *   有两处**相邻两组数字首尾相接**（U+116D0…116E3 是两组、U+1D7CE…1D7FF 一连五组），
 *   往回走 9 步会停在后一组的中间，于是 `116DA`（后一组的 0）被换成 `116D1`（前一组的 1）：
 *   既换错了数字，脱两遍还不一样（不幂等），严尺跟着就再也收不下自己的产物。
 *   连续段一定是整组整组接起来的（每组恰好十个），所以对 10 取余在任何一段上都准。
 */
function digitZeroOf(cp: number): number {
  let runStart = cp;
  while (runStart > 0 && RE_DECIMAL_DIGIT.test(String.fromCodePoint(runStart - 1))) runStart--;
  return cp - ((cp - runStart) % 10);
}

/**
 * 一个字符的「同类替身」。入参是**一个码点**（调用方用 `[...s]` 拆，星形面字符不会被拆成两半）。
 * 每个替身都落在自己那一档里（`x`→`x`、`样`→`样`、组零→组零），所以 `maskChar` 是幂等的，
 * 严尺可以直接拿「是不是不动点」当判据（不变量 H）。
 */
function maskChar(ch: string): string {
  if (RE_KEEP_AS_IS.test(ch)) return ch; // 标点与空白：结构，留
  const cp = ch.codePointAt(0)!;
  if (cp < 0x80 && RE_SYMBOL.test(ch)) return ch; // ASCII 符号＝协议语法，留
  if (RE_DECIMAL_DIGIT.test(ch)) return String.fromCodePoint(digitZeroOf(cp)); // 任何书写系统的数字 → 它自己那组的零
  if (cp >= 0x61 && cp <= 0x7a) return 'x'; // ASCII 小写
  if (cp >= 0x41 && cp <= 0x5a) return 'X'; // ASCII 大写
  return cp > 0xffff ? PLACEHOLDER_ASTRAL : PLACEHOLDER_BMP; // 其余一切承载内容的字符（默认拒绝）
}

/** 逐码点换（星形面字符不会被拆成两半），不带任何豁免——`maskSameShape` 的内核。 */
function maskRun(s: string): string {
  return [...s].map(maskChar).join('');
}

/**
 * 同长同字符类替换（按**码点**逐个换，绝不改 UTF-16 长度）。被空白/串首尾夹着的 @ 占位符**保留形状**，
 * 但里头的数字**按本串内出现顺序重新编号**（补零保持同长）——第 7 轮返工。
 *
 * 为什么不是「给每串发一份数字预算」（第 6 轮那版）：预算是**按字符串**发的，而飞书富文本正文本来就是
 * 多段 text、企微 mixed 是多条 msg_item，每段各拿一份预算。实测一条 post 分两段写
 * `我的号 @_user_138 @_user_000` / `@_user_011 @_user_11 记一下`，落盘后拼起来正是完整手机号，
 * 三段就是 18 位证件号，而两把尺与全部体检照旧全静默——「按串封顶」这条线拦不住跨段拼接。
 *
 * 数字一律归零是**完备**的：脱完的占位符里一个用户填的数字都没有，不管他分几段写、怎么拼。
 * 它还是**纯函数**（同一个记号在哪儿都得同一个结果），所以正文与 `mentions[].key` 这些分散在不同
 * 字符串里的同一个记号照旧对得上，不需要任何跨串共享状态；也因此标准幂等（0 再归零还是 0），
 * 严尺＝脱敏器的不动点这条照旧成立——手搓一条 `@_user_138` 进来，脱出来是 `@_user_000`、
 * 不等于自身，**当场判红**，不必再为它单写一把尺。
 *
 * 代价（有意为之）：脱完分不出 `@_user_1` 与 `@_user_2` 了。那个序号本来就对应到 `mentions` 里的真人，
 * 脱掉它才对；样本要的是**形状与条数**，这两样一个没少。
 */
function maskSameShape(s: string): string {
  let out = '';
  let last = 0;
  for (const m of s.matchAll(MENTION_TOKEN)) {
    const tok = m[0];
    const at = m.index ?? 0;
    out += maskRun(s.slice(last, at));
    // 记号的**形状**留着（下游那条「@ 占位符要剥干净」的契约靠它在真样本上还测得到），
    // 里头的数字一律换成同长的 0——用户填进去的数字一个都活不下来。
    out += tok.replace(/\d/g, '0');
    last = at + tok.length;
  }
  return out + maskRun(s.slice(last));
}

/**
 * ★不变量 J｜**键名**也得过闸（2026-09-06 第 6 轮返工）。
 *
 * 老实现只脱**值**，键名一个字不改。内嵌层因此专门立了两道闸管「键名可能不是平台写的」
 * （`isRecognizedPlatformPayload`：认不出就整串按正文换），而**信封层一道对应的都没有**：
 * 实测 `{action:{form_value:{"客户张三的手机":"13800001111"}}}` → 值老老实实变成 `00000000000`，
 * 键名「客户张三的手机」逐字落盘，脱敏器与严尺两道闸全静默。
 *
 * 这条判的是「这个键名**有没有可能**是平台自己构造的协议字段名」，判不是就按正文换掉：
 *  · 不是纯 ASCII 的标识符形状（含中文 / 空白 / 引号 / 表情…）→ 一定不是协议字段名；
 *  · 键名里数字总数过线（≥`LONG_NUMBER_DIGITS`）→ 这是拿号码当键，不是字段名；
 *  · 有 ≥12 位的连串字母数字、里面既有数字又有 8 种以上字符 → 这是个标识（open_id / union_id
 *    真被平台当 map 键下发时就长这样），不是字段名。刻意要求「里面得有数字」：
 *    纯字母的长驼峰（`originalMessageIdentifier` 那种）是正经字段名，不许误伤。
 *
 * ★**它挡不住什么**（不写「所以覆盖全集」，只写查证过的事实）：一个**短、低熵、纯 ASCII** 的用户标识
 * 当键名时（例如 `lisi002`），这条判据与真字段名分不开，会原样落盘；而契约⓪b 那把键名严尺量的正是
 * 本函数的不动点，所以**它也不会红**——这一档今天没有任何一道闸拦得住，是明写在这儿的已知缺口。
 * 现状为什么还能接受：两处采样口拿到的信封都是平台自造的，今天**没有活路径**能把用户标识送进键名。
 * 要连这一档也堵住，只能把信封层键名收成闭合名单（默认拒绝），代价是平台新加的字段名会被打烂
 * ——那正是采样口存在的理由（采到还没见过的新形态），所以没这么做；真要收，得用户点头。
 */
function keyCanBeProtocolField(k: string): boolean {
  if (!k) return true; // 空键名不承载任何东西，也没法换（换了长度就变）
  if (!/^[A-Za-z0-9_$][A-Za-z0-9_$.:-]*$/.test(k)) return false;
  if ((k.match(/\d/g) || []).length >= LONG_NUMBER_DIGITS) return false;
  for (const m of k.matchAll(/[A-Za-z0-9]{12,}/g)) {
    if (/\d/.test(m[0]) && new Set(m[0]).size > 8) return false;
  }
  return true;
}

/**
 * 一个键名的脱敏产物：能当协议字段名的原样，否则按正文逐字换（不吃 @ 占位符那条豁免——
 * 键名里出现占位符是没有的事，多留一条豁免就是多一个可绕的口子）。
 */
function maskKeyName(k: string): string {
  return keyCanBeProtocolField(k) ? k : maskRun(k);
}

/**
 * 脱敏一个标识/密钥类字符串：**长度与字符类一律不变**。
 * URL 特殊照顾：协议与主机的形状保住（`https://` 前缀原样、点号原样），只把可辨识的段换掉——
 * 这样「这是个 https 直链、主机三段、路径两级」这些契约测试真正在意的形状仍在。
 */
function maskIdentifier(s: string): string {
  if (/^https?:\/\//i.test(s)) {
    const m = /^(https?:\/\/)([\s\S]*)$/i.exec(s)!;
    return m[1] + maskSameShape(m[2]);
  }
  return maskSameShape(s);
}

/**
 * ★平台协议键名白名单（2026-09-06 第 2 轮返工）：**整棵子树的键名都在这份名单里**的内嵌 JSON，
 * 才当「平台协议载荷」按结构递归脱敏（键名保留）；认不出的一律退回「整串按正文换」。
 * 名单＝解析器真读的字段（text / title / tag / image_key / file_key / file_name / plan_task…）＋ 平台自己的协议词，
 * 与 `CONTENT_KEYS`、`STRUCTURAL_KEYS` 取并集使用。用户粘的 JSON 恰好全用这些英文键名的概率极低；
 * 万一撞上（比如 `{"name":"张三"}`）也只是「键名是个通用英文词」，**值照样被换**。
 * ——这句只说得了**这条路**：内嵌载荷要按结构走，就得每个键名都在这份名单里，而名单里全是通用协议词，
 *   所以这条路上落盘的键名不带身份。键名带身份的那一类走的是另一条路（认不出 → 整串按正文换），
 *   信封层的键名则由不变量 J（`keyCanBeProtocolField`）判，两条路各自的已知缺口写在文件头第 6 轮那节。
 * 平台将来加了新字段而这里没登记：那条载荷退成整串换掉——比键名外泄安全，补一行进名单即可恢复结构。
 */
const PROTOCOL_KEYS = new Set([
  'image_key', 'image_keys', 'file_key', 'file_name', 'file_size', 'file_token', 'duration', 'un_escape', 'href',
  'at_users', 'user_id', 'user_name', 'open_id', 'union_id', 'app_id', 'tenant_key', 'chat_id', 'message_id',
  'root_id', 'parent_id', 'plan_task', 'idx', 'index', 'value', 'url', 'key', 'id', 'style',
  'elements', 'header', 'config', 'actions', 'fields', 'columns', 'width', 'height', 'size', 'seq', 'lines',
  'alt', 'caption', 'emoji_type', 'image', 'media', 'post', 'rich_text', 'sticker', 'card',
]);
/**
 * ★不变量 B 的那条线：**整数位 + 小数位加起来** ≥7 位的数字当**数据**看，不当结构——
 * 手机号 / QQ / 证件号 / 卡号都在这条线之上，而平台真正在意的数字（张数、下标、时长秒数、宽高、errcode）
 * 都在这条线之下。落在线上的数字换成同位数的占位数，**位数（＝量级）这项形状留着，具体值一个都不留**。
 * ★「小数位也数」是第 4 轮返工加的：只数整数位＝把小数点后面整片划成免检区（`0.13800001111` 实测原样落盘）。
 */
const LONG_NUMBER_DIGITS = 7;

/**
 * 一个数字拆成「整数位数 / 小数位数」。
 * 基准取 `toExponential()`（不带参数时 JS 给的是**唯一确定这个数所需的最少有效位**），
 * 一次把三种记法都摆平：`1.3800001111e-1` / `1.234567e+6` / `1.5e+22`。
 *  · intDigits＝指数 ≥0 时是「指数 + 1」，否则整数部分就是一个 0，算 1 位；
 *  · fracDigits＝有效位里落在小数点右边的那些（不够则为 0）。
 * ★ ≥1e21 时 JS 把数字转成 `1e+21` 这种记法，照字符串长度数位会错得离谱
 *   （实测 1e21 数成 5 位＝当短数字放行，1.5e22 数成 7 位后被换成 7 位占位数——量级整个错掉）。
 */
function decimalDigitsOf(n: number): { int: number; frac: number } {
  const a = Math.abs(n);
  if (!Number.isFinite(a)) return { int: 0, frac: 0 };
  const [mant, expRaw] = a.toExponential().split('e');
  const exp = Number(expRaw);
  const significant = (mant || '0').replace('.', '').length;
  return { int: exp >= 0 ? exp + 1 : 1, frac: Math.max(0, significant - 1 - exp) };
}

/**
 * 一个数字有几位数字——**整数位 + 小数位**一起数。
 * ★2026-09-06 第 4 轮返工（收口轮）：老写法先 `Math.floor` 再数整数部分的长度，于是**小数是一整片免检区**——
 * 实测 `0.13800001111` 被数成 1 位（整数部分就是个 0）＝当短数字原样落盘，脱敏器与严尺两把尺一起放行；
 * 把号码往小数点后面一塞就能整条溜过去，塞多长都行。现在按总位数算，小数里的号码同样过不了线。
 */
function digitsOf(n: number): number {
  const d = decimalDigitsOf(n);
  return d.int + d.frac;
}

/**
 * 同位数的占位数：7 位 → 1000000、11 位 → 10000000000。短数字原样（它们确实是结构）。
 * 非整数落到线上时换成「同整数位数的占位数 + 0.1 的小数尾」——`1234.5678901` → `1000.1`、
 * `0.13800001111` → `0.1`：量级与「它是个小数」这两项形状留着，具体数字一位都不留
 * （小数位数没法在 JSON 数字里保住，`0.10000000000` 序列化回去就是 `0.1`，所以不假装保它）。
 */
function maskNumber(n: number): number {
  if (!Number.isFinite(n)) return n;
  if (digitsOf(n) < LONG_NUMBER_DIGITS) return n; // ★这条线只由 digitsOf 说了算（数位口径只留一处真源）
  const { int, frac } = decimalDigitsOf(n);
  const sign = n < 0 ? -1 : 1;
  if (Math.abs(n) < 1) return sign * 0.1; // 整数部分就是个 0：换成 0.1，仍是个不足 1 的小数（量级这项形状留着）
  const head = Math.pow(10, int - 1);
  return frac > 0 ? sign * (head + 0.1) : sign * head;
}

/**
 * 「这个数字已经是占位数了吗」——严尺那一侧的反函数。
 * 直接拿 `maskNumber` 当判据（脱它一遍还是它自己＝它已经是脱敏产物），两边天然同源、也天然幂等：
 * 各写一份判定正是第 2 轮返工踩过的坑（严尺与脱敏器口径分叉，真产物一追进 fixtures 就假红）。
 */
function isMaskedNumber(n: number): boolean {
  return !Number.isFinite(n) || maskNumber(n) === n;
}

/**
 * ★「这个词能不能进 `STRUCTURAL_VALUES`」的自检判据（2026-09-06 第 5 轮·终局轮）。
 *
 * 这里**不再**用它来放行运行时的值——第 3/4 轮那条 `looksProtocolToken` 正是这么用的，
 * 而形状判据分不出「这串是平台枚举还是人写的字」：实测 `{status:"138-0000-1111"}` 与
 * `{status:"6222.0212.3456.7890"}` 逐字落盘，`110101-19900307-4567` 反倒因为有 8 位连号被脱掉，
 * **拦不拦全看用户怎么打分隔符**。所以放行改成词表登记（默认拒绝），形状判据退居一线之后：
 * 它现在只用来给词表本身**上锁**（契约⑭j 逐个成员量），防止有人往词表里塞一个人名或号码当后门。
 *
 * 判据本身：纯 ASCII、无空白、不超 40 字、数字总数少于长数字线、也不是高熵标识。
 * ★「数字**总数**」而不是「连续数字串」是这一轮改的：连续串的口径被分隔符一打就散
 *   （`138-0000-1111` 没有 7 位连号，却明明白白是个 11 位手机号）；数字总数与分隔符怎么打**无关**，
 *   而且与 `maskNumber` 那边「整数位＋小数位一起数」的口径是同一条线（同一个 LONG_NUMBER_DIGITS）。
 */
function looksProtocolToken(s: string): boolean {
  if (!s || s.length > 40) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(s)) return false; // 有空白 / 中文 / 别的符号 → 不是协议词
  if ((s.match(/\d/g) || []).length >= LONG_NUMBER_DIGITS) return false; // 数字总数过线＝这是个号码，不是枚举
  for (const m of s.matchAll(/[A-Za-z0-9]{12,}/g)) if (new Set(m[0]).size > 8) return false; // 高熵标识
  return true;
}

/** 这个键名算不算「协议字段」（白名单 ∪ 正文键 ∪ 结构性键）。 */
function isProtocolKey(k: string): boolean {
  const lk = k.toLowerCase();
  return PROTOCOL_KEYS.has(lk) || CONTENT_KEYS.has(lk) || isStructuralKey(lk);
}

/**
 * 递归体检：**只看形状不看内容**——每个键名都在协议名单里就算数。
 * ★不变量 C：这里刻意**不看值**。上一轮在这儿加过一条「不许有 ≥7 位裸数字」，
 * 结果真平台载荷（飞书 media 的毫秒 duration、上兆的 file_size）只因带了个大数字就整体认不出来，
 * 退回「整串按正文换」后键名被打烂、产物连合法 JSON 都不是。长数字自己的风险归 maskNumber 管。
 */
function payloadLooksProtocol(v: unknown): boolean {
  if (Array.isArray(v)) return v.every(payloadLooksProtocol);
  if (v && typeof v === 'object') {
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (!isProtocolKey(k) || !payloadLooksProtocol(val)) return false;
    }
  }
  return true;
}

/**
 * ★这段解析出来的 JSON 是不是「认得出的平台协议载荷」——两条同时满足才算：
 *  ① 顶层是**对象**（顶层是数组的十有八九是用户粘的清单，实测 `[13800001111]` 就是这么漏出去的）；
 *  ② 递归下去每个键名都在协议名单里。
 * 认不出＝当正文整串换（零外泄）；认得出才保结构，让飞书那条主力通道的样本仍解析得动。
 */
function isRecognizedPlatformPayload(v: unknown): boolean {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  return payloadLooksProtocol(v);
}

/**
 * 「这个字符串其实是一段 JSON」——飞书的 content 就是这么装的。
 * 只认对象/数组（`{`/`[` 开头且解析得出），不认裸数字/裸串：`JSON.parse('42')` 也能过，
 * 但把 `"42"` 当 JSON 处理毫无意义，反而会把一段正文误当结构放行。
 */
function parseEmbeddedJson(s: string): unknown | undefined {
  const t = s.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return undefined;
  try {
    const v: unknown = JSON.parse(t);
    return v && typeof v === 'object' ? v : undefined;
  } catch {
    return undefined;
  }
}

/** 这个键的值是不是「结构」（枚举/标签），可以原样留着。 */
function isStructuralKey(k: string): boolean {
  return STRUCTURAL_KEYS.has(k) || STRUCTURAL_KEY_SUFFIX.test(k);
}

/**
 * 递归保形脱敏：字段一个不删、数组长度不变、嵌套层级不变。
 * `embedded`＝这棵子树是不是**从字符串里解析出来的**（也就是平台原样搬运的一段 blob，谁写的都可能）。
 * 信封层 `embedded=false`：键与值都是平台构造的，结构性键还能按不变量 A2 放行；
 * 内嵌层 `embedded=true`：键名不再为值背书，只有落在平台词表里的值才留（不变量 A1）。
 */
function scrub(v: unknown, keyHint = '', embedded = false): unknown {
  if (typeof v === 'string') {
    const k = keyHint.toLowerCase();
    // ★① 装在字符串里的 JSON（飞书 content 的全部语义都在这儿）：解析→递归脱敏→再序列化回字符串。
    //    键名一律保留，所以脱出来的样本仍然解析得动；老实现在这里把整段打成一串 x，直接废掉主力通道的样本。
    //    ★第 2 轮返工：只有**认得出是平台载荷**的才按结构走；用户自己粘的 JSON 认不出，退回下面的「整串换」。
    //    ★第 3 轮返工：往里递归时 embedded 置 true——里面的键名是谁写的都不知道，不能再拿它当放行凭据。
    const inner = parseEmbeddedJson(v);
    if (inner !== undefined && isRecognizedPlatformPayload(inner)) return JSON.stringify(scrub(inner, '', true));
    // ② 正文键：换内容、留形状（即便值恰好是平台词表里的词也照换——用户就是可能只发两个字「text」）
    if (CONTENT_KEYS.has(k)) return maskSameShape(v);
    // ③ 平台词表里的值：原样（不变量 A1，任何层都算——换掉就分不出消息类型，样本也就没法做契约回归了）
    if (STRUCTURAL_VALUES.has(v)) return v;
    // ★④ 兜底＝**换**（白名单默认拒绝）。老实现在这里是「不认识就放行」，实测把 16 位的真实租户标识原样落了盘。
    //    ★第 5 轮（终局轮）：这里原先还夹着一条「信封层的结构性键 + 长得像协议记号就整值放行」。
    //      形状判据分不出枚举与人写的字，实测带分隔符的号码整条溜过去；现在信封层与内嵌层同一条规矩——
    //      值不在词表里就换，`embedded` 只剩「递归到哪一层」的信息意义，不再是一张豁免券。
    return maskIdentifier(v);
  }
  // ★数字也是数据：≥7 位的换成同位数占位数（不变量 B）。短数字原样——张数/下标/时长秒数确实是结构。
  if (typeof v === 'number') return maskNumber(v);
  if (Array.isArray(v)) return v.map((x) => scrub(x, keyHint, embedded));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    const used = new Set<string>();
    // ★用 defineProperty 而不是 out[k] = …：键名恰好是 `__proto__` 时直接赋值会去改原型而不是新增字段，
    //   那条字段就**从产物里凭空消失**了（自查时用真帧打出来的：入参 5 个键、产物只剩 3 个），
    //   而本文件的硬规矩③白纸黑字写着「字段一个不删」——删字段等于把契约测试要测的结构掏空。
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      // ★不变量 J（第 6 轮）：键名自己也过一遍闸；值仍按**原**键名判（换了键名不该改变值的处理口径）。
      let outKey = maskKeyName(k);
      // 两个不同的键换完撞了车（「客户张三的手机」与「客户李四的手机」都成了同一串占位字）时补「0」拉开：
      // 撞车直接覆盖就等于**少一个字段**，那是硬规矩③明令禁止的；补出来的键名再脱一遍还是它自己（幂等）。
      while (used.has(outKey)) outKey += '0';
      used.add(outKey);
      Object.defineProperty(out, outKey, { value: scrub(val, k, embedded), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return v; // 布尔 / null / undefined 原样（它们不承载内容，只是结构）
}

/**
 * ★字符级分类器的**唯一出口**（2026-09-06 第 5 轮·终局轮导出）：一段文本按 Unicode 类别逐码点换完长什么样。
 *
 * 老实现里「什么算已脱敏」是另写的一份判据（「字母只剩 x/X、数字只剩 1-9 之外、汉字只剩样」），
 * 于是它**镜像了 maskChar 的盲区**：脱敏器认不出全角数字 / 假名 / 西里尔 / CJK 扩展区，尺子也照样认不出，
 * 两边一起放行，号码逐字进了仓库还全绿。病根不是「哪几条没抄到」，而是「有两份判据可抄」。
 * 现在**字符级**的判据只有这一份：`looksScrubbed` 走 `scrub`、`scrub` 走 `maskSameShape`，
 * 契约⑭i 那趟全码点扫描也直接量它——这三处同源，改一处三处一起走。
 * ——★第 6 轮补记：当时漏了测试端还手写着**第三把尺**（⑭e 的「≥7 位连号必须整串同一个字符」），
 *   它会对合法产物假红；已改成从这个出口推（每个数字都得是本函数的不动点）。
 *   键名那一半也已按同一个写法各出一处：`maskSampleKeyName` / `looksScrubbedKeyName`。
 */
export function maskSampleText(s: string): string {
  return maskSameShape(s);
}

/**
 * ★脱敏器的「反函数」：这段值**是不是已经被 scrub 处理过**（导出给契约测试当隐私闸的尺子）。
 *
 * ★2026-09-06 第 5 轮（终局轮）：这把尺子不再「与 scrub 的分支一一对应地各写一份」，而是**直接问 scrub**——
 * 「这段已经脱过了」⇔「再让 scrub 脱一遍，一个字节都不变」（脱敏是幂等的，契约⑭f/⑭g 逐条钉着）。
 *
 * 为什么非这么写不可：前四轮里两把尺分叉了**两次**，两次都是「另一侧自己抄了一半」——
 * 第一次是测试端抄漏了三条豁免（URL 协议头 / 内嵌 JSON 键名 / 平台词表），真产物一进 fixtures 就假红；
 * 第二次是这里的 `isMaskedText` 抄了 `maskChar` 的字符类枚举，于是**镜像了它的盲区**：
 * 脱敏器认不出全角数字 / 假名 / 西里尔 / CJK 扩展区，尺子也照样认不出，号码逐字落盘还全绿。
 * 病根不是「哪几条没抄到」，而是「有两份判据可抄」。现在**值**这一半的判据只有一份。
 * ——★第 6 轮口径校正：当时写的是「结构上不可能再分叉」，而复核当场又找出一把手写的第三尺（⑭e 那条，已改）；
 *   另外这把尺**只量值不量键名**，键名那一半到第 6 轮才补上（`looksScrubbedKeyName`，契约⓪b 一起量）。
 *   所以准确的说法是：一处判据只写一份、写在这个文件里，测试端一律取用——而不是「再也不会分叉」。
 *
 * `embedded` 与 scrub() 的同名参数含义完全一致：这个值是不是从字符串里解析出来的那一层。
 * 第 5 轮起两层的规矩已经完全一样（信封层那条形状豁免撤了），这个参数因此没有分支再读它，
 * 但**照旧一路传下去**：调用方仍在如实跟踪层次，将来真要再加一条分层规矩时，只会有一处地方要改。
 */
export function looksScrubbed(value: unknown, key = '', embedded = false): boolean {
  // ★数字：≥7 位的必须已经是同位数占位数（不变量 B 的反函数）
  if (typeof value === 'number') return isMaskedNumber(value);
  if (typeof value !== 'string' || !value) return true;
  return scrub(value, key, embedded) === value;
}

/**
 * ★键名那一半的**唯一出口**（2026-09-06 第 6 轮返工）：一个键名脱完长什么样 / 它是不是已经脱过了。
 * 与值那一半同一个写法——严尺＝脱敏器的不动点，测试端不许再自己抄一份判据（前几轮两把尺分叉的病根就是「有两份可抄」）。
 */
export function maskSampleKeyName(k: unknown): string {
  return maskKeyName(String(k ?? ''));
}
export function looksScrubbedKeyName(k: unknown): boolean {
  const s = String(k ?? '');
  return maskKeyName(s) === s;
}

/** 结构性键名判定（导出给契约测试共用同一份名单，省得两边各抄一半）。 */
export function isSampleStructuralKey(k: string): boolean {
  return isStructuralKey(String(k || '').toLowerCase());
}

/**
 * 「这个键名登记过吗」＝ PROTOCOL_KEYS ∪ CONTENT_KEYS ∪ STRUCTURAL_KEYS（导出给契约测试共用同一份名单）。
 * ★2026-09-06 第 4 轮返工（收口轮）用途：一条内嵌载荷的键名**一个都没登记**时，脱敏器会退回「整串按正文换」，
 * 键名被打成 `xxxxxxxx`——样本进了仓库却什么都解析不出，而且一声不吭（实测飞书 system / todo /
 * merge_forward 三种形态全中）。契约⓪c 现在拿这份名单当场判红，把「没登记」从静默降级变成可见的一行提示。
 */
export function isSampleProtocolKey(k: string): boolean {
  return isProtocolKey(String(k || ''));
}

/**
 * 结构性键名的**全清单**（导出给契约测试遍历）。
 * 为什么要导出清单而不是让测试自己列：不变量 A 的用例要**逐个成员**去打，
 * 名单在这里加了一行、那边却还是手抄的旧清单，新键就成了没人打过的盲区——前两轮返工的病因正是这个。
 * 加一行到 `STRUCTURAL_KEYS`，⑭e 那条用例下一次跑就自动覆盖到它。
 */
export function sampleStructuralKeyList(): string[] {
  return [...STRUCTURAL_KEYS];
}

/**
 * 平台枚举词表的**全清单**与成员判定（2026-09-06 第 5 轮·终局轮导出）。
 * 第 5 轮起「信封层结构性键的值原样放行」这件事**只由这份词表说了算**（形状判据撤了），
 * 于是词表本身成了唯一的后门风险面，得由契约⑭j 逐个成员上锁：
 *  · `sampleStructuralValueList()` 供它遍历——往词表里塞一个人名 / 号码，那条用例当场红；
 *  · `isSampleStructuralValue()` 供契约⓪e 判「这条枚举登记过没有」——没登记的会被换掉，得当场看得见，
 *    与「没登记的新形态要当场可见」（⓪c/⓪d）是同一副药。
 */
export function sampleStructuralValueList(): string[] {
  return [...STRUCTURAL_VALUES];
}
export function isSampleStructuralValue(v: unknown): boolean {
  return typeof v === 'string' && STRUCTURAL_VALUES.has(v);
}

/**
 * 「这个词长得像协议记号吗」——**只用来给词表上锁**，运行时一个值都不靠它放行（第 3/4 轮那条豁免已撤）。
 * 导出给契约⑭j：词表里的每一个成员都得过这条，词表才不会变成绕过脱敏的后门。
 */
export function looksSampleProtocolToken(s: string): boolean {
  return looksProtocolToken(s);
}

/** 保形脱敏一条入站帧（导出给单测直接打——脱敏对不对是本文件的全部价值）。 */
export function scrubChannelFrame(frame: unknown): unknown {
  return scrub(frame);
}

/** 当前是否开着采样（导出给调用方与单测判断；不设环境变量恒为 false）。 */
export function sampleCaptureDir(): string {
  return (process.env[ENV_DIR] || '').trim();
}

/**
 * 采一条入站样本（默认什么都不做）。
 * `kind` 是可选的「这条是哪一路」（message / event / card…）：采完往 fixtures 追加时，
 * 靠它一眼分得清该塞进哪个数组，省得一条条回看帧。不传照旧能用（既有调用方一字不改）。
 * 失败一律吞掉：采样是旁路能力，绝不许因为写盘出问题而影响收发消息这条主链路。
 */
export function captureInbound(channel: 'wecom' | 'feishu' | 'dingtalk' | 'wechat', frame: unknown, kind = ''): void {
  const dir = sampleCaptureDir();
  if (!dir) return; // ★默认关——没设开关就一个字节都不写
  try {
    fs.mkdirSync(dir, { recursive: true });
    const head = { at: new Date().toISOString(), channel, source: '真机采样·已脱敏', ...(kind ? { kind } : {}) };
    const line = JSON.stringify({ ...head, frame: scrubChannelFrame(frame) });
    const payload = Buffer.byteLength(line, 'utf8') > MAX_SAMPLE_BYTES
      ? JSON.stringify({ ...head, truncated: true, bytes: Buffer.byteLength(line, 'utf8') })
      : line;
    fs.appendFileSync(path.join(dir, `${channel}-inbound.jsonl`), payload + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch {
    /* 采样是旁路：写不进去就算了，绝不影响收发消息 */
  }
}

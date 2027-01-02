import { ui as uiText } from '../i18n/ui.js';
// 把「机器错误」翻成一句人话提示——对话生成/附件读取/发送失败时，气泡里给用户看的那句友好话。
//
// 从对话主视图（ChatHome.vue）抽出：本仓约定「纯逻辑归 utils、并真跑校验」（同 contrast / speakfeed / datetime 等）。
// 这段是用户**天天都会撞见**的东西（网络断、超时、限流、密钥失效、地区受限、引擎没起、服务不稳……都走它），
// 而且它身上**背着一个真实踩过的坑**：早先密钥失效那句点名了某一家通道，害得用户真机
// 明明是另一家掉线、却被误导去重扫那家——后来特意改成「不点名哪家、且点明其它模型不受影响」。
// 可这么一段「按顺序层层匹配关键词」的逻辑，此前单独留在视图里、没有任何自动体检——谁哪天把关键词名单或
// 匹配顺序悄悄动一下（比如把地区受限排到密钥失效前面、或漏掉某个网络错别名），这个坑就可能无声复发、无人察觉。
// 归拢到这里后即可真跑钉死（后端回归门禁 tsx 直接 import 它）。纯计算、无副作用、与任何界面/状态无关。
//
// ★T147 分工说明（别把两边合成一个）：这里翻的是**前端 fetch 层**的错误（登录过期 / 413 / 405 / 网络断…）；
// 外部通道（企微/钉钉/飞书/网页记录）那批引擎错误的翻译在后端 apps/backend/src/channels/gateway-common.ts 的
// friendlyChannelError——那边多两条纪律（原文已是中文人话就原样透出、原文全文另进 envelope.rawError），
// 两边输入根本不是同一批，硬合并会互相翻译两遍、把好文案盖掉。两边的类别取值一致性由后端
// regression-channels.test.ts 的单源闸盯着。

/**
 * 把一段原始错误（英文报错串 / 已是中文的友好提示 / 空串都可能）翻成 { 友好提示, 可选原文详情 }。
 *
 * 匹配**按顺序命中即止**，顺序本身是语义的一部分（先判「已停止」再判网络，先判具体码再兜底）：
 *   已停止 → 本产品登录过期 → 网络没连上 → 超时 → 内容过大 → 限流/额度 → 地区/国家不支持(强信号·须先于密钥)
 *   → 模型通道密钥/登录失效 → 地区受限(弱信号兜底) → 引擎没起 → 服务不稳
 *   → 已是中文则原样用 → 405 接口地址/方法不对(只兜裸英文码) → 都不沾则给一句通用兜底。
 * detail：原文非空、且与友好提示不同才带上（一样就不重复占地方）。
 */
export function friendlyError(raw: string, taskNotice = false): { msg: string; detail?: string } {
  // 任务进度检查与模型读取超时已有本地化说明，不能把「已停止等待」误判成手动取消。
  if (taskNotice && raw) return { msg: raw };
  const s = (raw || '').toLowerCase();
  const has = (...ks: string[]) => ks.some((k) => s.includes(k));
  let msg: string;
  if (has('abort', '已停止', '取消生成'))
    msg = uiText('已停止本次生成。');
  else if (isAuthExpiredError(raw))
    // 「你在本产品的登录（会话）过期了」——与下面那条「模型通道密钥/登录失效」是两码事：这条要**重新登录本产品**，
    // 界面据此把死路一条的「重试」换成「请重新登录」一键直达登录页。放在最前的具体分支，绝不被别的关键词抢走。
    msg = uiText('你在这里的登录状态过期了，重新登录一下就好——点下面的「请重新登录」即可，你的设置、模型和数据都不受影响。');
  else if (has('failed to fetch', 'fetch failed', 'networkerror', 'err_network', 'econnrefused', 'enotfound', '连接中断', '网络'))
    msg = uiText('网络好像没连上——请检查网络或代理后重试。');
  else if (has('timeout', 'timed out', 'etimedout', '超时'))
    msg = uiText('请求超时，暂时无法确认是否完成。请先核对已有结果，再决定是否重试。');
  else if (has('413', 'too large', 'entity too large', 'payload too large', 'request entity', 'body exceeded'))
    msg = uiText('这次发送的内容太大了（多半是附件/图片过大）——请压缩或减少附件后重试。');
  else if (has('429', 'rate limit', 'too many request', 'quota', 'insufficient', 'billing', '欠费', '限流', '额度'))
    msg = uiText('这个模型暂时被限流或额度不足——过一会儿再试，或在"模型"里换一个。');
  else if (has('unsupported_country', 'country, region', 'region, or territory', 'not available in your', 'not supported in your', 'country not supported', 'region not supported'))
    // 地区/国家不支持（OpenAI 常以 403 + unsupported_country_region_territory 抛出）——**必须抢在下面的 401/403 密钥分支之前判**：
    // 否则这条 403 会被误当「密钥/登录失效」，把「该查网络/代理（本仓只让少数几家海外大模型走代理）」误导成「去重扫密钥」。
    // 只认明确的地区/国家措辞（裸 'region'/'location' 等较弱信号仍留在下方密钥分支之后的兜底里，绝不误伤真·密钥失效）。
    msg = uiText('当前网络/地区访问这个模型受限（多半是代理/VPN 没连上或线路不对，不是密钥问题）——检查下网络/代理，或改用国产模型试试。');
  else if (has('401', '403', 'unauthorized', 'invalid api key', 'invalid_api_key', 'api key', 'apikey', 'api_key', '密钥'))
    // 不臆断是哪条通道（引擎已能在回退链里点名具体失效通道、那条会原样透出）：这里是兜底，绝不点名某一家，
    // 用户真机就曾因旧文案点名了某家、而掉线的是另一家，被误导去重扫。
    msg = uiText('有一个模型通道的密钥失效了——去"模型"里更新那条通道的密钥即可。你配置的其它模型不受影响。');
  else if (has('region', 'country', 'unsupported_country', 'not available in your', 'location', '地区', '区域'))
    msg = uiText('当前网络/地区访问这个模型受限——换个网络或代理，或改用国产模型试试。');
  else if (has('spawn', 'enoent', 'python', 'engine', '引擎'))
    msg = uiText('本地引擎没能启动——确认运行环境后重试，或重启一下应用。');
  else if (has('500', '502', '503', '504', 'bad gateway', 'server error', 'service unavailable', 'unavailable', 'overloaded'))
    msg = uiText('模型服务那边暂时不稳定——已经写出来的都还在，稍等点重试、或说声“继续”接着来。');
  else if (/[一-鿿]/.test(raw))
    msg = raw; // 已是中文友好提示，原样用
  else if (has('405', 'method not allowed'))
    // 405（T111）：模型接口地址/调用方式不对——中转地址少写多写了一段、或网关把 POST 改写成了 GET 都长这样。
    // **放在中文兜底之后**是有意的：引擎侧 _HTTP_BRIEF[405] 已给出更具体的中文原话（带厂商 message），
    // 那句该原样透出；这里只兜「前端拿到的是裸英文码」的情形（如 fetch 层直接抛 'HTTP 405: ...'）。
    msg = uiText('模型接口地址或调用方式不对（多半是中转地址/网关配置问题）——已生成的内容都保留，说“继续”可从断点接着做。');
  else
    msg = uiText('这次没能完成生成——点重试、或说声“继续”接着往下走，也可以换个模型试试。');
  const detail = raw && raw.trim() && raw !== msg ? raw : undefined;
  return { msg, detail };
}

/**
 * 这段错误是不是「你在本产品的登录（会话）过期了、需要重新登录一下」——
 * 专为「把死路一条的『重试』换成『请重新登录』」而设：**只认本产品会话过期**，绝不误伤下面那条
 * 「某个模型通道的密钥失效」（那是去「模型」里更新密钥，不是重登本产品）。
 * 判据＝后端只在会话过期时才会给出的两句确定文案（任一命中即是）：
 *   · 会话中间件 401 的正文：'未登录或登录已过期'
 *   · 状态码兜底 friendlyStatus(401)：'登录已过期，请重新登录'
 * 两句都含子串「登录已过期」，故一条判定即覆盖；模型通道那条说的是「密钥失效」，不含此子串，天然排除。
 * 纯计算、无副作用；供 friendlyError 内部选话术、也供对话视图给失败气泡打「需重新登录」标记（两处共用一处判定，别各写各的）。
 */
export function isAuthExpiredError(raw: string): boolean {
  const s = raw || '';
  return s.includes('未登录或登录已过期') || s.includes('登录已过期');
}

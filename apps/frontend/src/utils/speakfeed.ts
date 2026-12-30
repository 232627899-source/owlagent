// 流式朗读断句器（纯函数·零依赖）——「自动朗读」把正在生成的回复边到边念出来的切句大脑。
//
// 用户 2026-07-03：「增加自动朗读开关，开启后对话窗口输出的内容自动朗读，不用再点朗读；
//   另外朗读变成流式输出，否则要等太久才朗读出来。」
// 流式朗读的前提是**边生成边断句**：正文每凑满一句就拿去合成/播放，不等整条回复生成完。
// 断句器对「还在增长的文本」反复调用，靠水位 ptr 只认新增部分，绝不重读、绝不漏读：
//   · raw 内容是**只追加**的（流式 delta 只往后拼），所以水位下标永远稳定——这正是在**原始文本**上
//     断句、而不是在 stripThink 之后的文本上断句的原因（剥离后的文本每次都会整体位移，水位就废了）。
//   · <think>…</think> 思考过程绝不能念出来（界面上 stripThink 也不显示）：完整思考块整段跳过；
//     思考还没结束（闭标签没到）→ 水位停在开标签处等，绝不把思考当正文念。
//   · ``` 代码围栏里的代码绝不念（听代码是折磨）：完整围栏整段跳过；围栏没闭合 → 水位停在围栏口等。
//   · 只有攒出「以句末标点/换行收尾」的完整句才吐出；半句留在水位后面，下次再看。
//   · final=true（回复已生成完）→ 把结尾的半句也吐出来；仍未闭合的思考/围栏尾巴整个丢掉（照 stripThink 的规矩）。
//
// 为什么独立成纯模块：断句水位是这条功能最容易改坏的地方（改坏=重复朗读/漏读/把思考和代码念出来），
// 抽成零 DOM 依赖的纯函数，后端回归门禁能真跑它（见 apps/backend/test/regression.test.ts），谁改坏当场红灯。

/** 句末符：中西句号问叹、分号、换行（顿号/逗号不算——那是半句）。'.' 刻意不算：防把 3.14、v2.0 切碎。 */
const SENT_END = new Set(['。', '！', '？', '!', '?', '；', ';', '\n']);

/** <think>/<thinking> 开标签（可带属性、大小写不敏感）——与 markdown.ts stripThink 同一套识别。 */
const THINK_OPEN = /^<think(?:ing)?\b[^>]*>/i;
const THINK_CLOSE = /<\/think(?:ing)?>/i;

/** 行首代码围栏 ``` 或 ~~~（容忍 markdown 允许的 ≤3 个前导空格）。两种围栏都要认：引擎 clean_for_speech
 *  同时丢 ``` 和 ~~~，若这里只认 ``` 会漏掉 ~~~ 围栏——它的代码会被逐行当正文念出来（听代码是折磨）。
 *  注意 ~~~（三个波浪号·代码围栏）与 ~~删除线~~（两个·行内强调）天然区分：strict 三连、且必须在行首。 */
function isFenceStart(text: string, i: number): boolean {
  if (!text.startsWith('```', i) && !text.startsWith('~~~', i)) return false;
  let k = i - 1;
  let spaces = 0;
  while (k >= 0 && text[k] === ' ') {
    k--;
    spaces++;
    if (spaces > 3) return false;
  }
  return k < 0 || text[k] === '\n';
}

export interface PullResult {
  /** 新断出的完整句（原始 markdown 片段，含句末标点；调用方自行转纯文本再念）。 */
  sentences: string[];
  /** 新水位：下次从这里接着看。半句/未闭合思考/未闭合围栏都会让水位停在其起点。 */
  ptr: number;
}

/**
 * 从 text 的 ptr 水位起增量断句。text 必须是**只追加**的原始内容（同一条消息的 content 越长越多）；
 * final=false＝还在流式（结尾半句先扣着），final=true＝已生成完（结尾半句也吐出，残缺思考/围栏丢弃）。
 */
export function pullSentences(text: string, ptr: number, final: boolean): PullResult {
  const out: string[] = [];
  const n = text.length;
  let i = Math.max(0, Math.min(ptr, n));
  let segStart = i; // 当前未断句片段的起点
  const flush = (a: number, b: number) => {
    const s = text.slice(a, b).trim();
    // 只留有实字（字母/数字/汉字）的句：纯标点（"！"）、纯分隔线（"---"）不值得念
    if (s && /[\p{L}\p{N}]/u.test(s)) out.push(s);
  };
  while (i < n) {
    // ① 代码围栏：整段跳过（代码不念）；没闭合 → 水位停在围栏口等闭合。``` 与 ~~~ 都认，
    //    且闭合围栏必须与开围栏同字符（``` 配 ```、~~~ 配 ~~~），与 CommonMark 一致、绝不张冠李戴。
    if (isFenceStart(text, i)) {
      flush(segStart, i); // 围栏前已攒的半句先作一句放出（"如下："这类引子）
      const closeRe = text[i] === '~' ? /\n {0,3}~~~/ : /\n {0,3}```/;
      const rel = text.slice(i + 3).search(closeRe);
      if (rel < 0) {
        if (!final) return { sentences: out, ptr: i };
        return { sentences: out, ptr: n }; // final：未闭合围栏尾巴整个丢掉
      }
      let j = i + 3 + rel + 1; // 指向闭合行行首
      while (j < n && text[j] !== '\n') j++; // 跳过闭合行本身
      i = j < n ? j + 1 : n;
      segStart = i;
      continue;
    }
    // ② 思考块：<think>…</think> 整段跳过（思考不念）；开了没闭 → 水位停在开标签等
    //    半个开标签正在到达（结尾处 "<thi"）不必特判：它后面必然没有句末符，自然被当半句扣住。
    if (text[i] === '<') {
      const m = THINK_OPEN.exec(text.slice(i, i + 300));
      if (m) {
        flush(segStart, i);
        const afterOpen = i + m[0].length;
        const c = THINK_CLOSE.exec(text.slice(afterOpen));
        if (!c) {
          if (!final) return { sentences: out, ptr: i };
          return { sentences: out, ptr: n }; // final：未闭合思考尾巴整个丢掉
        }
        i = afterOpen + c.index + c[0].length;
        segStart = i;
        continue;
      }
    }
    // ③ 句末符：连续标点（"！！?"）一起收进本句
    if (SENT_END.has(text[i])) {
      let j = i + 1;
      while (j < n && SENT_END.has(text[j])) j++;
      flush(segStart, j);
      i = j;
      segStart = j;
      continue;
    }
    i++;
  }
  if (final) {
    flush(segStart, n); // 生成完了：结尾半句也念（别吞尾巴）
    return { sentences: out, ptr: n };
  }
  return { sentences: out, ptr: segStart }; // 半句扣着，下次接着看
}

/**
 * 自适应批大小：下一批最多合并到多少字（用户 2026-07-03：「每次输出和下一次输出间隔不要超过 3 秒」）。
 *
 * 批间静音的来源＝合成下一批的耗时超出上一批播放时长的部分，而合成耗时 ≈ 批字数 × 每字合成毫秒。
 * 把批字数封在「3 秒预算 ÷ 实测每字合成毫秒」内 → 合成一批最多约 3 秒 → 即便上一批播放时长趋近 0、
 * 预取完全没跑在前面，批间间隔也不超过 3 秒（正常情况下播 N 批时 N+1 批已在后台合成，接缝远小于预算；
 * 预算兜的是"播得比合成快"的最坏情况——本地 CPU 合成、超短上一批等）。
 *
 * ema=null/非法（还没实测过任何一批）→ 保守 72 字起步（云端模型 72 字通常 1~2 秒出音频，第一批实测后立即自适应）；
 * 实测越快批越大（封顶 max 保持韵律连贯），越慢批越小（保底 min 别把句子切到没法念）。
 * 纯函数零依赖：后端回归门禁真跑它（apps/backend/test/regression.test.ts），谁改坏 3 秒承诺当场红灯。
 */
export function batchCharCap(emaMsPerChar: number | null, budgetMs = 3000, min = 16, max = 240): number {
  if (emaMsPerChar === null || !isFinite(emaMsPerChar) || emaMsPerChar <= 0) {
    return Math.min(max, Math.max(min, 72));
  }
  return Math.min(max, Math.max(min, Math.floor(budgetMs / emaMsPerChar)));
}

/**
 * 速度账更新（不对称 EMA）：每合成完一批，把实测「每字合成毫秒」记进账（batchCharCap 靠这本账封批）。
 *
 * 用户 2026-07-03：「当用户切换用语音合成大模型的时候，也……段与段间隔封在 3 秒内」。
 * 换模型后速度可能天差地别，账必须跟得上，且**宁可小批勤出声、绝不按乐观旧账攒出超时大批**：
 *   · 样本更慢（≥旧账）→ **立即采纳**：一批实测出"新模型/新负载更慢"，下一批马上按真慢速封小批——3 秒承诺优先；
 *   · 样本更快（<旧账）→ 温和跟进（α=0.4）：防单次抖动把批放大又缩小（批大只关乎韵律，批小不破承诺）；
 *   · 首个样本直接立账；非法样本（0/负/NaN）不记账，原账原样保留。
 * 纯函数零依赖：后端回归门禁真跑它，谁改回"对称慢跟"当场红灯。
 */
export function emaUpdate(prev: number | null, sample: number): number | null {
  if (!isFinite(sample) || sample <= 0) return prev; // 非法样本不记账
  if (prev === null || !isFinite(prev) || prev <= 0) return sample; // 首样本直接立账
  return sample >= prev ? sample : prev * 0.6 + sample * 0.4; // 变慢立即采纳·变快温和跟进
}

/**
 * 朗读专用：把裸链接（https://… / www.…）念成「链接」二字，别让嗓音把一长串网址逐字念出来。
 *
 * 走服务器语音合成时，引擎 tts.clean_for_speech 已治了网址（那是权威清洗）；但**浏览器嗓音**这条退路
 * （没配语音合成大模型时的出厂默认）是 mdToPlainText → SpeechSynthesisUtterance 直接念，不经引擎——
 * 而 mdToPlainText 底层 markdown-it 开了 linkify，会把裸网址渲染成 <a>，innerText 又把网址原文留下来，
 * 于是「详见 https://platform.minimaxi.com …」会被逐字念成「h-t-t-p-s-冒号…」。故在朗读入口补这一刀，
 * 与引擎同一套规则（同 tts.clean_for_speech 的 ④'）：只认 http(s):// 或 www. 起头的明确网址，
 * 绝不误伤「3.14」「v2.0」「index.js」这类带点普通词；停在空白与中英文句读/括号处，把网址后的正文原样留住。
 *
 * 只动**朗读文本**，绝不碰界面显示/复制（那两条要保留可点的真网址，走的是共用的 renderMarkdownPlain，不经此函数）。
 * 网址正文只吃 ASCII 网址合法字符（RFC 3986）——汉字/假名等非 ASCII 永不属于网址、遇到就天然收口。
 * 这一点很关键：中文常把网址直接贴着后文写、不留空格（「访问https://x.com完成注册」），若按"停在标点"写，
 * 后面没有标点隔开的中文就会被一并吞掉、把正文念丢——故用 ASCII 白名单，让非 ASCII 自动断开（与引擎 clean_for_speech 同）。
 * 纯函数零依赖：后端回归门禁真跑它（apps/backend/test/regression.test.ts），谁改坏当场红灯。
 */
export function stripUrlsForSpeech(text: string): string {
  return (text || '').replace(
    /(?:https?:\/\/|www\.)[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi,
    '链接',
  );
}

/**
 * 剥掉每行行首的「有序列表号」（1. / 2) / 3、 起头），只动**朗读文本**。
 * 与引擎 tts.clean_for_speech 的 ⑤ 同一套规则：中文常写「1.内容」不留空格，markdown-it 因缺空格不当它是列表、
 * 原样留下，若不剥，嗓音会把行首「1.」念成「一点」（「1.内容」→念成「一点内容」）。故序号后空格可有可无一律剥。
 *
 * (?!\d) 是安全命门：只剥「点/顿号后不是数字」的真列表号，绝不误伤小数/版本号（3.14、2.0 点后是数字，必须留）。
 * \d{1,3} 限定序号 1~3 位。用 [ \t] 而非 \s：gm 逐行模式下 \s 会跨过换行把上一行末尾一起吃，故只吃行内空白。
 * 只动朗读文本，绝不碰界面显示/复制（那两条走共用 renderMarkdownPlain，不经此函数，要留真列表编号）。
 * 纯函数零依赖：后端回归门禁真跑它（apps/backend/test/regression.test.ts），谁改坏当场红灯。
 */
export function stripListMarkerForSpeech(text: string): string {
  return (text || '').replace(/^[ \t]*\d{1,3}[.)、](?!\d)[ \t]*/gm, '');
}

/**
 * 浏览器嗓音专用分段：把一整条（可能很长的）朗读文本切成一串「每段 ≤ ~180 字」的小段，供 SpeechSynthesis 逐段顺念。
 *
 * 为什么要切：浏览器 TTS（出厂默认、没配语音合成大模型时那条退路）对**单条超长文本**会卡住/中途截断——
 * 不切就成了「只念开头、后面全丢」。故必须切成小段逐段念，才能把**整条回复**念完（用户铁律：绝不阉割、绝不丢字）。
 *
 * 断法：先在句末标点/换行（。！？!?；;\n）后断句；凑不满 180 就继续攒（保韵律）、攒满就断；
 *   个别单句超 180（没有句末符的长段）→ 再按逗号/顿号/英文逗号/空格找就近断点，实在没有就硬切到 180。
 * **不丢字是这段的命门**：切点用 slice(0,cut+1)+slice(cut+1) 严丝合缝地对半分，只有段首尾的空白被 trim 掉、
 *   实字（字母/数字/汉字/标点）一个都不少——把所有段拼回来（去掉空白后）必须与原文（去掉空白后）逐字相等。
 *
 * 抽成纯函数（零 DOM、零组件依赖）与 pullSentences 同住本模块，正是为「真跑门禁」：后端回归门禁 tsx 直接 import，
 * 断言「拼回来不丢字/超长必分多段/每段有界」，谁把浏览器嗓音这条退路改成「只念开头」或「丢字」当场红灯。
 */
export function splitForTts(text: string): string[] {
  const MAX = 180;
  const out: string[] = [];
  let buf = '';
  const flush = () => {
    const t = buf.trim();
    if (t) out.push(t);
    buf = '';
  };
  for (const p of text.split(/(?<=[。！？!?；;\n])/)) {
    if (!p) continue;
    if (p.length > MAX) {
      flush();
      let s = p;
      while (s.length > MAX) {
        let cut = Math.max(
          s.lastIndexOf('，', MAX),
          s.lastIndexOf('、', MAX),
          s.lastIndexOf(',', MAX),
          s.lastIndexOf(' ', MAX),
        );
        if (cut < MAX * 0.6) cut = MAX - 1; // 没有合适断点就硬切
        const seg = s.slice(0, cut + 1).trim();
        if (seg) out.push(seg);
        s = s.slice(cut + 1);
      }
      buf = s;
    } else if ((buf + p).length > MAX) {
      flush();
      buf = p;
    } else {
      buf += p;
    }
  }
  flush();
  return out.filter((c) => c.length > 0);
}

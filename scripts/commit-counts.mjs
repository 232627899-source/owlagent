#!/usr/bin/env node
/**
 * T92 · 提交说明验证三段的判定真源（纯函数、无 IO；镜像 scripts/brand-words.mjs 的形态）。
 *
 * 这道闸保证的是：**三段齐全、格式统一、没跑的那一面写明没跑**。
 * 它保证不了数字为真——闸拿不到「1942 是不是真跑出来的」这个事实，别在别处把它引用成「已对账」。
 *
 * 三条判据的写法（只写事实与前提，不写「所以覆盖了全集」）：
 *   · 文档豁免按**扩展名允许清单**判（DOC_EXTS / DOC_DIRS），不按「哪几个文件是例外」判——
 *     所以 docs/ 下新加的 .txt / .yml / .py / .mjs 落在「不豁免」一侧，不用有人记得回来补例外；
 *   · 段值分三档：`N/N` 起头＝真数字；破折号族打头（\p{Pd} 等横线字符）＝诚实占位；
 *     两者都不是就当「这一段没写」。**占位必须有那个横线标记**——2026-09-07 复核实测：
 *     旧写法只要「值里没有数字」就算占位，于是「后端 build 过」「后端 的接口重构」这种散文
 *     照样顶一段过闸（历史 400 笔里真有两笔是这么放行的）。现在改成「必须有显式标记」。
 *   · 数字按 \p{Nd}（不是只认 ASCII 的 \d）读，并把非 ASCII 的十进制数字**折成 ASCII 再取值**——
 *     旧写法用 Number() 取值，阿拉伯-印度数字直接得 NaN，闸放行、对账永远不等（同日实测）。
 *     「像 N/N」还要过两道自洽检查才算 N/N：三个及以上数字连成的斜杠串是日期不是计数
 *     （「后端 2026/09/07 上线收口」旧版读成 pass=2026／total=9 并放行），通过数也不许大于总数
 *     （「后端 1942/1」旧版同样放行）。两者都归到「有数字却不是通过数/总数」那一档。
 *
 * 这道闸判不了「那段占位文字是不是真的在说没跑」——写「后端 —（其实跑了）」照样算占位。
 * 判得住的只有形状：段在不在、格式统一不统一。
 *
 * 与 scripts/weekly-onepager.mjs 里那条三段正则是**两处**同款口径（那份属另一张卡，本卡不动它）：
 *   本模块是逐段独立解析、非贪婪；那份是一条正则一把梭。待后续归一。
 */

/** 段标签（顺序即报错时的展示顺序）。 */
export const SEGMENT_LABELS = ['后端', '引擎', '前端'];

/**
 * 每一段可接受的写法。
 * 事实：NFKC 归一折全角/半角，**不折繁简**（实测 '後端'.normalize('NFKC') 仍是 '後端'），
 * 所以繁体写法只能在这里显式列出。这张表只影响「哪些字面算这一段的标签」，
 * 不影响值怎么判——少列一条只会让那种写法被判成「这一段没写」，不会放松任何值的判定。
 */
export const SEGMENT_ALIASES = {
  后端: ['后端', '後端'],
  引擎: ['引擎'],
  前端: ['前端'],
};

/** 全部标签写法（切值时用来断句：读到下一段的标签就停）。 */
const ALL_ALIASES = SEGMENT_LABELS.flatMap((l) => SEGMENT_ALIASES[l]);

/**
 * 算「文档」的扩展名允许清单（默认拒绝：不在这张表里的扩展名一律不算文档）。
 * 有意不含 .txt / .yml / .yaml / .json / .mjs / .ts / .py / .ps1 / .cmd / .sh：
 *   词表（docs/brand-words.txt）、配置、脚本改了都会改变程序行为，不该免检。
 */
export const DOC_EXTS = new Set(['.md', '.docx', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.webp', '.pdf']);

/** 无扩展名时仍算文档的文件名（大小写敏感，按仓库里的真实写法）。 */
export const DOC_BASENAMES = new Set(['LICENSE']);

/** 目录级豁免：键＝目录前缀，值＝该目录下仍要满足的扩展名（null 表示该目录下全算）。 */
export const DOC_DIRS = [
  { prefix: 'qa_reports/', exts: new Set(['.json']) }, // 门禁结果留档
  { prefix: 'logs/', exts: null },                     // 运行日志
];

/** 改动面识别表：路径前缀 → 面。顺序即匹配顺序，先命中先算。 */
export const FACE_PATTERNS = [
  { prefix: 'apps/backend/', face: 'backend' },
  { prefix: 'apps/frontend/', face: 'frontend' },
  { prefix: 'engine/', face: 'engine' },
  { prefix: 'scripts/', face: 'backend' }, // 根脚本改动照样跑后端套件
];

/** 面 → 段标签。 */
export const FACE_LABEL = { backend: '后端', engine: '引擎', frontend: '前端' };

/** 面的固定顺序（报错展示与必填段排序都用它）。 */
export const FACE_ORDER = ['backend', 'engine', 'frontend'];

/**
 * 「git 正在续做一次操作」的标记文件命名形状。
 * 已知这些形状的条目出现在 git 目录里时，git 正处在 merge/revert/cherry-pick/bisect/am/squash/rebase 的中途；
 * 读不到 git 目录时按「不免检」处理（默认拒绝方向）。
 */
export const GIT_STATE_SHAPE = [/^(MERGE|REVERT|CHERRY_PICK|BISECT|AM|SQUASH|REBASE)_/, /^(rebase-|sequencer$)/];

/** 段值的终止字符：读到它就认为这一段的值结束了（分隔号/标点/括号/引号/换行）。 */
const VALUE_STOP = new Set([
  '\n', '\r', '·', '|', ',', '，', '、', ';', '；', '。', '：', ':',
  '(', '（', '[', '【', ')', '）', ']', '】', '"', '“', '”',
]);

/** 标签与值之间允许出现的连接符（跳过它们再读值）。 */
const VALUE_LEAD = new Set([' ', '\t', ':', '：', '=', '＝']);

/**
 * 值**还没开始**时读到终止符，那它就不是终止符——没有值可终止，它只能是连接符或开括号。
 *
 * 2026-09-07 复核实测的坑：`·` 是本仓自己的三段分隔符，却和 `（` `(` `[` 一起躺在 VALUE_STOP 里，
 * 于是「后端·1942/1942」「后端 · 1942/1942」「后端（1942/1942）」「后端 [1942/1942]」
 * 全被判成「这一段没写」当场拦下，而说明里白纸黑字写着 1942/1942。
 * 这与同日修掉的「左邻粘字误拦」是同一族毛病：判据只顾着「读到这个字就收尾」，
 * 没分清**这个字出现在值的哪一侧**。
 *
 * 修法不是往表里补几个字（补名字只挡得住已经想到的写法），而是让位置本身说话：
 * 标签与值之间的那一段里，终止符一律按连接符跳过；一旦开始读值，它们才恢复终止符的身份。
 * **换行是唯一的例外**——「标签在行尾、值在下一行」不是本仓的写法，
 * 把换行也当连接符会让判据跨行去抓下一行的数字（下一行往往是另一段）。
 */
const isValueLead = (ch) => ch !== '\n' && ch !== '\r' && (VALUE_LEAD.has(ch) || VALUE_STOP.has(ch));

const RE_HAS_DIGIT = /\p{Nd}/u;
const RE_COUNTS_HEAD = /^(\p{Nd}+)\s*\/\s*(\p{Nd}+)/u; // 前缀匹配：「1942/1942 全绿」照样认得出数字
/** 三个及以上数字连成的斜杠串（「2026/09/07」）——它是日期，不是「通过数/总数」。 */
const RE_COUNTS_CHAIN = /^\p{Nd}+(?:\s*\/\s*\p{Nd}+){2,}/u;
const RE_LETTER = /\p{L}/u;
const RE_ND_ONE = /^\p{Nd}$/u;
/**
 * 诚实占位必须打头的「没有值」标记：Unicode 破折号/连字号族（\p{Pd}）+ 波浪号 + 两个常见制表横线。
 * 后三个不在 Pd 里（U+2500/U+2501 属 So、~ 属 Sm），是按**字形**补的，不是按词补的；
 * 全角 ～ 与 －会被前面的 NFKC 折成 ~ 与 -，不必单列。
 */
const RE_PLACEHOLDER_LEAD = /^[\p{Pd}~─━]/u;
/**
 * 诚实占位的**白名单**（默认拒绝的那一半：不在这张表里、又没有横线标记的，一律当「这一段没写」）。
 *
 * 为什么不能只认横线：这道闸的题目是**给「这次没跑」一条正当出路**——逼人把「未跑」改写成「—」
 * 是在教人绕闸，逼急了就去编一个数字，那比不写更坏。所以自然写法要认全。
 * 为什么不能反过来「没有数字就算占位」（改动前那样）：那是默认接受，
 * 「后端 build 过」「后端 的接口重构」这种散文就能顶一段——历史 400 笔里真有两笔这么过的闸。
 * 表里只放**明确表示「这次没有数」**的词；任何描述性文字都不在其列。
 */
const PLACEHOLDER_WORDS = new Set([
  '未跑', '没跑', '未测', '没测', '未验', '没验', '未跑过', '没跑过',
  '无', '没有', '不适用', '略', 'na', 'n/a', 'none', 'skip', 'skipped', '-', '--',
]);
/** 值是不是诚实占位：横线标记、或（去掉尾部括注与标点后）正好落在白名单里。 */
function isHonestPlaceholder(raw) {
  if (RE_PLACEHOLDER_LEAD.test(raw)) return true;
  // 去掉尾部括注（「未跑（本次只改注释）」）与首尾标点/空白，再按小写比
  const core = String(raw)
    .normalize('NFKC')
    .replace(/[（(][^）)]*[）)]\s*$/u, '')
    .replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '')
    .trim()
    .toLowerCase();
  return core !== '' && PLACEHOLDER_WORDS.has(core);
}

/** git 的 C 引用转义（\a \b \f \n \r \t \v \\ \"）→ 字节值。 */
const C_ESCAPES = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34 };

/**
 * 反解 git 的 C 引用路径。
 *
 * 事实（2026-09-07 在本仓实测）：`core.quotepath` 默认就是 true，`git diff --cached --name-only`
 * 对含非 ASCII 的路径输出的是 `"docs/RPA/RPA\345\217\257….md"` 这种**带引号 + 八进制转义**的形式；
 * 本仓当前有 10 个被跟踪的路径长这样。直接拿它当路径用，扩展名会变成 `.md"`、目录前缀也对不上。
 * 调用方（钩子）已改用 `-z` 从根上不产生引用，这里是第二道，接住别的来路（人工传参、老调用方、别的 git 命令）。
 *
 * 覆盖到的转义：三位八进制（git 对非 ASCII 字节就用这种）与 \a \b \f \n \r \t \v \\ \" 九个字面转义。
 * 不是合法 C 引用（未知转义、八进制不足三位、结尾孤立反斜杠）就**原样退回**，绝不猜——
 * 也就是说这道反解只在「认得出」时才动手，认不出时把问题原样交给下游，不会自己造出一个假路径。
 * 已知的边界（都是边界，不是「所以剩下的都对」）：
 *   · 一个**真的**以半角双引号开头并结尾的文件名，未经 git 引用直接传进来时会被剥掉那对引号
 *     （git 自己输出这种名字时会把引号转义成 `\"`，所以这条只影响手工构造的输入）；
 *   · 只处理 C 引用这一种编码形式；别的转义约定（比如某些工具的 %XX）不认，也不假装认。
 */
export function unquoteGitPath(s) {
  if (s.length < 2 || s[0] !== '"' || s[s.length - 1] !== '"') return s;
  const body = s.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\') { for (const b of Buffer.from(ch, 'utf8')) bytes.push(b); continue; }
    const n = body[++i];
    if (n === undefined) return s;
    if (n >= '0' && n <= '7') {
      const oct = body.slice(i, i + 3);
      if (!/^[0-7]{3}$/.test(oct)) return s;
      bytes.push(parseInt(oct, 8));
      i += 2;
      continue;
    }
    if (!Object.hasOwn(C_ESCAPES, n)) return s;
    bytes.push(C_ESCAPES[n]);
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * 路径归一：先反解 C 引用，再把反斜杠转正斜杠、去掉开头的 ./。
 * 顺序不能反——`\345` 里的反斜杠若先被换成正斜杠，转义就再也解不回来了（旧版正是死在这一步）。
 */
function normPath(p) {
  const s = unquoteGitPath(String(p == null ? '' : p).trim());
  return s.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

/**
 * 一个 Unicode 十进制数字（\p{Nd}）的数值。
 * 判法：从本字符往回走，找「前一个码点不是 Nd」的那个位置＝本段的「0」，本字符与它的距离就是数值。
 *
 * 实测（2026-09-07 复核重跑，遍历 U+0000..U+1FFFF 的全部 Nd 码点，逐条数出来的）：
 *   · 按「非 Nd 隔断」数是 **72 个连续段**，但其中两段不是整十长：U+116D0..U+116E3 长 20、
 *     U+1D7CE..U+1D7FF 长 50。按十进制**组**（每 10 个一组）算是 **77 组**。
 *     旧注释写的「72 段、每段都是整十连续」两句不能同时成立，是没数到头就写下的。
 *   · 组的起点前一个码点也是 Nd（＝没有非 Nd 隔断可依）的共 **5 组**：
 *     U+116DA、U+1D7D8、U+1D7E2、U+1D7EC、U+1D7F6。对这 5 组里的字符，往回九步撞不到
 *     「前一个不是 Nd」的位置，本函数返回 null。
 *
 * 但**本函数返回 null 不等于整条链拒绝**——这是旧注释错得最要紧的一句。
 * parseSegments 先做一次 NFKC，而那 5 组里的 4 组（U+1D7D8/1D7E2/1D7EC/1D7F6 四套数学数字）
 * 会被 NFKC **整组折成 ASCII**（逐个验过 String.fromCodePoint(0x1D7D8).normalize('NFKC') === '0'），
 * 压根轮不到本函数出手：端到端「后端 𝟘𝟙/𝟘𝟙」被读准成 1/1。
 * 真正落在**默认拒绝**那一侧的只有 U+116DA 这一组（实测 {status:'malformed', why:'digits-not-readable'}）。
 * 也就是说本函数守的是「NFKC 折不动、又没有隔断可依」这个交集，不是「所有紧贴的段」。
 * （之所以只回看九步：再往回就会跨进上一组，那样才会算出错的值。）
 */
function ndDigitValue(ch) {
  const cp = ch.codePointAt(0);
  for (let start = cp; start > cp - 10 && start >= 0; start--) {
    if (!RE_ND_ONE.test(String.fromCodePoint(start))) return null;
    if (start === 0 || !RE_ND_ONE.test(String.fromCodePoint(start - 1))) return cp - start;
  }
  return null;
}

/** 把一串 \p{Nd} 折成 ASCII 数字串；有一个折不动就返回 null。 */
function ndToAscii(s) {
  let out = '';
  for (const ch of s) {
    const v = ndDigitValue(ch);
    if (v === null) return null;
    out += String(v);
  }
  return out;
}

/** 取小写扩展名；「.gitignore」这种以点开头的整名视为**无扩展名**（它是配置不是文档）。 */
function extOf(basename) {
  const i = basename.lastIndexOf('.');
  return i > 0 ? basename.slice(i).toLowerCase() : '';
}

/**
 * 这个文件算不算「文档」。
 * 默认拒绝：先看目录级豁免，再看扩展名允许清单，都不中就不算文档。
 */
export function isDocFile(p) {
  const rel = normPath(p);
  if (!rel) return false;
  const base = rel.split('/').pop();
  const ext = extOf(base);
  for (const d of DOC_DIRS) {
    if (rel.startsWith(d.prefix)) return d.exts === null || d.exts.has(ext);
  }
  if (!ext) return DOC_BASENAMES.has(base);
  return DOC_EXTS.has(ext);
}

/** 这个文件属于哪个面（没命中返回 null）。 */
export function faceOf(p) {
  const rel = normPath(p);
  for (const f of FACE_PATTERNS) if (rel.startsWith(f.prefix)) return f.face;
  return null;
}

/**
 * 把暂存文件清单切成互斥的三块：文档 / 命中面 / 未识别。
 * 返回 { docsOnly, faces:Set, unknown, empty, docs[], byFace{}, unknownFiles[] }
 * `empty`（清单是空的）与 `unknown`（清单里有归不了面的文件）分开报——
 * 旧版把两者并成一个 unknown，于是 `git commit --amend` 只改说明时（暂存区差异为空）
 * 与「apps/ 下冒出第四个子项目」被当成同一档，实测同一条文档提交 commit 放行、amend 被拦。
 */
export function classifyStagedFiles(files) {
  const docs = [];
  const byFace = { backend: [], engine: [], frontend: [] };
  const unknownFiles = [];
  const list = Array.isArray(files) ? files.map(normPath).filter(Boolean) : [];
  for (const f of list) {
    if (isDocFile(f)) { docs.push(f); continue; }
    const face = faceOf(f);
    if (face) { byFace[face].push(f); continue; }
    // 显式的第三块：apps/ 下冒出第四个子项目落在这里。
    // 老实说这一桶的代价：只要**全部**文件都落进来（faces 为空），必填就从「按面点名」松成「至少一段」。
    // 2026-09-07 实测过一次真事故：路径被 git 做了 C 转义时，apps/backend 下的文件也会掉进这里，
    // 于是「动了后端只写前端段」被放行。转义那条已在 normPath 里堵上，但这一桶本身仍是**松**的一侧，
    // 别把它当成「不会无声地少要求」。
    unknownFiles.push(f);
  }
  const faces = new Set(FACE_ORDER.filter((k) => byFace[k].length));
  return {
    docs,
    byFace,
    unknownFiles,
    faces,
    docsOnly: list.length > 0 && docs.length === list.length,
    empty: list.length === 0,
    unknown: unknownFiles.length > 0,
  };
}

/**
 * 各段标签的**首字**（从 SEGMENT_ALIASES 现算，写法表一改它自动跟着改，不是手抄的一张表）。
 * 用途见下面的左邻判据。
 */
const LABEL_LEAD_CHARS = new Set(ALL_ALIASES.map((a) => a[0]));

/**
 * 从 text 的 at 处（标签起点）读出这一段，读不成段返回 null。
 *
 * 两道「这不是一段、只是散文里提到了面名」的判据（都只看标签紧贴的那一个字符）：
 *   · 左边紧贴着**另一段标签的首字** → 这是个复合词不是段首（「前后端」里的「后端」）；
 *   · 右边没有任何连接符就直接接字母 → 不是段（「后端接口重构」）。
 *
 * 左邻这道判据 2026-09-07 收窄过一次：旧写法是「左边紧贴任何字母/数字就否」，而 CJK 全是 \p{L}，
 * 于是「本轮后端 1942/1942」「跑完后端 1942/1942」「T92后端 1942/1942」这些写得完全正确的说明
 * 全被判成缺段，报错还报错了原因（说「缺后端段」，可说明里白纸黑字写着后端 1942/1942）。
 * 现在只否「左邻是标签首字」这一种复合词形状。
 *
 * 已知它判不了「后端 —（其实跑了）」这种说谎的占位：闸只看形状，看不了事实。
 */
function readSegmentAt(text, at, alias) {
  if (at > 0 && LABEL_LEAD_CHARS.has(text[at - 1])) return null;
  let i = at + alias.length;
  let led = 0;
  while (i < text.length && isValueLead(text[i])) { i++; led++; }
  if (i >= text.length) return null;            // 标签后什么都没有＝没写这一段
  if (!led && RE_LETTER.test(text[i])) return null; // 「后端接口…」：没有分隔就接字母＝散文

  const head = RE_COUNTS_HEAD.exec(text.slice(i));
  if (head) {
    // \p{Nd} 里非 ASCII 的那几百个码点先折成 ASCII 再取值；折不动就是格式不对，
    // 绝不像旧版那样让 Number() 返回 NaN 还判成「写好了」。
    const p = ndToAscii(head[1]);
    const t = ndToAscii(head[2]);
    const pass = p === null ? NaN : Number(p);
    const total = t === null ? NaN : Number(t);
    if (!Number.isFinite(pass) || !Number.isFinite(total)) {
      return { status: 'malformed', raw: head[0], why: 'digits-not-readable' };
    }
    // 「像 N/N」还不等于「是 N/N」。前缀匹配收得下这两种真人写法，两种都不是计数：
    //   · 日期：「后端 2026/09/07 上线收口」——2026-09-07 实测旧版读成 pass=2026/total=9 并放行；
    //     判据是「N/N 后面又紧跟着 /数字」＝三段以上的斜杠串，日期就是这个形状。
    //   · 通过数大于总数：「后端 1942/1」——旧版也放行。pass≤total 是这两个数的定义，不是额外要求。
    // 落到这一侧就当「有数字却不是通过数/总数」处理：和「后端 1942」同一档，
    // 出路也一样（改写成 N/N，或写成诚实占位），绝不悄悄收下一个读错的数。
    const chain = RE_COUNTS_CHAIN.exec(text.slice(i));
    if (chain) return { status: 'malformed', raw: chain[0], why: 'looks-like-a-date' };
    if (pass > total) return { status: 'malformed', raw: head[0], why: 'pass-over-total' };
    return { status: 'counts', pass, total, raw: head[0] };
  }

  let end = i;
  while (end < text.length) {
    if (VALUE_STOP.has(text[end])) break;
    if (ALL_ALIASES.some((l) => text.startsWith(l, end))) break;
    end++;
  }
  const raw = text.slice(i, end).trim();
  // 连接符跳完之后第一个字就是终止边界＝这一段没写。今天能走到这里的只剩两种：
  // 下一个字正好是另一段的标签（「后端 引擎 5959/5959」），或者是换行（「后端 ·\n引擎 …」）。
  // 「后端 ·」这种连接符后直接收尾的，连接符已经在上面被跳完、i 越界，早在那里就返回 null 了。
  if (!raw) return null;
  // 有数字却不是 N/N 起头（后端 1942 / 后端 约1900/1942）——这正是「只列允许写法」会静默放过的中间态。
  if (RE_HAS_DIGIT.test(raw)) return { status: 'malformed', raw, why: 'digits-not-n-over-n' };
  // 诚实占位＝横线标记，或正好落在白名单里（未跑 / 无 / N/A …，见 isHonestPlaceholder）。
  // 两者都不是的一律当「这一段没写」而不是占位——否则「后端 build 过」「后端 的接口重构」
  // 这种散文就能顶一段，历史 400 笔里真有两笔这么过的闸。
  if (!isHonestPlaceholder(raw)) return null;
  return { status: 'placeholder', raw };
}

/**
 * 逐段独立解析（不是一条大正则一把梭——那样「缺的是哪一段」根本报不准）。
 * 先做一次 NFKC 归一，全角写的「后端 １９４２／１９４２」跟半角同等对待；
 * 归一只在这一遍做，品牌词与 AI 署名两遍用的仍是原文。
 *
 * 返回 { 后端: seg, 引擎: seg, 前端: seg }，seg =
 *   { status:'counts', pass, total, raw } | { status:'placeholder', raw }
 *   | { status:'malformed', raw, why } | { status:'absent' }
 */
export function parseSegments(msg) {
  const text = String(msg == null ? '' : msg).normalize('NFKC');
  const out = {};
  for (const label of SEGMENT_LABELS) {
    const found = [];
    for (const alias of SEGMENT_ALIASES[label]) {
      let at = text.indexOf(alias);
      while (at >= 0) {
        const seg = readSegmentAt(text, at, alias);
        if (seg) found.push(seg);
        at = text.indexOf(alias, at + alias.length);
      }
    }
    // 同一段写了多次时取「最好」的那次：真数字 > 诚实占位 > 格式不对。
    out[label] = found.find((s) => s.status === 'counts')
      || found.find((s) => s.status === 'placeholder')
      || found.find((s) => s.status === 'malformed')
      || { status: 'absent' };
  }
  return out;
}

/** 段是否「在场」（真数字或诚实占位都算在场）。 */
const isPresent = (seg) => seg.status === 'counts' || seg.status === 'placeholder';

/**
 * 主判定。
 *
 * @param {object} arg
 * @param {string} arg.msg   已剔掉 # 注释行的提交说明
 * @param {string[]|null} arg.files  暂存文件清单；**null/非数组表示压根拿不到**（不是「没有文件」）
 * @param {{resuming?:boolean, marker?:string}|null} arg.gitState  git 续做状态；null/未知＝不免检
 * @param {boolean} [arg.filesFromParent]  这份清单不是本次暂存的差异，而是从 HEAD^ 推出来的
 *   （暂存区没差异时调用方的兜底）。为真时按「两种解释的并集」判，见下面 parentFallback 那一段。
 * @returns {{ok:boolean, exempt:boolean, exemptReason:string, mode:string, anyOneWhy:string,
 *            required:string[], missing:string[], malformed:object[], parsed:object,
 *            warnings:string[], triggers:string[], parentFallback:boolean}}
 *   anyOneWhy 只在 mode==='any-one' 时非空：'no-list'（压根拿不到清单）/ 'empty'（清单是空的）/
 *   'no-face'（清单里有文件但一个面都没识别出来）。
 *   missing / malformed 只列**导致本次不通过**的那些；不阻断的写法问题一律进 warnings。
 */
export function checkCommitCounts({ msg, files, gitState, filesFromParent } = {}) {
  const parsed = parseSegments(msg);
  const warnings = [];
  const base = {
    parsed, warnings, exempt: false, exemptReason: '', mode: '', anyOneWhy: '',
    required: [], missing: [], malformed: [], triggers: [], parentFallback: false,
  };

  if (gitState && gitState.resuming) {
    return { ...base, ok: true, exempt: true, exemptReason: `git 正在续做一次操作（${gitState.marker}）`, mode: 'exempt-git-state' };
  }

  const cls = classifyStagedFiles(files);
  if (cls.docsOnly) {
    const head = cls.docs.slice(0, 3).join('、');
    return {
      ...base,
      ok: true,
      exempt: true,
      exemptReason: `本次只动文档/留档（${head}${cls.docs.length > 3 ? ` 等 ${cls.docs.length} 个` : ''}）`,
      mode: 'exempt-docs',
    };
  }

  // 拿不到清单（不是 git 工作副本 / 钩子被非 git 场景调用）、清单是空的、或者一个面都没识别出来
  // （改的是 package.json / .github/** 这类跨面件）→ 只要求「至少一段」。
  // 不知道改了哪个面就没有依据点名某一段，硬要三段＝逼人编数字；而「至少一段」相对现状
  // （现状是一段都不要求）仍是净收紧。
  // anyOneWhy 把这三种情形分开报给调用方：它们的**成因**不同，给人的提示也就不该是同一句
  //（旧版钩子只有「拿不到清单 / 没识别出改动面」两句，空清单被错报成后者）。
  const anyOne = !Array.isArray(files) || cls.faces.size === 0;
  const anyOneWhy = !Array.isArray(files) ? 'no-list' : (cls.empty ? 'empty' : 'no-face');

  const required = anyOne ? SEGMENT_LABELS.slice() : FACE_ORDER.filter((f) => cls.faces.has(f)).map((f) => FACE_LABEL[f]);
  const triggers = [];
  for (const face of FACE_ORDER) triggers.push(...cls.byFace[face]);
  if (anyOne) triggers.push(...cls.unknownFiles);

  const judged = anyOne ? SEGMENT_LABELS : required;
  const missing = [];
  const malformed = [];
  for (const label of judged) {
    const seg = parsed[label];
    if (seg.status === 'malformed') malformed.push({ label, raw: seg.raw, why: seg.why });
    else if (seg.status === 'absent') missing.push(label);
  }

  const anyPresent = SEGMENT_LABELS.some((l) => isPresent(parsed[l]));
  const byFaceOk = missing.length === 0 && malformed.length === 0;

  /**
   * 清单是从 HEAD^ 推出来的那一档：**分不清这是 `--amend` 还是 `--allow-empty`**，所以不猜，取并集。
   *
   * 2026-09-07 实测（真仓库、探针钩子、逐项对比）：两者给 commit-msg 钩子的信号完全一样——
   * argv 一样、`git diff --cached` 都是空、`git diff --cached HEAD^` 列出的文件也一模一样
   *（因为 --amend 时 HEAD 就是要被替换掉的那一笔，索引对 HEAD^ 的差异正好等于它的内容），
   * 环境变量里也只有 GIT_AUTHOR_DATE 恰好不同——而那是个「同一秒内提交就会撞车」的猜法，不是判据。
   *
   * 于是判据写成两种解释的并集：按 HEAD^ 那份清单点名（把 --amend 的面要求保住），
   * **或者**至少写了一段（把 --allow-empty 放回它本来的那一档）。
   * 上一轮只做了前一半，实测的后果是：上一笔改了后端、这一笔 `--allow-empty` 什么都没改，
   * 却被要求写「后端」段——判据拿上一笔的文件当了这一笔的依据，把本来能提交的活变难了。
   *
   * 并集的代价说清楚（这是事实，不是「所以不会漏」）：`--amend` 一笔后端提交时，
   * 写「前端 1/1」这种**别的面的段**会滑过去。选它是因为另一边的代价更重——
   * 猜错方向就是误拦，而误拦正是本卡反复在修的那一类。
   */
  const ok = anyOne
    ? anyPresent
    : (byFaceOk || (filesFromParent === true && anyPresent));
  const parentFallback = filesFromParent === true && !anyOne;

  // 并集救回来的那一次要如实说一句：按上一笔的文件看本该写哪一段、为什么还是放行。
  if (parentFallback && !byFaceOk && ok) {
    warnings.push(`暂存区没有差异：按 HEAD^ 那份清单看本次该写「${required.join(' · ')}」段，`
      + '但这一笔也可能是 --allow-empty（什么都没改），两者在钩子这里分不开，所以写了任意一段就放行');
  }

  // 不阻断的写法问题只提一句：本次非必填的那几段、以及「至少一段」已满足时另几段的写坏。
  for (const label of SEGMENT_LABELS) {
    const seg = parsed[label];
    if (seg.status !== 'malformed') continue;
    if (judged.includes(label) && !ok) continue; // 这条正在拦人，已经在 malformed 里点名了
    warnings.push(`「${label} ${seg.raw}」不是 N/N 也不是占位写法（这一段本次不拦，只提一句）`);
  }
  for (const label of SEGMENT_LABELS) {
    const seg = parsed[label];
    if (seg.status === 'counts' && seg.total === 0) {
      warnings.push(`「${label} 0/0」看着像跑了 0 条全过——本次没跑就写「${label} —（未跑）」更诚实`);
    }
  }

  return {
    ...base,
    ok,
    mode: anyOne ? 'any-one' : 'by-face',
    anyOneWhy: anyOne ? anyOneWhy : '',
    required,
    missing: ok ? [] : missing,
    malformed: ok ? [] : malformed,
    triggers: triggers.slice(0, 3),
    warnings,
    parentFallback,
  };
}

/**
 * 在 git 目录的条目名里找「正在续做」的标记（纯函数，IO 由调用方做）。
 * @param {string[]|null} names readdirSync 的结果；null 表示读不到 → 返回 null（调用方按不免检处理）
 */
export function matchGitStateMarker(names) {
  if (!Array.isArray(names)) return null;
  for (const n of names) {
    for (const re of GIT_STATE_SHAPE) if (re.test(n)) return n;
  }
  return null;
}

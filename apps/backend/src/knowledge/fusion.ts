/**
 * 知识库召回的纯函数族（2026-09-21·优化清单第 2 条「召回后加一道重排，并按对话改写查询」）。
 * 真实知识库评测（scripts/kb-eval-real.mjs·用户四个工作区 68 题）改前的数：关键词路答案命中 45/64，
 * 向量+关键词融合反而只有 38/64——三个根因都在这里修：
 *  ① 融合按「条目」聚合时，同一条目只留语义路那一块的正文，关键词路找到的答案片段被**覆盖掉**了；
 *  ② 每条目最多 2 块的配额是按一轮 4 条的老预算定的，窗口放到 16 条后配额没跟着放——一份几十万字的手册
 *     只能进 2 块，答案常在第 3 块之后；
 *  ③ 融合只看名次，不看「问题里的词到底在不在这一块里」——型号 / 编号 / 数字这类精确词面没有话语权。
 * 另加「短句追问改写」：用户说「那 PT 呢」「自重呢」，检索到的就是一堆「呢」——把上一轮的问题带上一起检索（确定性、零额度）。
 * 全部纯函数、零 IO，门禁离线可验；改召回前后各跑一遍评测，数字说话（evalset.ts §17.2 同一句规矩）。
 */
import { SYSTEM_CHECK_RE } from '../skills/match-core.js'; // 检查 / 测试系统本身的一轮：与技能按需装配同一把尺

/** 每条目最多进几块：随本轮注入预算放开——预算 4 条时仍是 2（老口径一字不变），16 条时 8，24 条时 12。 */
export function perEntryQuota(limit: number, floor: number): number {
  return Math.max(floor, Math.ceil((limit > 0 ? limit : 0) / 2));
}

const norm = (s: string): string => (s || '').replace(/^…|…$/g, '').replace(/\s+/g, '').toLowerCase();

/** 两段正文是不是同一处（一段包着另一段，忽略省略号与空白）——关键词片段与语义块重叠时合并成一块，不重复注入。 */
export function overlaps(a: string, b: string): boolean {
  const x = norm(a);
  const y = norm(b);
  if (x.length < 8 || y.length < 8) return x === y;
  return x.includes(y) || y.includes(x);
}

const STOP_TRI = /[是的了吗呢吧啊怎嘛么谁哪几]|多少|怎样|如何|什么|一下|请问|帮我|告诉/;

/** 问题的「实词面」：中文三字 gram（去问句噪声）+ 英文/数字词（型号、编号、百分数这类精确词面）。 */
export function queryFacets(query: string): string[] {
  const q = (query || '').toLowerCase();
  const out = new Set<string>();
  for (const run of q.match(/[一-鿿]+/g) || []) {
    for (let i = 0; i + 2 < run.length; i++) {
      const g = run.slice(i, i + 3);
      if (!STOP_TRI.test(g)) out.add(g);
    }
    if (run.length === 2) out.add(run);
  }
  for (const w of q.match(/[a-z0-9][a-z0-9.\-]{1,}/g) || []) if (w.length >= 2) out.add(w);
  return [...out];
}

/** 一块正文覆盖了问题实词面的几成（0~1）：型号 / 数字 / 缩写这类精确词面各算一票，块里有就算。 */
export function lexicalCoverage(query: string, text: string): number {
  const facets = queryFacets(query);
  if (!facets.length) return 0;
  const t = (text || '').toLowerCase().replace(/\s+/g, '');
  let hit = 0;
  for (const f of facets) if (t.includes(f.replace(/\s+/g, ''))) hit++;
  return hit / facets.length;
}

/**
 * 这批资料和问题在字面上一处都对不上（2026-09-26 自检 F-14）：问题里的实词片段（queryFacets）没有一个出现在任何一条的
 * 标题 / 标签 / 正文里——多半是库里没有，这几条只是意思上最接近的。过去查不到也照样给出版式一样的几条，弱模型拿着硬答。
 * 问题拆不出实词片段（太短 / 全是虚词）或一条都没有时不下这个判断。
 */
export function kbWeakMatch(query: string, items: Array<{ title?: string; tags?: string[]; text?: string }>): boolean {
  if (!items.length || !queryFacets(query).length) return false;
  // 两字词拼成的短查询（「价格异议」）与检索同一把尺：几个词在同一条里同时出现就不算「对不上」（2026-09-27 本机自检 F-06：
  //   三字片段「价格异」「格异议」正文里当然没有，摘录里明明写着「价格政策」「异议应对」，开头却说一处都对不上）
  const words = shortWords(query);
  return items.every((it) => lexicalCoverage(query, [it.title || '', (it.tags || []).join(' '), it.text || ''].join('\n')) === 0 &&
    !(words.length && coOccur(it.title || '', [(it.tags || []).join(' '), it.text || ''].join('\n'), words)));
}

/**
 * 问题里点名的「那一家 / 那一份」（2026-09-27 第三份本机自检 F-15）：查「星槐集团 成立时间」，库里没有星槐集团，却返回一堆
 * 「企业成立时间与发展阶段…」的通用段落——开头一句不提，模型容易把泛泛方法当成这家的资料说。
 * 只认两种确定的写法：带机构后缀的名字（前面最多 8 个字，去掉「请问 / 帮我查一下 / 关于」这类开头；「我们公司 / 本公司」不算），
 * 和用「」《》括起来的名字。在返回的几条里（标题 / 标签 / 正文）一处都找不到的，才算库里没有。
 */
const ORG_SUFFIX = /集团|股份|有限公司|公司|科技|银行|医院|大学|学院|学校|研究院|工厂/g;
const ENTITY_LEAD = /^(?:请问|请|帮我|帮忙|麻烦|查一下|查查|查|问一下|问问|关于|看看|说说|介绍一下|介绍|了解一下|了解|的)+/;
const ENTITY_SELF = /^(?:我们|你们|他们|咱们|本|该|这家|那家|贵|这个|那个|自己)/;
const ENTITY_QUERY_MAX = 80; // 超过这么长的不是「查某一家」的问题（自检规程、贴进来的材料、带引用的长需求）
/**
 * 短问题开头的那个名字（2026-09-28 云端自检 F-002：「蒙牛 的产品价格」，库里没有蒙牛，返回的是别家的产品手册，开头一句不提）：
 * 空格或「的」前面那个 2~8 字的名字——不带「集团 / 公司」后缀、也没用书名号括起来的品牌名只有这样才认得出。
 * 只在不超过 30 字的短问题里认；疑问词、代词、时间词、泛称（公司 / 客户 / 产品…）开头的不算。
 */
const LEAD_SUBJECT_RE = /^([一-鿿A-Za-z0-9]{2,8}?)(?:\s+(?=\S)|\s*的)/;
const LEAD_NOT_SUBJECT = /什么|怎么|如何|哪|谁|多少|为何|为什么|是否|有没有|能不能|可不可以|今天|昨天|明天|今年|去年|明年|本月|上个?月|下个?月|本周|上周|下周|最近|季度|年度|^(?:公司|企业|客户|产品|用户|老板|领导|对方|大家|系统|资料|文件|东西|价格|报价)$|^\d+[年月日号]?$/;
const LEAD_QUERY_MAX = 30;
// 开头那个名字还得像在点名一家（2026-09-28 本机自检 F-06：「客户嫌贵的时候怎么回应」「价格异议 应对话术」这类话题词被当成品牌名，
//   叫模型「如实说库里没有」——库里明明有答案）：空格或「的」后面紧跟的，得是查一家时才问的东西（价格、电话、地址、产品、官网…）。
const LEAD_ATTR = /^(?:的\s*)?(?:产品|价格|报价|售价|电话|联系|地址|官网|网址|简介|介绍|老板|创始人|负责人|法人|董事长|总经理|成立|注册|规模|营收|收入|主营|业务|招聘|资质|评价|口碑|邮箱|微信|总部|门店|型号|规格|参数|售后|加盟|代理|合作|股东|融资|上市|官方|客服|品牌|logo)/i;
const ORG_TAIL = /(?:集团|股份|有限公司|公司|科技|银行|医院|大学|学院|学校|研究院|工厂)+$/;
const kbHay = (items: Array<{ title?: string; tags?: string[]; text?: string }>): string =>
  items.map((it) => [it.title || '', (it.tags || []).join(' '), it.text || ''].join('\n')).join('\n').toLowerCase();
export function kbMissingEntities(query: string, items: Array<{ title?: string; tags?: string[]; text?: string }>): string[] {
  const q = String(query || '');
  // 2026-09-27 本机自检 F-04 / 云端 F-11：自检提示词里六十多个「」短语全被当成公司名，注入上千字「库里没找到…」——
  //   长消息一律不认；「」《》括起来的名字多于 3 个也不认（在引用、列清单，不是在点名一家）。
  if (q.replace(/\s+/g, '').length > ENTITY_QUERY_MAX) return [];
  const found: string[] = [];
  for (const m of q.matchAll(ORG_SUFFIX)) {
    let i = m.index ?? 0;
    let j = i;
    while (j > 0 && i - j < 8 && /[一-鿿A-Za-z0-9]/.test(q[j - 1])) j--;
    const head = q.slice(j, i).replace(ENTITY_LEAD, '');
    if (head.length >= 2 && !ENTITY_SELF.test(head)) found.push(head + m[0]);
  }
  const quoted = [...q.matchAll(/「([^」]{2,20})」|《([^》]{2,30})》/g)].map((m) => (m[1] || m[2] || '').trim());
  if (quoted.length <= 3) found.push(...quoted);
  const body = q.trim().replace(ENTITY_LEAD, '');
  const lm = body.match(LEAD_SUBJECT_RE);
  const lead = lm?.[1] || '';
  if (lead && q.replace(/\s+/g, '').length <= LEAD_QUERY_MAX && !ENTITY_SELF.test(lead) && !LEAD_NOT_SUBJECT.test(lead) &&
    LEAD_ATTR.test(body.slice(lm?.[0].length ?? 0).trim())) found.push(lead);
  if (!found.length || !items.length) return [];
  const hay = kbHay(items);
  return [...new Set(found)].filter((e) => e && !hay.includes(e.toLowerCase()));
}

/** 库里没有问题里点名的那一家时，资料块开头那句说明（没有就空串）。 */
export function kbEntityNote(query: string, items: Array<{ title?: string; tags?: string[]; text?: string }>): string {
  const miss = kbMissingEntities(query, items);
  if (!miss.length) return '';
  const rest = miss.reduce((s, e) => s.split(e).join(' '), String(query || '')).replace(/[\s，,。？?！!]+/g, ' ').trim().replace(/^的\s*/, '');
  const who = miss.length > 1 ? '它们' : '这一家';
  const topic = rest.length > 30 ? rest.slice(0, 30).replace(/[^\s，,。；;、]*$/, '').trim() || rest.slice(0, 30) : rest; // 按词边界截，不截半句
  // 全称没有、简称零星出现（「星槐集团」没有、摘录里有「星槐是航母」）：别说成一处都没有（2026-09-28 本机自检 F-06）
  const hay = kbHay(items);
  const part = miss.map((e) => e.replace(ORG_TAIL, '')).filter((c, i) => c !== miss[i] && c.length >= 2 && hay.includes(c.toLowerCase()));
  const partNote = part.length ? `（只零星提到「${part.join('」「')}」，先核对是不是同一家）` : '';
  return `（库里没找到「${miss.join('」「')}」本身${partNote}——下面${topic ? `只是和「${topic}」相关的` : '是'}通用资料，别当成${who}的资料说；` +
    `要${who}的具体情况就如实说库里没有，再上网查或问用户。）\n`;
}

/**
 * 两字词拼成的短查询（2026-09-27 第三份本机自检 F-02）：「价格异议」「报价 档位」「提成 口径」——三字 gram 全跨词边界
 * （「价格异」「格异议」正文里不会出现）、两字 gram 又只作排序微调，永远破不了门槛，模型就对用户说「知识库里没有」。
 * 只认短查询：汉字合计 ≤ 8、每段 2 / 4 / 6 个字，按两字一拆（不认跨词边界的「格异」）；奇数长的像自然语句，不拆。
 * 拆出 ≥2 个不同的两字词才返回——「同时出现」才算强信号（见 coOccur），垃圾二元组防污染的口径不变。
 */
const STOP_BI = /[是的了吗呢吧啊怎嘛么谁我你他她它这那哪]|一个|什么|如何|可以/;
export function shortWords(q: string): string[] {
  const runs = q.match(/[一-鿿]+/g) || [];
  if (!runs.length || runs.reduce((n, r) => n + r.length, 0) > 8) return [];
  const out = new Set<string>();
  for (const r of runs) {
    if (r.length % 2 !== 0 || r.length > 6) return [];
    for (let i = 0; i < r.length; i += 2) if (!STOP_BI.test(r.slice(i, i + 2))) out.add(r.slice(i, i + 2));
  }
  return out.size >= 2 ? [...out] : [];
}

/**
 * 这几个两字词在这条资料里算不算「同时出现」：标题里有两个；或标题里有一个、正文里有另一个；或正文 300 字内有两个不同的。
 * 算 → 返回正文里命中的位置（给摘要找段落用，可能为空数组）；不算 → null。
 */
export function coOccur(title: string, content: string, words: string[]): number[] | null {
  const inTitle = words.filter((w) => title.includes(w));
  const pos: Array<[number, string]> = [];
  for (const w of words) {
    let p = content.indexOf(w);
    for (let k = 0; p >= 0 && k < 40; k++) {
      pos.push([p, w]);
      p = content.indexOf(w, p + 1);
    }
  }
  if (inTitle.length >= 2) return pos.map((x) => x[0]);
  if (inTitle.length === 1) {
    const other = pos.filter((x) => x[1] !== inTitle[0]);
    return other.length ? other.map((x) => x[0]) : null;
  }
  pos.sort((a, b) => a[0] - b[0]);
  for (let i = 0, j = 0; j < pos.length; j++) {
    while (pos[j][0] - pos[i][0] > 300) i++;
    const win = pos.slice(i, j + 1);
    if (new Set(win.map((x) => x[1])).size >= 2) return win.map((x) => x[0]);
  }
  return null;
}

/** 词面覆盖在最终排序里的分量：RRF 单路名次分约 1/60≈0.017，覆盖满分给 0.012——够把「问的词都在」的块提到前面，压不过两路共识。 */
export const LEXICAL_WEIGHT = 0.012;

/**
 * 一块正文「像目录页」的程度（0~1·2026-09-23·自检方案 KB-01）：目录行＝不长（≤80 字）、以页码收尾——
 * 点线 / 省略号 / 连续空白 / 制表符后跟 1~4 位数字（「第一章 总则……3」「三、服务包⇥12」），且页码前是一段标题：
 * 标题里再有制表符或三个以上连续空格＝多格表格行（「型号⇥载重⇥1500」），不算；标题里得有文字（纯数字行不算）。
 * 少于 3 行的块不判（不是目录页）。目录页命中关键词的密度天然高（每个章节名都在），却一句答案都没有——检索时它常挤到正文前面。
 * 真实知识库实测（四个工作区 72 题）：判成目录页的 33 块全是真目录，没有一块正文被误判。
 */
export function tocLikeness(text: string): number {
  const lines = (text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 3) return 0;
  let n = 0;
  for (const l of lines) if (tocHeading(l)) n++;
  return n / lines.length;
}

const TOC_TAIL = /(?:\.{2,}|…+|·{2,}|\s{2,}|\t)\s*\d{1,4}\s*$/;

/** 一行是不是目录行：是就回页码前的标题，不是回 ''（tocLikeness 与 tocCoveredBy 共用这一把尺）。 */
export function tocHeading(line: string): string {
  const l = (line || '').trim();
  if (!l || l.length > 80) return '';
  const m = TOC_TAIL.exec(l);
  if (!m) return '';
  const head = l.slice(0, m.index);
  if (/\t|[ \u3000]{3,}/.test(head)) return ''; // 多格表格行：目录行只有「标题 + 页码」两段
  if ((head.match(/\p{L}/gu) || []).length < 2) return ''; // 页码前得有标题文字
  return head.trim();
}

/** 正文里第 pos 个字所在的那一行是不是目录行（摘录选段避开目录用·2026-09-27 本机自检 F-07）。 */
export function tocLineAt(text: string, pos: number): boolean {
  const a = pos > 0 ? text.lastIndexOf('\n', pos - 1) + 1 : 0;
  const b = text.indexOf('\n', pos);
  return !!tocHeading(text.slice(a, b < 0 ? text.length : b));
}

/**
 * 目录行上的命中 → 正文里同名那一节的位置（摘录挪到正文去截·2026-09-27 本机自检 F-05：「九、适合的企业\t11」这种目录行
 * 被当摘录给出去，正文反而没出来）。正文里找不到同名标题＝原位置不动。
 */
export function tocToBody(text: string, pos: number): number {
  const a = pos > 0 ? text.lastIndexOf('\n', pos - 1) + 1 : 0;
  const b = text.indexOf('\n', pos);
  const head = tocHeading(text.slice(a, b < 0 ? text.length : b));
  if (head.length < 2) return pos;
  for (let p = text.indexOf(head); p >= 0; p = text.indexOf(head, p + 1)) if (!tocLineAt(text, p)) return p;
  return pos;
}

/** 条目开头是一整块目录（两行以上「标题 + 页码」，可带「目录」抬头）→ 目录后正文开始的位置；开头不是目录＝0（摘录的兜底片段别从目录截·F-05）。 */
export function afterLeadingToc(text: string): number {
  let pos = 0;
  let toc = 0;
  const s = text || '';
  while (pos < s.length) {
    const nl = s.indexOf('\n', pos);
    const end = nl < 0 ? s.length : nl + 1;
    const line = s.slice(pos, end).trim();
    if (!line || /^(目\s*录|contents|table of contents)$/i.test(line)) pos = end;
    else if (tocHeading(line)) {
      toc++;
      pos = end;
    } else break;
  }
  return toc >= 2 ? pos : 0;
}

const squash = (s: string): string => (s || '').replace(/\s+/g, '').toLowerCase();
const tocLinesOf = (text: string): string[] =>
  (text || '').replace(/^…|…$/g, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

/** 一块是不是「目录块」：整块都是目录行，或三行以上且目录行过六成（关键词片段常在末尾截出半行）。 */
function isTocBlock(text: string): boolean {
  const lines = tocLinesOf(text);
  if (!lines.length) return false;
  const n = lines.filter((l) => tocHeading(l)).length;
  return n === lines.length || (lines.length >= 3 && n / lines.length > TOC_LINE_SHARE);
}

/**
 * 同一条目里的重复目录（2026-09-23 自检 C7：「10.6 功能太复杂了 ……52」这行目录和「10.6 功能太复杂了」那段正文各进了一次）：
 * 目录块被检索到，靠的是里面**和问题对得上的那几行标题**；这几行标题的正文若已在同条目别的块里，这块目录就只剩重复——
 * 去掉，把位子让给别的正文。问题给了但没有一行标题对得上 → 只有整块都是目录行、且每个标题都有正文时才算重复；
 * 有一个该看的标题正文里没有，就留着（信息一个不丢）。目录页里别的章节名与这个问题无关，页码也只是位置——去掉不丢答案。
 */
export function tocCoveredBy(text: string, others: string[], query = ''): boolean {
  if (!isTocBlock(text)) return false;
  let focus = tocLinesOf(text).map(tocHeading).filter(Boolean);
  if (query) {
    const hit = focus.filter((h) => lexicalCoverage(query, h) > 0);
    if (hit.length) focus = hit;
    else if (focus.length !== tocLinesOf(text).length) return false;
  }
  const bodies = others.filter((o) => o !== text && !isTocBlock(o)).map(squash);
  return (
    focus.length > 0 &&
    focus.every((h) => {
      const k = squash(h);
      return k.length >= 2 && bodies.some((b) => b.includes(k));
    })
  );
}

/** 目录页降权：一块里超过六成是目录行，最终排序分打五折——仍可入选（库里只有它时照给），只是不抢在正文前面。 */
export const TOC_LINE_SHARE = 0.6;
export const TOC_PENALTY = 0.5;

/**
 * 上一轮用户说的话（当轮之前最后一条 user）；没有 → ''。
 * 给了当轮原话 current（外部通道用）：通道记录里当轮那条后面可能还跟着多图卡（「[图片]」），也可能是两条话挨着进来——
 *   从后往前按原话找到当轮那条（找不到按末条算），取它前面最近一条有字的（跳过空话与「[图片]」卡）。
 */
export function prevUserTextOf(messages: ReadonlyArray<{ role?: string; content?: unknown }> | undefined, current?: string): string {
  if (!Array.isArray(messages)) return '';
  // 从尾部找两次提问。绝大多数长会话只读取最后两条用户消息。
  const target = current?.trim();
  let lastSeen = false;
  let found = false;
  let fallback = '';
  for (let j = messages.length - 1; j >= 0; j--) {
    const m = messages[j];
    if (m?.role !== 'user') continue;
    const c = m.content;
    const text = (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) =>
      p && typeof p === 'object' && typeof p.text === 'string' ? p.text : '').join(' ') : '').trim();
    if (target === undefined) {
      if (lastSeen) return text;
    } else if (found) {
      if (text && text !== '[图片]') return text;
    } else if (text === target) {
      found = true;
    } else if (lastSeen && !fallback && text && text !== '[图片]') {
      fallback = text;
    }
    lastSeen = true;
  }
  return found ? '' : fallback;
}

const FOLLOW_UP = /^(那|这|它|他|她|也|还有|再|然后|接着|继续|另外|其他|其它|别的|第[一二三四五六七八九十\d]+)|(呢|吗|么)[?？。！!]*$|^(详细|具体|展开|说说|讲讲|解释|举例)/;

/** 问法词（问哪 / 问多少 / 问怎样）与常问的属性词：「总部在哪」「地址和电话」「多少钱」全由它们组成。 */
const ASK_WORDS = '在哪里|在哪儿|在哪|哪里|哪儿|哪个|哪些|哪一年|哪年|哪家|哪种|什么时候|啥时候|什么意思|啥意思|什么|多少钱|多少|几个|几台|几家|几年|几种|几款|几天|多大|多重|多久|多长|多高|多宽|多厚|多远|多快|多贵|怎么样|怎样|如何|怎么|为什么|为啥|是谁|有没有|有哪些|是否|哪|啥|几|谁';
const ATTR_WORDS = '联系方式|联系电话|联系人|联系|手机号|手机|电话|地址|邮箱|官网|网址|总部|位置|地点|价格|价钱|报价|费用|售价|单价|收费|尺寸|大小|重量|自重|规格|参数|配置|型号|版本|颜色|材质|产地|功率|电压|续航|容量|速度|精度|误差|保修|质保|售后|交期|工期|周期|时间|日期|年份|成立|创立|创始人|法人|负责人|老板|员工|人数|规模|营收|收入|利润|业务|产品|客户|优势|特点|优缺点|优点|缺点|区别|差别|不同|用途|作用|原理|流程|步骤|要求|条件|标准|资质|证书|案例|注意事项|库存|数量|用法|范围|含义|效果|性能|质量|评价|寿命|功耗|运费|优惠|折扣|发票|付款方式';
/** 只起连接 / 语气 / 指代作用的字词：去掉它们不丢问的是什么。 */
const FILLER_WORDS = '请问|问一下|问下|告诉我|说一下|说下|一下|大概|大约|具体|主要|一般|通常|目前|现在|最新|分别|各自|公司|这个|那个|他们|它们|你们|或者|以及|还有|的|了|呢|吗|么|呀|啊|吧|呗|和|与|跟|及|或|是|有|在|都|还|又|也|他|它|她|其|这|那|个';
const ASK_OR_ATTR = new RegExp(`${ASK_WORDS}|${ATTR_WORDS}`, 'g');
const HAS_ASK_OR_ATTR = new RegExp(`${ASK_WORDS}|${ATTR_WORDS}`);
const FILLER = new RegExp(FILLER_WORDS, 'g');

/**
 * 只问属性、不带自己主语的短问（「总部在哪」「地址和电话」「多少钱」）：去掉问法 / 属性 / 虚词后至多剩一个字＝问的还是上一轮那个东西。
 * 带了自己主语的（「云帆总部地址」「新华社报价多少」「天气怎么样」）剩下主语 → 不算追问；一个问法 / 属性词都没有的（「好的」「谢谢」）也不算。
 */
export function isBareAttributeQuestion(text: string): boolean {
  const t = (text || '').replace(/[\s，,。.？?！!、；;：:“”"‘’'（）()]/g, '');
  if (!t || !HAS_ASK_OR_ATTR.test(t)) return false;
  const rest = t.replace(ASK_OR_ATTR, '').replace(FILLER, '');
  return rest.length <= 1 && !/[A-Za-z0-9]/.test(rest);
}

/**
 * 短句追问改写：当轮话很短（≤14 字）且长得像追问（「那 PT 呢」「自重呢」「详细说说」「第二点呢」「总部在哪」「地址和电话」）→ 把上一轮的问题带上一起检索；
 * 长句 / 独立问题 / 没有上一轮 → 原样返回（绝不改变原有召回）。只用于**检索的查询**，模型看到的用户原话不变。
 */
/**
 * 每轮开头预取知识库用的查询（2026-09-28 云端自检 F-001：几千字的自检清单顺嘴提到「价格异议」「报价」，整段拿去查，
 * 一轮带回一堆销售、接待资料）：这一句是在检查 / 测试系统本身（与技能按需装配同一把尺 SYSTEM_CHECK_RE）→ 不预取（回空串），
 * 这一轮要用资料照样调 search_knowledge 去查（引擎在同一条件下说明这件事）；其余照旧（短追问带上上一句）。
 * 只用在手上有「查知识库」工具的几面（网页对话 / 外部通道 / 对外接口 / 定时任务）——群聊没有这件工具，照旧预取。
 */
export function turnKbQuery(text: string, prev: string): string {
  return SYSTEM_CHECK_RE.test(String(text || '')) ? '' : expandFollowUpQuery(text, prev);
}

export function expandFollowUpQuery(text: string, prev: string): string {
  const t = (text || '').trim();
  const p = (prev || '').trim();
  if (!t || !p) return t;
  if (t.length > 14 || !(FOLLOW_UP.test(t) || isBareAttributeQuestion(t))) return t;
  if (t === p) return t;
  return `${p.slice(0, 200)} ${t}`;
}

// C25-A · 企微 / 飞书「入站帧 → 解析 → 出站构造 → 再解析回来」契约往返测试。
//
// 为什么要它（此前的缺口）：
//  · 企微/飞书的入站样本一直是**手搓在测试正文里的字面量**——新见到一种真机形态得改测试代码，而不是加一行样本；
//  · 飞书入站解析**零行为断言**（那 24 处 feishu-gateway 引用清一色是源码文本闸，只看源码里有没有那几个字）；
//  · 没有任何一处把「入站 → 出站 → 再入站」闭合起来验过，回指字段（msgid / req_id / feedback.id / plan_task）
//    有没有一路带对，全靠人肉。
//
// 样本落在 fixtures/channel-frames/*.json，每条都**如实标来源**：手搓的标「官方文档形态」/「已见逆向形态·多字段兜底」，
// 另有三条标「合成帧·经真脱敏器」——帧是合成的，但整条是 scrubChannelFrame **真跑出来的产物**。
// 预置它们是有原因的：契约⓪b 那把「必须已脱敏」的严尺，第一版自己抄了一半豁免口径（漏了 URL 协议头、
// 内嵌 JSON 键名、平台词表），而 fixtures 里当时一条脱敏产物都没有，于是这把尺**从没在真产物上跑过**，
// 全绿只是因为无物可量；真样本按 X-3 一追进来第一条就判红。现在它从第一天起就量在真产物上。
// 真机采样样本仍未采到（要用户在企微/飞书里各发一条各类型消息才采得到），采集口 src/channels/sample-capture.ts
// 已就位但**默认关**；采到之后往 valid 里追加即可（标「真机采样·已脱敏」），一行代码都不用改。
// 台账见 docs/acceptance-checklist.md 的 X-3 行（结果列「待验」）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseFrame, isMsgCallback, isEventCallback,
  parseBotMessage, parseBotEvent, extractFeedbackEvent, extractCardEvent,
  botMessageText, isVoiceMessage, isGroupChat,
  buildRespondText, buildRespondImage, buildRespondFile, buildRespondVideo, buildRespondVoice,
  buildSendMarkdown, buildRespondPlanCard, buildRespondUpdateCard, buildRespondWelcome,
  buildUploadInit, buildUploadChunk, buildUploadFinish, pickUploadId, pickMediaId,
  type WecomFrame,
} from '../../src/channels/wecom-stream.js';
import { parseFeishuInbound, pickFeishuPostSegments, pickFeishuFileMeta, buildFeishuPlanCard } from '../../src/channels/feishu-gateway.js';
import {
  scrubChannelFrame, sampleCaptureDir, captureInbound, looksScrubbed,
  isSampleStructuralKey, isSampleProtocolKey, sampleStructuralKeyList,
  // ★2026-09-06 第 5 轮新取的三件：词表是信封层「整值原样放行」的凭据，得由这几个出口把它锁住；
  //   maskSampleText 则是**字符级**分类器的唯一出口，⑭i 那趟全码点扫描直接量它
  //   （字符之上还有 @ 占位符与键名两处按名单/形状放行，各由⑭h2/⑭k 管，别把这句读成「唯一的口子」）。
  maskSampleText, sampleStructuralValueList, isSampleStructuralValue, looksSampleProtocolToken,
  // ★2026-09-06 第 6 轮新取的两件：严尺此前**只量值不量键名**，而信封层的键名 scrub 一个字不改
  //   （复核实测 {"客户张三的手机":…} 键名逐字落盘、两道闸全静默）。键名那一半的判据同样只留一处真源。
  maskSampleKeyName, looksScrubbedKeyName,
} from '../../src/channels/sample-capture.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const readFixture = (name: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(path.join(here, '..', 'fixtures', 'channel-frames', name), 'utf8')) as Record<string, unknown>;

const wecom = readFixture('wecom-v1.json');
const feishu = readFixture('feishu-v1.json');

interface WecomCase { name: string; source: string; frame: WecomFrame; expect: Record<string, unknown> }
interface FeishuCase { name: string; source: string; message: Record<string, unknown> | null; expect: Record<string, unknown> }

// ───────────────────────── 样本本身的体检（样本坏了，下面所有断言都白做）─────────────────────────

// ── 隐私闸的两把尺（2026-09-06 返工：原先只查手机号与邮箱，实测 16 位真实租户标识能安然通过）──────────
/**
 * 走遍一棵载荷子树，把所有**值**（字符串与数字）连同它的键名、以及「它在不在内嵌 JSON 那一层」交出来。
 * 键名本身不算值——那些是协议字段名，不是数据。
 * ★2026-09-06 第 3 轮返工补了两件：
 *  · **数字也交出来**——脱敏器现在把 ≥7 位的数字也换掉（不变量 B），尺子不量数字就等于漏掉一整类数据；
 *  · **带上 embedded 标记**——「结构性键名能不能为值背书」在信封层与内嵌层是两套规矩（不变量 A1/A2），
 *    不带标记就只能按松的那套量，与脱敏器的口径又要分叉一次。
 */
function walkValues(v: unknown, key = '', embedded = false, out: Array<{ key: string; value: unknown; embedded: boolean }> = []): Array<{ key: string; value: unknown; embedded: boolean }> {
  if (typeof v === 'string' || typeof v === 'number') {
    out.push({ key, value: v, embedded });
    // content 这类「字符串里装着 JSON」的字段：连里面一起走（飞书的全部语义都在那儿，不进去等于没查）
    if (typeof v === 'string') {
      const t = v.trim();
      if (t.startsWith('{') || t.startsWith('[')) {
        try { walkValues(JSON.parse(t), '', true, out); } catch { /* 坏 JSON 是反例样本的本意，跳过 */ }
      }
    }
  } else if (Array.isArray(v)) for (const x of v) walkValues(x, key, embedded, out);
  else if (v && typeof v === 'object') for (const [k, val] of Object.entries(v as Record<string, unknown>)) walkValues(val, k, embedded, out);
  return out;
}
/**
 * 走遍一棵载荷子树，把所有**键名**交出来（字符串里装着的 JSON 也进去走，飞书的语义全在那儿）。
 * ★2026-09-06 第 6 轮加：此前隐私闸只量值，键名一条都没量——而键名本身照样能承载身份
 * （平台若把用户标识当 map 的键下发就是这形态）。判定用 looksScrubbedKeyName，不在测试端另写。
 */
function walkKeyNames(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') {
    const t = v.trim();
    if (t.startsWith('{') || t.startsWith('[')) {
      try { walkKeyNames(JSON.parse(t), out); } catch { /* 坏 JSON 是反例样本的本意，跳过 */ }
    }
  } else if (Array.isArray(v)) for (const x of v) walkKeyNames(x, out);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) { out.push(k); walkKeyNames(x, out); }
  return out;
}
/** 一棵载荷的「键名骨架」：只留结构与键名、把所有值抹成一个点。用来验「脱敏前后结构逐字不变」。 */
function keyShape(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(keyShape).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.entries(v as Record<string, unknown>).map(([k, x]) => k + ':' + keyShape(x)).join(',') + '}';
  return '.';
}
/**
 * 同上，但**字符串里装着的 JSON 也一起展开**（第 5 轮加的）。
 * 两层形态里，外层骨架前后都是 `{text:.}` 一模一样，内层键名却已经被打烂——
 * 只量外层的话「闸放行 ⇔ 键名完好」这条对照永远成立，⓪d 就成了量不到内层的空对照。
 */
function deepKeyShape(v: unknown): string {
  if (typeof v === 'string') {
    const t = v.trim();
    if (t.startsWith('{') || t.startsWith('[')) {
      try { return deepKeyShape(JSON.parse(t)); } catch { return '.'; }
    }
    return '.';
  }
  if (Array.isArray(v)) return '[' + v.map(deepKeyShape).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.entries(v as Record<string, unknown>).map(([k, x]) => k + ':' + deepKeyShape(x)).join(',') + '}';
  return '.';
}
// ★「什么算已脱敏」这把尺子不在这里自己抄一份，改从脱敏器那边取（looksScrubbed / isSampleStructuralKey）。
// 2026-09-06 第 2 轮返工的教训：第一版在这里抄了一份，只抄到 STRUCTURAL_KEYS 与 /_type$/，
// 漏了脱敏器刻意保留的另外三条——URL 的 https:// 前缀（契约⑭正断言了这一点）、内嵌 JSON 的键名（契约⑭b 钉死）、
// STRUCTURAL_VALUES 平台词表。于是真脱敏产物一进 fixtures 就当场**假红**（企微带 url 的帧、飞书任何一条消息全中）。
// 现在两边共用一处真源：脱敏器放行什么，这把尺就放行什么，改一边另一边跟着走。

/** 哪些 source 属于「脱敏器真产物」——受最严那把尺约束（真机采到的与预置的合成帧同等对待）。 */
const SCRUBBED_SOURCES = new Set(['真机采样·已脱敏', '合成帧·经真脱敏器']);
/** 一段字符串里有没有「真标识」的味道：≥12 位连续字母数字且字符种类 >8（真的 open_id / tenant_key / aeskey 全在这条线之上）。 */
function hasHighEntropyToken(s: string): string {
  for (const m of s.matchAll(/[A-Za-z0-9]{12,}/g)) {
    if (new Set(m[0]).size > 8) return m[0];
  }
  return '';
}

test('C25·契约⓪样本自身：版本号在、条数够、每条都标了来源，且样本里绝无真手机号/真密钥形态', () => {
  for (const [label, fx, minValid] of [['企微', wecom, 13], ['飞书', feishu, 8]] as const) {
    assert.equal(fx.version, 1, `${label}样本版本号＝1`);
    const valid = fx.valid as Array<{ name?: string; source?: string }>;
    assert.ok(Array.isArray(valid) && valid.length >= minValid, `${label}样本至少 ${minValid} 条（只增不减），现有 ${valid?.length}`);
    for (const c of valid) {
      assert.ok(c.name, '每条样本要有名字（跑失败时一眼知道是哪条）');
      assert.ok(c.source, '★每条样本必须如实标来源：「官方文档形态」还是「真机采样·已脱敏」——不标就分不清哪些已被真机验证过');
    }
    assert.ok(Array.isArray(fx.invalid) && (fx.invalid as unknown[]).length >= 4, `${label}至少 4 条反例（只测正例＝闸做了一半）`);
  }
  // 隐私红线：样本文本里不许出现 11 位手机号形态
  for (const name of ['wecom-v1.json', 'feishu-v1.json']) {
    const raw = fs.readFileSync(path.join(here, '..', 'fixtures', 'channel-frames', name), 'utf8');
    assert.equal(/1[3-9]\d{9}/.test(raw), false, `★${name} 里不许出现 11 位手机号形态`);
    assert.equal(/@[\w.-]+\.(com|cn|net)/.test(raw.replace(/@_user_\\?d\+|@_all/g, '')), false, `★${name} 里不许出现真实邮箱形态`);
  }
});

test('C25·契约⓪b★隐私闸不是只查手机号邮箱：载荷里未列名的标识（tenant_key 那类）也一条都过不去', () => {
  // 为什么补这条：老闸只 grep 手机号与邮箱形态，实测 16 位真实租户标识（'OfflineTenant001'）能安然通过——
  // 而 $comment 与验收单 X-3 白纸黑字承诺「样本里绝无真实标识」。两把尺分工：
  //   · 「真机采样·已脱敏」的条目：**白名单外的字符串必须已被替换**（字母只剩 x/X、汉字只剩样、数字只剩 0）；
  //   · 「官方文档形态」的手搓条目：不强求脱敏形状（它们本来就是编的），但不许含高熵标识串。
  for (const [label, fx] of [['企微', wecom], ['飞书', feishu]] as const) {
    const groups = ['valid', 'invalid', 'malformedContent', 'missingOptional'] as const;
    for (const g of groups) {
      for (const c of ((fx[g] as Array<Record<string, unknown>>) || [])) {
        const payload = c.frame ?? c.message ?? c.raw;
        if (payload === undefined) continue;
        const source = String(c.source || '');
        const who = `${label}·${String(c.name || c.reason || '?')}`;
        // ★2026-09-06 第 6 轮补：键名也得量。老尺子只走值，而键名本身完全可能承载身份
        //   （平台若把用户标识当 map 的键下发，`{"客户张三的手机":…}` 这类键名会一字不改地落盘）。
        //   判据同样从脱敏器取（looksScrubbedKeyName＝maskSampleKeyName 的不动点），不在这儿另抄一份。
        if (SCRUBBED_SOURCES.has(source)) {
          for (const k of walkKeyNames(payload)) {
            assert.ok(looksScrubbedKeyName(k), `★${who} 是脱敏产物条目，**键名**「${k}」没被保形脱敏——键名一样能承载身份（形如用户标识的键名不许进仓库）`);
          }
        }
        for (const { key, value, embedded } of walkValues(payload)) {
          if (!value) continue;
          if (SCRUBBED_SOURCES.has(source)) {
            assert.ok(looksScrubbed(value, key, embedded), `★${who} 是脱敏产物条目，字段 ${key} 的值「${String(value)}」没被保形脱敏——真标识不许进仓库`);
          } else {
            if (typeof value !== 'string') continue; // 手搓样本的数字由本文件开头那道「原文不许有手机号形态」的正则兜住
            if (isSampleStructuralKey(key)) continue;
            const tok = hasHighEntropyToken(value);
            assert.equal(tok, '', `★${who} 的字段 ${key} 里有高熵标识串「${tok}」——手搓样本请用同长同字符类的低熵假值`);
          }
        }
      }
    }
    // ★这把严尺必须真有东西可量：fixtures 里一条脱敏产物都没有时，上面那圈循环一次都不进「已脱敏」分支，
    //   全绿只是「无物可量」——第一版正是这么全绿的，漏抄的三条豁免要等用户采完真样本才当场爆出来。
    const scrubbed = (fx.valid as Array<{ source?: string }>).filter((c) => SCRUBBED_SOURCES.has(String(c.source || '')));
    assert.ok(scrubbed.length >= 1, `★${label} fixtures 里至少要有 1 条**脱敏器真产物**样本（用真 scrubChannelFrame 产出并标明来源），否则这把严尺从没被真产物量过＝写了也白写`);
  }
});

/**
 * ★「这条脱敏产物的 content 还认得出吗」——返回空串＝认得出，返回一句话＝判红的理由。
 *
 * 2026-09-06 第 4 轮返工（收口轮）补的闸。⓪c 的「非空」此前只钉了**带附件**的类型（file / media / audio / post），
 * 没有附件的类型（飞书 system 群通知 / todo 待办 / merge_forward 合并转发…）照旧能以
 * 「键名全被打烂、解析全空」的样子进仓库，而且一声不吭：脱敏器遇到**一个键名都没登记**的载荷会退回
 * 「整串按正文换」，`{"template":…,"from_user":…}` 就变成 `{"xxxxxxxx":…,"xxxx_xxxx":…}`——
 * 仍是合法 JSON、仍有 chatId/messageId/msgType/text 四件套（text 是空串），⓪c 一个字都不吭声。
 * 采样口存在的全部理由就是采到还没见过的新形态，「没登记」必须当场可见，而不是静默降级成一条废样本。
 */

/** 一段字符串若真是 JSON 对象/数组，返回它里面**所有层**的键名清单；不是 JSON 串就返回 undefined。 */
function jsonKeysOf(s: string): string[] | undefined {
  const t = s.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return undefined; // 不是 JSON 串的值不归这条闸管
  let parsed: unknown;
  try {
    parsed = JSON.parse(t);
  } catch {
    return undefined; // 解析不动就不是 JSON 串（真机上「{今天开会}」这种正文一抓一把，误判它就是假红）
  }
  const keys: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) { keys.push(k); walk(x); }
  };
  walk(parsed);
  return keys;
}

/**
 * ★递归版判定（2026-09-06 第 5 轮·终局轮）：**任何层级上**「是 JSON 串、却一个已知字段都解析不出」都判红。
 * 上一轮只判 `message.content` 那一层，于是**两层形态**（外层键登记过、内层被打烂）整条判绿——
 * 实测 `content = {"text":"<一段键名全没登记的 JSON>"}`：顶层键 `text` 登记过就放行了，
 * 而内层键早被打成 `{"xxxxxxxx":…}`，样本进了仓库照旧什么都解析不出，还是一声不吭。
 * 现在按「值是 JSON 串就往里走」递归到底，套多少层都躲不掉。
 */
function unrecognizedReasonDeep(v: unknown, path = ''): string {
  if (typeof v === 'string') {
    const keys = jsonKeysOf(v);
    if (!keys) return '';
    const where = path || 'content';
    if (!keys.length) return `${where} 解析出来一个字段都没有（${v.slice(0, 80)}）`;
    if (!keys.some((k) => isSampleProtocolKey(k))) return `${where} 里一个已知字段都解析不出，键名全是 ${JSON.stringify(keys.slice(0, 6))}`;
    return unrecognizedReasonDeep(JSON.parse(v.trim()), where); // ★外层认得出不代表内层也认得出，接着往里走
  }
  if (Array.isArray(v)) {
    for (const x of v) { const r = unrecognizedReasonDeep(x, path); if (r) return r; }
    return '';
  }
  if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const r = unrecognizedReasonDeep(x, path ? `${path}.${k}` : k);
      if (r) return r;
    }
  }
  return '';
}

function unrecognizedContentReason(message: unknown): string {
  // 顶层 content 是**协议保证**的一段 JSON 串（飞书把全部语义装在这儿），所以在这一层
  // 「以 { 开头却解析不动」本身就是坏样本（`0000000` 前导零那一档），比键名错更糟；
  // 更深的层次不做这条判断——那里的字符串完全可能就是一段以 { 开头的正文。
  const content = (message as { content?: unknown } | null | undefined)?.content;
  if (typeof content === 'string') {
    const t = content.trim();
    if (t.startsWith('{') || t.startsWith('[')) {
      try { JSON.parse(t); } catch { return `content 脱敏后连合法 JSON 都不是（${t.slice(0, 80)}）`; }
    }
  }
  return unrecognizedReasonDeep(message);
}
/** 判红时给的那句人话——照它做就能把这条形态救回来。 */
const REGISTER_HINT = '★这条形态的键名还没登记进 PROTOCOL_KEYS（src/channels/sample-capture.ts），脱敏器认不出就把整串按正文换、键名全打烂，样本进了仓库也什么都验不出——补一行再采';

/**
 * ★「这条脱敏产物里还有没登记的枚举吗」——第 5 轮（终局轮）新加的第二副同样的药。
 *
 * 第 5 轮把信封层的放行从「形状判据」（长得像协议记号就放）改成了**词表登记**（默认拒绝），
 * 因为形状判不出「这串是枚举还是人写的」：实测 `{status:"138-0000-1111"}` 与 `{status:"6222.0212.3456.7890"}`
 * 逐字落盘，而 `110101-19900307-4567` 反倒因为有 8 位连号被脱掉——**拦不拦全看用户怎么打分隔符**。
 * 代价是「没登记的新枚举会被换掉」，那正是采样口最怕的事（采样存在的理由就是采到没见过的新形态）。
 * 所以照 ⓪c/⓪d 的同一副药办：不许静默降级，得当场看得见并提示补一行。
 */
function unregisteredEnumReason(payload: unknown): string {
  for (const { key, value } of walkValues(payload)) {
    if (typeof value !== 'string' || !value) continue;
    if (!isSampleStructuralKey(key)) continue;
    if (isSampleStructuralValue(value)) continue;
    return `字段 ${key} 的枚举值「${value}」不在平台词表里，已经被脱敏器换掉了——这条样本再也分不出类型`;
  }
  return '';
}
/** 同上，判红时给的那句人话。 */
const ENUM_REGISTER_HINT = '★这条枚举还没登记进 STRUCTURAL_VALUES（src/channels/sample-capture.ts），信封层默认拒绝就把它换掉了，样本从此分不出消息/事件类型——补一行再采';

test('C25·契约⓪c★valid 样本不许是「空断言样本」：每条都得带够 expect，否则遍历里那些 if (e[k]!==undefined) 会把它整条跳过', () => {
  // 为什么补这条：契约①/⑧的遍历是逐字段可选断言，一条只带 name/source/message 而没有 expect 的样本
  // 只会被断言「解析不为 null」，其余全跳过——真样本一追进来就变成看着绿、实则什么都没验的用例。
  // ★2026-09-06 第 3 轮返工：光查「不是 undefined」还不够——**空串照过**。
  //   实测有条路能造出一条 text/fileKey/fileName 全是空串的 media 样本，四件套一条不少、跑起来照样全绿，
  //   而它其实什么都没验（解析器返回空正是它要防的那个 bug）。所以带附件的类型必须钉住**非空**的产出。
  const nonEmpty = (v: unknown): boolean => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0);
  const NEEDS_FILE_KEY = new Set(['file', 'media', 'audio']); // 这三类的语义全在 file_key 上，钉不住它就等于没验
  const NEEDS_FILE_NAME = new Set(['file', 'media']); // 语音没有原文件名（真机上就是空），故不强求
  for (const c of feishu.valid as unknown as FeishuCase[]) {
    for (const k of ['chatId', 'messageId', 'msgType', 'text'] as const) {
      assert.notEqual(c.expect?.[k], undefined, `★飞书样本「${c.name}」必须带 ${k} 的 expect（四件套一条都不许少，否则这条样本什么也没验）`);
    }
    const mt = String(c.expect?.msgType || '');
    if (NEEDS_FILE_KEY.has(mt)) {
      assert.ok(nonEmpty(c.expect?.fileKey), `★飞书样本「${c.name}」是 ${mt} 类，必须钉住**非空**的 fileKey——空串照过的话，脱敏把 content 打成非法 JSON 这种事这条样本一点都察觉不到`);
    }
    if (NEEDS_FILE_NAME.has(mt)) {
      assert.ok(nonEmpty(c.expect?.fileName), `★飞书样本「${c.name}」是 ${mt} 类，必须钉住**非空**的 fileName（中文原名一个字都不许变，正是这条在守）`);
    }
    if (mt === 'post') {
      assert.ok(nonEmpty(c.expect?.postText) || nonEmpty(c.expect?.postImageKeys), `★飞书样本「${c.name}」是富文本，必须钉住非空的 postText 或 postImageKeys`);
    }
    // ★没有附件的类型（system / todo / merge_forward…）也得钉住：脱敏产物的 content 若一个已知字段都解析不出，
    //   这条样本就是「键名全被打烂」的废样本——上面那几条 NEEDS_* 只管带附件的类型，它们从这道缝里溜过去。
    if (SCRUBBED_SOURCES.has(String(c.source || ''))) {
      const why = unrecognizedContentReason(c.message);
      assert.equal(why, '', `★飞书样本「${c.name}」是脱敏产物，但${why}。\n${REGISTER_HINT}`);
      const enumWhy = unregisteredEnumReason(c.message);
      assert.equal(enumWhy, '', `★飞书样本「${c.name}」是脱敏产物，但${enumWhy}。\n${ENUM_REGISTER_HINT}`);
    }
  }
  const payloadKeys = ['text', 'voiceText', 'imageUrl', 'imageCount', 'fileUrl', 'videoUrl', 'quoteContains'] as const;
  for (const c of wecom.valid as unknown as WecomCase[]) {
    const e = c.expect;
    assert.ok(e && typeof e.kind === 'string', `★企微样本「${c.name}」必须标 expect.kind`);
    if (e.kind === 'message') {
      assert.notEqual(e.msgtype, undefined, `★企微样本「${c.name}」是消息，必须带 msgtype 的 expect`);
      assert.ok(payloadKeys.some((k) => nonEmpty(e[k])), `★企微样本「${c.name}」至少要断言一项**非空**的正文/附件字段（${payloadKeys.join('/')}）——只断言 msgtype、或断言一串空串，都等于没验`);
    } else if (e.kind === 'event') assert.notEqual(e.eventtype, undefined, `企微事件样本「${c.name}」必须带 eventtype`);
    else if (e.kind === 'feedback') assert.ok(e.feedbackId !== undefined && e.rating !== undefined, `企微赞踩样本「${c.name}」必须带 feedbackId 与 rating`);
    else if (e.kind === 'card') assert.ok(e.taskId !== undefined && e.cardKey !== undefined, `企微方案卡样本「${c.name}」必须带 taskId 与 cardKey`);
    // ★两道「没登记就当场可见」的闸对企微这条通道同样生效（第 5 轮补）：
    //   前几轮只在飞书那半边判，企微的帧里照样能装嵌套 JSON 串（text.content 就是），漏判就是漏了半条通道。
    if (SCRUBBED_SOURCES.has(String(c.source || ''))) {
      const why = unrecognizedContentReason(c.frame);
      assert.equal(why, '', `★企微样本「${c.name}」是脱敏产物，但${why}。\n${REGISTER_HINT}`);
      const enumWhy = unregisteredEnumReason(c.frame);
      assert.equal(enumWhy, '', `★企微样本「${c.name}」是脱敏产物，但${enumWhy}。\n${ENUM_REGISTER_HINT}`);
    }
  }
});

test('C25·契约⓪d★「这条形态还没登记」必须当场可见：脱敏后键名被打烂的样本，⓪c 那道闸一定判红（不许静默进仓库）', () => {
  // ⓪c 新加的那句 unrecognizedContentReason 若从来没在「真会红」的输入上跑过，就又是一条写了也白写的空断言。
  // 这条用真脱敏器现打六种形态，把闸的判定与「键名到底有没有被打烂」焊在一起：
  //   闸放行 ⇔ 键名骨架逐字未变。两者一旦分叉（漏放或误杀）这里当场红。
  // 刻意**不**写死「system 必须红」：将来谁把 system 的键补进 PROTOCOL_KEYS，这条会自动跟着变绿，
  // 不会变成一条拦路的假红——那正是这道闸希望被修好的方式。
  // ★2026-09-06 第 5 轮（终局轮）：对照改用 deepKeyShape（把字符串里装的 JSON 一起展开）。
  //   老写法只量**外层**骨架，于是「两层形态」整条量不到：外层前后都是 `{text:.}` 一模一样，
  //   内层键名却早被打成 `{"xxxxxxxx":…}`——闸判绿、对照也判「键名完好」，两边一起瞎。
  const shapeOf = (s: string): string => { try { return deepKeyShape(JSON.parse(s)); } catch { return '<脱敏后连合法 JSON 都不是>'; } };
  /** 把一段载荷包成飞书 content 的两种装法：直接装（一层）／再套一层字符串（两层，真机上用户粘 JSON 就是这形态）。 */
  const oneLayer = (content: string): string => content;
  const twoLayer = (content: string): string => JSON.stringify({ text: content });
  const forms: Array<[string, string]> = [
    ['飞书·群通知 system（真机可见·当前一个键都没登记）', '{"template":"{from_user} 移除了 {to_chatters}","from_user":[{"user_id":"ou_0000"}],"to_chatters":[{"user_id":"ou_0001"}]}'],
    ['飞书·待办 todo（真机可见）', '{"summary":{"text":"记得交周报"},"due_time":"1735689600000"}'],
    ['飞书·合并转发 merge_forward（真机可见）', '{"title":"群聊的聊天记录","message_list":[{"body":"你好"}]}'],
    ['压根不可能登记的键名（负控：这条永远该红）', '{"__never_registered_field__":"随便什么内容"}'],
    ['飞书·纯文本（正控：键名全登记过，永远该绿）', '{"text":"你好，帮我看下这份报表"}'],
    ['飞书·文件（正控：键名全登记过）', '{"file_key":"file_v3_22ccAb91","file_name":"九月复盘.xlsx"}'],
  ];
  let fired = 0;
  let firedTwoLayer = 0;
  for (const [wrapLabel, wrap] of [['一层', oneLayer], ['两层（外层键登记过、内层另装一段 JSON）', twoLayer]] as const) {
    for (const [label, inner] of forms) {
      const content = wrap(inner);
      const msg = scrubChannelFrame({ chat_id: 'oc_0000000000000000000000000000001', message_id: 'om_00000000000000000000000000000001', message_type: 'text', content }) as Record<string, unknown>;
      const why = unrecognizedContentReason(msg);
      const keysIntact = shapeOf(String(msg.content)) === deepKeyShape(JSON.parse(content));
      assert.equal(why === '', keysIntact,
        `★${wrapLabel}·${label}：「⓪c 那道闸放不放行」必须与「键名有没有被打烂」完全一致——闸说「${why || '认得出'}」，而键名${keysIntact ? '其实完好' : '其实已被打烂'}，实得 ${String(msg.content)}`);
      if (why) { fired++; if (wrapLabel !== '一层') firedTwoLayer++; }
    }
  }
  assert.ok(fired >= 1, '★这道闸必须真会红：所有形态里一条都没触发，说明它是条空断言（负控那条键名保证登记不上，红不了就是判定没接上）');
  assert.ok(firedTwoLayer >= 1,
    '★两层形态里必须也有会红的：只判 message.content 顶层的老写法在这里全绿——外层键 text 登记过就放行，而内层键名早被打烂（这正是复核打穿的第四条）');
  assert.ok(REGISTER_HINT.includes('PROTOCOL_KEYS'), '★判红时得给出「补一行进 PROTOCOL_KEYS 再采」这句人话，否则采样的人只看到一条没头没脑的红');
});

// ───────────────────────── 企微：入站解析 ─────────────────────────

test('C25·契约①企微入站：每条 valid 样本至少有一路解析得出，且关键字段与样本自带的 expect 逐字相等', () => {
  const cases = wecom.valid as unknown as WecomCase[];
  for (const c of cases) {
    // 先过一遍真正的入口 parseFrame（真机拿到的是字符串，不是对象）
    const frame = parseFrame(JSON.stringify(c.frame));
    assert.ok(frame, `「${c.name}」应能被 parseFrame 解析出来`);
    const e = c.expect;
    const kind = e.kind as string;

    if (kind === 'message') {
      assert.equal(isMsgCallback(frame!), true, `「${c.name}」应判定为消息回调`);
      const m = parseBotMessage(frame!);
      assert.ok(m, `「${c.name}」应解析出机器人消息`);
      for (const k of ['msgid', 'aibotid', 'chatid', 'chattype', 'fromUserId', 'msgtype', 'text', 'voiceText', 'imageUrl', 'imageAesKey', 'fileUrl', 'fileAesKey', 'videoUrl', 'videoAesKey'] as const) {
        if (e[k] !== undefined) assert.equal(m![k], e[k], `「${c.name}」的 ${k} 应逐字相等`);
      }
      if (e.imageCount !== undefined) assert.equal(m!.imageUrls?.length ?? 0, e.imageCount, `「${c.name}」的图片张数（多图全收，只取第一张就是弱化）`);
      if (e.groupChat !== undefined) assert.equal(isGroupChat(m!.chattype), e.groupChat, `「${c.name}」的群聊判定`);
      if (e.isVoice !== undefined) assert.equal(isVoiceMessage(m!), e.isVoice, `「${c.name}」的语音判定`);
      if (e.quoteContains !== undefined) assert.ok((m!.quoteText || '').includes(e.quoteContains as string), `「${c.name}」的引用摘要应含被引用的原话，实得「${m!.quoteText}」`);
      if (typeof e.text === 'string') assert.equal(botMessageText(m!), e.text, `「${c.name}」交给引擎的正文`);
    } else if (kind === 'event') {
      assert.equal(isEventCallback(frame!), true, `「${c.name}」应判定为事件回调`);
      const ev = parseBotEvent(frame!);
      assert.ok(ev, `「${c.name}」应解析出事件`);
      for (const k of ['eventtype', 'fromUserId', 'chattype'] as const) {
        if (e[k] !== undefined) assert.equal(ev![k], e[k], `「${c.name}」的 ${k}`);
      }
    } else if (kind === 'feedback') {
      const fb = extractFeedbackEvent(frame!);
      assert.ok(fb, `「${c.name}」应解析出赞踩反馈`);
      assert.equal(fb!.id, e.feedbackId, '反馈 id 逐字相等');
      assert.equal(fb!.rating, e.rating, '褒贬判定');
    } else if (kind === 'card') {
      const card = extractCardEvent(frame!);
      assert.ok(card, `「${c.name}」应解析出卡片点击`);
      assert.equal(card!.taskId, e.taskId, '卡片任务 id');
      assert.equal(card!.key, e.cardKey, '选中的按钮 key');
    } else {
      assert.fail(`「${c.name}」的 expect.kind 认不出：${kind}`);
    }
  }
});

test('C25·契约②★企微语音的三种形态都取得回文字（官方 voice.recognition + 两种已见逆向形态）', () => {
  // 这条专门堵「为了让样本干净而收窄多字段兜底」那条路：三种形态同时在样本里，
  // 谁把 wecom-stream 里任何一支兜底删了，这里当场红。
  const voices = (wecom.valid as unknown as WecomCase[]).filter((c) => c.expect.isVoice === true);
  assert.ok(voices.length >= 3, `★语音样本至少 3 种形态（官方 recognition / audio.content / 顶层 asr），现有 ${voices.length}`);
  const got = voices.map((c) => parseBotMessage(parseFrame(JSON.stringify(c.frame))!)!.voiceText);
  assert.equal(got.filter(Boolean).length, voices.length, `★三种形态都必须取得到文字，实得 ${JSON.stringify(got)}`);
});

test('C25·契约③企微入站反例：坏 JSON / 缺 cmd / body 非对象 / 未知 msgtype —— 一律被拒且不抛', () => {
  for (const bad of wecom.invalid as Array<{ reason: string; raw?: string; frame?: unknown }>) {
    if (bad.raw !== undefined) {
      assert.doesNotThrow(() => parseFrame(bad.raw!), `「${bad.reason}」不许抛`);
      const f = parseFrame(bad.raw!);
      // 空串/坏 JSON → null；"42" 能 parse 成数字，此时后续判定必须仍然拒绝
      if (f === null) continue;
      assert.equal(isMsgCallback(f as WecomFrame), false, `「${bad.reason}」不该被当成消息回调`);
      continue;
    }
    const f = bad.frame as WecomFrame;
    assert.doesNotThrow(() => { parseBotMessage(f); parseBotEvent(f); extractFeedbackEvent(f); extractCardEvent(f); }, `「${bad.reason}」四路解析都不许抛`);
    if (!isMsgCallback(f)) {
      assert.equal(parseBotMessage(f), null, `「${bad.reason}」不是消息回调 → null`);
    } else {
      const m = parseBotMessage(f);
      // 是消息回调但内容坏/类型未知：要么 null，要么解析出来但交给引擎的正文是空的（绝不硬编一段假正文）
      if (m) assert.equal(botMessageText(m), '', `「${bad.reason}」认不出的类型不许硬编正文，实得「${botMessageText(m)}」`);
    }
  }
});

// ───────────────────────── 企微：往返闭环 ─────────────────────────

test('C25·契约④★企微往返：入站样本的 req_id 一路带回出站帧（req_id 断了企微就不知道回给哪个会话）', () => {
  const textCase = (wecom.valid as unknown as WecomCase[]).find((c) => c.expect.msgtype === 'text')!;
  const reqId = textCase.frame.headers!.req_id!;
  const builders: Array<[string, string]> = [
    ['文本流式回复', buildRespondText('好的，我来办', reqId)],
    ['图片回复', buildRespondImage(reqId, 'mediaid_00000000000001')],
    ['文件回复', buildRespondFile(reqId, 'mediaid_00000000000002')],
    ['视频回复', buildRespondVideo(reqId, 'mediaid_00000000000003', '演示')],
    ['语音回复', buildRespondVoice(reqId, 'mediaid_00000000000004')],
    ['欢迎语', buildRespondWelcome('您好，我在', reqId)],
    ['方案卡', buildRespondPlanCard(reqId, 'plantask_0000001', '选哪个方案？', [{ title: '方案甲', recommended: true }, { title: '方案乙' }])],
    ['方案卡更新', buildRespondUpdateCard(reqId, 'plantask_0000001', '选哪个方案？', '方案甲')],
    ['上传·开始', buildUploadInit(reqId, 'file', 'a.pdf', 1024, 1, '0123456789abcdef0123456789abcdef')],
    ['上传·分片', buildUploadChunk(reqId, 'uploadid_000001', 0, 'YmFzZTY0')],
    ['上传·收尾', buildUploadFinish(reqId, 'uploadid_000001')],
  ];
  for (const [label, raw] of builders) {
    const back = JSON.parse(raw) as { cmd?: string; headers?: { req_id?: string }; body?: Record<string, unknown> };
    assert.equal(back.headers?.req_id, reqId, `★${label}：req_id 必须原样回带（入站什么 id，出站就什么 id）`);
    if (label === '上传·开始') {
      assert.deepEqual(back.body, { type: 'file', filename: 'a.pdf', total_size: 1024, total_chunks: 1, md5: '0123456789abcdef0123456789abcdef' });
    }
    assert.ok(back.cmd && back.cmd.startsWith('aibot_'), `${label}：cmd 是 aibot_ 系列，实得 ${back.cmd}`);
    assert.ok(back.body && typeof back.body === 'object', `${label}：body 是对象`);
  }
});

test('C25·契约⑤★企微赞踩闭环：出站带 feedback.id → 造一条 feedback_event 帧 → 原样取回同一个 id', () => {
  const feedbackId = 'fbid_00000000000002';
  // 两条出站路径都要挂上：交互式回复（stream.feedback）与定时任务推送（markdown.feedback）。
  // 只钉一条，另一条被人删掉时那半边的赞踩入口就悄悄消失了，而且永远没人发现（feedback_event 只是「一直是零」）。
  const reply = JSON.parse(buildRespondText('这是交互式回复', 'reqid0000000019', undefined, true, undefined, feedbackId)) as { body: { stream?: { feedback?: { id?: string } } } };
  assert.equal(reply.body.stream?.feedback?.id, feedbackId, '★交互式回复：stream.feedback.id 必须挂上');

  const raw = buildSendMarkdown('chatid_000000000001', '这是一条带赞踩入口的回复', 'reqid0000000020', feedbackId);
  const sent = JSON.parse(raw) as { body: { markdown?: { feedback?: { id?: string } } } };
  assert.equal(sent.body.markdown?.feedback?.id, feedbackId, '★主动推送：markdown.feedback.id 同样必须挂上（不挂企微端根本不显示反馈入口，feedback_event 永远是零）');
  // 不给 feedbackId 时两条路径都不该凭空造一个（造了就会收到对不上任何回复的反馈事件）
  const noFb = JSON.parse(buildRespondText('没有赞踩入口', 'reqid0000000019')) as { body: { stream?: { feedback?: unknown } } };
  assert.equal(noFb.body.stream?.feedback, undefined, '不给 id 就不挂 feedback（与旧帧形状逐字节一致）');

  // 用户点了「有用」→ 企微回一条 feedback_event
  const back = parseFrame(JSON.stringify({
    cmd: 'aibot_event_callback',
    headers: { req_id: 'reqid0000000021' },
    body: { event: { eventtype: 'feedback_event', feedback: { id: feedbackId, type: 'like' } } },
  }))!;
  const fb = extractFeedbackEvent(back);
  assert.ok(fb, '应解析出反馈');
  assert.equal(fb!.id, feedbackId, '★闭环：取回的正是发出去的那个 id（对不上就没法知道用户在给哪条回复点赞）');
  assert.equal(fb!.rating, 'up', '「like」判成赞');

  // 踩：同一个 id，评价字段换一种形态
  const down = extractFeedbackEvent(parseFrame(JSON.stringify({
    cmd: 'aibot_event_callback',
    body: { feedback: { id: feedbackId, rating: 'down' } },
  }))!);
  assert.deepEqual(down, { id: feedbackId, rating: 'down' }, 'body.feedback 这条兜底路径同样认得出');
});

test('C25·契约⑥★企微方案卡闭环：出站卡片的按钮 key → 点击事件带回同一个 task_id 与 key', () => {
  const taskId = 'plantask_0000002';
  const raw = buildRespondPlanCard('reqid0000000022', taskId, '选哪个方案？', [{ title: '甲方案', recommended: true }, { title: '乙方案' }, { title: '丙方案' }]);
  const card = JSON.parse(raw) as { body: { template_card: { task_id: string; button_list: Array<{ text: string; key: string; style: number }> } } };
  assert.equal(card.body.template_card.task_id, taskId, '卡片带上任务 id');
  assert.deepEqual(card.body.template_card.button_list.map((b) => b.key), ['0', '1', '2'], '按钮 key 是下标');
  assert.equal(card.body.template_card.button_list[0]!.style, 1, '推荐项高亮');
  assert.equal(card.body.template_card.button_list[1]!.style, 2, '非推荐项普通样式');

  // 用户点了第二个按钮
  const ev = extractCardEvent(parseFrame(JSON.stringify({
    cmd: 'aibot_event_callback',
    headers: { req_id: 'reqid0000000023' },
    body: { event: { eventtype: 'template_card_event', task_id: taskId, event_key: '1' } },
  }))!);
  assert.deepEqual(ev, { taskId, key: '1' }, '★闭环：取回同一个 task_id 与选中的按钮下标（对不上就选错方案）');
});

test('C25·契约⑦企微上传三段式往返：uploadId / mediaId 从回执里取得回来，分片索引与内容原样', () => {
  const raw = buildUploadChunk('reqid0000000024', 'uploadid_000002', 3, 'YmFzZTY0ZGF0YQ==');
  const chunk = JSON.parse(raw) as { body: Record<string, unknown> };
  const bodyStr = JSON.stringify(chunk.body);
  assert.ok(bodyStr.includes('uploadid_000002'), '分片帧带上传会话 id');
  assert.ok(bodyStr.includes('YmFzZTY0ZGF0YQ=='), '★分片数据原样（改了一个字节文件就坏了）');
  assert.ok(bodyStr.includes('3'), '分片序号在帧里');

  // 回执解析
  const initAck = parseFrame(JSON.stringify({ errcode: 0, body: { upload_id: 'uploadid_000003' } }))!;
  assert.equal(pickUploadId(initAck), 'uploadid_000003', '从开始回执取上传会话 id');
  const finAck = parseFrame(JSON.stringify({ errcode: 0, body: { media_id: 'mediaid_00000000000009' } }))!;
  assert.equal(pickMediaId(finAck), 'mediaid_00000000000009', '从收尾回执取 media_id（后续回复帧靠它引用这份文件）');
  assert.equal(pickUploadId(null), undefined, 'null 帧 → undefined，不抛');
  assert.equal(pickMediaId(parseFrame('{}')!), undefined, '空帧 → undefined');
});

// ───────────────────────── 飞书：入站解析（此前零行为断言）─────────────────────────

test('C25·契约⑧★飞书入站：六种消息类型的归一结果逐字段相等（此前一条行为断言都没有）', () => {
  for (const c of feishu.valid as unknown as FeishuCase[]) {
    const inb = parseFeishuInbound(c.message);
    assert.ok(inb, `「${c.name}」应解析出入站字段`);
    const e = c.expect;
    for (const k of ['chatId', 'messageId', 'msgType', 'text'] as const) {
      if (e[k] !== undefined) assert.equal(inb![k], e[k], `「${c.name}」的 ${k} 应逐字相等`);
    }
    if (e.fileKey !== undefined || e.fileName !== undefined) {
      const meta = pickFeishuFileMeta(c.message!.content);
      if (e.fileKey !== undefined) assert.equal(meta.fileKey, e.fileKey, `「${c.name}」的 file_key`);
      if (e.fileName !== undefined) assert.equal(meta.fileName, e.fileName, `「${c.name}」的 file_name（中文原名一个字都不许变）`);
    }
    if (e.postText !== undefined || e.postImageKeys !== undefined) {
      const seg = pickFeishuPostSegments(c.message!.content);
      if (e.postText !== undefined) assert.equal(seg.text, e.postText, `「${c.name}」的富文本正文（标题在前、各段用换行拼、@占位符剥掉）`);
      if (e.postImageKeys !== undefined) assert.deepEqual(seg.imageKeys, e.postImageKeys, `「${c.name}」的图片 key 按序全收（只取第一张就是弱化）`);
    }
  }
});

test('C25·契约⑨★飞书群里的 @机器人 占位符必须剥干净（不剥模型看到的就是一串没意义的记号）', () => {
  const c = (feishu.valid as unknown as FeishuCase[]).find((x) => x.expect.text === '帮大家 订个会议室')!;
  const inb = parseFeishuInbound(c.message)!;
  assert.equal(inb.text.includes('@_user_'), false, '★@_user_N 占位符一个不留');
  assert.equal(inb.text.includes('@_all'), false, '★@_all 占位符一个不留');
  assert.equal(inb.text, '帮大家 订个会议室', '连续空白归一成单空格，首尾 trim');
});

test('C25·契约⑩飞书入站反例：缺 chat_id / message 为 null / 空对象 → 一律 null 且不抛', () => {
  for (const bad of feishu.invalid as Array<{ reason: string; message: Record<string, unknown> | null }>) {
    assert.doesNotThrow(() => parseFeishuInbound(bad.message), `「${bad.reason}」不许抛`);
    assert.equal(parseFeishuInbound(bad.message), null, `「${bad.reason}」→ null（这条事件没法回，必须丢）`);
  }
  assert.equal(parseFeishuInbound(undefined), null, 'undefined → null');
});

test('C25·契约⑪飞书坏 content：坏 JSON / 非字符串 / 缺字段 都退成空正文，绝不抛也绝不丢掉整条事件', () => {
  for (const bad of feishu.malformedContent as Array<{ reason: string; message: Record<string, unknown> }>) {
    const inb = parseFeishuInbound(bad.message);
    assert.ok(inb, `「${bad.reason}」仍要解析出这条事件（chat_id 在就不该整条丢）`);
    assert.equal(inb.text, '', `「${bad.reason}」正文退成空串（上层据此走兜底提示，绝不硬编一段假正文）`);
    assert.equal(typeof inb.messageId, 'string', 'messageId 恒是字符串（缺就是空串）');
    assert.equal(typeof inb.msgType, 'string', 'msgType 恒是字符串');
  }
  assert.deepEqual(pickFeishuFileMeta('{坏 JSON'), { fileKey: '', fileName: '' }, '坏 JSON 的文件元信息 → 两个空串，不抛');
  assert.deepEqual(pickFeishuPostSegments('{坏 JSON'), { text: '', imageKeys: [] }, '坏 JSON 的富文本 → 空结果，不抛');
  assert.deepEqual(pickFeishuPostSegments(null), { text: '', imageKeys: [] }, 'null → 空结果');
});

test('C25·契约⑪b 飞书缺可选字段：message_id / message_type 缺了照样解析（缺了就整条丢＝用户发的话石沉大海）', () => {
  for (const c of feishu.missingOptional as Array<{ reason: string; message: Record<string, unknown>; expect: Record<string, string> }>) {
    const inb = parseFeishuInbound(c.message);
    assert.ok(inb, `「${c.reason}」仍要解析出这条事件`);
    for (const [k, v] of Object.entries(c.expect)) {
      assert.equal((inb as unknown as Record<string, string>)[k], v, `「${c.reason}」的 ${k}`);
    }
  }
});

test('C25·契约⑫★飞书方案卡往返：按钮的 value.plan_task 与入站 plan_id 一致，且按钮下标连续', () => {
  const taskId = 'plantask_0000003';
  const card = buildFeishuPlanCard(taskId, '选哪个方案？', [{ title: '甲方案' }, { title: '乙方案' }, { title: '丙方案' }], 1);
  const back = JSON.parse(JSON.stringify(card)) as { elements: Array<Record<string, unknown>> };
  const action = back.elements.find((el) => el.tag === 'action') as { actions: Array<{ tag: string; type: string; value: { plan_task: string; idx: number }; text: { content: string } }> };
  assert.ok(action, '卡片里有一组按钮');
  assert.equal(action.actions.length, 3, '三个方案三个按钮');
  for (const [i, b] of action.actions.entries()) {
    assert.equal(b.tag, 'button', '每项都是按钮');
    assert.equal(b.value.plan_task, taskId, `★第 ${i + 1} 个按钮回带同一个任务 id（对不上就找不回是哪张待决卡）`);
    assert.equal(b.value.idx, i, `第 ${i + 1} 个按钮的下标`);
  }
  assert.equal(action.actions[1]!.type, 'primary', '推荐项高亮');
  assert.equal(action.actions[0]!.type, 'default', '非推荐项普通样式');
  const note = back.elements.find((el) => el.tag === 'note') as { elements: Array<{ content: string }> };
  assert.match(note.elements[0]!.content, /直接回复方案名/, '★卡片上必须带文字兜底——飞书后台没加订卡片回调时按钮点了没反应，靠这句话流程才不死');
  const md = back.elements.find((el) => el.tag === 'markdown') as { content: string };
  assert.equal(md.content, '**选哪个方案？**', '问题原样进卡片');
});

// ───────────────────────── 采样口：默认关 + 保形脱敏 ─────────────────────────

test('C25·契约⑬★真样本采集口默认关：没设环境变量时**一次写盘系统调用都不发生**（不是「写了但写失败」）', () => {
  // 光断言 sampleCaptureDir()==='' 不够——那只是问了一句「开关关着吗」。
  // 真正要钉的是行为：关着的时候它一次 mkdir / appendFile 都不许发起。
  // 做法＝把 fs 上的两个写盘方法临时换成记账桩（被测模块与本测试拿的是同一个 fs 命名空间对象）。
  const saved = process.env.OWLAGENT_CHANNEL_SAMPLE_DIR;
  delete process.env.OWLAGENT_CHANNEL_SAMPLE_DIR;
  const realMkdir = fs.mkdirSync;
  const realAppend = fs.appendFileSync;
  const calls: string[] = [];
  (fs as { mkdirSync: unknown }).mkdirSync = ((p: string) => { calls.push('mkdir:' + p); return undefined; }) as unknown as typeof fs.mkdirSync;
  (fs as { appendFileSync: unknown }).appendFileSync = ((p: string) => { calls.push('append:' + p); }) as unknown as typeof fs.appendFileSync;
  try {
    assert.equal(sampleCaptureDir(), '', '★不设环境变量 → 采样目录为空＝彻底关');
    assert.doesNotThrow(() => captureInbound('wecom', { body: { text: { content: '不该被写到任何地方' } } }), '关着的时候调用它也不抛');
    captureInbound('feishu', { chat_id: 'oc_x' });
    assert.deepEqual(calls, [], `★关着时一次写盘调用都不许发起，实得 ${JSON.stringify(calls)}——「写了但写失败」不算关，那只是碰巧没成功`);
  } finally {
    (fs as { mkdirSync: unknown }).mkdirSync = realMkdir;
    (fs as { appendFileSync: unknown }).appendFileSync = realAppend;
    if (saved !== undefined) process.env.OWLAGENT_CHANNEL_SAMPLE_DIR = saved;
  }
});

test('C25·契约⑭★脱敏是「保形替换」不是「删字段」：字段一个不少、长度一字不差、URL 形状还在', () => {
  const frame = {
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'reqid0000000030' },
    body: {
      msgid: 'msgid_ABCdef123456',
      chatid: 'chatid_XYZ7890',
      chattype: 'single',
      from: { userid: 'zhangsan001' },
      msgtype: 'image',
      image: { url: 'https://cdn.example.com/a/b/secret.enc', aeskey: 'K'.repeat(43) },
      text: { content: '这是用户发的真实正文，绝不能原样落盘' },
      nested: [{ mobile: '13800001111' }, { deep: { file_key: 'file_v0_abc' } }],
      count: 42,
      ok: true,
      nothing: null,
    },
  };
  const out = scrubChannelFrame(frame) as typeof frame;

  // ① 字段一个不删（删字段＝把契约测试要测的结构掏空）
  const keysOf = (o: unknown): string[] => {
    if (Array.isArray(o)) return o.flatMap(keysOf);
    if (o && typeof o === 'object') return Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => [k, ...keysOf(v)]);
    return [];
  };
  assert.deepEqual(keysOf(out).sort(), keysOf(frame).sort(), '★脱敏前后字段名清单一模一样（一个都不许删）');
  assert.equal((out.body.nested as unknown[]).length, 2, '数组长度不变');

  // ② 同长同字符类
  assert.equal(out.body.msgid.length, frame.body.msgid.length, '★msgid 长度一字不差');
  assert.notEqual(out.body.msgid, frame.body.msgid, 'msgid 被换掉了');
  assert.match(out.body.msgid, /^xxxxx_XXXxxx000000$/, '★字符类保住：小写→x、大写→X、数字→0、下划线原样');
  assert.equal((out.body.image as { aeskey: string }).aeskey.length, 43, '★43 位的 aeskey 换完仍是 43 位（长度是契约的一部分）');
  assert.equal((out.body.from as { userid: string }).userid.length, frame.body.from.userid.length, 'userid 同长');
  assert.equal((out.body.text as { content: string }).content.length, frame.body.text.content.length, '★中文正文换成等长占位字（长度不变、字不外泄）');
  assert.match((out.body.text as { content: string }).content, /^样+，样+$/u, '中文换「样」、标点原样（结构一眼可读）');

  // ③ URL 形状还在
  const url = (out.body.image as { url: string }).url;
  assert.ok(url.startsWith('https://'), '★https:// 前缀保留（「这是个 https 直链」正是契约要测的形状）');
  assert.equal(url.length, frame.body.image.url.length, 'URL 同长');
  assert.equal(url.split('/').length, frame.body.image.url.split('/').length, '路径层级不变');
  assert.equal(url.includes('secret'), false, 'URL 里的可辨识段被换掉');

  // ④ 结构性字段与非字符串原样（换掉它们就没法按类型分支解析了）
  assert.equal(out.body.msgtype, 'image', '★msgtype 这类枚举值原样（换掉就分不出消息类型）');
  assert.equal(out.body.chattype, 'single', 'chattype 原样');
  assert.equal(out.cmd, 'aibot_msg_callback', 'cmd 原样');
  assert.equal(out.body.count, 42, '数字原样');
  assert.equal(out.body.ok, true, '布尔原样');
  assert.equal(out.body.nothing, null, 'null 原样');

  // ⑤ 深层嵌套里的手机号/密钥也照样被换掉（只洗第一层等于没洗）
  const flat = JSON.stringify(out);
  assert.equal(flat.includes('13800001111'), false, '★深层嵌套里的手机号也被换掉');
  assert.equal(flat.includes('zhangsan001'), false, '深层的 userid 被换掉');
  assert.equal(flat.includes('这是用户发的真实正文'), false, '正文不外泄');
  assert.equal(/1[3-9]\d{9}/.test(flat), false, '★结果里不许再出现任何手机号形态');
});

test('C25·契约⑭b★飞书「JSON 装在字符串里」的载荷：脱敏后仍解析得动（这条不补，真样本一采就废）', () => {
  // 复核实测：老实现按字符逐个换类，把 content 整段打成 `{"xxxx":"样样…"}`——键名 text 一起被换掉，
  // 脱出来的样本喂给 parseFeishuInbound 只得空文本，喂给 pickFeishuPostSegments 只得 {text:'',imageKeys:[]}。
  // 而飞书的**全部**语义正是这么装的：照验收单 X-3 采回来的样本会变成一条 expect 写不出的空断言用例
  // ＝拿用户的真机时间换一条新的假绿。所以这条断言钉的是「脱完还得能解析出非空正文」。
  const msg = {
    chat_id: 'oc_00000000000000000000000000000001',
    message_id: 'om_00000000000000000000000000000002',
    message_type: 'text',
    content: '{"text":"你好 @_user_1 帮我查一下这个月的数据"}',
    mentions: [{ key: '@_user_1', id: { open_id: 'ou_00000000000000000000000000000003' }, name: '张三', tenant_key: 'OfflineTenant001' }],
  };
  const out = scrubChannelFrame(msg) as Record<string, unknown>;

  // ① 脱完仍是一条能被真解析器吃下去的消息，且正文非空
  const inb = parseFeishuInbound(out);
  assert.ok(inb, '★脱敏后的样本仍能被 parseFeishuInbound 解析出来');
  assert.notEqual(inb!.text, '', `★正文必须非空（老实现这里是空串＝这条样本什么都验不了），实得「${inb!.text}」`);
  assert.equal(inb!.text, '样样 ' + '样'.repeat(11), '★逐字相等：中文换等长占位字、@ 占位符被解析器剥掉、连续空白归一（保形＝长度也是契约的一部分）');
  assert.equal(inb!.msgType, 'text', 'msgType 是结构性枚举，原样保留（换掉就分不出消息类型）');
  assert.equal(inb!.text.includes('@_user_'), false, '★@ 占位符照旧被解析器剥干净（脱敏没把这条分支的可测性弄没）');
  assert.equal(inb!.text.includes('你好'), false, '真实正文一个字都不落盘');

  // ② content 仍是合法 JSON 字符串，且键名一个不改（键名被换掉正是老实现的病根）
  const parsed = JSON.parse(String(out.content)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), ['text'], '★内层 JSON 的键名原样保留');

  // ③ 未列名的短标识（16 位租户标识）也被换掉了——老实现因为「不在敏感名单、长度又不足 32」原样落盘
  const flat = JSON.stringify(out);
  assert.equal(flat.includes('OfflineTenant001'), false, '★tenant_key 这类未列名短标识必须被换掉（黑名单改白名单的核心）');
  assert.equal(flat.includes('ou_00000000000000000000000000000003'), false, 'open_id 被换掉');
  assert.equal(flat.includes('张三'), false, '姓名被换掉');
  assert.equal(String((out.mentions as Array<{ key: string }>)[0]!.key), '@_user_0',
    '★mentions[].key 与正文里那个记号脱成同一个样子（数字归零是纯函数，两处照样对得上——序号本身对应到真人，脱掉才对）');
  assert.equal(String((out.mentions as Array<{ tenant_key: string }>)[0]!.tenant_key).length, 16, '租户标识同长（16 位换完还是 16 位）');

  // ④ 富文本 post：嵌套两层数组 + 每段一个 tag，脱完照样取得出正文与全部图片 key
  const post = {
    chat_id: 'oc_00000000000000000000000000000001',
    message_type: 'post',
    content: '{"title":"本周复盘","content":[[{"tag":"text","text":"先看这两张图"}],[{"tag":"img","image_key":"img_000000000000004"},{"tag":"img","image_key":"img_000000000000005"}]]}',
  };
  const seg = pickFeishuPostSegments((scrubChannelFrame(post) as { content: string }).content);
  assert.notEqual(seg.text, '', `★富文本脱敏后正文仍非空（老实现这里也是空串），实得「${seg.text}」`);
  assert.equal(seg.imageKeys.length, 2, '★两张图的 key 一张不少（数组长度是契约的一部分）');
  assert.equal(seg.imageKeys.every((k) => k.length === 'img_000000000000004'.length), true, '图片 key 同长');
  assert.equal(seg.imageKeys.includes('img_000000000000004'), false, '真实图片 key 已被换掉');
  assert.equal(seg.text.includes('本周复盘'), false, '真实标题不外泄');
});

test('C25·契约⑭c★严尺与脱敏器共用一处真源：脱敏器自己的产物必须原样通过契约⓪b（第一版抄了一半，真样本一追进来就假红）', () => {
  // 复核实测三类全中：① 企微带 url 的帧——脱敏器刻意保留 `https://`，而测试自抄的尺子把 h/t/p/s 当成「没脱敏的字母」；
  // ② 飞书**任何一条**消息——content 是嵌套 JSON 串、键名按设计保留（契约⑭b 还专门 deepEqual 钉住），
  //    尺子却把整串当一个「值」来量；③ 平台词表保留的值挂在测试端名单外的键上。
  // 这条用例把「脱敏器产物 → 严尺」这段闭起来：谁再让两边口径分叉，这里当场红。
  const frames: Array<[string, unknown]> = [
    ['企微·图片帧（带直链 url）', { cmd: 'aibot_msg_callback', headers: { req_id: 'reqid9f3c71a8b2d0' }, body: { msgid: 'msgid_7fA3kQ92xLm4', chattype: 'single', from: { userid: 'ZhangW_8817' }, msgtype: 'image', image: { url: 'https://wwcdn.internal-demo.cn/msg/2026/0906/a7f31c92d4.enc', aeskey: 'J'.repeat(43) } } }],
    ['飞书·文本消息（content 是嵌套 JSON 串）', { chat_id: 'oc_5Bd90aC71eF32gH84iJ05kL26mN47pQ', message_type: 'text', content: '{"text":"你好 @_user_1 帮我查一下这个月的数据"}', mentions: [{ key: '@_user_1', id: { open_id: 'ou_3Fh28gK91jM04nP57qS60tV73' }, name: '李四', tenant_key: 'OfflineTenant001' }] }],
    ['飞书·富文本（嵌套两层数组）', { chat_id: 'oc_5Bd90aC71eF32gH84iJ05kL26mN47pQ', message_type: 'post', content: '{"title":"九月复盘","content":[[{"tag":"text","text":"先看这两张图"}],[{"tag":"img","image_key":"img_v2_9d81ac03be"}]]}' }],
    ['平台词表的值挂在未登记的键上', { body: { card: { button_style: 'primary', wide_screen_mode: 'true', header_template: 'blue' } } }],
    ['企微·赞踩事件', { cmd: 'aibot_event_callback', body: { event: { eventtype: 'feedback_event', feedback: { id: 'fbid_9Kd83jFm20Xq', type: 'like' } } } }],
    ['企微·文件帧（中文原名）', { cmd: 'aibot_msg_callback', body: { msgtype: 'file', file: { url: 'https://wwcdn.internal-demo.cn/f/2026/b8c02e.enc', filename: '季度报表.xlsx', aeskey: 'P'.repeat(43) } } }],
  ];
  for (const [label, frame] of frames) {
    const out = scrubChannelFrame(frame);
    for (const { key, value, embedded } of walkValues(out)) {
      if (!value) continue;
      assert.ok(looksScrubbed(value, key, embedded),
        `★${label}：这是脱敏器**自己的产物**，却被隐私闸判成「没脱敏」——字段 ${key} 的值「${String(value)}」。两把尺必须共用一处真源，否则用户照 X-3 采回来的样本第一条就判红`);
    }
  }
});

test('C25·契约⑭d★用户自己粘的 JSON 正文不许被当平台结构放行：键名与裸数字一律换掉，平台协议载荷照旧保结构', () => {
  // 上一轮把「字符串能 JSON.parse 出对象」这条排在正文键之前，对**谁写的 JSON** 一视同仁，
  // 于是开发者在群里贴的一段配置/日志被当结构放行：键名与裸数字原样落盘（改动前整串是按正文换的＝新增的净损失）。
  const pasted = scrubChannelFrame({ chat_id: 'oc_5Bd90aC71eF32gH84iJ05kL26mN47pQ', message_type: 'text', content: '{"text":"{\\"手机号\\":\\"13800001111\\",\\"apiKey\\":\\"sk-abc\\",\\"客户姓名\\":\\"张三\\"}"}' }) as { content: string };
  for (const leak of ['手机号', 'apiKey', '客户姓名', '13800001111', 'sk-abc', '张三']) {
    assert.equal(pasted.content.includes(leak), false, `★用户粘的 JSON 里「${leak}」不许原样落盘，实得 ${pasted.content}`);
  }
  assert.equal(/1[3-9]\d{9}/.test(pasted.content), false, '★结果里不许再出现任何手机号形态');
  // 顶层是数组的十有八九是用户粘的清单：数字本来当结构不脱，所以整串必须按正文换掉
  const arr = scrubChannelFrame({ message_type: 'text', content: '{"text":"[13800001111, 42]"}' }) as { content: string };
  assert.equal(/1[3-9]\d{9}/.test(arr.content), false, `★用户粘的 JSON 数组里的裸号码也不许留，实得 ${arr.content}`);
  // 顶层是数组的一律当正文：平台的三种 content（text / post / file）全是**对象**，数组只可能是用户自己粘的清单，
  // 所以连「值恰好落在平台词表里」也不给开后门（否则 ["success","ok"] 这种会被原样放行，闸就有了缺口）。
  const arrWords = scrubChannelFrame({ message_type: 'text', content: JSON.stringify({ text: '["success","ok"]' }) }) as { content: string };
  assert.equal(JSON.parse(arrWords.content).text, '["xxxxxxx","xx"]', `★用户粘的 JSON 数组整串按正文换，实得 ${arrWords.content}`);

  // ★而平台协议载荷照旧保结构——这条不许被上面的收紧顺手砍掉（砍了就是把飞书那条主力通道的样本又弄废一次）
  const real = scrubChannelFrame({ chat_id: 'oc_5Bd90aC71eF32gH84iJ05kL26mN47pQ', message_type: 'text', content: '{"text":"你好 帮我查一下这个月的数据"}' }) as Record<string, unknown>;
  const inb = parseFeishuInbound(real);
  assert.ok(inb && inb.text !== '', `★平台载荷仍要解析得出非空正文（收紧不许把主力通道的样本弄废），实得「${inb?.text}」`);
  assert.deepEqual(Object.keys(JSON.parse(String(real.content))), ['text'], '★平台那层键名照旧保留');
  const post = scrubChannelFrame({ message_type: 'post', content: '{"title":"九月复盘","content":[[{"tag":"text","text":"先看这两张图"}],[{"tag":"img","image_key":"img_v2_9d81ac03be"}]]}' }) as { content: string };
  assert.equal(pickFeishuPostSegments(post.content).imageKeys.length, 1, '★富文本照旧取得出图片 key（结构没被这次收紧砍掉）');
});

// ───────────── 三条不变量（第 3 轮返工：不再一个场景一个补丁，钉的是与排布无关的性质）─────────────

/** 「人写的东西」样本集：中文姓名 / 空格 / 手机号 / 证件号 / 卡号 / 高熵密钥——一条都不许原样落盘。 */
const HUMAN_VALUES = [
  '客户张三已签约', '内部机密', '用户私人手机 13800001111', '合同号 BJ-20260906-0001',
  '13900002222', '110101199003074567', '6222021234567890123', 'OfflineTenant001', '海淀区中关村大街1号',
  // ★收口轮补的一条：把号码伪装成 @ 占位符。白名单原先不限位数，`@_user_` 就成了万能通行证——
  //   这里把它铺进「每个结构性键 × 每一层」的叉乘里，省得下次换个键名又漏一遍。
  '@_user_6222021234567890123',
  // ★2026-09-06 第 5 轮（终局轮）补：复核实测打穿的三类换个写法。老 maskChar 只认 ASCII 数字 / ASCII 字母 /
  //   CJK 基本区这三份**名单**，名单外一律原样穿过；严尺镜像同一个盲区，所以两把尺一起放行、还全绿。
  //   铺进这张叉乘表里，以后再加书写系统也是加一行的事。
  '１３８００００１１１１', // 全角数字·手机号（Nd，不是 ASCII 数字）
  '１１０１０１１９９００３０７４５６７', // 全角数字·证件号
  '١٣٨٠٠٠٠١١١١', // 阿拉伯-印度数字·手机号（另一套 Nd）
  'キムチ', 'Иванов', '한글', // 假名 / 西里尔 / 谚文：都是 \p{L}，但一个都不在 CJK 基本区里
  '㐖', '𠮷', // CJK 扩展 A（BMP 内、区间外）与扩展 B（星形面·人名常用字）
  '138-0000-1111', '6222.0212.3456.7890', '110101-19900307-4567', // 带分隔符的号码：形状判据拦不拦全看分隔符怎么打
  // ★2026-09-06 第 6 轮补：把号码拆开塞进**首尾相接的一串占位符**。第 4 轮只封了「一个记号里塞长号码」，
  //   多个记号拼起来照样能整条带出（复核走真 captureInbound 落盘验过），而且数字被记号隔开，
  //   手机号形态正则与「≥7 位连号」两条体检都够不着。铺进这张叉乘表，换个键名/换一层也不会再漏。
  '@_user_138@_user_000@_user_111@_user_1',
  '@_user_110@_user_101@_user_199@_user_003@_user_074@_user_567',
  '@_user_138-@_user_000-@_user_111-@_user_1', // 拿分隔符串起来的写法（占位符必须被空白夹着，这条也不算）
  // ★同一串号码**跨两种书写系统**写：既是外泄样本，也是下面那条「≥7 位连号」体检的**假红样本**——
  //   它脱完是「全角的零接着阿拉伯-印度的零」，完全合法，而老写法（整串必须是同一个字符）会判红。
  //   第 6 轮把那条判据改成从分类器推（每位都得是自己那组的零），这行留在这里当它的活口。
  '１３８００００１１１１١٣٨٠٠٠٠١١١١',
];
/** 上面那些值里，凡在产物里**逐字**出现就算外泄的片段。 */
const LEAK_MARKERS = ['客户张三', '已签约', '内部机密', '用户', '私人手机', '合同号', '海淀区', '中关村',
  '13800001111', '13900002222', '110101199003074567', '6222021234567890123', 'OfflineTenant001', 'BJ-20260906',
  '１３８００００１１１１', '１１０１０１１９９００３０７４５６７', '١٣٨٠٠٠٠١١١١',
  'キムチ', 'Иванов', '한글', '㐖', '𠮷',
  '138-0000-1111', '6222.0212.3456.7890', '110101-19900307-4567',
  // ★首尾相接的占位符：真机上占位符永远被空白夹着，所以「一个记号紧挨着下一个」在产物里出现就是外泄
  //   （单独一个 `@_user_138` 是合法占位符，所以标记必须是**相邻的那一对**，不能只标半个）
  '@_user_138@_user_000', '@_user_110@_user_101', '@_user_138-@_user_000'];
/**
 * 「这段产物里有没有没被空白夹住的 @ 占位符」——返回空串＝没有，返回一段话＝哪个记号贴上了什么。
 * 不点名具体数字，所以换个号码、换个分隔符（`@`、`-`、`.`）都照样抓得住。
 * 判据来自真机实情：飞书的占位符永远被空白或串首尾夹着，**绝不与另一个记号相邻**——
 * 一旦在产物里看到相邻的两个，就说明有人把号码拆成 3 位一段骑着白名单出来了。
 * 注意必须逐个**字符串值**去量（不是量 JSON.stringify 出来的那一大串）：整串 JSON 里
 * `@_all` 后面跟的是引号，按「后面必须是空白」量会把合法占位符全判成红。
 */
function gluedMentionIn(s: string): string {
  for (const m of s.matchAll(/@_user_\d{1,3}|@_all/gu)) {
    const at = m.index ?? 0;
    const before = at > 0 ? s[at - 1]! : '';
    const after = s[at + m[0].length] ?? '';
    const bad = [before, after].filter((c) => c !== '' && !/\p{White_Space}/u.test(c));
    if (bad.length) return `占位符「${m[0]}」紧贴着「${bad.join('』『')}」（真机上它永远被空白或串首尾夹着）`;
  }
  return '';
}

test('C25·契约⑭e★不变量 A｜键名不为值背书：结构性键**逐个成员**都不能让人写的值原样落盘（信封层与内嵌层各打一遍）', () => {
  // 为什么这条写成「遍历名单 × 遍历值」而不是像前两轮那样补几个点名的场景：
  // 上一轮的 scrub 第 ③ 支是 `if (isStructuralKey(k)) return v;`——**整值原样返回**。
  // 于是用户粘的 JSON 只要键名全是 status/type/state/mode/tag/template/lang/… 这十来个常见英文词，
  // 值一个字都不换就进了仓库，抬头还写着「真机采样·已脱敏」；严尺照抄同一条，追进 fixtures 跑还全绿。
  // 名单从脱敏器那边取（sampleStructuralKeyList），所以以后往 STRUCTURAL_KEYS 里加键，这条用例自动覆盖到它。
  const keys = [...sampleStructuralKeyList(), 'sender_type', 'receive_id_type', 'id_type']; // 后三个走 /_type$/ 那条支路
  assert.ok(keys.length >= 20, `结构性键名清单至少 20 个（实得 ${keys.length}），少了说明导出的不是真名单`);
  const leaked: string[] = [];
  const scan = (label: string, frame: unknown): void => {
    const out = scrubChannelFrame(frame);
    const flat = JSON.stringify(out);
    for (const m of LEAK_MARKERS) if (flat.includes(m)) leaked.push(`${label} 漏「${m}」→ ${flat}`);
    if (/1[3-9]\d{9}/.test(flat)) leaked.push(`${label} 漏手机号形态 → ${flat}`);
    // ★不点名书写系统的通用体检（第 5 轮加、第 6 轮改判据）：产物里凡是 ≥7 位连成一串的数字
    //   （`\p{Nd}`＝**任何**书写系统），每一位都必须是**脱敏器自己的不动点**——也就是它那一组的「零」。
    //   ★第 6 轮为什么改：老写法是「整串必须是同一个字符」，那是**手写的第三把尺**，不是从脱敏器推出来的，
    //     于是它对脱敏器自己的合法产物假红——跨书写系统写的号码脱完是各自书写系统的零
    //     （`００００…` 接着 `٠٠٠٠…`），合法，老写法却判红。「两把尺分叉」这个老病根换了个假红方向又复现。
    //     现在判据只从 maskSampleText 取：是不动点就是已脱敏，不是就是原样留着的数字。
    //   ASCII 那一档跳过：JSON 数字的占位数长得就是「1 后面一串 0」（`10000000000`），
    //   它不是文本分类器的不动点却完全合法，那一档由上面两条 + ⑭f 的 `/^10*$/` 管着。
    for (const m of flat.matchAll(/\p{Nd}{7,}/gu)) {
      const run = m[0];
      if (/^\d+$/.test(run)) continue;
      const alive = [...run].filter((ch) => maskSampleText(ch) !== ch);
      if (alive.length) leaked.push(`${label} 漏非 ASCII 的长数字串「${run}」（其中「${alive.join('')}」不是自己那组的零）→ ${flat}`);
    }
    // ★第 6 轮加：占位符白名单（第 5 轮之后仅存的那条枚举式豁免）能被**重复拼接**——
    //   `@_user_138@_user_000@_user_111@_user_1` 里的数字逐字保留，上面所有体检都够不着（数字被记号隔开）。
    for (const { value } of walkValues(out)) {
      if (typeof value !== 'string') continue;
      const glued = gluedMentionIn(value);
      if (glued) leaked.push(`${label} ${glued} → ${flat}`);
    }
  };
  for (const k of keys) {
    for (const v of HUMAN_VALUES) {
      // ① 内嵌层·一层：飞书 content 直接就是这段 JSON
      scan(`内嵌一层 {${k}}`, { chat_id: 'oc_1', message_type: 'text', content: JSON.stringify({ [k]: v }) });
      // ② 内嵌层·两层：用户把 JSON 当正文粘在 content.text 里（真机上最常见的形态）
      scan(`内嵌两层 {${k}}`, { chat_id: 'oc_1', message_type: 'text', content: JSON.stringify({ text: JSON.stringify({ [k]: v }) }) });
      // ③ 企微那条通道同理（前两轮的用例只打了飞书，企微这条路一次都没被打过）
      scan(`企微内嵌 {${k}}`, { cmd: 'aibot_msg_callback', body: { msgtype: 'text', text: { content: JSON.stringify({ [k]: v }) } } });
      // ④ 信封层：结构性键直接挂在帧上（A2 那条「得长得像协议记号」在这里把关）
      scan(`信封 {${k}}`, { cmd: 'aibot_msg_callback', body: { [k]: v } });
      // ⑤ 数组里（结构递归的另一条支路）
      scan(`数组里 {${k}}`, { message_type: 'post', content: JSON.stringify({ content: [[{ tag: 'text', [k]: v }]] }) });
    }
  }
  assert.deepEqual(leaked, [], `★这些值靠键名混过了脱敏器——键名从来不是值的通行证：\n${leaked.slice(0, 8).join('\n')}`);

  // ★反过来也要成立：平台自己的枚举照旧原样（收紧不许顺手把「样本还能按类型分支解析」这件事砍掉）
  const kept = scrubChannelFrame({ cmd: 'aibot_msg_callback', body: { msgtype: 'image', chattype: 'single', event: { eventtype: 'feedback_event' } } }) as Record<string, Record<string, unknown>>;
  assert.equal(kept.cmd, 'aibot_msg_callback', '★信封层的 cmd 照旧原样（换掉就分不出是消息回调还是事件回调）');
  assert.equal(kept.body.msgtype, 'image', 'msgtype 原样');
  assert.equal(kept.body.chattype, 'single', 'chattype 原样');
  assert.equal((kept.body.event as { eventtype: string }).eventtype, 'feedback_event',
    '★没登记进词表的**新**枚举也照旧原样——采样口存在的理由就是采到还没见过的新形态，写死词表等于把它废掉');
  // 内嵌层的平台词表词同样放行（否则富文本的 tag 一换，样本就再也解析不出图片了）
  const post = scrubChannelFrame({ message_type: 'post', content: '{"content":[[{"tag":"text","text":"先看图"},{"tag":"img","image_key":"img_v2_aabb"}]]}' }) as { content: string };
  assert.equal(pickFeishuPostSegments(post.content).imageKeys.length, 1, '★内嵌层的 tag:img 照旧放行，图片 key 仍取得出');
});

test('C25·契约⑭f★不变量 B/C/D｜长数字换掉、但绝不因为有长数字就把真载荷打成非法 JSON', () => {
  // 上一轮为了防 [13800001111] 加了「内嵌 JSON 不许有 ≥7 位裸数字」，把**真平台载荷**也一起否了：
  // 飞书 media 的 duration 是毫秒（16 分 40 秒以上的视频就到 7 位）、file_size 上兆也是 7 位，
  // 一否就退回「整串按正文换」——键名被打烂，产物 {"xxxx_xxx":"…","xxxxxxxx":0000000} 连 JSON.parse 都抛
  // （0000000 前导零不是合法 JSON 数），pickFeishuFileMeta 得空、parseFeishuInbound 得空正文。
  // 这条把三件事分开钉死：C＝识别只看键名形状、B＝长数字照换、D＝认得出的载荷脱完必须还是合法 JSON。
  const payloads: Array<[string, string]> = [
    ['20 分钟视频（duration 毫秒·7 位）', '{"file_key":"file_v3_22ccAb91","image_key":"img_v2_33ddEf07","file_name":"九月培训回放.mp4","duration":1200000}'],
    ['50MB 文件（file_size·8 位）', '{"file_key":"file_v3_7aBc19","file_name":"年会视频.mp4","file_size":52428800}'],
    ['一整天的音频（duration·8 位）', '{"file_key":"file_v3_0099Zz","duration":86400000}'],
    ['富文本里带 file_size', '{"title":"九月复盘","content":[[{"tag":"img","image_key":"img_v2_9d81ac03be","width":1920,"height":1080,"file_size":10485760}]]}'],
    ['毫秒时间戳挂在协议键上', '{"text":"看这个","idx":0,"seq":1735689600000}'],
  ];
  for (const [label, content] of payloads) {
    const out = (scrubChannelFrame({ chat_id: 'oc_1', message_type: 'media', content }) as { content: string }).content;
    // D①：仍是合法 JSON（上一轮这里直接抛）
    let parsed: unknown;
    assert.doesNotThrow(() => { parsed = JSON.parse(out); }, `★${label}：脱敏产物必须仍是合法 JSON，实得 ${out}`);
    // D②：键名骨架逐字不变（键名被打烂＝样本再也解析不动）
    assert.equal(keyShape(parsed), keyShape(JSON.parse(content)), `★${label}：脱敏前后键名骨架必须一模一样，实得 ${out}`);
    // C：识别只看键名形状——把长数字换成短数字，骨架必须完全一致（数字长短不许改变「认不认得出」）
    const shortened = content.replace(/:\s*\d{7,}/g, ':42');
    const outShort = (scrubChannelFrame({ chat_id: 'oc_1', message_type: 'media', content: shortened }) as { content: string }).content;
    assert.equal(keyShape(JSON.parse(outShort)), keyShape(JSON.parse(content)),
      `★${label}：同一条载荷只把长数字改短，识别结果就变了——说明识别还在看值，不变量 C 破了`);
    // B：长数字确实被换掉了，但位数（量级）留着
    for (const m of content.matchAll(/:\s*(\d{7,})/g)) {
      assert.equal(out.includes(m[1]!), false, `★${label}：长数字「${m[1]}」不许原样落盘，实得 ${out}`);
    }
    for (const m of out.matchAll(/:\s*(\d{7,})/g)) {
      assert.match(m[1]!, /^10*$/, `★${label}：产物里的长数字必须是同位数占位数（1 后面全是 0），实得「${m[1]}」`);
    }
  }
  // 语义没丢：这条正是上一轮那个「四个键都不是 undefined、其实全是空串」的假绿样本
  const media = scrubChannelFrame({ chat_id: 'oc_1', message_id: 'om_1', message_type: 'media', content: payloads[0]![1] }) as Record<string, unknown>;
  const meta = pickFeishuFileMeta(media.content);
  assert.notEqual(meta.fileKey, '', `★带 7 位 duration 的 media 帧脱完仍要取得出 file_key，实得「${meta.fileKey}」`);
  assert.notEqual(meta.fileName, '', `★同上，file_name 也要取得出，实得「${meta.fileName}」`);
  assert.ok(parseFeishuInbound(media), '这条帧仍解析得出');
  // 裸号码该防的照旧防住：用户粘的清单认不出 → 整串按正文换；协议键上的裸号码 → 按位数换成占位数
  const pastedList = scrubChannelFrame({ message_type: 'text', content: JSON.stringify({ text: '[13800001111, 42]' }) }) as { content: string };
  assert.equal(/1[3-9]\d{9}/.test(pastedList.content), false, `★顶层是数组的用户清单照旧整串换，实得 ${pastedList.content}`);
  const pastedObj = scrubChannelFrame({ message_type: 'text', content: JSON.stringify({ text: '{"id":13800001111,"value":18612345678}' }) }) as { content: string };
  assert.equal(/1[3-9]\d{9}/.test(pastedObj.content), false, `★挂在协议键上的裸号码也得换掉（识别不看数字了，就得靠 maskNumber 兜住），实得 ${pastedObj.content}`);

  // ★不变量 B 的另一半：「同位数」。位数就是量级，量级也是形状的一部分——换完位数得对得上。
  //   这里刻意钉 ≥1e21 那一档：JS 把这种数转成 `1.5e+22` 的记法，照字符串长度数就成了 7 位，
  //   于是 22 位的数会被换成 7 位数（自查时打出来的），量级整个错掉。
  //
  // ★2026-09-06 收口轮补的另一半：位数要**整数位 + 小数位一起数**。
  //   老写法先 Math.floor 再数整数部分，于是小数是一整片**免检区**——实测 `0.13800001111`
  //   被数成 1 位＝当短数字原样落盘，脱敏器与严尺两把尺一起放行；号码往小数点后面一塞，塞多长都留着。
  for (const [raw, want] of [
    [999999, 999999], [1000000, 1000000], [1234567, 1000000], [13800001111, 10000000000], [-13800001111, -10000000000], [1.5e22, 1e22],
    [0.13800001111, 0.1], [-0.13800001111, -0.1], // ★把号码藏进小数：整数位只有一个 0，也照样过不了线
    [1234.5678901, 1000.1], [13800001111.5, 10000000000.1], // 整数位保住、「它是个小数」这项形状也保住
    [0.5, 0.5], [3.14159, 3.14159], [0, 0], // 短的小数确实是结构（比例、秒数），原样
  ] as const) {
    assert.equal((scrubChannelFrame({ n: raw }) as { n: number }).n, want, `★数字 ${raw} 应换成同位数的占位数 ${want}`);
  }
  // 小数藏号码这条也得在**真载荷里**堵住（协议键上的值同样要过 maskNumber，不是只有顶层裸数字才管）
  const decimal = (scrubChannelFrame({ chat_id: 'oc_1', message_type: 'media', content: JSON.stringify({ file_key: 'file_v3_aa', value: 0.13800001111, duration: 0.110101199003074567 }) }) as { content: string }).content;
  assert.equal(decimal.includes('13800001111'), false, `★小数里的手机号也不许原样落盘，实得 ${decimal}`);
  assert.equal(decimal.includes('110101199003074'), false, `★小数里的证件号同理，实得 ${decimal}`);
  assert.deepEqual(Object.keys(JSON.parse(decimal)), ['file_key', 'value', 'duration'], '★而键名照旧保留（收紧不许顺手把结构砍掉）');
  // 幂等：脱敏产物再脱一遍必须逐字节相同，否则「已脱敏的样本」永远过不了 ⓪b 那把严尺
  for (const n of [0.13800001111, -0.13800001111, 1234.5678901, 13800001111.5, 1234567, 1.5e22]) {
    const once = (scrubChannelFrame({ n }) as { n: number }).n;
    assert.equal((scrubChannelFrame({ n: once }) as { n: number }).n, once, `★数字 ${n} 的脱敏必须幂等，实得 ${once} → ${(scrubChannelFrame({ n: once }) as { n: number }).n}`);
    assert.equal(looksScrubbed(once, 'n', false), true, `★严尺必须收得下自己的产物 ${once}`);
    assert.equal(looksScrubbed(n, 'n', false), false, `★而原值 ${n} 必须被严尺判成「没脱敏」（判成脱过了就等于这道闸不存在）`);
  }
});

test('C25·契约⑭g★不变量 E｜严尺收得下脱敏器自己的产物，且脱敏是幂等的（脱两遍与脱一遍逐字节相同）', () => {
  // ⑭c 是「六条手挑的帧」，这条是把范围铺开：两条通道 × 信封/内嵌 × 长数字/中文/URL/高熵串/数组/多层嵌套。
  // 幂等这条尤其要紧——真机采回来的样本会被再次经过闸（契约⓪b 就在量它），
  // 脱敏器要是不幂等，「已脱敏的样本」和「脱敏器眼里该长的样子」就永远对不齐，闸只会一直红。
  const frames: Array<[string, unknown]> = [
    ['企微·图片帧（URL + 43 位密钥 + 时间戳）', { cmd: 'aibot_msg_callback', headers: { req_id: 'reqid9f3c71a8b2d0' }, body: { msgid: 'msgid_7fA3kQ92xLm4', chattype: 'single', msgtype: 'image', image: { url: 'https://wwcdn.internal-demo.cn/msg/2026/0906/a7f31c92d4.enc', aeskey: 'J'.repeat(43) }, create_time: 1735689600000, count: 3 } }],
    ['企微·用户在群里粘了一段 JSON', { cmd: 'aibot_msg_callback', body: { msgtype: 'text', text: { content: '{"status":"客户张三已签约","template":"用户私人手机 13800001111"}' } } }],
    ['飞书·media（毫秒 duration）', { chat_id: 'oc_5Bd90aC71eF32gH84iJ05kL26mN47pQ', message_type: 'media', content: '{"file_key":"file_v3_22ccAb91","file_name":"九月培训回放.mp4","duration":1200000}' }],
    ['飞书·富文本（两层数组 + 长数字）', { message_type: 'post', content: '{"title":"九月复盘","content":[[{"tag":"img","image_key":"img_v2_9d81ac03be","file_size":10485760}]]}' }],
    ['飞书·卡片回调（按钮回带值）', { action: { tag: 'button', value: { plan_task: 'plantask_0000003', idx: 2 } }, operator: { open_id: 'ou_3Fh28gK91jM04nP57qS60tV73' } }],
    ['三层内嵌（JSON 套 JSON 套 JSON）', { message_type: 'text', content: JSON.stringify({ text: JSON.stringify({ text: JSON.stringify({ status: '内部机密', id: 13800001111 }) }) }) }],
    ['企微·赞踩事件', { cmd: 'aibot_event_callback', body: { event: { eventtype: 'feedback_event', feedback: { id: 'fbid_9Kd83jFm20Xq', type: 'like' } } } }],
  ];
  for (const [label, frame] of frames) {
    const once = scrubChannelFrame(frame);
    for (const { key, value, embedded } of walkValues(once)) {
      if (!value) continue;
      assert.ok(looksScrubbed(value, key, embedded),
        `★${label}：这是脱敏器**自己的产物**，却被严尺判成「没脱敏」——字段 ${key} 的值「${String(value)}」（内嵌层＝${embedded}）。两把尺必须共用一处真源`);
    }
    assert.equal(JSON.stringify(scrubChannelFrame(once)), JSON.stringify(once), `★${label}：脱敏必须幂等（脱两遍与脱一遍逐字节相同），否则「已脱敏的样本」永远过不了闸`);
    // 顺带把「字段一个不删」这条硬规矩铺到所有形态上（键名骨架含数组长度与嵌套层级）
    assert.equal(keyShape(once), keyShape(frame), `★${label}：脱敏前后字段骨架一模一样（一个都不许删、数组长度不许变）`);
  }

  // ★「字段一个不删」最刁的一种：键名恰好叫 __proto__。用 out[k] = … 组装产物时，
  //   这一条会去改原型而不是新增字段，于是它**从产物里凭空消失**（自查时打出来的：入参 5 个键、产物只剩 3 个），
  //   而闸只量值不量键，整条静悄悄。帧必须用 JSON.parse 造——写成对象字面量的话它本来就不是自有属性。
  const weird = JSON.parse('{"cmd":"aibot_msg_callback","body":{"__proto__":{"leak":"张三"},"msgtype":"text"}}') as Record<string, unknown>;
  const weirdOut = scrubChannelFrame(weird);
  assert.equal(keyShape(weirdOut), keyShape(weird), '★键名叫 __proto__ 的字段也不许在脱敏里蒸发（本文件硬规矩③：字段一个不删）');
  assert.equal(JSON.stringify(weirdOut).includes('张三'), false, '★而它里面的值照样要被换掉');
  assert.equal(({} as Record<string, unknown>).leak, undefined, '★也不许顺手把原型污染了');
});

test('C25·契约⑭h★不变量 F｜@ 占位符不是万能通行证：@_user_ 后跟长数字照常脱敏，真占位符（至多 3 位）一个不许误伤', () => {
  // 复核实测：白名单原先写成 `@_user_\d+`（位数不设限），于是 `@_user_` 成了一张万能通行证——
  // `@_user_6222021234567890123`（19 位卡号）、`@_user_320102200001019876`（18 位证件号）
  // 一个字符都没换就落了盘，而且脱敏器与严尺**两把尺同时放行**，追进 fixtures 后契约照样全绿。
  // 真机上的占位符就是 @_user_1 … @_user_N，所以白名单收成「至多 3 位数字」；
  // 后面还跟着数字的整个记号都不算占位符（留 3 位就等于给号码开了个 3 位的窗）。
  const negatives = feishu.privacyNegatives as Array<{ reason: string; raw: Record<string, unknown>; mustNotContain: string[]; mustKeep: string[] }>;
  assert.ok(Array.isArray(negatives) && negatives.length >= 3, `★飞书 fixtures 里至少要有 3 条隐私负样本（只增不减），现有 ${negatives?.length}`);
  for (const neg of negatives) {
    const out = scrubChannelFrame(neg.raw);
    const flat = JSON.stringify(out);
    for (const leak of neg.mustNotContain) {
      assert.equal(flat.includes(leak), false, `★负样本「${neg.reason}」：片段「${leak}」不许原样落盘，实得 ${flat}`);
    }
    for (const keep of neg.mustKeep) {
      assert.ok(flat.includes(keep), `★负样本「${neg.reason}」：记号「${keep}」是位置记号不是身份，收紧不许把它误伤掉，实得 ${flat}`);
    }
    // 严尺得跟着一起收紧：脱敏器换掉了、尺子却还按老口径放行，两把尺又要分叉一次（第 2 轮返工的老病）
    for (const { key, value, embedded } of walkValues(out)) {
      if (!value) continue;
      assert.ok(looksScrubbed(value, key, embedded), `★负样本「${neg.reason}」的产物却过不了严尺：字段 ${key} 的值「${String(value)}」`);
    }
  }
  // ★两把尺同步收紧：原值（没脱敏的）必须被严尺判红——否则「白名单收窄了」只收在脱敏器一侧，
  //   真样本里混进 `@_user_<长号码>` 时闸照样放行，等于没收。
  for (const bad of ['@_user_6222021234567890123', '@_user_320102200001019876', '@_user_13800001111']) {
    assert.equal(looksScrubbed(bad, 'text', true), false, `★严尺必须判「${bad}」为没脱敏（@_user_ 后跟长数字不在白名单里）`);
  }
  for (const good of ['@_user_0', '@_user_00', '@_user_000', '@_all']) {
    assert.equal(looksScrubbed(good, 'text', true), true, `★而真占位符「${good}」照旧放行（换掉它，「@ 占位符要剥干净」这条契约在真机样本上就永远测不到了）`);
  }
  // 收紧没把主力通道弄废：脱完的样本仍解析得动，@ 占位符仍被解析器剥干净
  const msg = scrubChannelFrame({ chat_id: 'oc_0000000000000000000000000000001', message_type: 'text', content: '{"text":"@_user_1 帮我查一下这个月的数据"}' }) as Record<string, unknown>;
  const inb = parseFeishuInbound(msg)!;
  assert.ok(inb && inb.text !== '', `★脱敏后仍要解析得出非空正文，实得「${inb?.text}」`);
  assert.equal(inb.text.includes('@_user_'), false, '★@ 占位符照旧被解析器剥干净（这条分支的可测性没被收紧弄没）');
});

test('C25·契约⑭h2★不变量 F 的另一半｜占位符不许首尾相接：拼起来的一串记号整段按正文换（复核走真落盘打穿的就是这条）', () => {
  // 复核实测（真 captureInbound 落盘）：飞书正文「我的号 @_user_138@_user_000@_user_111@_user_1 记一下」
  // 落盘后 138/000/111/1 逐字保留、looksScrubbed 判 true，而 ⓪ 的手机号原文 grep 与 ⑭e 的「≥7 位连号」
  // 两条体检都因为数字被记号隔开而漏——第 4 轮只封了「一个记号里塞长号码」，没封「多个记号首尾相接」。
  // 真机上的占位符**永远被空白或串首尾夹着**，所以这条把「相邻」整类判掉：拼起来的记号一个都不算占位符。
  const glued: Array<[string, string]> = [
    ['手机号拆成 3 位一段', '我的号 @_user_138@_user_000@_user_111@_user_1 记一下'],
    ['18 位证件号同样拼得出', '@_user_110@_user_101@_user_199@_user_003@_user_074@_user_567'],
    ['拿分隔符串起来', '@_user_138-@_user_000-@_user_111'],
    ['贴在中文后面（前面不是空白也不算）', '手机@_user_138 尾号'],
  ];
  for (const [label, raw] of glued) {
    const out = (scrubChannelFrame({ chat_id: 'oc_1', message_type: 'text', content: JSON.stringify({ text: raw }) }) as { content: string }).content;
    const text = (JSON.parse(out) as { text: string }).text;
    assert.equal(text.length, raw.length, `★${label}：保形（同长）这条不许因为收紧而破，实得「${text}」`);
    // 这几条里一个记号都不是合法占位符，所以产物里的数字**只可能是「零」**——
    // 逐段去 includes 是量不准的（`@_xxxx_000` 里的 000 是脱敏产物自己的零，不是漏出来的号码段）。
    assert.equal(/[1-9]/.test(text), false, `★${label}：拼出来的数字一位都不许原样落盘，实得「${text}」`);
    assert.equal(gluedMentionIn(text), '', `★${label}：产物里不许再有贴在一起的占位符，实得「${text}」`);
    assert.equal(looksScrubbed(raw, 'text', true), false, `★严尺也必须判原文「${raw}」为没脱敏（只收脱敏器一侧＝两把尺又分叉）`);
    assert.equal(looksScrubbed(text, 'text', true), true, `★而严尺必须收得下自己的产物「${text}」`);
    assert.equal(maskSampleText(text), text, `★幂等：脱两遍与一遍逐字节相同，实得「${maskSampleText(text)}」`);
  }
  // ★真占位符照旧一个不许误伤：被空白/串首尾夹着的记号原样活着（否则「@ 占位符要剥干净」在真样本上又测不到了）
  //   （拿脱敏产物的样子写：正文那半本来就该是占位字，这条量的是**记号有没有被误伤**）
  // 记号的**形状**留着（下游那条「@ 占位符要剥干净」的契约靠它在真样本上还测得到），
  // 里头的数字一律归零——所以「已经脱过的样子」是 @_user_0 / @_user_00 / @_user_000 这一类。
  for (const good of ['@_user_0 样样样', '样样 @_all', '@_user_0 @_user_0 @_user_00 样样', '@_all', '@_user_000']) {
    assert.equal(looksScrubbed(good, 'text', true), true, `★脱过的占位符串「${good}」照旧放行`);
    assert.equal(maskSampleText(good), good, `★脱过的占位符串「${good}」是脱敏器的不动点`);
  }
  // 反过来：**带着真数字**的占位符串一律判红——不必为它另写一把尺，严尺本来就是脱敏器的不动点。
  for (const bad of ['@_user_1 样样样', '@_user_12 样样', '我的号 @_user_138 @_user_000 记一下']) {
    assert.equal(looksScrubbed(bad, 'text', true), false, `★没脱过的占位符串「${bad}」必须判红`);
  }
  // ★占位符里的数字**一律换成同长的 0**（第 7 轮返工）——用户填进去的数字一个都活不下来。
  //   上一版是「每串发一份数字预算」，而预算是**按字符串**发的：飞书富文本正文本来就是多段 text、
  //   企微 mixed 是多条 msg_item，每段各拿一份，跨段拼起来照样是完整号码（实测拼出 11 位手机号、
  //   三段拼出 18 位证件号，而两把尺全静默）。归零与「分几段写」无关，且是纯函数（处处同一结果、
  //   标准幂等），所以严尺＝脱敏器不动点这条照旧成立，不必再为它单写一把尺。
  const many = '@_user_138 @_user_000 @_user_111 @_user_222 @_user_333 @_user_444';
  const maskedMany = maskSampleText(many);
  assert.equal(maskedMany, '@_user_000 @_user_000 @_user_000 @_user_000 @_user_000 @_user_000',
    `★占位符里的数字一律归零（同长），实得「${maskedMany}」`);
  assert.equal(maskSampleText(maskedMany), maskedMany, `★归零这条也必须幂等，实得「${maskSampleText(maskedMany)}」`);
  assert.equal(maskedMany.length, many.length, '★保形：只换数字不改长度，一字不差');
  // ★跨段拼接（本轮返工的真凶）：分几段写都不许拼出原号码——把各段产物的数字连起来验。
  const segs = ['我的号 @_user_138 @_user_000', '@_user_011 @_user_11 记一下'];
  const gluedDigits = segs.map((x) => maskSampleText(x)).join(' ').replace(/\D/g, '');
  assert.ok(!gluedDigits.includes('13800001111'),
    `★分段写也不许拼出完整手机号，实得数字串「${gluedDigits}」`);
  // ★严尺自动接住：手搓一条带真数字的占位符串进来，它不是脱敏器的不动点 → 当场判红。
  //   （不必为它另写一把尺——这正是「严尺＝脱敏器的不动点」这条设计买到的东西。）
  assert.equal(looksScrubbed('我的号 @_user_138 @_user_000 记一下', 'text', true), false,
    '★没脱过的占位符串必须判红（严尺是脱敏器的不动点，自动接住）');
});

test('C25·契约⑭k★不变量 J｜键名也得过闸：信封层拿用户标识当键名的 map 不许逐字落盘', () => {
  // 复核实测：严尺从不量对象**键名**，而信封层的键名 scrub 一个字不改——
  //   {action:{form_value:{"客户张三的手机":"13800001111"}}} → 值老老实实变成 00000000000，
  //   键名「客户张三的手机」逐字落盘，脱敏器与严尺两道闸全静默。
  // 今天两处采样口拿到的信封都是平台自造的，所以这条没有活路径；但平台哪天下发一个以用户标识为键的 map
  // 就会静默外泄，所以补上判定（默认拒绝：判不出「这有可能是平台协议字段名」就按正文换）。
  const leaky = scrubChannelFrame({ action: { form_value: { 客户张三的手机: '13800001111' } } }) as Record<string, Record<string, Record<string, string>>>;
  const flat = JSON.stringify(leaky);
  assert.equal(flat.includes('客户张三'), false, `★中文键名不许逐字落盘（复核打穿的就是这条），实得 ${flat}`);
  assert.equal(flat.includes('13800001111'), false, `★值照旧要换，实得 ${flat}`);
  assert.equal(Object.keys(leaky.action!.form_value!).length, 1, '★而字段一个不许少（硬规矩③：脱敏不删字段）');
  assert.equal(Object.keys(leaky.action!.form_value!)[0]!.length, '客户张三的手机'.length, '★键名也保形（同长同字符类）');

  // ① 平台自己的字段名一个都不许误伤——误伤就等于把捕获到的帧打烂（铁律 0 的那一半）
  for (const k of ['cmd', 'msgtype', 'chat_id', 'file_key', 'wide_screen_mode', '__proto__', 'eventtype',
    'originalMessageIdentifier', 'v2', 'x-request-id', '1', 'un_escape', 'plan_task']) {
    assert.equal(maskSampleKeyName(k), k, `★协议字段名「${k}」不许被键名闸误伤`);
    assert.equal(looksScrubbedKeyName(k), true, `★严尺也得放行协议字段名「${k}」`);
  }
  // ② 一看就不是字段名的键名：一律换
  for (const k of ['客户张三的手机', '用户 私人手机', '13800001111', '110101199003074567',
    'ou_5Bd90aC71eF32gH84iJ05kL26mN47pQ', '１３８００００１１１１']) {
    assert.notEqual(maskSampleKeyName(k), k, `★键名「${k}」必须被换掉（它不可能是平台构造的字段名）`);
    assert.equal(maskSampleKeyName(k).length, k.length, `★键名「${k}」换完必须同长（保形）`);
    assert.equal(looksScrubbedKeyName(k), false, `★严尺必须判键名「${k}」为没脱敏（脱敏器换了尺子却放行＝两把尺分叉）`);
    assert.equal(looksScrubbedKeyName(maskSampleKeyName(k)), true, `★而严尺必须收得下自己的产物「${maskSampleKeyName(k)}」`);
  }
  // ③ 两个不同的键换完撞车时也不许少字段（撞车直接赋值就是「少一个字段」，那是硬规矩③明令禁止的）
  const collide = scrubChannelFrame({ event: { 客户张三的手机: '13800001111', 客户李四的手机: '13900002222' } }) as Record<string, Record<string, string>>;
  assert.equal(Object.keys(collide.event!).length, 2, `★两个键换完撞车也得还是两个键，实得 ${JSON.stringify(collide)}`);
  assert.equal(JSON.stringify(collide).includes('张三'), false, '★而两个键名都得换掉');
  // ④ 幂等 + 整帧走一遍严尺（键名与值都收得下自己的产物）
  assert.equal(JSON.stringify(scrubChannelFrame(collide)), JSON.stringify(collide), '★键名脱敏也必须幂等');
  for (const k of walkKeyNames(collide)) assert.ok(looksScrubbedKeyName(k), `★产物里的键名「${k}」却过不了严尺`);
  // ⑤ ⓪b 新加的那道键名严尺必须**真会红**（不然又是一条写了也白写的空断言）：
  //    拿没脱敏的原帧去量必须挑得出承载身份的键名，拿脱敏产物去量必须一条都挑不出。
  const rawLeaky = { action: { form_value: { 客户张三的手机: '13800001111' } } };
  assert.ok(walkKeyNames(rawLeaky).some((k) => !looksScrubbedKeyName(k)), '★键名严尺必须真会红：这条载荷里就有承载身份的键名');
  assert.ok(walkKeyNames(leaky).every((k) => looksScrubbedKeyName(k)), '★而脱敏产物的键名一条都不许被这道尺子判红');
  // ⑥ ★把**已知缺口**也钉下来（诚实收口：不写「所以覆盖全集」，而是把挡不住的那一档明明白白摆在这儿）：
  //    短、低熵、纯 ASCII 的用户标识当键名时，与真字段名分不开——脱敏器放它过，严尺也放它过。
  //    今天靠的是「没有活路径」（两处采样口拿到的信封都是平台自造的），不是靠闸拦住的。
  //    这行断言的用处：谁哪天把它堵上了，这里会当场红，提醒把上面那段「已知缺口」的说明一起改掉。
  assert.equal(maskSampleKeyName('lisi002'), 'lisi002', '★已知缺口：短低熵 ASCII 标识当键名时拦不住（改了这条就把注释里的缺口说明一起改）');
  assert.equal(looksScrubbedKeyName('lisi002'), true, '★同上：严尺量的就是脱敏器的判据，所以它也不会红——不假装这道闸能拦住它');

  // ⑤ 真帧的键名骨架一字不变（这条闸不许把已修好的「脱敏前后字段骨架一模一样」弄坏）
  const real = { cmd: 'aibot_msg_callback', headers: { req_id: 'reqid9f3c71a8b2d0' }, body: { msgid: 'msgid_7fA3kQ92xLm4', msgtype: 'text', text: { content: '你好' } } };
  assert.equal(keyShape(scrubChannelFrame(real)), keyShape(real), '★平台自造的信封：键名骨架逐字不变');
});

test('C25·契约⑭i★不变量 G/H｜判据覆盖**整个码点空间**：111 万个码点逐个扫一遍，处处保形、处处幂等、两把尺处处同意', () => {
  // 为什么这条不是「再补几个字符类」而是把码点空间整个扫一遍：
  // 前四轮的脱敏器是按**枚举字符类**工作的（ASCII 数字 / ASCII 字母 / CJK 基本区 `[一-鿿]`），
  // 名单外一律原样穿过；而严尺镜像了同一份名单，所以永远看不见。实测四类全中：
  // 全角数字 `１３８００００１１１１`、阿拉伯-印度数字 `١٣٨٠٠٠٠١١١١`、日文假名 / 西里尔、
  // CJK 扩展 A（㐖）与扩展 B（𠮷，人名常用字）逐字落盘，两把尺零告警，追进 fixtures 后契约 28/28 全绿。
  //
  // 这条断言把「**单个码点**有没有漏掉哪一区」这个问题取消掉：不再问「还有哪些字符类没想到」，
  // 而是对每一个码点直接量四件事——① 换完长度不变；② 幂等；③ 严尺与脱敏器给出同一个答案；
  // ④ 产物落在一份**封闭的输出字母表**里（占位字 x / X / 样 / 星形面占位字 + 各书写系统的「零」
  //   + 那些本来就承载不了内容的结构字符）。第 ④ 条就是「凡是能承载身份/内容的**字符**一律换」的完整表述：
  // 只要一个能承载内容的码点原样留下来，它必然不在这份字母表里，这里当场红。
  // ★口径边界（第 6 轮补写，别再把它当成「整个脱敏器不留缝」）：这条只量**逐字符**这一层。
  //   整段跳过字符分类器的那几处白名单——@ 占位符（⑭h/⑭h2）、平台词表（⑭j）、键名闸（⑭k）——
  //   它一条都量不到：`@_user_138` 每个字符单看都会被换，可整段被白名单放行，这条扫描照样全绿。
  //   第 6 轮复核打穿的「多个占位符首尾相接」正是从这条缝里过去的。
  const PLACEHOLDERS = new Set(['x', 'X', '样', '\u{20000}']);
  /**
   * 「这个字符能承载身份或内容吗」——按 Unicode 大类说话：字母、任何数字（Nd/Nl/No 都算）、组合符、
   * 格式/控制/未分配，外加**非 ASCII** 的符号（表情与各种记号）。这是验收口径，不是实现的分支表。
   * 空白单独排除：制表/换行/回车既是 `\p{Cc}` 也是 `\p{White_Space}`，而空白是**结构**（正文里的断句、
   * JSON 的缩进），主控口径里明写着「只有标点、空白、以及明确的结构性符号才原样保留」。
   * 注意零宽那一族（U+200B/200D/FEFF/00AD）是 `\p{Cf}` 而**不是** White_Space，照旧算承载内容——
   * 一串零宽字符本来就能把号码藏成肉眼不可见的一段。
   */
  const carriesContent = (ch: string, cp: number): boolean =>
    !/\p{White_Space}/u.test(ch) && (/[\p{L}\p{N}\p{M}\p{C}]/u.test(ch) || (cp >= 0x80 && /\p{S}/u.test(ch)));

  // ① 先把所有十进制数字（`\p{Nd}`）按「连续段」切出来。Unicode 硬约束：每一组恰好十个、码位连续、0→9。
  //    连续段可能由**相邻的好几组**首尾相接（U+116D0…116E3 是两组、U+1D7CE…1D7FF 一连五组），
  //    所以按十个一块切，每块的第一个就是那一组的「零」。
  const digitCodePoints: number[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue; // 代理区不是独立字符
    if (/^\p{Nd}$/u.test(String.fromCodePoint(cp))) digitCodePoints.push(cp);
  }
  assert.ok(digitCodePoints.length >= 600 && digitCodePoints.length % 10 === 0,
    `十进制数字的码点总数应是 10 的整数倍且不少于 600（实得 ${digitCodePoints.length}）——不是的话下面「十个一组」的切法就不成立`);
  const groupZeros = new Set<string>();
  for (let i = 0; i < digitCodePoints.length; i += 10) {
    const block = digitCodePoints.slice(i, i + 10);
    assert.equal(block[9]! - block[0]!, 9, `第 ${i / 10} 组数字应码位连续（${block[0]!.toString(16)}…）`);
    const masked = block.map((cp) => maskSampleText(String.fromCodePoint(cp)));
    assert.equal(new Set(masked).size, 1,
      `★同一组的十个数字必须全换成同一个字符（换不成同一个＝具体是几还留着），组首 U+${block[0]!.toString(16)}，实得 ${JSON.stringify(masked)}`);
    assert.equal(masked[0], String.fromCodePoint(block[0]!),
      `★而那个字符必须是这一组的「零」（组首），组首 U+${block[0]!.toString(16)}，实得 ${JSON.stringify(masked[0])}`);
    groupZeros.add(String.fromCodePoint(block[0]!));
  }

  // ② 全码点扫描
  const bad: string[] = [];
  let swept = 0;
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const ch = String.fromCodePoint(cp);
    const m = maskSampleText(ch);
    swept++;
    const at = `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
    if (m.length !== ch.length) { if (bad.length < 12) bad.push(`${at} 换完长度变了（${ch.length}→${m.length}）`); continue; }
    if (maskSampleText(m) !== m) { if (bad.length < 12) bad.push(`${at} 脱敏不幂等（脱两遍与一遍不同）`); continue; }
    if (looksScrubbed(ch, 'text', true) !== (m === ch)) { if (bad.length < 12) bad.push(`${at} 两把尺不一致：严尺说「${looksScrubbed(ch, 'text', true) ? '已脱敏' : '没脱敏'}」，脱敏器${m === ch ? '原样留下了它' : '把它换掉了'}`); continue; }
    if (m === ch && carriesContent(ch, cp) && !PLACEHOLDERS.has(ch) && !groupZeros.has(ch)) {
      if (bad.length < 12) bad.push(`${at}「${ch}」能承载内容却被原样留下（既不是占位字也不是某一组的零）`);
    }
  }
  assert.equal(swept, 0x110000 - 0x800, `应扫遍除代理区外的全部码点，实得 ${swept}`);
  assert.deepEqual(bad, [], `★全码点扫描打出问题（只列前 12 条）：\n${bad.join('\n')}`);

  // ③ 复核实测打穿的那几条，逐条留个实证（扫描已经覆盖，但失败时这几行更好读）
  for (const [label, raw] of [
    ['全角数字·手机号', '１３８００００１１１１'],
    ['全角数字·证件号', '１１０１０１１９９００３０７４５６７'],
    ['阿拉伯-印度数字·手机号', '١٣٨٠٠٠٠١١١١'],
    ['日文假名', 'キムチ'], ['西里尔', 'Иванов'], ['谚文', '한글'],
    ['CJK 扩展 A', '㐖'], ['CJK 扩展 B（人名常用字）', '𠮷'],
  ] as const) {
    const m = maskSampleText(raw);
    assert.notEqual(m, raw, `★${label}「${raw}」必须被换掉`);
    assert.equal(m.length, raw.length, `★${label} 换完必须同长（保形是契约的一部分）`);
    assert.equal(looksScrubbed(raw, 'text', true), false, `★严尺必须判「${raw}」为没脱敏（脱敏器换了、尺子却放行＝两把尺又分叉了）`);
    assert.equal(looksScrubbed(m, 'text', true), true, `★而严尺必须收得下自己的产物「${m}」`);
  }
  // ④ 结构字符照旧原样——这条是「不弱化」那一半：URL 三段主机 / 路径层级 / JSON 花括号 / base64 的 = 都靠它们
  for (const keep of ['/', ':', '.', '-', '_', '{', '}', '[', ']', '"', ',', '=', '+', '~', '@', ' ', '，', '。', '《', '》']) {
    assert.equal(maskSampleText(keep), keep, `★结构字符「${keep}」必须原样（换掉它 URL/JSON 的形状就没了，样本也就没法做契约回归）`);
  }
  // ⑤ 零宽那一族看着像空白，其实是格式符（`\p{Cf}`）——一串零宽字符能把号码藏成肉眼不可见的一段，必须照换
  for (const [label, ch] of [['零宽空格 U+200B', '​'], ['零宽连接符 U+200D', '‍'], ['字节序记号 U+FEFF', '﻿'], ['软连字符 U+00AD', '­']] as const) {
    assert.notEqual(maskSampleText(ch), ch, `★${label} 必须被换掉（它不是空白，是能藏东西的格式符）`);
  }
});

test('C25·契约⑭j★平台词表是信封层唯一的放行凭据，所以它自己得上锁：每个成员都得是协议记号，不许塞人名/号码当后门', () => {
  // 第 5 轮把信封层的放行从「长得像协议记号就放」（形状判据）改成了**词表登记**（默认拒绝），
  // 因为形状判不出「这串是枚举还是人写的」：实测 `{status:"138-0000-1111"}`、`{status:"6222.0212.3456.7890"}`
  // 逐字落盘，而 `110101-19900307-4567` 反倒因为有 8 位连号被脱掉——拦不拦全看用户怎么打分隔符。
  // 代价是词表成了一处后门风险面：往里塞一个人名或号码，它就一路原样落盘。所以逐个成员上锁。
  // ★口径校正（第 6 轮）：原先这里写的是「**唯一**的后门风险面」——那句话当时就不成立。
  //   与它并列的还有 @ 占位符白名单（复核实测能靠首尾相接把号码整条带出，见⑭h2）与键名（见⑭k）。
  //   这条用例只锁得住词表这一处，别拿它当整体结论。
  const words = sampleStructuralValueList();
  assert.ok(words.length >= 40, `平台词表至少 40 个成员（实得 ${words.length}），少了说明导出的不是真词表`);
  for (const w of words) {
    assert.ok(looksSampleProtocolToken(w), `★词表成员「${w}」不像协议记号（纯 ASCII、无空白、≤40 字、数字总数少于 7、不是高熵串）——词表不许当绕过脱敏的后门`);
    assert.ok(isSampleStructuralValue(w), `★词表成员「${w}」自己的成员判定却是假的（两处名单又分叉了）`);
    const kept = (scrubChannelFrame({ cmd: 'aibot_msg_callback', body: { tag: w } }) as { body: { tag: string } }).body.tag;
    assert.equal(kept, w, `★词表成员「${w}」必须真的被原样放行（登记了却还被换掉＝词表白登记）`);
    assert.equal(looksScrubbed(w, 'tag', false), true, `★严尺也得放行词表成员「${w}」（脱敏器放行什么，尺子就得放行什么）`);
  }
  // 反过来：人写的东西一个都不许通过这道锁（往词表里塞它们，上面那圈遍历当场红）
  for (const bad of ['客户张三已签约', '用户 私人手机', '138-0000-1111', '6222.0212.3456.7890',
    '110101199003074567', 'OfflineTenant001', '１３８００００１１１１', 'キムチ', 'aBcD3fGh1JkL9mN']) {
    assert.equal(looksSampleProtocolToken(bad), false, `★「${bad}」不该被认成协议记号——它一旦混进词表就等于开了个后门`);
  }

  // ★铁律 0 的那一半：收成词表不许把解析能力砍掉。两条通道信封层**真正 branch 的那些记号**必须还在，
  //   否则脱敏产物连 parseFrame / extractFeedbackEvent 都认不出，整条采样通道作废。
  for (const must of ['aibot_msg_callback', 'aibot_event_callback', 'feedback_event', 'template_card_event', 'enter_chat', 'text', 'image', 'single']) {
    assert.ok(isSampleStructuralValue(must), `★协议记号「${must}」必须登记在词表里（不登记＝捕获到的帧脱完就再也认不出是哪一路）`);
  }
  const fb = scrubChannelFrame({ cmd: 'aibot_event_callback', headers: { req_id: 'reqid0000000031' }, body: { event: { eventtype: 'feedback_event', feedback: { id: 'fbid_9Kd83jFm20Xq', type: 'like' } } } });
  const fbBack = extractFeedbackEvent(parseFrame(JSON.stringify(fb))!);
  assert.ok(fbBack, '★脱敏后的赞踩帧仍要解析得出（cmd/eventtype/type 三处枚举都在词表里）');
  assert.equal(fbBack!.rating, 'up', '★赞踩的褒贬判定也还在（like 被换掉的话这里就成了 undefined）');
  const card = scrubChannelFrame({ cmd: 'aibot_event_callback', body: { event: { eventtype: 'template_card_event', task_id: 'plantask_0000002', event_key: '1' } } });
  assert.ok(extractCardEvent(parseFrame(JSON.stringify(card))!), '★脱敏后的方案卡点击帧仍要解析得出');
  const msg = scrubChannelFrame({ cmd: 'aibot_msg_callback', headers: { req_id: 'reqid0000000032' }, body: { msgtype: 'text', chattype: 'single', text: { content: '你好' } } });
  assert.equal(isMsgCallback(parseFrame(JSON.stringify(msg))!), true, '★脱敏后的消息帧仍判得出是消息回调（cmd 一被换掉这里就恒假，整条采样通道作废）');
});

test('C25·契约⓪e★「这条枚举还没登记」必须当场可见：信封层默认拒绝会把没登记的枚举换掉，不许静默降级', () => {
  // 与 ⓪c/⓪d 是同一副药：第 5 轮把信封层的放行收成词表（默认拒绝）之后，
  // 「没登记的新枚举」不再原样落盘——好事，但代价是样本从此分不出类型，而且一声不吭。
  // 采样口存在的全部理由就是采到还没见过的新形态，所以这件事必须当场看得见并给出补登记的那句人话。
  const cases: Array<[string, string, boolean]> = [
    ['已登记·消息回调', 'aibot_msg_callback', true],
    ['已登记·赞踩事件', 'feedback_event', true],
    ['已登记·消息类型', 'image', true],
    ['没登记的新枚举（平台随时会加）', 'brand_new_event_v2', false],
    ['人写的字混进结构性键', '客户张三已签约', false],
    ['带分隔符的手机号（形状判据正是在这儿破的）', '138-0000-1111', false],
    ['带分隔符的卡号', '6222.0212.3456.7890', false],
  ];
  let fired = 0;
  for (const [label, v, registered] of cases) {
    const out = scrubChannelFrame({ cmd: 'aibot_msg_callback', body: { eventtype: v } }) as { body: { eventtype: string } };
    const kept = out.body.eventtype === v;
    assert.equal(kept, registered, `★${label}「${v}」：放行 ⇔ 登记在词表里。实得${kept ? '原样放行' : '被换掉了'}，而它${registered ? '登记过' : '没登记'}`);
    assert.equal(isSampleStructuralValue(v), registered, `★${label}「${v}」的词表成员判定应为 ${registered}`);
    const why = unregisteredEnumReason(out);
    assert.equal(why === '', registered, `★${label}「${v}」：闸判红 ⇔ 没登记。闸说「${why || '认得出'}」`);
    if (why) fired++;
  }
  assert.ok(fired >= 1, '★这道闸必须真会红：没有一条触发就说明它是条空断言');
  assert.ok(ENUM_REGISTER_HINT.includes('STRUCTURAL_VALUES'), '★判红时得给出「补一行进 STRUCTURAL_VALUES 再采」这句人话');
  // 反过来：登记过的枚举一条都不许被这道闸误杀（误杀就成了拦路的假红）
  assert.equal(unregisteredEnumReason({ cmd: 'aibot_msg_callback', body: { msgtype: 'image', chattype: 'single', event: { eventtype: 'feedback_event' } } }), '',
    '★全是已登记枚举的帧不许判红');
});

test('C25·契约⑮采样口真开时：写的是环境变量点名的那个目录，落 JSONL、逐行可解析、内容已脱敏', () => {
  const os = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || '/tmp', 'owlagent-sample-'));
  const saved = process.env.OWLAGENT_CHANNEL_SAMPLE_DIR;
  process.env.OWLAGENT_CHANNEL_SAMPLE_DIR = os;
  try {
    captureInbound('wecom', { body: { from: { userid: 'lisi002' }, text: { content: '真实正文' } } });
    captureInbound('feishu', { chat_id: 'oc_realchatid001', message_type: 'text' });
    const wecomLines = fs.readFileSync(path.join(os, 'wecom-inbound.jsonl'), 'utf8').trim().split('\n');
    assert.equal(wecomLines.length, 1, '一条帧落一行');
    const rec = JSON.parse(wecomLines[0]!) as { channel: string; source: string; frame: Record<string, unknown> };
    assert.equal(rec.channel, 'wecom', '记下是哪条通道');
    assert.equal(rec.source, '真机采样·已脱敏', '★如实标来源（追进 fixtures 时一眼分得清哪些是真机来的）');
    assert.equal(JSON.stringify(rec.frame).includes('lisi002'), false, '★落盘前已脱敏');
    assert.equal(JSON.stringify(rec.frame).includes('真实正文'), false, '正文不落盘');
    assert.ok(fs.existsSync(path.join(os, 'feishu-inbound.jsonl')), '飞书样本各落各的文件');
    // 追加而不是覆盖（采一整天的样本不能只剩最后一条）
    captureInbound('wecom', { body: { msgtype: 'text' } });
    assert.equal(fs.readFileSync(path.join(os, 'wecom-inbound.jsonl'), 'utf8').trim().split('\n').length, 2, '★是 append 不是覆盖');
  } finally {
    if (saved === undefined) delete process.env.OWLAGENT_CHANNEL_SAMPLE_DIR;
    else process.env.OWLAGENT_CHANNEL_SAMPLE_DIR = saved;
    fs.rmSync(os, { recursive: true, force: true });
  }
});

// ───────────────────────── 采样口挂在哪：真拿语法树量，不是 grep 源码 ─────────────────────────

test('C25·契约⑯★采样口不许只挂在「消息」那一支：企微在消息/事件分叉之前采，飞书两条分发路径各采一次', async () => {
  // 复核实测：采样口原先写在 `if (isMsgCallback(frame))` 分支**内部**，赞踩（feedback_event）与
  // 方案卡点击（template_card_event）一条也采不到——而验收单 X-3 恰恰要用户去点这两样，
  // 照做只会得到「点了但一条样本都没有」，且没有任何提示。飞书侧同理，卡片回调那条路径没接。
  // 这条断言用 TypeScript 语法树量「这个调用被哪些 if / 哪个事件处理器包着」——
  // 把调用挪回分支里当场红，而源码里那串字一个都没少，grep 是量不出来的。
  const ts = (await import('typescript')).default;
  const srcDir = path.join(here, '..', '..', 'src', 'channels');
  const load = (f: string): { sf: import('typescript').SourceFile; text: string } => {
    const text = fs.readFileSync(path.join(srcDir, f), 'utf8');
    return { sf: ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true), text };
  };
  /** 找出所有 captureInbound(...) 调用，并记下它被哪些 if 条件、哪个对象属性（事件处理器）包着。 */
  const callSites = (sf: import('typescript').SourceFile): Array<{ ifs: string[]; props: string[] }> => {
    const found: Array<{ ifs: string[]; props: string[] }> = [];
    const visit = (n: import('typescript').Node, ifs: string[], props: string[]): void => {
      let nextIfs = ifs;
      let nextProps = props;
      if (ts.isIfStatement(n)) nextIfs = [...ifs, n.expression.getText()];
      if (ts.isPropertyAssignment(n)) nextProps = [...props, n.name.getText().replace(/^['"]|['"]$/g, '')];
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'captureInbound') {
        found.push({ ifs, props });
      }
      n.forEachChild((c) => visit(c, nextIfs, nextProps));
    };
    visit(sf, [], []);
    return found;
  };

  const w = load('wecom-gateway.ts');
  const wSites = callSites(w.sf);
  assert.ok(wSites.length >= 1, '企微网关里得有采样口');
  for (const s of wSites) {
    assert.equal(s.ifs.some((c) => c.includes('isMsgCallback')), false,
      `★企微的采样口不许被 isMsgCallback 分支包着（包着＝赞踩与方案卡一条也采不到）；实测被这些条件包着：${JSON.stringify(s.ifs)}`);
    assert.equal(s.ifs.some((c) => c.includes('isEventCallback')), false, '★同理也不许只挂在事件分支里');
  }
  assert.ok(/captureInbound\([\s\S]{0,200}?\)\s*;[\s\S]{0,40}if \(isMsgCallback\(frame\)\)/.test(w.text.replace(/\r\n/g, '\n')),
    '★采样调用就排在 if (isMsgCallback(frame)) 前面（连还没认出来的新形态也一并采到，那正是采样口存在的理由）');

  const f = load('feishu-gateway.ts');
  const fProps = callSites(f.sf).map((s) => s.props.join('>'));
  assert.ok(fProps.some((p) => p.includes('im.message.receive_v1')), '★飞书消息分发口要采样');
  assert.ok(fProps.some((p) => p.includes('card.action.trigger')), '★飞书方案卡回调也要采样（此前这条路径一条样本都采不到）');
  assert.equal(/captureInbound\('feishu', message\)/.test(f.text), false,
    '★handleMessage 里那处已撤（同一逻辑只留一处真源；留着会让合并批次落两条半重复样本）');
});

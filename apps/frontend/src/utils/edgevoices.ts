/**
 * 微软在线嗓音（Edge 神经嗓音）下拉分组（用户 2026-07-08「把所有的 edge tts 嗓音都加进去」）。
 *
 * 微软目录联网真取回 300+ 个嗓音、横跨 70 多种语言——一坨平铺在下拉里根本找不着想要的。
 * 这里把它们**按语言分组**：中文永远排最前（一组，标签已含普通话/粤语/台湾/方言）；其余按语言
 * 各成一组，英语/日语/韩语等常用语种排前面，其余按中文名排。**绝不丢任何一条嗓音**（"全部加进去"）。
 *
 * 语言中文名用运行环境内置的 Intl.DisplayNames（Chrome/Edge/Node 都带·覆盖全部语言、无需手维护映射表）；
 * 老环境没有它就回退到语言代码大写。纯函数、零 DOM 依赖，便于门禁 tsx 直接真跑。
 */
export interface EdgeVoiceLite {
  id: string;
  label: string;
  lang: string; // Locale，如 en-US、zh-CN
}

export interface EdgeVoiceGroup {
  key: string; // 分组键（base 语言码，如 en / zh），也用作 :key
  label: string; // 分组显示名（中文），如 英语 / 中文
  voices: EdgeVoiceLite[];
}

/** 非中文语言的展示优先级：先英语，再日/韩，再几门常用大语种；其余按中文名排在后面。 */
const LANG_PRIORITY = ['en', 'ja', 'ko', 'fr', 'de', 'es', 'ru', 'it', 'pt', 'th', 'vi', 'id', 'ar'];

/** 取语言的中文名：优先用 Intl.DisplayNames（覆盖全部语言）；取不到回退语言代码大写。 */
export function languageNameZh(base: string): string {
  const code = String(base || '').toLowerCase();
  if (!code) return '其他';
  try {
    const dn = new Intl.DisplayNames(['zh'], { type: 'language' });
    const n = dn.of(code);
    if (n && n.toLowerCase() !== code) return n;
  } catch {
    /* 老环境没有 Intl.DisplayNames，回退 */
  }
  return code.toUpperCase();
}

/**
 * 把微软嗓音扁平清单分组：中文一组排最前，其余按语言分组、常用语种在前。绝不丢任何一条。
 */
export function groupEdgeVoices(voices: EdgeVoiceLite[] | null | undefined): EdgeVoiceGroup[] {
  const zh: EdgeVoiceLite[] = [];
  const byBase = new Map<string, EdgeVoiceLite[]>();
  for (const v of voices || []) {
    if (!v || !v.id) continue;
    const base = String(v.lang || '').split('-')[0].toLowerCase() || 'und';
    if (base === 'zh') {
      zh.push(v);
      continue;
    }
    const bucket = byBase.get(base);
    if (bucket) bucket.push(v);
    else byBase.set(base, [v]);
  }
  const groups: EdgeVoiceGroup[] = [];
  if (zh.length) groups.push({ key: 'zh', label: '中文', voices: zh });
  const bases = [...byBase.keys()];
  bases.sort((a, b) => {
    const ia = LANG_PRIORITY.indexOf(a);
    const ib = LANG_PRIORITY.indexOf(b);
    const ra = ia < 0 ? 999 : ia;
    const rb = ib < 0 ? 999 : ib;
    if (ra !== rb) return ra - rb;
    return languageNameZh(a).localeCompare(languageNameZh(b), 'zh');
  });
  for (const base of bases) groups.push({ key: base, label: languageNameZh(base), voices: byBase.get(base)! });
  return groups;
}

/**
 * 试听示例文本（各语种母语问候）：拿中文示例去喂法语/日语等外语嗓音，念着别扭、显不出它的真实素质，
 * 所以按嗓音语言念本语种的一句话。只备**能写准的**几门（英/日/韩/法/德/西）——其余语种一律稳妥回退英语，
 * 绝不硬凑一门没把握的语言（宁可退英语，也不写错字丢人）。中文示例由调用方传入（面板里那句 OwlAgent 问候）。
 */
const EDGE_PREVIEW_SAMPLES: Record<string, string> = {
  en: "Hi, I'm OwlAgent, your AI assistant. I'm happy to read this out for you.",
  ja: 'こんにちは、AIアシスタントのOwlAgentです。この文章を読み上げます。',
  ko: '안녕하세요, AI 비서 OwlAgent입니다. 이 글을 읽어 드릴게요.',
  fr: 'Bonjour, je suis OwlAgent, votre assistant IA. Je vais vous lire ce texte.',
  de: 'Hallo, ich bin OwlAgent, Ihr KI-Assistent. Ich lese Ihnen diesen Text vor.',
  es: 'Hola, soy OwlAgent, tu asistente de IA. Voy a leerte este texto.',
};

/**
 * 按选中的微软嗓音语言挑一句试听示例：中文（或没选＝默认晓晓）用传入的中文默认句；备了母语示例的语种用母语；
 * 其余语种回退英语（远比拿中文喂外语嗓音自然）。纯函数、零依赖，便于门禁真跑。
 */
export function edgePreviewSample(voiceId: string | null | undefined, zhDefault: string): string {
  const base = String(voiceId || '').split('-')[0].toLowerCase();
  if (!base || base === 'zh') return zhDefault; // 中文或没选：用面板既有的中文示例（一处中文示例，不重复）
  return EDGE_PREVIEW_SAMPLES[base] || EDGE_PREVIEW_SAMPLES.en;
}

/**
 * 朗读实际消息时按「这段文字的语言」自动挑一个匹配语种的微软嗓音（仅在用户没手动指定嗓音、走默认时生效）。
 * 拿中文的晓晓去念整段英文/日文，口音重、不自然；这里让英文邮件用英文嗓音念、日文用日文嗓音念。
 * **只认脚本能确凿判定的语种**（日文假名/韩文谚文/俄文西里尔/拉丁字母）：拉丁字母一律当英语——法德西等无法靠
 * 字母可靠区分，宁可用英语也绝不硬猜写错语种（与试听示例同一条克制原则）。中文或识别不出＝返回 undefined，
 * 交后端用默认晓晓念。每个语种只挑一个多年稳定存在的标准 Edge 嗓音；万一挑的嗓音不存在，后端合成失败也会
 * 照旧退回浏览器嗓音兜底、绝不哑火。纯函数、零 DOM 依赖，便于门禁 tsx 直接真跑。
 */
const EDGE_AUTO_VOICE_BY_LANG: Record<string, string> = {
  en: 'en-US-AriaNeural',
  ja: 'ja-JP-NanamiNeural',
  ko: 'ko-KR-SunHiNeural',
  ru: 'ru-RU-SvetlanaNeural',
};

/**
 * 按脚本判定一段文字的主要语种：日文（假名）/韩文（谚文）/俄文（西里尔）/英语（拉丁占优）/中文（其余含汉字）。
 * 规则刻意保守：有假名即判日文、有谚文即判韩文（哪怕汉字更多）；其余按占多数的脚本判，个别外文词不影响主判；
 * 字母太少（信号不足）返回空串。返回 base 语言码（zh/en/ja/ko/ru）或空串。
 *
 * 关键：拉丁要按「词」计、不按「字母」计——一个汉字是一个字、一个英文词却是五六个字母，若拿字母数跟汉字数直接比，
 * 一句中文里夹两三个英文名/术语（"对比 ChatGPT 和 Claude 的表现"·#628）字母数就压过汉字数、被误判成英语，恰恰违背
 * "个别外文词不影响主判"。故拿「汉字数 vs 拉丁词数」比：一个英文名只算一票。且不对称——中文嗓音念夹带的英文没问题、
 * 英文嗓音念中文会糊，拿不准时偏中文（cjk >= 拉丁词数即判中文）。西里尔沿用字母数（俄文没有这种"整词嵌入"场景）。
 */
export function detectSpeechLang(text: string): string {
  const s = String(text || '');
  let cjk = 0;
  let kana = 0;
  let hangul = 0;
  let cyrillic = 0;
  let latin = 0; // 拉丁字母数（仅用于和西里尔比、判 en/ru）
  let latinWords = 0; // 拉丁「词」数（连续字母算一词）——用于和汉字数比，防个别英文词按字母数虚增压过中文
  let prevLatin = false;
  for (const ch of s) {
    const c = ch.codePointAt(0) || 0;
    const isLatin = (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
    if ((c >= 0x3040 && c <= 0x30ff) || (c >= 0x31f0 && c <= 0x31ff))
      kana++; // 平假名/片假名（日文独有的强信号）
    else if (c >= 0xac00 && c <= 0xd7a3) hangul++; // 谚文（韩文）
    else if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3400 && c <= 0x4dbf)) cjk++; // 汉字
    else if (c >= 0x0400 && c <= 0x04ff) cyrillic++; // 西里尔（俄文等）
    else if (isLatin) latin++; // 拉丁字母
    if (isLatin && !prevLatin) latinWords++; // 一段连续拉丁字母的开头＝新的一个"词"
    prevLatin = isLatin;
  }
  if (kana > 0) return 'ja'; // 有假名＝日文（哪怕汉字更多）
  if (hangul > 0) return 'ko'; // 有谚文＝韩文
  const letters = cjk + cyrillic + latin;
  if (letters < 2) return ''; // 字母太少、信号不足，别乱判
  if (cjk > 0 && cjk >= latinWords && cjk >= cyrillic) return 'zh'; // 汉字数≥拉丁词数（个别英文名只算一票）＝中文；拿不准偏中文
  if (cyrillic > latin) return 'ru';
  return 'en'; // 拉丁占优＝一律当英语（不硬猜法德西）
}

/** 朗读一段文字该用的微软嗓音（仅用户没手动选嗓音时）：按内容语言自动挑；中文/识别不出返回 undefined（后端用默认晓晓）。 */
export function autoEdgeVoiceForText(text: string): string | undefined {
  const lang = detectSpeechLang(text);
  if (!lang || lang === 'zh') return undefined;
  return EDGE_AUTO_VOICE_BY_LANG[lang];
}

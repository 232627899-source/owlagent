/**
 * 麦克风语音输入·静音/杂音「英文口水词」幻觉过滤（用户 2026-07-08）。
 *
 * 现象：用户用麦克风说中文，输入框里却老蹦出 “The. Yeah. The. The. The. I. Yeah. I. Okay.”
 * 这些他根本没说的英文。
 *
 * 根因：语音识别模型（本机 SenseVoice 以 language=auto 跑，以及云端识别）对「几乎没有人声」的
 * 碎音频段有已知的「凭空吐口水词」行为——把背景噪声/换气/静音硬认成英文的 the/yeah/okay/I…。
 * 边录边切段时，能量 VAD 再严也挡不干净所有残余杂音段，这类段一旦送去识别就会被模型编出词来。
 *
 * 从根源处理：这是「模型对非语音输入的确定性幻觉」，落点就该在「识别结果」这道关上做确定性判定——
 * 一段结果若「不含任何中日韩文字，且整段只由已知英文口水词/纯标点组成」→ 判为幻觉，清空当作没听清。
 *   - 含中文（哪怕一个汉字）           → 原样保留，绝不动真话；
 *   - 含真正的英文实词（meeting/price/hello world…非口水词）→ 保留，绝不误伤正常英文听写；
 *   - 只有「纯英文口水词 + 标点」的整段    → 丢弃。
 *
 * 纯函数、零依赖、可被后端门禁真跑。只作用于「麦克风语音输入」那一路（/api/chat/asr），
 * 不碰「音频文件转文字」（那里英文实词/口水词都可能是用户真要的内容，绝不过滤）。
 */

/** 已知的英文口水词/常见静音幻觉词（全小写）：冠词、代词、常见语气词，以及 Whisper 系臭名昭著的
 *  “thank you for watching / please subscribe” 家族。只有「整段全是这些词」时才判幻觉，故收得略宽也安全。 */
const FILLER = new Set<string>([
  // 冠词 / 代词 / 最常见的静音幻觉主角（用户截图里就是这些）
  'the', 'a', 'an', 'i', 'you', 'he', 'she', 'it', 'we', 'they', 'me', 'my', 'your', 'his', 'her',
  // 语气词 / 应答词
  'yeah', 'yea', 'yes', 'no', 'ok', 'okay', 'oh', 'ah', 'uh', 'um', 'umm', 'uhh', 'hmm', 'hm', 'mm',
  'mhm', 'huh', 'er', 'erm', 'eh', 'ha', 'haha', 'hey', 'hi', 'hello',
  // 常与幻觉粘连的高频虚词
  'so', 'and', 'but', 'well', 'right', 'like', 'just', 'now', 'then', 'here', 'there', 'this', 'that',
  'is', 'am', 'are', 'was', 'were', 'be', 'to', 'of', 'for', 'on', 'in', 'at', 'do', 'did', 'not',
  // Whisper 系静音幻觉里最常整句蹦出来的“片尾语”
  'thank', 'thanks', 'thankyou', 'please', 'subscribe', 'bye', 'byebye', 'goodbye',
  'watching', 'video', 'channel', 'like', 'comment', 'share',
]);

/** 一段识别结果是否「就是静音/杂音幻觉」（应当当作没听清丢掉）。空串不算幻觉（交给上游按「空」处理）。 */
export function isAsrHallucination(text: string): boolean {
  const t = (text || '').trim();
  if (!t) return false;
  // 含任意中日韩文字 → 一定是真话，绝不判幻觉（哪怕后面粘了个英文口水词，也保守保留整段）。
  if (/[㐀-鿿぀-ヿ가-힯ｦ-ﾟ]/.test(t)) return false;
  // 拆出所有「字母词」（含撇号，如 i'm）；没有任何字母 → 纯标点/符号段（“.” “。” “?”…）也算幻觉噪声。
  const tokens = t.toLowerCase().match(/[a-z]+(?:'[a-z]+)?/g);
  if (!tokens || tokens.length === 0) {
    return /^[\s.,。，、!?！？…·:：;；'"“”‘’\-—~()（）[\]{}]+$/.test(t);
  }
  // 整段每个词都是口水词 → 幻觉；只要有一个真正的实词（meeting/price…）就保留整段。
  return tokens.every((w) => FILLER.has(w.replace(/'/g, '')) || FILLER.has(w));
}

/** 清洗一段识别结果：判为幻觉就返回空串（前端据此当「没听清」丢弃），否则返回去空白后的原文。 */
export function cleanAsrText(text: string): string {
  return isAsrHallucination(text) ? '' : (text || '').trim();
}

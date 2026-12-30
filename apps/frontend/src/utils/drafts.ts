// 每个对话各自记住「没发完的草稿」——纯函数版（可被后端回归门禁直接 import 跑，不依赖浏览器/Vue）。
//
// 背景：以前草稿是"整个账号一条全局草稿"，你在 A 对话里打了半句没发、点开 B 对话，那半句会跟着跑进 B 的
// 输入框，既乱又可能误发到 B 里去。这里把草稿改成"按对话分表"：{ [对话id]: 草稿 }，切对话时各回各的。
//
// 本文件只管"这张表怎么读/写/修剪"这套纯逻辑；真正的 localStorage 存取、和输入区/附件的联动放在 ChatHome.vue。

/** 一条草稿：待发送的文字 + 已上传的音视频/文本附件（只存小 URL 与已抽好的文字，绝不存大图/大文件 base64）。 */
export interface DraftPayload {
  input?: string;
  atts?: Array<{ name?: string; mime?: string; kind?: string; mediaUrl?: string; text?: string; durationSec?: number }>;
}

// 草稿表最多留多少条（防"总是留着半句不发"长年累积把本地库撑大）。够用即可、不必多——
// 现实里同时挂着没发的草稿也就一两个；超过就先淘汰"最久没动过的那条"（按插入顺序，最近动过的排在末尾）。
export const MAX_DRAFTS = 50;

/** 单条旧数据损坏时只略过无效字段，避免整份草稿表都无法恢复。 */
export function normalizeDraft(value: unknown): DraftPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const { input, atts } = value as DraftPayload;
  const draft: DraftPayload = {};
  if (typeof input === 'string') draft.input = input;
  if (Array.isArray(atts)) {
    draft.atts = atts.filter((a) =>
      a && (a.name == null || typeof a.name === 'string') && (a.mime == null || typeof a.mime === 'string') &&
      ((a.kind === 'text' && typeof a.text === 'string' && a.text.length > 0) ||
       (a.kind === 'media' && typeof a.mediaUrl === 'string' && a.mediaUrl.length > 0)));
  }
  return draft;
}

/** 这条草稿是不是"空的"（没文字也没附件）——空草稿不落库、并把它从表里删掉。 */
export function isEmptyDraft(d: DraftPayload | null | undefined): boolean {
  if (!d) return true;
  const hasText = !!(d.input && d.input.trim());
  const hasAtts = !!(d.atts && d.atts.length);
  return !hasText && !hasAtts;
}

/** 只比较可持久化的字段，忽略属性顺序、未保存的文件和上传进度。 */
export function sameDraftPayload(a: DraftPayload, b: DraftPayload): boolean {
  if ((a.input || '') !== (b.input || '')) return false;
  const left = a.atts || [], right = b.atts || [];
  return left.length === right.length && left.every((x, i) => {
    const y = right[i];
    return x.name === y.name && x.mime === y.mime && x.kind === y.kind && x.text === y.text &&
      x.mediaUrl === y.mediaUrl && x.durationSec === y.durationSec;
  });
}

/**
 * 解析 localStorage 里存的草稿表。容错优先：
 *  - 坏 JSON / 非对象 → 空表；
 *  - 旧的"全局单条草稿"格式 { input, atts }（没有按对话分表）→ 一律丢弃（升级那一下最多丢一条临时草稿，不影响后续）；
 *  - 新格式 { [对话id]: { input, atts } } → 只认"值是对象且带 input/atts 形状"的条目，顺手滤掉空草稿。
 */
export function parseDraftMap(raw: string | null | undefined): Record<string, DraftPayload> {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw) as unknown;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out: Record<string, DraftPayload> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      // 旧单条格式的 obj.input 是字符串、obj.atts 是数组——都过不了下面这道"值必须是带 input/atts 的对象"，自然被丢弃。
      const d = normalizeDraft(v);
      if (k && k !== '__proto__' && !isEmptyDraft(d)) out[k] = d;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 在草稿表里设某个对话的草稿：
 *  - 空草稿 → 删掉该对话的条目（发出后/清空后即不再占位）；
 *  - 非空 → 先删再插，让"刚动过的对话"排到末尾；超过上限就从头（最久没动的）淘汰。
 * 返回一张新表（不改入参），便于测试与推理。
 */
export function setDraftIn(map: Record<string, DraftPayload>, convId: string, d: DraftPayload): Record<string, DraftPayload> {
  const out: Record<string, DraftPayload> = { ...map };
  if (!convId) return out; // 没有对话 id（如刚启动 currentId 还是空）→ 不落草稿，避免存到空键上串号
  delete out[convId];
  if (isEmptyDraft(d)) return out; // 空 → 就是"删掉这条"
  out[convId] = { input: d.input, atts: d.atts };
  const keys = Object.keys(out);
  if (keys.length > MAX_DRAFTS) {
    for (const k of keys.slice(0, keys.length - MAX_DRAFTS)) delete out[k];
  }
  return out;
}

/** 取某个对话的草稿（没有/空 → 返回空草稿 {}）。 */
export function getDraftIn(map: Record<string, DraftPayload>, convId: string): DraftPayload {
  const d = convId ? map[convId] : undefined;
  return d && !isEmptyDraft(d) ? { input: d.input, atts: d.atts } : {};
}

/**
 * 一条草稿的"一眼预览"——给左侧对话列表标"草稿：…"用。
 * 有文字＝取一行文字（折空白、超 60 字省略）；只有附件＝说"N 个附件"或直接给附件名；都没有＝空串（不显示标记）。
 */
export function draftPreview(d: DraftPayload | null | undefined): string {
  if (!d) return '';
  const t = (d.input || '').replace(/\s+/g, ' ').trim();
  if (t) return t.length > 60 ? t.slice(0, 60) + '…' : t;
  const atts = d.atts || [];
  if (atts.length) {
    const first = (atts[0]?.name || '').trim();
    if (atts.length === 1) return first || '附件';
    return `${atts.length} 个附件`;
  }
  return '';
}

/**
 * 删对话时把它们没发完的草稿一并清掉：对话都没了，草稿不该再赖在存储里
 * （也免得占着上限把还活着对话的草稿挤出去）。没有一条命中就原样返回，避免多余写盘。
 */
export function dropDraftsIn(map: Record<string, DraftPayload>, ids: string[]): Record<string, DraftPayload> {
  if (!ids || !ids.length) return map;
  const drop = new Set(ids);
  let changed = false;
  const out: Record<string, DraftPayload> = {};
  for (const [k, v] of Object.entries(map)) {
    if (drop.has(k)) {
      changed = true;
      continue;
    }
    out[k] = v;
  }
  return changed ? out : map;
}

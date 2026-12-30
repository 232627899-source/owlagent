/**
 * PPT 在线编辑「页内直接编辑」的纯逻辑（零 DOM/pinia·可离线自验）。
 *
 * 用户 2026-07-10：不要把编辑和显示分开——像 PowerPoint 那样「点哪个字就在哪儿改」。
 * 引擎渲染时给页标题 / 底部小结的文字框盖了出身记号（src='title' / 'takeaway'），预览把带记号的框做成可编辑；
 * 用户在框里改完（失焦提交）→ 这两个纯函数：①把「读到的原始文本」规整成单行、②告诉调用方该改页对象的哪个字段，
 * 从而与右侧表单编辑写进**同一个字段**（同一逻辑只留一处：页内改＝表单改，绝不各写各的、绝不误改别的框）。
 *
 * 用户 2026-07-10（外部/老 PPT 直接编辑）：引擎给**任意** PPT 的每个文字框都盖了稳定句柄——owl 记号（自研 PPT）
 * 或 'shape:{shape_id}'（外部/老 PPT）。下面另有一套「按框写回真 pptx」的纯函数（pptShapeHandleOfSrc / 多行规整 /
 * 逐段保样式重建 paras）：外部 PPT 直接在预览上点字改，改动按 shape_id 精确写回**那一个**框、保留原样式，
 * 预览与原件分毫不差（不走大纲重渲、不动版式背景图片）。
 */
import type { PptParaLine } from '../api/chat.js';

/**
 * 页内可编辑文本框「点的是谁」——把引擎盖的出身记号解析成**写回目标**：
 *   · title / takeaway            → { kind:'field', field }：写回**页对象**的单值字段（页标题 / 底部小结）。
 *   · cover_title / cover_subtitle → { kind:'deck', field }：写回**整份 PPT**的标题 / 副标题（封面大标题/副标题，非某内容页字段）。
 *   · bullet:{k}                  → { kind:'bullet', seq:k }：写回该页第 k 条正文要点（k＝**非空要点里的第几条**·0基·下面 nthNonEmptyBulletIndex 换成真实数组下标）。
 * 认不得（含 undefined/null/陌生值 / bullet: 后非纯数字 / 负号）一律返回 null（绝不误改·§5g 认不得就不动）。
 * 与引擎 pptlayout._src_of 的产出严格对齐：src 只可能是 'title'/'takeaway'/'cover_title'/'cover_subtitle'/'bullet:{纯数字}'。
 */
export type PptEditTarget =
  | { kind: 'field'; field: 'title' | 'takeaway' }
  | { kind: 'deck'; field: 'title' | 'subtitle' }
  | { kind: 'bullet'; seq: number };

export function pptEditTargetOfSrc(src: string | undefined | null): PptEditTarget | null {
  if (src === 'title' || src === 'takeaway') return { kind: 'field', field: src };
  // 封面大标题/副标题：写回整份 PPT 的 title/subtitle（封面是在线编辑默认落点页，不接它「点封面没反应」）。
  if (src === 'cover_title') return { kind: 'deck', field: 'title' };
  if (src === 'cover_subtitle') return { kind: 'deck', field: 'subtitle' };
  if (typeof src === 'string' && src.startsWith('bullet:')) {
    const rest = src.slice(7);
    // 只认纯数字（镜像引擎 src[7:].isdigit()）：'bullet:'(空)/'bullet:-1'/'bullet:x'/'bullet:1.5'/'bullet: 1'(带空格) 之类非纯数字一律不认、返回 null（认不得就不动）。
    if (/^\d+$/.test(rest)) {
      const seq = Number.parseInt(rest, 10);
      if (Number.isInteger(seq) && seq >= 0) return { kind: 'bullet', seq };
    }
  }
  return null;
}

/** 可编辑文本框的出身记号 → 页对象**单值字段名**（标题 / 小结）。要点类（bullet:{k}）与认不得的一律返回 null（沿用旧调用方口径·单一解析源 pptEditTargetOfSrc）。 */
export function pptEditFieldOfSrc(src: string | undefined | null): 'title' | 'takeaway' | null {
  const t = pptEditTargetOfSrc(src);
  return t && t.kind === 'field' ? t.field : null;
}

/**
 * 把「第 seq 条**非空**正文要点」换算成 bullets 数组里的真实下标（找不到 / 越界返回 -1，绝不误落别条）。
 * 为何按「非空」计数：引擎 pages_to_markdown **跳过空文字要点**再交 _parse_outline 逐条落 _src——故盖在框上的 k
 * ＝该页**非空要点里的第 k 条**（0基·与右侧表单 page_bullet_formats 同一套折叠/跳空口径·同一逻辑只留一处）。
 * 前端 bullets 数组可能夹着用户刚加还没填字的空条；这里按同样规则跳空，让「页内点第 k 条」精确对到表单里同一条。
 */
export function nthNonEmptyBulletIndex(
  bullets: ReadonlyArray<{ text?: string | null } | string | null | undefined> | null | undefined,
  seq: number,
): number {
  if (!Array.isArray(bullets) || !Number.isInteger(seq) || seq < 0) return -1;
  let count = 0;
  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i];
    const text = typeof b === 'string' ? b : b && typeof b.text === 'string' ? b.text : '';
    if (text.trim() !== '') {
      if (count === seq) return i;
      count += 1;
    }
  }
  return -1;
}

/**
 * 把 contenteditable 里读到的原始文本，规整成能写回表单同一字段的「单行」值。
 * contenteditable 里用户可能敲回车、或浏览器/粘贴塞进换行与不换行空格——但标题 / 小结在表单里是单行 input，
 * 故：不换行空格(U+00A0)→普通空格、回车换行→空格、连续空白折成一个、去首尾空白；保证「页内改」与「表单改」值一致。
 */
export function normalizePptEditText(raw: string | null | undefined): string {
  return (raw || '')
    .replace(/ /g, ' ') // 不换行空格（复制粘贴/contenteditable 常带）→普通空格
    .replace(/[\r\n]+/g, ' ') // 回车/换行→空格（标题、小结是单行，不容多行）
    .replace(/[ \t\f\v]+/g, ' ') // 连续空白折成一个（避免与成品单行观感不一致）
    .trim();
}

/* ─────────────── 外部/老 PPT「按框直接写回真 pptx」的纯函数（与引擎 pptwrite 严格配对） ───────────────
 * 外部 PPT 的每个文字框都带 'shape:{shape_id}' 句柄。在线编辑对这类 PPT 走**直接编辑模式**：
 *   · 预览就是**直读原件**（分毫不差·不重渲）；
 *   · 点框改字 → 只更新这一个框的文字（客户端就地重排 paras、所见即所得），并按 (页序, shape_id) 记一条待写回；
 *   · 「另存为」把累积的待写回一次性交引擎 apply_text_edits，写进真 pptx（保留原样式、其余分毫不动）。
 * 这三个纯函数负责：解析 shape 句柄、把多行文本规整成写回文本、按原段落样式重建 paras（与引擎逐段保样式同口径）。 */

/**
 * 外部/老 PPT 文字框的「按框写回」句柄：'shape:{shape_id}' → { sid }。
 * 只认「shape: + 纯数字」（镜像引擎 shape_id 为整数）；owl 记号（title/takeaway/bullet…，走大纲重渲）与认不得的
 * 一律返回 null——直接编辑模式只按 shape_id 精确写回那一个框，绝不误认、绝不误改（§5g 认不得就不动）。
 */
export function pptShapeHandleOfSrc(src: string | undefined | null): { sid: number } | null {
  if (typeof src !== 'string' || !src.startsWith('shape:')) return null;
  const rest = src.slice(6);
  if (/^\d+$/.test(rest)) {
    const sid = Number.parseInt(rest, 10);
    if (Number.isInteger(sid) && sid >= 0) return { sid };
  }
  return null;
}

/**
 * 把 contenteditable 读到的原始「多行」文本规整成「按框写回」的文本（外部 PPT 文字框天然多段，回车＝换行不提交）：
 *   · 不换行空格(U+00A0)→普通空格（复制粘贴/contenteditable 常带）；
 *   · \r\n / \r → \n（统一换行，与引擎 _normalize_lines 同口径）；
 *   · 去掉**尾部**多余换行（contenteditable 末尾常自动留空行，免每次编辑就凭空多长一个空段）。
 * 保留行内空格与**中间**空行（外部 PPT 本就可能有空段）；幂等（对已规整串再规整＝原串），故预览与写回用同一串必然一致。
 */
export function normalizePptMultilineText(raw: string | null | undefined): string {
  return (raw || '')
    .replace(/ /g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/\n+$/, '');
}

/**
 * 按「原段落样式」把一段新文本重建成 paras（多行→多段），逐段沿用原段落的对齐/行距 + 首个 run 的样式（字号/加粗/颜色/字体）——
 * 与引擎 pptwrite._replace_text_frame_keep_format **同口径**（换文字不换脸），故客户端就地重排出的预览＝引擎写回后的成品。
 * 规则：新行数 > 原段数时，多出来的行沿用**最后一段**样式；原本没有段落（空框）时回落一份中性样式；空文本→[空段]＝清空该框。
 * 只取首 run 样式代表整段（镜像引擎「首 run 的 rPr 套整段」），不试图逐 run 还原（那样与写回不一致、反而漂移）。
 */
export function rebuildParasWithText(
  oldParas: ReadonlyArray<PptParaLine> | null | undefined,
  text: string,
): PptParaLine[] {
  const lines = normalizePptMultilineText(text).split('\n'); // '' → ['']（清空＝一个空段）
  const tmpl: PptParaLine[] = Array.isArray(oldParas) && oldParas.length ? (oldParas as PptParaLine[]) : [];
  const fallback: PptParaLine = { align: 'left', runs: [{ t: '', sz: null, bold: false, color: null }] };
  return lines.map((line, i) => {
    const base = tmpl[i] ?? tmpl[tmpl.length - 1] ?? fallback;
    const firstRun = base.runs && base.runs.length ? base.runs[0] : fallback.runs[0];
    const para: PptParaLine = {
      align: base.align ?? 'left',
      runs: [
        {
          t: line,
          sz: firstRun.sz ?? null,
          bold: !!firstRun.bold,
          color: firstRun.color ?? null,
          ...(firstRun.font ? { font: firstRun.font } : {}),
        },
      ],
    };
    if (typeof base.ls === 'number') para.ls = base.ls;
    if (typeof base.lsPt === 'number') para.lsPt = base.lsPt;
    return para;
  });
}

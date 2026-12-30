// 「发我微信」时，从当前对话里挑出**到底把哪几份产物发出去**的那段选择逻辑——发错＝把不该发的文件发给了某个人。
//
// 从对话主视图（ChatHome.vue）抽出：本仓约定「纯逻辑归 utils、并真跑校验」（同 contrast / friendlyError / speakfeed 等）。
// 这段既关体验又**关安全**：它决定「发我微信」那一下，究竟把 PPT、表格、Word、PDF、图片、视频里的**哪一份/哪几份**投给对方——
// 选错就是把别的对话的文档、或不该外发的产物，实打实地发到了某个人手里。规则有四条、且**命中即止（顺序即语义）**：
// 先看点没点类型/扩展名 → 再看说没说「都/全部」→ 再看点没点名 → 都不沾才兜底发最近一份。这类「层层匹配、顺序敏感」的
// 逻辑此前单独留在视图里、没有任何自动体检——谁哪天把某条规则的关键词或先后顺序悄悄动一下（比如把「兜底最近一份」提到
// 「点名匹配」前面、或漏掉「PPT和表格」要多份一起发那条修过的坑），这个安全相关的坑就可能无声复发、无人察觉。
// 归拢到这里后即可真跑钉死（后端回归门禁 tsx 直接 import 它）。纯计算、无副作用、与任何界面/网络/状态无关。

/**
 * 一条对话消息里、本挑选逻辑真正会读到的字段（结构化最小切片；ChatHome.vue 的 ViewMessage 可直接传入）。
 * 只读 role/content 与 AI 产物三类（docs/images/videos），刻意不牵扯视图里其它一大堆运行态字段。
 */
export type WechatMsg = {
  role: string;
  content: string;
  /** AI 直接生成的可下载文档（一键直生）。 */
  docs?: Array<{ url?: string; name?: string; ext?: string }>;
  /** AI 生成/看图产出的图片（同源磁盘 URL 以 '/' 开头才收）。 */
  images?: string[];
  /** AI 生成的视频（make_video）同源 URL。 */
  videos?: string[];
};

/** 「发我微信」意图（与后端 SEND_TO_WECHAT_RE 同义）。 */
export const SEND_TO_WECHAT_RE =
  /(?:发(?:送)?|推送?|转发?)(?:到|去|给|至)?(?:我的?)?微信|微信发(?:给|我)/;

/** 把 GenDoc 的扩展名归一成 pptx/xlsx/docx/pdf（ext 缺失时从文件名尾巴兜底取）。 */
export function normDocExt(ext?: string, name?: string): string {
  let e = (ext || '').toLowerCase().replace(/^\./, '');
  if (!e && name) {
    const m = /\.([a-z0-9]+)\s*$/i.exec(name);
    if (m) e = m[1].toLowerCase();
  }
  if (e === 'ppt') e = 'pptx';
  if (e === 'xls') e = 'xlsx';
  if (e === 'doc') e = 'docx';
  return e;
}

/**
 * 「发我微信」时，从**当前对话**挑出**要发的产物清单**（支持多份、按类型/扩展名/点名精确选）——
 * 让后端逐份精确投递。规则（命中即止）：
 *  ① 点了类型/扩展名（PPT/幻灯、表格/excel/.xlsx、Word/.docx、PDF、图片）：每种类型取最近一份；
 *     点了多种（"PPT和表格"）→ **多份一起发**（修用户踩坑：以前只发最新那一份、漏发其它）。
 *  ② 说"都/全部/一起/两个…" → 本对话所有产物全发。
 *  ③ 点了名（基名，如"把XX报告发我微信"）→ 文档里按名匹配最近一份。
 *  ④ 都没命中 → 发最近一份产物（图片或文档谁新发谁）。
 * 非该意图 / 本对话无产物 → 返回 []，后端按旧逻辑兜底。
 * 只收**同源磁盘 URL**（/api/media/…）的图片；onSend 已先 normalizeImagesToDisk 把新图落盘换链，base64 不漏发。
 */
export function recentWechatTargets(msgs: WechatMsg[], text: string): { url: string; name: string }[] {
  // 转 PDF 也要把当前对话里的原文件交给后端，不能从整个账号挑最近的文件。
  const convert = /(?:转换?|转成|转为|转化成?|做成|改成|导出|存成|存为|另存为)[^。\n]{0,5}pdf/i.test(text);
  if (!convert && !SEND_TO_WECHAT_RE.test(text)) return [];
  if (/不要发|不要发送|别发|不发微信|怎么发|如何发|不要执行/.test(text) && !convert) return [];
  type Prod = { url: string; name: string; kind: 'doc' | 'image'; ext: string };
  const prods: Prod[] = [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role !== 'assistant') continue;
    if (m.docs?.length) {
      for (let j = m.docs.length - 1; j >= 0; j--) {
        const d = m.docs[j];
        if (d?.url) prods.push({ url: d.url, name: d.name || '', kind: 'doc', ext: normDocExt(d.ext, d.name) });
      }
    }
    if (m.images?.length) {
      let title = '';
      for (let k = i - 1; k >= 0; k--) {
        if (msgs[k].role === 'user' && msgs[k].content?.trim()) {
          title = msgs[k].content.trim().replace(/\s+/g, ' ').slice(0, 24);
          break;
        }
      }
      for (let j = m.images.length - 1; j >= 0; j--) {
        const src = m.images[j];
        if (typeof src === 'string' && src.startsWith('/')) {
          prods.push({ url: src, name: title || '图片', kind: 'image', ext: 'image' });
        }
      }
    }
    // 生成的视频也是产物（作 .mp4 文件发，走与文档同一条已验证的"文件直发"路径）。
    if (m.videos?.length) {
      let vtitle = '';
      for (let k = i - 1; k >= 0; k--) {
        if (msgs[k].role === 'user' && msgs[k].content?.trim()) {
          vtitle = msgs[k].content.trim().replace(/\s+/g, ' ').slice(0, 24);
          break;
        }
      }
      for (let j = m.videos.length - 1; j >= 0; j--) {
        const src = m.videos[j];
        if (typeof src === 'string' && src.startsWith('/')) {
          prods.push({ url: src, name: (vtitle || '视频') + '.mp4', kind: 'doc', ext: 'mp4' });
        }
      }
    }
  }
  if (!prods.length) return [];
  const dedup = (arr: { url: string; name: string }[]) => {
    const seen = new Set<string>();
    const out: { url: string; name: string }[] = [];
    for (const x of arr) if (!seen.has(x.url)) { seen.add(x.url); out.push(x); }
    return out;
  };

  // ① 点了哪些类型（扩展名/类型词；CJK 旁不用 \b，直接子串更稳）。
  const t = text.toLowerCase();
  const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  const docs = prods.filter(p => p.name && p.kind === 'doc');
  const title = (s: string) => norm(s).replace(/\.[a-z0-9]+$/, '');
  const docExt = /\.(?:docx?|pptx?|xlsx?|pdf|csv|txt|md|mp4)\b/i;
  const item = (p: Prod) => ({ url: p.url, name: p.name });
  const quoted = [...text.matchAll(/[《「“"]([^》」”"\n]+)[》」”"]/g)].map(m => norm(m[1]));
  if (quoted.length) {
    const named = quoted.map(n => docs.find(p => norm(p.name) === n || title(p.name) === n));
    if (named.some(Boolean) || quoted.some(n => docExt.test(n))) {
      return named.every((p): p is Prod => !!p) ? dedup(named.map(item)) : [];
    }
  }
  // 点了文件名时先按名称匹配，未命中绝不换成另一份同后缀文件。
  if (docExt.test(t)) {
    const names = norm(text).replace(SEND_TO_WECHAT_RE, ' ').replace(/^(?:(?:请|帮我|麻烦你?|把|将|和|与|还有|这份|那份|文件|文档|刚才|的|给我|发给我)\s*)+/, '');
    const pending = names.split(/[、，,；;]+|(?<=\.[a-z0-9]{2,5})(?:和|与|跟|以及)/i).filter(s => docExt.test(s));
    const selected = pending.map(s => docs.find(p => {
      const file = norm(p.name);
      return s.startsWith(file) && !docExt.test(s.slice(file.length));
    }));
    return selected.every((p): p is Prod => !!p) ? dedup(selected.map(item)) : [];
  }
  if (convert) {
    const ppt = prods.find(p => p.ext === 'pptx');
    return ppt ? [item(ppt)] : [];
  }
  const wanted: string[] = [];
  const want = (x: string) => { if (!wanted.includes(x)) wanted.push(x); };
  if (/\.pptx?|ppt|幻灯|演示文稿|演示稿/.test(t)) want('pptx');
  if (/\.xlsx?|excel|电子表格|表格/.test(t)) want('xlsx');
  if (/\.docx?|word/.test(t)) want('docx');
  if (/\.pdf|pdf/.test(t)) want('pdf');
  if (/图片|照片|图像|配图|这张图|那张图/.test(t)) want('image');
  if (/视频|短片|影片/.test(t)) want('mp4');
  if (wanted.length) {
    const out: { url: string; name: string }[] = [];
    for (const ty of wanted) {
      const p = prods.find((x) => x.ext === ty); // prods 已 新→旧：每种类型取最近一份
      if (p) out.push({ url: p.url, name: p.name });
    }
    const ded = dedup(out);
    return ded.length === wanted.length ? ded : [];
    // 点了类型但本对话没有这种产物 → 落空，继续往下兜底
  }

  // ② "都/全部/一起/两个…" → 全发。
  if (/都|全部|所有|一起|分别|两个|三个|这些|那些/.test(text)) {
    return dedup(prods.map((p) => ({ url: p.url, name: p.name })));
  }

  // ③ 点名（基名）匹配——仅文档。
  const candidate = text
    .replace(SEND_TO_WECHAT_RE, ' ')
    .replace(/把|将|帮我|请你?|这个|那个|这份|那份|刚刚|刚才|刚|最近|上面|上方|文档|文件|图片?|发给我|一下|也|和|与|跟/g, ' ')
    .replace(/\s+/g, '')
    .trim();
  if (candidate.length >= 2) {
    for (const p of prods) {
      if (p.kind !== 'doc') continue;
      const dn = norm(p.name);
      if (dn && (dn.includes(norm(candidate)) || norm(candidate).includes(dn))) {
        return [{ url: p.url, name: p.name }];
      }
    }
  }

  // ④ 兜底：最近一份。
  if (candidate.length >= 2 && !/^(?:刚做的|做好的|刚做好的|刚生成的|生成的|刚生成|上一份|一份|产物|成果|附件|那个|这次的|它们|给我|吧|了|[，,。！!])+$/.test(candidate)) return [];
  return [item(prods[0])];
}

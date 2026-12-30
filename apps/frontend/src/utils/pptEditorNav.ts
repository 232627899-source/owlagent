/**
 * PPT 在线编辑「键盘翻页」的纯逻辑（零 DOM 框架依赖·可离线自验）。
 *
 * 用户「继续优化 PPT·在线编辑」：左侧缩略图此前只能鼠标点选、放映态早有方向键翻页，唯独**编辑态**下想一页页看/改只能一直点鼠标。
 * 这里给编辑器补上「方向键 / PageUp·PageDown / Home·End 走幻灯片」——和放映态同款手感。铁律：**绝不抢正在编辑文字时的方向键**
 * （光标在 contenteditable / 输入框里时方向键要留给挪光标），所以把「焦点在不在可编辑处」判定与「算下一张下标」都抽成纯函数、逐条钉死。
 */

/**
 * 事件目标是否落在「正在编辑文字」的元素里（input / textarea / select，或 contenteditable 开着的元素）。
 * 是＝方向键要留给文字光标，绝不抢来翻页。点在内部文本节点 / 内联 span 上时 target 可能是子元素，故**向上逐层找**：
 * 任一祖先是可编辑的就算在编辑（contenteditable 会向下继承，向上找才能命中真正开着它的那层）。
 * 纯属性 duck-typing（不依赖 instanceof HTMLElement），好让门禁用轻量假节点真跑这套走查。
 */
export function isEditableTarget(el: unknown): boolean {
  let n = el as { nodeType?: number; tagName?: string; getAttribute?: (k: string) => string | null; parentNode?: unknown } | null;
  let hops = 0;
  while (n && typeof n === 'object' && hops < 200) {
    if (n.nodeType === 1) {
      const tag = String(n.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
      const ce = typeof n.getAttribute === 'function' ? n.getAttribute('contenteditable') : null;
      // 属性在（含 ""＝裸 contenteditable、"true"、"plaintext-only"）且不是 "false"/"inherit" → 可编辑
      if (ce != null && ce !== 'false' && ce !== 'inherit') return true;
    }
    n = (n.parentNode || null) as typeof n;
    hops++;
  }
  return false;
}

/**
 * 是不是「撤销」组合键：Ctrl+Z（Windows）/ ⌘+Z（Mac）。**必须排除 Shift 与 Alt**——
 * Ctrl+Shift+Z / ⌘+Shift+Z 归「重做」(见 isRedoKey)、绝不能把它也当撤销（那会二次撤销、把用户刚撤的又撤没）；Alt 另有意思。
 * 纯读事件的几个布尔位＋键名，好让门禁拿轻量假事件真跑；调用方据此决定是否接管这次 Ctrl/⌘+Z。
 */
export function isUndoKey(ev: { key?: string; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean } | null | undefined): boolean {
  if (!ev) return false;
  if (!ev.ctrlKey && !ev.metaKey) return false; // 必须按住 Ctrl（Win）或 ⌘（Mac）
  if (ev.shiftKey || ev.altKey) return false; // Shift＝重做（归 isRedoKey）、Alt＝别的意思，都不是撤销
  return String(ev.key || '').toLowerCase() === 'z';
}

/**
 * 是不是「重做」组合键：跨平台认两套——**Ctrl+Shift+Z / ⌘+Shift+Z**（Mac 及通用）与 **Ctrl+Y / ⌘+Y**（Windows 习惯）。
 * 必须排除 Alt。与 isUndoKey 互斥：Ctrl+Z（不带 Shift）只归撤销、Ctrl+Shift+Z 只归重做，绝不重叠（否则一次按键两处都接管、乱套）。
 * 纯读事件的几个布尔位＋键名，好让门禁拿轻量假事件真跑；调用方据此决定是否接管这次重做。
 */
export function isRedoKey(ev: { key?: string; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean } | null | undefined): boolean {
  if (!ev) return false;
  if (!ev.ctrlKey && !ev.metaKey) return false; // 必须按住 Ctrl（Win）或 ⌘（Mac）
  if (ev.altKey) return false; // Alt 另有意思，不是重做
  const k = String(ev.key || '').toLowerCase();
  if (ev.shiftKey) return k === 'z'; // Ctrl/⌘+Shift+Z＝重做（通用/Mac）
  return k === 'y'; // Ctrl/⌘+Y＝重做（Windows 习惯·不带 Shift）
}

/**
 * 是不是「保存 / 另存为」组合键：Ctrl+S（Windows）/ ⌘+S（Mac）。同样排除 Shift（⌘+Shift+S＝浏览器另存网页、不是我们的存）与 Alt。
 * 与撤销不同：**保存在「正改文字」时也照存**——文本框里没有「原生保存」（浏览器 Ctrl+S 只会弹「保存网页」对话框、纯属打扰），
 * 故调用方接住它就 preventDefault 掉那个对话框、直接触发面板的「另存为」，无论光标在不在文字里。
 */
export function isSaveKey(ev: { key?: string; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean } | null | undefined): boolean {
  if (!ev) return false;
  if (!ev.ctrlKey && !ev.metaKey) return false; // 必须按住 Ctrl（Win）或 ⌘（Mac）
  if (ev.shiftKey || ev.altKey) return false; // Shift＝浏览器另存网页、Alt＝别的意思，都不是我们的保存
  return String(ev.key || '').toLowerCase() === 's';
}

/**
 * 是不是「复制此页」组合键：Ctrl+D（Windows）/ ⌘+D（Mac）——「复制此页」按钮的键盘版。同样排除 Shift（⌘+Shift+D 另有意思）与 Alt。
 * 与 isSaveKey 同族：Ctrl/⌘+D 在浏览器里默认＝「收藏此页」，而在线编辑器是全屏模态、收藏它没意义，也没有值得留给文本框的原生用途，
 * 故连改文字时也照样「认得出」（是否真去复制、要不要打断编辑，由调用方按上下文决定）；调用方接住它 preventDefault 掉那个收藏对话框。
 */
export function isDuplicateKey(ev: { key?: string; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean } | null | undefined): boolean {
  if (!ev) return false;
  if (!ev.ctrlKey && !ev.metaKey) return false; // 必须按住 Ctrl（Win）或 ⌘（Mac）
  if (ev.shiftKey || ev.altKey) return false; // Shift / Alt 另有意思，都不是复制
  return String(ev.key || '').toLowerCase() === 'd';
}

/** 一次按键的「整页上移 / 下移」意图；不认的键返回 null。 */
export type MovePageIntent = 'up' | 'down' | null;

/**
 * 是不是「把当前页上移 / 下移一位」组合键：Alt+↑＝上移、Alt+↓＝下移——「上移 / 下移」按钮的键盘版
 * （非破坏·可撤销·和按钮同一条 moveSlide 路径）。**必须只按 Alt**：夹了 Ctrl/⌘/Shift 都另有含义，绝不当移页。
 * 选 Alt+↑/↓ 是因为它俩在浏览器里**没有默认动作**（不像 Alt+←/→＝后退 / 前进会把人带离编辑器），拿来移页最稳、不抢系统键。
 * 纯读事件的几个布尔位＋键名，好让门禁拿轻量假事件真跑；返回 'up' | 'down' | null（调用方据此决定是否接管这次按键）。
 */
export function movePageIntentOf(
  ev: { key?: string; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } | null | undefined,
): MovePageIntent {
  if (!ev) return null;
  if (!ev.altKey) return null; // 必须按住 Alt
  if (ev.ctrlKey || ev.metaKey || ev.shiftKey) return null; // 夹别的修饰键＝另有含义，不移页
  if (ev.key === 'ArrowUp') return 'up';
  if (ev.key === 'ArrowDown') return 'down';
  return null;
}

/** 一次按键的翻页意图；不认的键返回 null（调用方据此 return、不 preventDefault、把键留给浏览器）。 */
export type NavIntent = 'prev' | 'next' | 'first' | 'last' | null;

/** 把键名归一成翻页意图：↑/←/PageUp＝上一张，↓/→/PageDown＝下一张，Home/End＝首/末张，其余＝null。 */
export function navIntentOf(key: string): NavIntent {
  switch (key) {
    case 'ArrowUp':
    case 'ArrowLeft':
    case 'PageUp':
      return 'prev';
    case 'ArrowDown':
    case 'ArrowRight':
    case 'PageDown':
      return 'next';
    case 'Home':
      return 'first';
    case 'End':
      return 'last';
    default:
      return null;
  }
}

/**
 * 在 [0, total) 上按意图算「下一张幻灯片下标」：越界夹住、到顶再上 / 到底再下就停在原地（返回夹好的 cur）。
 * total<=0（没页可选）返回 -1。intent 为 null 时原样返回夹好的 cur（不动）。
 */
export function nextSlideIndex(cur: number, total: number, intent: NavIntent): number {
  if (total <= 0) return -1;
  const c = Math.min(Math.max(0, cur), total - 1);
  switch (intent) {
    case 'prev':
      return Math.max(0, c - 1);
    case 'next':
      return Math.min(total - 1, c + 1);
    case 'first':
      return 0;
    case 'last':
      return total - 1;
    default:
      return c;
  }
}

/**
 * 关闭守卫的问句（T172）：能数清改了几处就报数字；数不清（进了大纲重渲态、按框计数已不适用）就如实说
 * 「有未另存的改动」——绝不瞎报个 0 处，也绝不为了句式整齐编个数。
 */
export function unsavedNoteText(
  directEditCount: number,
  ui: (text: string, args?: readonly number[]) => string = text => text.replace('{0}', String(directEditCount)),
): string {
  if (directEditCount === 1) return ui('有 1 处改动未另存');
  return directEditCount > 0 ? ui('有 {0} 处改动未另存', [directEditCount]) : ui('有未另存的改动');
}

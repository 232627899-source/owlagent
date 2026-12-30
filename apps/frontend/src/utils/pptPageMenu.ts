import { ui as uiText } from '../i18n/ui.js';
/**
 * PPT 在线编辑「右键缩略图弹出的页面菜单」纯逻辑（零 DOM/框架依赖·可离线自验）。
 *
 * 用户「继续优化 PPT·在线编辑」：原先「新增一页 / 上移 / 下移 / 复制此页 / 删除此页」挤成大预览下方一整排按钮，占地方也不够直观。
 * 改成「右击左侧任意一张缩略图就地弹出这些动作」——想对哪页动手就右击哪页，菜单各项按那页的处境自动亮 / 灰。这里把两件纯计算钉死：
 *   ① buildPageMenu：给定「这张页的处境」，算出菜单该列哪几项、每项亮不亮、要不要标红（删除）、配什么快捷键提示、底部要不要来一行灰字说明；
 *   ② clampMenuPos：把「鼠标点开的位置」夹进可视窗口内，靠右 / 靠下点开时不至于让菜单探出屏幕、被裁掉点不着。
 * 都是纯函数（同输入恒同输出、绝不摸 window/DOM），好让后端门禁拿轻量假数据真跑走查；组件只管「据结果渲染 + 点了哪项走哪条既有路径」。
 */

/** 菜单里一项动作的语义键（组件据此走 addSlide / moveSlide / duplicateSlide / deleteSlide / 删或恢复目录页 / 改封面排版 既有路径）。 */
export type PageMenuAction =
  | 'add' | 'up' | 'down' | 'duplicate' | 'delete' | 'delete-toc' | 'restore-toc'
  | 'cover-left' | 'cover-center' | 'cover-right'; // 封面排版三选（用户 2026-07-12「第一页可以更改三个排版」）

/** 右击的这张缩略图是什么角色页（引擎逐页角色 role → 菜单据此列不同动作）。content＝可编辑内容页；其余三种由系统自动排。 */
export type PptPageKind = 'cover' | 'toc' | 'content' | 'closing';

/** 菜单里的一项。 */
export interface PageMenuItem {
  /** 动作语义键。 */
  action: PageMenuAction;
  /** 按钮文字（人话）。 */
  label: string;
  /** 行首小图标字符。 */
  icon: string;
  /** 这项此刻能不能点（到顶的「上移」、独苗时的「删除」等要置灰）。 */
  enabled: boolean;
  /** 是不是「删除」这种要标红提示的危险项（可撤销、故只在悬停时亮红、不时时刺眼）。 */
  danger?: boolean;
  /** 键盘快捷键提示（如 Alt+↑、Ctrl+D），行尾灰字显示；没有就不显。 */
  kbd?: string;
  /** 是不是「当前已选中」项（如封面排版三选里此刻生效的那一档）——行尾打个勾、让用户一眼看清现在是哪种。 */
  active?: boolean;
}

/** 右击这张页时的「处境」——菜单各项亮不亮全看它。 */
export interface PageMenuCtx {
  /** 这份 PPT 支不支持整页增删重排：自研（重渲与原件一致）才支持；反解回来的已有 PPT 不支持（重排会偏离原件）→ 根本不弹菜单。 */
  canRedesign: boolean;
  /** 右击的这张是什么角色页：content＝可编辑内容页（给上移/下移/复制/删除）；cover/toc/closing 由系统自动排（各给不同动作）。 */
  pageKind: PptPageKind;
  /** 「上移」能不能点：内容页且不在首位。 */
  canMoveUp: boolean;
  /** 「下移」能不能点：内容页且不在末位。 */
  canMoveDown: boolean;
  /** 「删除此页」能不能点：内容页且删完仍至少留一张内容页（独苗禁删）。 */
  canDelete: boolean;
  /** 目录页当前是否已被删（用户 2026-07-12「目录页也可以删除」）：删了就在封面/结尾的菜单里给一条「恢复目录页」的回头路。 */
  tocRemoved: boolean;
  /** 封面当前排版（用户 2026-07-12「第一页可以更改三个排版：靠左/居中/靠右」）：右击封面时据此在三选里给当前档打勾。
   *  'auto'＝还没手选（引擎按背景重心自动判断·三档都不打勾）；left/center/right＝已显式选了某档。 */
  coverAlign: 'auto' | 'left' | 'center' | 'right';
}

/** 一次 buildPageMenu 的结果：要列的项 + 底部可选的一行灰字说明（空串＝不显）。 */
export interface PageMenuResult {
  items: PageMenuItem[];
  note: string;
}

/**
 * 按「这张页的处境」算菜单内容。规则：
 *   · 不支持整页重排（!canRedesign）＝返回空菜单（组件据此干脆不弹·反解的已有 PPT 没有整页增删能力）；
 *   · 支持时「新增一页」恒在、恒可点（封面 / 目录 / 结尾选着也能加、落到末张内容页后）；
 *   · 右击的是内容页＝再给「上移 / 下移 / 复制此页 / 删除此页」，各按 canMoveUp/canMoveDown/canDelete 亮灰，删除标红；
 *   · 右击的是目录页＝给「新增一页 + 删除目录页」（用户 2026-07-12「目录页也可以删除」·删了就不再生成目录页·可从封面菜单恢复）；
 *   · 右击的是封面＝给「新增一页 + 封面靠左 / 居中 / 靠右三选」（用户 2026-07-12「第一页可以更改三个排版」·当前档打勾）；
 *   · 右击的是结尾＝只给「新增一页」；封面 / 结尾在目录页已删时再给一条「恢复目录页」当回头路，底部一行灰字点明其余动作选中内容页才有。
 */
export function buildPageMenu(ctx: PageMenuCtx): PageMenuResult {
  if (!ctx.canRedesign) return { items: [], note: '' }; // 反解的已有 PPT：无整页增删能力，压根不弹菜单

  const add: PageMenuItem = { action: 'add', label: uiText('新增一页'), icon: '＋', enabled: true };

  if (ctx.pageKind === 'content') {
    return {
      items: [
        add,
        { action: 'up', label: uiText('上移'), icon: '↑', enabled: ctx.canMoveUp, kbd: 'Alt+↑' },
        { action: 'down', label: uiText('下移'), icon: '↓', enabled: ctx.canMoveDown, kbd: 'Alt+↓' },
        { action: 'duplicate', label: uiText('复制此页'), icon: '⧉', enabled: true, kbd: 'Ctrl+D' },
        { action: 'delete', label: uiText('删除此页'), icon: '✕', enabled: ctx.canDelete, danger: true },
      ],
      note: '',
    };
  }

  if (ctx.pageKind === 'toc') {
    // 目录页：系统按 ≥2 节自动排，但用户要它也能删——删了这份就不再生成目录页、其余照旧（想找回可右击封面选「恢复目录页」）
    return {
      items: [
        add,
        { action: 'delete-toc', label: uiText('删除目录页'), icon: '✕', enabled: true, danger: true },
      ],
      note: uiText('删除后这份不再生成目录页；想找回可右击封面选「恢复目录页」。'),
    };
  }

  // 封面 / 结尾：由系统自动排、只能加页；封面另给「靠左/居中/靠右」三选（第一页排版·用户 2026-07-12）；
  // 目录页若已删，封面 / 结尾都再给一条「恢复目录页」的回头路（免得删了没法找回）。
  const items: PageMenuItem[] = [add];
  if (ctx.pageKind === 'cover') {
    // 封面排版三选：当前档打勾（coverAlign==='auto' 时三档都不打勾——还没手选、由引擎按背景重心自动判断）
    items.push(
      { action: 'cover-left', label: uiText('封面靠左'), icon: '⇤', enabled: true, active: ctx.coverAlign === 'left' },
      { action: 'cover-center', label: uiText('封面居中'), icon: '↔', enabled: true, active: ctx.coverAlign === 'center' },
      { action: 'cover-right', label: uiText('封面靠右'), icon: '⇥', enabled: true, active: ctx.coverAlign === 'right' },
    );
  }
  if (ctx.tocRemoved) items.push({ action: 'restore-toc', label: uiText('恢复目录页'), icon: '↺', enabled: true });
  return {
    items,
    note: uiText('封面 / 目录 / 结尾由系统自动排；选中一张内容页可上移 / 下移 / 复制 / 删除。'),
  };
}

/**
 * 把菜单左上角要放的位置（鼠标点开处 x/y）夹进可视窗口内：靠右点开时不让菜单右缘探出屏幕、靠下点开时不让下缘探出，
 * 始终留 margin 边距。菜单比窗口还大（极端小窗）时至少把左上角顶到 margin（宁可下缘出界也让菜单头部可点）。纯算术、不摸 DOM。
 * @param x,y   期望的菜单左上角（通常＝鼠标 clientX/clientY）
 * @param w,h   菜单宽 / 高（组件按项数估算传入）
 * @param vw,vh 视口宽 / 高（window.innerWidth/innerHeight）
 * @param margin 离视口边的最小留白（默认 8px）
 */
export function clampMenuPos(
  x: number,
  y: number,
  w: number,
  h: number,
  vw: number,
  vh: number,
  margin = 8,
): { x: number; y: number } {
  const maxX = Math.max(margin, vw - w - margin);
  const maxY = Math.max(margin, vh - h - margin);
  return {
    x: Math.min(Math.max(margin, x), maxX),
    y: Math.min(Math.max(margin, y), maxY),
  };
}

import { ui } from '../i18n/ui.js';
import { isImeEvent } from './panelStack';
import { nextTick, type Ref } from 'vue';

// 三处消息菜单都以实际宽高为准。下方放不下时优先向上展开，避免挡住点击处。
export function messageMenuPosition(
  point: { x: number; y: number },
  menu: { offsetWidth: number; offsetHeight: number },
  viewport: { clientWidth: number; clientHeight: number },
) {
  const gap = 8;
  const right = viewport.clientWidth - menu.offsetWidth - gap;
  const bottom = viewport.clientHeight - menu.offsetHeight - gap;
  const top = point.y <= bottom ? point.y : Math.min(point.y - menu.offsetHeight, bottom);
  return { x: Math.max(gap, Math.min(point.x, right)), y: Math.max(gap, top) };
}

/** 组件注入：bodyEl＝消息流容器、atBottom＝是否贴底（判自动跟滚）、可选 menu（右击菜单状态）与 send（草稿发送）。 */
export interface MsgStreamBodyDeps {
  bodyEl: Ref<HTMLElement | null>;
  atBottom: Ref<boolean>;
  menu?: Ref<{ x: number; y: number; id: string } | null>;
  send?: () => void | Promise<void>;
}

/** 建一台消息流本体控制器（通道记录/群聊房间各挂一台；模板照返回件接线）。 */
export function useMsgStreamBody(deps: MsgStreamBodyDeps) {
  const { bodyEl, atBottom, menu, send } = deps;
  /** 滚到底：非强制时只在已贴底才跟滚（用户翻上去看历史时不拽回来）。 */
  function scrollToBottom(force = false) {
    if (!force && !atBottom.value) return;
    nextTick(() => {
      const el = bodyEl.value;
      if (el) {
        el.scrollTop = el.scrollHeight;
        atBottom.value = true;
      }
    });
  }
  /** 滚动时维护「是否贴底」（距底 <80px 算贴底·新消息才自动跟滚）。 */
  function onBodyScroll() {
    const el = bodyEl.value;
    if (!el) return;
    atBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }
  /** 草稿回车发送（Shift+Enter 换行·输入法候选词确认回车不发送）。 */
  function onDraftKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey && !isImeEvent(e)) {
      e.preventDefault();
      void send?.();
    }
  }
  /** 关掉右击菜单。 */
  function closeMenu() {
    if (menu) menu.value = null;
  }
  // 保留点击坐标，由菜单按照渲染尺寸定位。
  function openMenu(e: MouseEvent, id: string) {
    if (!menu) return;
    e.preventDefault();
    menu.value = { x: e.clientX, y: e.clientY, id };
  }
  return { scrollToBottom, onBodyScroll, onDraftKeydown, closeMenu, openMenu };
}

/** 消息时间戳：今天只给「时:分」，跨天给「月-日 时:分」（通道记录/群聊消息气泡同款·2026-08-25 归一）。 */
export function fmtTs(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? hm : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

/** ★相对时间（口语化·与主对话同款）：1分钟内「刚刚」→N分钟前→N小时前→N天前→满30天给日期。
 *  2026-08-29 归一进 msgstream（此前通道视图与工作台子组件各持一份）。 */
export function relTs(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return ui('刚刚');
  if (diff < 3_600_000) return ui('{0} 分钟前', [Math.floor(diff / 60_000)]);
  if (diff < 86_400_000) return ui('{0} 小时前', [Math.floor(diff / 3_600_000)]);
  if (diff < 30 * 86_400_000) return ui('{0} 天前', [Math.floor(diff / 86_400_000)]);
  return fmtTs(ts);
}

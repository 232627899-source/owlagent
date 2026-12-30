// msgstream 消息流本体组合式（ChannelRecordsView/GroupChatRoom 双头归一）行为测试：
// fmtTs 时间戳（今天只给时分·跨天补月日）、scrollToBottom（非强制只在贴底才跟滚·强制必滚·滚完置贴底）、
// onBodyScroll（距底 <80px 算贴底）、onDraftKeydown（回车发送·Shift 换行·输入法候选词确认不发送）、closeMenu。
import { test } from 'node:test';
import assert from 'node:assert';
import { ref } from 'vue';
import { useMsgStreamBody, messageMenuPosition, fmtTs, relTs } from '../src/utils/msgstream';

test('fmtTs：今天只给「时:分」·跨天补「月-日」', () => {
  const today = fmtTs(Date.now());
  assert.ok(/^\d{2}:\d{2}$/.test(today), `今天应只给时分·实得 ${today}`);
  const older = fmtTs(Date.now() - 3 * 86400000);
  assert.ok(/^\d{2}-\d{2} \d{2}:\d{2}$/.test(older), `跨天应补月日·实得 ${older}`);
});

function mkBody(atBottomInit: boolean) {
  const el = { scrollTop: 0, scrollHeight: 1000, clientHeight: 300 };
  const bodyEl = ref<HTMLElement | null>(el as unknown as HTMLElement);
  const atBottom = ref(atBottomInit);
  const menu = ref<{ x: number; y: number; id: string } | null>({ x: 1, y: 2, id: 'm1' });
  let sent = 0;
  const ctl = useMsgStreamBody({ bodyEl, atBottom, menu, send: () => { sent++; } });
  return { el, atBottom, menu, ctl, sentCount: () => sent };
}

test('scrollToBottom：已贴底才跟滚·翻上去不拽回·force 必滚并置贴底', async () => {
  const a = mkBody(true);
  a.ctl.scrollToBottom();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(a.el.scrollTop, 1000, '贴底时跟滚到底');
  assert.equal(a.atBottom.value, true);

  const b = mkBody(false);
  b.ctl.scrollToBottom();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(b.el.scrollTop, 0, '用户翻上去了不拽回来');
  b.ctl.scrollToBottom(true);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(b.el.scrollTop, 1000, 'force 必滚');
  assert.equal(b.atBottom.value, true, '滚完置贴底');
});

test('onBodyScroll：距底 <80px 算贴底·否则不算', () => {
  const a = mkBody(false);
  a.el.scrollTop = 1000 - 300 - 79; // 距底 79
  a.ctl.onBodyScroll();
  assert.equal(a.atBottom.value, true, '距底 79 算贴底');
  a.el.scrollTop = 1000 - 300 - 81; // 距底 81
  a.ctl.onBodyScroll();
  assert.equal(a.atBottom.value, false, '距底 81 不算贴底');
});

test('onDraftKeydown：回车发送·Shift 换行不发·输入法候选词确认不发', () => {
  const a = mkBody(true);
  a.ctl.onDraftKeydown({ key: 'Enter', shiftKey: false, isComposing: false, preventDefault: () => {} } as KeyboardEvent);
  assert.equal(a.sentCount(), 1, '普通回车发送');
  a.ctl.onDraftKeydown({ key: 'Enter', shiftKey: true, isComposing: false, preventDefault: () => {} } as KeyboardEvent);
  assert.equal(a.sentCount(), 1, 'Shift+Enter 换行不发');
  a.ctl.onDraftKeydown({ key: 'Enter', shiftKey: false, isComposing: true, preventDefault: () => {} } as KeyboardEvent);
  a.ctl.onDraftKeydown({ key: 'Enter', shiftKey: false, isComposing: false, keyCode: 229, preventDefault: () => {} } as KeyboardEvent);
  assert.equal(a.sentCount(), 1, '输入法拼字途中回车不发');
  a.ctl.closeMenu();
  assert.equal(a.menu.value, null, 'closeMenu 关菜单');
});

test('openMenu 保留点击位置和消息 id，阻止原生菜单', () => {
  const a = mkBody(true);
  let prevented = 0;
  const preventDefault = () => { prevented++; };
  a.ctl.openMenu({ clientX: 100, clientY: 100, preventDefault } as MouseEvent, 'm9');
  assert.deepEqual(a.menu.value, { x: 100, y: 100, id: 'm9' });
  a.ctl.openMenu({ clientX: 950, clientY: 790, preventDefault } as MouseEvent, 'm10');
  assert.deepEqual(a.menu.value, { x: 950, y: 790, id: 'm10' });
  assert.equal(prevented, 2);
});

test('菜单按实际尺寸避开四边，触屏和桌面末项均可点击', () => {
  const view = { clientWidth: 1000, clientHeight: 800 };
  const point = { x: 950, y: 790 };
  const small = { offsetWidth: 150, offsetHeight: 56 };
  assert.deepEqual(messageMenuPosition({ x: 100, y: 100 }, small, view), { x: 100, y: 100 });
  assert.deepEqual(messageMenuPosition(point, small, view), { x: 842, y: 734 });
  assert.deepEqual(messageMenuPosition({ x: 1, y: 2 }, small, view), { x: 8, y: 8 });
  for (const offsetHeight of [156, 176, 195]) {
    const menu = { offsetWidth: 172, offsetHeight };
    for (const clientHeight of [320, 800]) {
      const pos = messageMenuPosition(point, menu, { ...view, clientHeight });
      assert.ok(pos.x + menu.offsetWidth <= view.clientWidth - 8 && pos.x >= 8);
      assert.ok(pos.y + offsetHeight <= clientHeight - 8 && pos.y >= 8);
    }
  }
});

// —— relTs（2026-08-29 第十三轮归一进 msgstream·通道视图与工作台子组件同源）：口语化相对时间 ——
test('relTs：刚刚→分钟前→小时前→天前→满30天回落日期', () => {
  const now = Date.now();
  assert.equal(relTs(now - 10_000), '刚刚', '10 秒前＝刚刚');
  assert.equal(relTs(now - 5 * 60_000), '5 分钟前', '5 分钟前');
  assert.equal(relTs(now - 3 * 3_600_000), '3 小时前', '3 小时前');
  assert.equal(relTs(now - 2 * 86_400_000), '2 天前', '2 天前');
  assert.equal(relTs(now - 40 * 86_400_000), fmtTs(now - 40 * 86_400_000), '满 30 天回落 fmtTs 日期');
});

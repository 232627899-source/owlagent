/** 拖出字幕、裁剪框或视频边缘后，松手仍属于原来的控件，避免意外点到背景播放器。 */
export function previewPointer(events: Window) {
  let abort: (() => void) | undefined;
  return {
    get active() { return !!abort; },
    cancel() { abort?.(); },
    begin(start: Pick<PointerEvent, 'button' | 'isPrimary' | 'currentTarget' | 'pointerId'>, move: (e: PointerEvent) => void, end: (e: PointerEvent) => void, rollback: () => void) {
      if (abort || start.button !== 0 || !start.isPrimary || !start.currentTarget) return;
      const el = start.currentTarget as Element;
      const id = start.pointerId;
      const controller = new AbortController();
      const options = { signal: controller.signal };
      const finish = (ev?: PointerEvent) => {
        if (ev && ev.pointerId !== id) return;
        controller.abort();
        abort = undefined;
        if (ev?.type === 'pointerup') end(ev);
        else rollback();
      };
      abort = () => finish();
      // 捕获由浏览器在抬起或取消后释放。提前释放会让合成 click 落到画布上。
      try {
        el.setPointerCapture?.(id);
      } catch {
        // 窗口失焦或指针已抬起。撤回本次预览，后续拖拽仍可正常开始。
        finish();
        return;
      }
      events.addEventListener('pointermove', e => { if (e.pointerId === id) move(e); }, options);
      events.addEventListener('pointerup', finish, options);
      events.addEventListener('pointercancel', finish, options);
      events.addEventListener('blur', abort, options);
      el.addEventListener('lostpointercapture', event => finish(event as PointerEvent), options);
    },
  };
}

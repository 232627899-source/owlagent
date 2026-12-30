import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewPointer } from '../src/utils/previewPointer';

function gesture(rejectFirst = false) {
  const host = new EventTarget();
  const log: string[] = [];
  const control = Object.assign(new EventTarget(), {
    setPointerCapture(id: number) {
      if (rejectFirst) {
        rejectFirst = false;
        throw new DOMException('Pointer is gone', 'NotFoundError');
      }
      log.push('capture' + id);
    },
  });
  const pointer = previewPointer(host as Window);
  const down = (pointerId = 1, button = 0, isPrimary = true) => pointer.begin(
    { pointerId, button, isPrimary, currentTarget: control },
    e => log.push('move' + e.pointerId), e => log.push('end' + e.pointerId), () => log.push('rollback'),
  );
  const send = (type: string, pointerId = 1) => {
    const target = type === 'lostpointercapture' ? control : host;
    target.dispatchEvent(Object.assign(new Event(type), { pointerId }));
  };
  return { log, pointer, down, send };
}

test('预览只接受主按键，拖出字幕或图片后仅由原指针落定一次', () => {
  const { log, down, send, pointer } = gesture();
  down(1, 2);
  down(2, 0, false);
  assert.equal(pointer.active, false);
  down();
  down(2);
  send('pointermove', 2);
  send('pointerup', 2);
  send('pointercancel', 2);
  send('lostpointercapture', 2);
  assert.equal(pointer.active, true);
  send('pointermove');
  send('pointerup');
  send('lostpointercapture');
  pointer.cancel();
  assert.equal(pointer.active, false);
  assert.deepEqual(log, ['capture1', 'move1', 'end1']);
});

test('捕获指针失败后撤回预览，下一次拖动仍然生效', () => {
  const { pointer, down, send, log } = gesture(true);
  down();
  assert.equal(pointer.active, false);
  down(2);
  send('pointerup', 2);
  assert.deepEqual(log, ['rollback', 'capture2', 'end2']);
});

for (const event of ['pointercancel', 'lostpointercapture', 'blur', 'unmount']) {
  test('预览取消时撤回本次拖拽并清理监听，允许下次操作 ' + event, () => {
    const { log, down, send, pointer } = gesture();
    down();
    send('pointermove');
    if (event === 'unmount') pointer.cancel();
    else send(event);
    send('pointermove');
    send('pointerup');
    assert.equal(pointer.active, false);
    down(2);
    send('pointerup', 2);
    assert.deepEqual(log, ['capture1', 'move1', 'rollback', 'capture2', 'end2']);
  });
}

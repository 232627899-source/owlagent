import { onScopeDispose, ref } from 'vue';

/**
 * 「已保存」这类过一会儿自己消失的提示。
 * 消失靠定时器，不靠动画：减少动效时没有淡出，提示照样看得见，也照样会收走。
 * 时长要比淡出动画长，否则淡出到一半就没了。
 */
export function useFlash(ms = 2200) {
  const flash = ref('');
  const flashKey = ref(0); // 换一个值，同样的文字也会重放动画
  let timer: ReturnType<typeof setTimeout> | undefined;
  function showFlash(msg: string): void {
    flash.value = msg;
    flashKey.value++;
    clearTimeout(timer);
    timer = setTimeout(() => { flash.value = ''; }, ms);
  }
  onScopeDispose(() => clearTimeout(timer));
  return { flash, flashKey, showFlash };
}

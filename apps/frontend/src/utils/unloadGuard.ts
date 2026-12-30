// 浏览器级「离开会丢东西」守卫的**唯一登记处**（T172·2026-09-05）。
// 由来：window.onbeforeunload 只有一个槽。录屏面板（正录着·录像还攒在内存里）与剪辑器（有没落盘的改动）
//   都要拦一道；谁直接赋值谁就把对方那只顶掉，再一摘就是**永久摘没**——正录着的人误按 Ctrl+W 整段丢。
// 故收成一处（改一处先摸全链）：按 key 登记/注销，**有人登记着就挂唯一一只 guard、最后一个注销才置 null**；
//   并且只摘自己挂的那只（第三方代码挂了别的就原样让给它，绝不霸占别人的槽）。
const holders = new Set<string>();
let mounted: ((e: BeforeUnloadEvent) => string) | null = null;

function guard(e: BeforeUnloadEvent): string {
  e.preventDefault();
  e.returnValue = ''; // 现代浏览器忽略自定义文案、只认「非空即拦」，弹自带的确认框
  return '';
}

/** 登记一个「现在不能悄悄离开」的理由（同 key 重复登记幂等）。 */
export function acquireUnloadGuard(key: string): void {
  holders.add(key);
  if (typeof window === 'undefined' || mounted) return;
  mounted = guard;
  window.onbeforeunload = guard;
}

/** 注销一个理由；**还有别人登记着就绝不摘**（这正是「录制守卫被剪辑器顶掉」那个坑的修法）。 */
export function releaseUnloadGuard(key: string): void {
  holders.delete(key);
  if (holders.size || typeof window === 'undefined') return;
  if (window.onbeforeunload === mounted) window.onbeforeunload = null; // 只摘自己挂的那只
  mounted = null;
}

/** 当前登记了哪些理由（供自检/离线测试查账）。 */
export function unloadGuardHolders(): string[] {
  return [...holders];
}

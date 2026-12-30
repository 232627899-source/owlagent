/**
 * 复制文本到剪贴板，兼容非安全上下文（局域网/云端 http 下 navigator.clipboard 为 undefined）。
 *
 * 优先用剪贴板 API；不可用或被拒时回退到隐藏 textarea + execCommand('copy')。
 * 返回是否成功——调用方据此决定是否给"已复制"反馈。
 *
 * 缘由：`navigator.clipboard?.writeText(x).then(...)` 在 http 下会抛
 * `Cannot read properties of undefined (reading 'then')`，复制不仅失败还报错；
 * 此处统一兜底，绝不让一次复制抛异常打断交互。
 */
export async function copyText(text: string): Promise<boolean> {
  const v = (text ?? '').toString();
  if (!v) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(v);
      return true;
    }
  } catch {
    /* 非安全上下文/无权限 → 走兜底 */
  }
  const ta = document.createElement('textarea');
  const active = document.activeElement as HTMLElement | null;
  try {
    ta.value = v;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    // 用 showModal() 打开的弹窗（设置等）会让外面的内容都选不中，要挂到弹窗里才复制得到。
    ([...document.querySelectorAll('dialog:modal')].pop() ?? document.body).appendChild(ta);
    ta.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    ta.remove();
    active?.focus({ preventScroll: true }); // 焦点还给刚才点的按钮
  }
}

/**
 * AI 回复里「代码块复制键」的统一点击处理——三处渲染面（主对话 ChatHome / 工作组群聊 GroupChatRoom /
 * 渠道记录 ChannelRecordsView）的 AI 气泡都把这个函数挂在 `@click` 上（事件委托：点到 .code-copy 才动，
 * 点正文/链接不干预）。读同块 <pre> 的纯文本复制，成功后按钮文字换成「✓ 已复制」+ 描边/文字闪绿（.done →
 * var(--ok)），1.5 秒后一起回弹。
 *
 * 为什么收成一处（§5g 从根源解决·「同一逻辑只留一处」）：这段此前在三个组件里各抄了一份，一模一样。
 * 抄多份就会各自漂移——群聊那份就曾漏掉「闪绿」只换文字、比另两处弱一截（后来单独补过）。补的是症状，
 * 病根是「同一段逻辑散落三处」。收成这一个共享函数后，复制反馈只有一处定义，再不会某处漏改而三处不一致。
 */
export function onCodeCopyClick(e: MouseEvent): void {
  const btn = (e.target as HTMLElement | null)?.closest('.code-copy') as HTMLElement | null;
  if (!btn) return; // 点的不是"复制代码"按钮（如正文里的链接）→ 不干预
  const pre = btn.closest('.code-block')?.querySelector('pre');
  const code = pre?.textContent ?? '';
  if (!code) return;
  void copyText(code).then((ok) => {
    if (!ok) return; // 剪贴板与兜底都不可用——静默，用户可改用整条"复制"
    const old = btn.textContent;
    btn.textContent = '✓ 已复制';
    btn.classList.add('done'); // 闪绿（.code-copy.done → var(--ok)），与三处的 .code-copy.done 样式配套
    setTimeout(() => {
      btn.textContent = old || '复制';
      btn.classList.remove('done');
    }, 1500);
  });
}

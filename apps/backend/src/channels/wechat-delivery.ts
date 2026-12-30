export function productSendFailText(kind: 'image' | 'file', fileName = ''): string {
  return `${kind === 'image' ? '图片' : `文件「${fileName}」`}已生成，但这次没能通过微信发出去。回我「重发」，我再发一次（网页端对话记录里也有这份）。`;
}

export type WechatSendFail = '' | 'network' | 'window' | 'auth' | 'other';

export function wechatSendFailKind(ret: number | undefined, errcode: number | undefined, authLike: boolean): WechatSendFail {
  if (authLike || errcode === -14 || ret === -14) return 'auth';
  if (ret === -2) return 'window';
  return 'other';
}

export function wechatPushFailText(kind: WechatSendFail): string {
  switch (kind) {
    case 'network':
      return '没推到微信——这台电脑这会儿连不上微信的服务器（网络问题，不是登录失效）。结果已存网页端「定时任务」；网络恢复后你在微信回一句「在」，我可补发。';
    case 'auth':
      return '没推到微信——微信这边的登录已失效（会话过期），需要到「外部通道」重新扫码登录。结果已存网页端「定时任务」。';
    case 'other':
      return '没推到微信——微信回了错误（原因没说清）。结果已存网页端「定时任务」；你在微信回一句「在」，我再补发一次试试。';
    default:
      return '没推到微信——多半你近 ~1 小时没在微信跟机器人说过话，微信"防打扰"暂时挡住了主动推送（非登录失效）。结果已存网页端「定时任务」；你在微信回一句「在」，我可补发。';
  }
}

export async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => finish();
    timer = setTimeout(finish, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

import { onBeforeUnmount, onMounted } from 'vue';

type Change = 'catalog' | 'chat' | 'roles' | 'reasoning';
type Update = { workspace: string; kind: Change };
const topic = 'owlagent:model-update';

// 各页面只交换变更通知，接收方按自己的登录状态从服务端重新读取，避免传递密钥、型号或配置。
export function useModelUpdates(workspace: () => string | undefined, receive: (kind: Change) => void) {
  let channel: BroadcastChannel | undefined;
  function handle(data: Update) {
    if (data?.workspace && data.workspace === workspace() && ['catalog', 'chat', 'roles', 'reasoning'].includes(data.kind)) receive(data.kind);
  }
  function storage(e: StorageEvent) {
    if (e.key !== topic || !e.newValue) return;
    try { handle(JSON.parse(e.newValue)); } catch { /* 忽略其他版本的事件 */ }
  }
  function local(e: Event) {
    const { sender, update } = (e as CustomEvent).detail;
    if (sender !== send) handle(update);
  }
  onMounted(() => {
    try {
      channel = new BroadcastChannel(topic);
      channel.onmessage = e => handle(e.data);
    } catch {
      window.addEventListener('storage', storage);
      window.addEventListener(topic, local);
    }
  });
  onBeforeUnmount(() => {
    channel?.close();
    channel = undefined;
    window.removeEventListener('storage', storage);
    window.removeEventListener(topic, local);
  });
  function send(kind: Change = 'catalog') {
    const key = workspace();
    if (!key) return;
    const update: Update = { workspace: key, kind };
    if (channel) return channel.postMessage(update);
    window.dispatchEvent(new CustomEvent(topic, { detail: { sender: send, update } }));
    try {
      localStorage.setItem(topic, JSON.stringify(update));
      localStorage.removeItem(topic);
    } catch { /* 存储不可用时仍保留本页同步 */ }
  }
  return send;
}

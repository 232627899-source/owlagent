import './styles/chat-messages.css'; // 共享消息样式（两视图同源·必须在此入口导入确保进产物）
import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import { router } from './router';
import { i18n } from './i18n';
import { restoreUiLocale, ui } from './i18n/ui';
import { vBackdropClose, vFocusLayer } from './directives/backdropClose';
import { installChunkRecovery } from './utils/chunkRecovery';
import { installDialogEsc } from './utils/nativeDialog';
import { installWindowDrag } from './utils/macShell';
import './styles/theme.css';
import './styles/surfaces.css';
import './styles/mac-window.css';

// 版本升级后旧标签页自愈（黑盒 OA-20260819-02）：懒加载 chunk 404 → 温和提示+只自动重载一次。尽早挂，赶在一切动态 import 之前。
installChunkRecovery();
// 原生弹窗开着时先收到 Esc，要赶在各面板挂监听之前装好。
installDialogEsc();
installWindowDrag();

const app = createApp(App);
app.config.globalProperties.$ui = ui;
const restoring = restoreUiLocale();
app.use(createPinia());
app.use(router);
app.use(i18n);
app.directive('backdrop-close', vBackdropClose);
app.directive('focus-layer', vFocusLayer);
// 路由与词典并行加载，优先用用户选定的语言绘制首屏。慢网或断网时仍可操作。
if (restoring) {
  let timer: number;
  const deadline = new Promise<void>(resolve => { timer = window.setTimeout(resolve, 450); });
  void Promise.race([restoring, deadline]).then(() => {
    window.clearTimeout(timer);
    app.mount('#app');
  });
} else app.mount('#app');

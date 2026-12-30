import { createRouter, createWebHashHistory, type RouteRecordRaw } from 'vue-router';
import LoginView from '../views/LoginView.vue';
import { isChunkLoadError, recoverFromChunkError } from '../utils/chunkRecovery';

// 哈希模式：便于在任意静态托管/便携环境下工作，无需服务端重写规则（11 篇）。
// 首屏可能落在对话主页或（云端强制登录时）登录页，二者保持同步；模型配置页绝非首屏，按需加载。
// ChatHome 是最大的业务视图，改为路由懒加载。登录页 / 新手引导不再被迫解析整套对话工作台，
// 本地已完成配置时由 App 在启动鉴权完成后预取同一 chunk，避免正常首页出现额外等待。
const routes: RouteRecordRaw[] = [
  { path: '/', name: 'home', component: () => import('../views/ChatHome.vue') },
  { path: '/setup', name: 'setup', component: () => import('../views/ModelSetup.vue') },
  { path: '/login', name: 'login', component: LoginView },
  // 地址栏里输了不存在的页面（如 #/settings）：跳回首页，别停在一片空背景上（2026-09-27 本机自检 F-21）
  { path: '/:pathMatch(.*)*', redirect: '/' },
];

export const router = createRouter({
  history: createWebHashHistory(),
  routes,
});

// 懒加载路由的 chunk 拉不到（升级后旧标签页撞 404）→ 走统一自愈（提示+只自动重载一次），绝不静默死在原页。
router.onError((err) => {
  if (isChunkLoadError(err)) recoverFromChunkError();
});

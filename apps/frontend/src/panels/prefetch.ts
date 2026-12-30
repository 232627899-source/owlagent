/**
 * 空闲预取清单（2026-10-20）。
 *
 * 单独一个文件而不是塞进 registry.ts：注册表那份文件会被「面板冒烟」当**面板清单**解析（按 key 逐条识别），
 * 预取项也带 key，混进去会让解析器把「技能预取」当成一个面板、把宿主关系搅乱（真机上就是这么红的）。
 *
 * 选的是最常被打开、chunk 较大的几块；顺序即预取顺序（每块之间间隔 300ms，不与首屏抢带宽）。
 */
import type { PrefetchTask } from '../utils/panelPrefetch';

export const PANEL_PREFETCH: PrefetchTask[] = [
  { key: 'settings', load: () => import('../components/SettingsPanel.vue') },
  { key: 'models', load: () => import('../components/ModelManager.vue') },
  { key: 'skills', load: () => import('../components/SkillsPanel.vue') },
  { key: 'files', load: () => import('../components/DeliverablesPanel.vue') },
  { key: 'knowledge', load: () => import('../components/KnowledgePanel.vue') },
  { key: 'cleanup', load: () => import('../components/CleanupPanel.vue') },
];

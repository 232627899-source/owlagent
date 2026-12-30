import { ui as uiText } from '../i18n/ui.js';
// RPA 面板·固定表与中文标签（2026-09-10 从 RpaPanel.vue 拆出·延续 utils/rpaformat 的路子）：
// 流程状态 / 运行状态 / 步骤状态 / 审计动作四张中文对照表、模块分类图标、成功条件与失败策略两张下拉表、
// 回放节奏三档、定时预设、通知渠道、AI 修复对照的字段表——全是**只读常量**，一个字都没改口径。
//
// 为什么单独成一份：这些表既在脚本里查（拼回执/报告文本），又在模板里直接渲染（下拉、图标、徽标文案），
// 散在四千行组件的各个角落时，改一处口径要满文件找。收成一份之后「同一逻辑只留一处真源」，
// 而且能被离线测试逐条钉住（比如 T130 补的 stopped/timeout 两档中文，缺了就在徽标里裸奔英文）。
// 组件侧 import 回去照原名用，模板写法一字未改。
import { ICONS } from './icons';

/** 流程状态 → 中文（流程卡徽标、状态筛选下拉）。 */
export const STATUS_LABEL: Record<string, string> = {
  get draft() { return uiText('草稿'); }, get testing() { return uiText('测试中'); }, get review() { return uiText('待复核'); }, get published() { return uiText('已发布'); }, get disabled() { return uiText('已停用'); }, get archived() { return uiText('已归档'); },
};

/** 运行状态中文标签（用户 2026-08-16 真机反馈：结果头部裸英文 succeeded）。 */
export const RUN_STATUS_LABEL: Record<string, string> = {
  get succeeded() { return uiText('成功'); }, get failed() { return uiText('失败'); }, get waiting() { return uiText('已暂停（等待人工）'); }, get running() { return uiText('运行中'); },
  // T130：停止/超时中断两种终态必须有中文——缺了就在徽标、历史列表、结果头部一路裸奔英文。
  // timeout ＝「连续无进展被看门狗中断」，它不是失败（已跑完的步骤都在账上），所以单列一档、不并进「失败」。
  get stopped() { return uiText('已停止'); }, get timeout() { return uiText('超时中断'); },
  get lost() { return uiText('没收到结果'); }, // 只有批量进度里用：连接断了，用户又没等它跑完
};

/** 单步状态 → 中文（逐步账、结果栏、对比表）。 */
export const STEP_STATUS_LABEL: Record<string, string> = {
  get succeeded() { return uiText('完成'); }, get failed() { return uiText('失败'); }, get waiting() { return uiText('等待人工'); }, get pending_check() { return uiText('待核对'); }, get verified() { return uiText('已核对'); }, get running() { return uiText('正在跑'); }, get skipped() { return uiText('已跳过（禁用）'); }, get stopped() { return uiText('已停止'); },
};

/** 审计动作 → 中文（操作记录·仅管理员可见）。 */
export const AUDIT_ACTION_LABEL: Record<string, string> = {
  get create() { return uiText('创建'); }, get update() { return uiText('更新'); }, get delete() { return uiText('删除'); }, get run() { return uiText('运行'); }, get 'dry-run'() { return uiText('干跑'); },
  get import() { return uiText('导入'); }, get 'save-template'() { return uiText('存模板'); }, get archive() { return uiText('归档'); }, get unarchive() { return uiText('恢复'); }, get instantiate() { return uiText('从模板建'); },
  get 'set-visibility'() { return uiText('改可见性'); },
};

// 分类图标（Finder 式视觉锚点——一眼认出是哪类能力）
export const CATEGORY_ICON: Record<string, string> = {
  '操作浏览器': ICONS.browser, '本机文件': ICONS.folder, '命令与桌面': ICONS.terminal, '控制流': ICONS.branch, 'AI 处理': ICONS.motion,
  '文档处理': ICONS.files, '知识库整理': ICONS.book, '媒体生成': ICONS.palette, '联网与检索': ICONS.search, '操作电脑与命令': ICONS.pointer,
};
/** 分类名 → 线条图标（用 v-html 放进页面，分类名只拿来查表）；没登记的一律回落通用拼图图标（绝不空着）。 */
export function catIcon(cat: string | undefined): string {
  return Object.hasOwn(CATEGORY_ICON, cat || '') ? CATEGORY_ICON[cat || ''] : ICONS.plugin;
}

/** 步骤「成功条件」下拉（与引擎 success_check 的键一一对应）。 */
export const CHECK_TYPES: Array<{ v: string; label: string }> = [
  { v: 'not_empty', get label() { return uiText('有内容就算成功'); } },
  { v: 'contains', get label() { return uiText('回执里包含指定词'); } },
  { v: 'equals', get label() { return uiText('回执完全等于指定词'); } },
  { v: 'regex', get label() { return uiText('回执匹配正则'); } },
];

/** 步骤「失败策略」下拉（与引擎 on_error 的键一一对应）。 */
export const ON_ERROR_TYPES: Array<{ v: string; label: string }> = [
  { v: 'retry', get label() { return uiText('失败自动重试（最多 3 次）'); } },
  { v: 'skip', get label() { return uiText('失败跳过继续'); } },
  { v: 'abort', get label() { return uiText('失败立即中止整个流程'); } },
  { v: 'wait_human', get label() { return uiText('失败暂停等人工处理'); } },
];

/** 回放节奏三档（存进流程 pacing_ms，引擎执行时照它在 desktop 动作之间留空档）。 */
export const PACING_OPTIONS: Array<{ ms: number; label: string; desc: string }> = [
  { ms: 0, get label() { return uiText('紧凑'); }, get desc() { return uiText('动作之间不停顿——最快，但真机上偶尔丢焦/丢键'); } },
  { ms: 300, get label() { return uiText('默认'); }, get desc() { return uiText('桌面动作之间留 0.3 秒——稳与快的平衡，推荐'); } },
  { ms: 1000, get label() { return uiText('稳'); }, get desc() { return uiText('桌面动作之间留 1 秒——老机器或容易丢焦的软件用它'); } },
];

/** 「定时执行」弹层的常用 cron 预设（点一下就填进输入框，不用背 cron 语法）。
 *  名字刻意保持组件里原来的小驼峰——模板直接渲染这张表，改名等于动模板。 */
export const schedulePresets: Array<{ label: string; cron: string }> = [
  { get label() { return uiText('每天早上 8 点'); }, cron: '0 8 * * *' },
  { get label() { return uiText('每 2 小时'); }, cron: '7 */2 * * *' },
  { get label() { return uiText('每 30 分钟'); }, cron: '*/30 * * * *' },
  { get label() { return uiText('工作日早上 9 点'); }, cron: '3 9 * * 1-5' },
];

/** 运行结果通知可选的外部渠道（发送走后端既有投递链路）。 */
export const NOTIFY_CHANNEL_OPTIONS = ['个人微信', '企业微信', '钉钉', '飞书'];

/** AI 修复草稿「原 / 新」逐字段对照要列哪几项（顺序即表格行序）。 */
export const FIELD_LABELS: Array<{ key: string; label: string }> = [
  { key: 'kind', get label() { return uiText('类型'); } },
  { key: 'locator', get label() { return uiText('定位器'); } },
  { key: 'params', get label() { return uiText('参数'); } },
  { key: 'risk', get label() { return uiText('风险级别'); } },
  { key: 'on_error', get label() { return uiText('失败策略'); } },
  { key: 'success_check', get label() { return uiText('成功判定'); } },
  { key: 'idempotency_key', get label() { return uiText('幂等键'); } },
];

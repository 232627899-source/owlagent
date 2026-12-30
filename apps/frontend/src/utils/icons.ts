/**
 * 统一的极简线性图标（单色 currentColor，24×24）。
 * 设计基调：安静极简、温暖，不走科幻 HUD 路线。用 v-html 注入，均为本地常量、无注入风险。
 */
const LINE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">';
/** 只包写死的图形，不许把用户或后端给的字传进来。 */
export const line = (body: string): string => `${LINE}${body}</svg>`;

export const ICONS: Record<string, string> = {
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m-5-5 5 5 5-5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 9a8.5 8.5 0 1 0 .2 5M20 4v5h-5"/></svg>',
  // 设置（齿轮）——右上角入口 + 工作区菜单
  gear: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
  // 退出登录（门框 + 向外的箭头）——云端版设置里的「退出登录」
  logout: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></svg>`,
  // 新对话（加号）
  new: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>`,
  // 对话（带文字行的对话气泡 —— 命令面板「对话」二级页入口，区别于外部通道的单气泡）
  chat: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9l-4 4v-4H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z"/><path d="M8 9h8M8 12h5"/></svg>`,
  // 图片（相框·山与太阳）——客户项目统计等产物计数
  image: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="M21 15l-5-5L5 19"/></svg>`,
  // 视频（播放窗）——客户项目统计等产物计数
  video: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10.5l5-3v9l-5-3z"/></svg>`,
  // 音频（音符）——用户分析统计等产物计数
  audio: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>`,
  // 历史会话（倒带 + 时钟）
  history: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v6h6"/><path d="M3.5 9a9 9 0 1 0 2.2-3.5L3 9"/><path d="M12 8v4.5l3.4 2"/></svg>`,
  // 模型（层叠）
  models: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 3 7.5l9 4.5 9-4.5L12 3Z"/><path d="m3 12 9 4.5L21 12"/><path d="m3 16.5 9 4.5 9-4.5"/></svg>`,
  // 用户（人）
  users: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3.5"/><path d="M4.5 20a7.5 7.5 0 0 1 15 0"/></svg>`,
  // 主题（半填充对比圆）
  theme: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" stroke="none"/></svg>`,
  // 浅色（太阳）
  light: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2.5M12 19.5V22M4.2 4.2 6 6M18 18l1.8 1.8M2 12h2.5M19.5 12H22M4.2 19.8 6 18M18 6l1.8-1.8"/></svg>`,
  // 深色（月亮）
  moon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 14.5A8.5 8.5 0 1 1 9.5 3.5a6.7 6.7 0 0 0 11 11z"/></svg>`,
  // 重命名（铅笔）
  edit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>`,
  // 删除（垃圾桶）
  trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v6M14 11v6"/></svg>`,
  // 收起（左箭头）
  sidebar: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3.5"/><path d="M9.5 4v16M5.8 8h1M5.8 11h1"/></svg>`,
  collapse: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 6l-6 6 6 6"/></svg>`,
  // 搜索（放大镜）——命令面板
  search: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>`,
  // 复制（两张叠放卡片）
  copy: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  // 命令面板入口（指令）
  command: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3a3 3 0 0 1 3 3v12a3 3 0 1 1-3-3h6a3 3 0 1 1-3 3V6a3 3 0 1 1 3 3H9a3 3 0 1 1-3-3 3 3 0 0 1 3-3z"/></svg>`,
  // 用量（柱状图）
  chart: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M8 17v-5M13 17V8M18 17v-9"/></svg>`,
  // 动效（闪烁星点）——标准动态效果
  motion: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.7 4.6L18.3 9.3l-4.6 1.7L12 15.6l-1.7-4.6L5.7 9.3l4.6-1.7z"/><path d="M18.5 13.5l.55 1.45 1.45.55-1.45.55L18.5 18l-.55-1.45L16.5 16l1.45-.55z"/></svg>`,
  // 减少动效（星点 + 斜杠，表示降到最小动效）
  motionReduce: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4l1.4 3.8L16.2 9.2l-3.8 1.4L11 14.4l-1.4-3.8L5.8 9.2l3.8-1.4z"/><path d="M4 20L20 4"/></svg>`,
  // 回到底部（向下箭头）
  down: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>`,
  // 回到顶部（向上箭头）
  up: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 15l6-6 6 6"/></svg>`,
  // 置顶（图钉）
  pin: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9.4 3.5h5.2l-.7 5.3 2.6 2.3v1.4H6.5v-1.4l2.6-2.3-.7-5.3z"/><path d="M12 12.5V20.5"/></svg>`,
  // 赞（大拇指向上）——回复反馈：有用
  thumbUp: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10.5V20H4.5a1 1 0 0 1-1-1v-7.5a1 1 0 0 1 1-1z"/><path d="M7 10.5l4.1-7a1.7 1.7 0 0 1 2.5 1.5V9.3h4.7a2 2 0 0 1 2 2.3l-1.1 6.6A2 2 0 0 1 18 20H7"/></svg>`,
  // 踩（大拇指向下）——回复反馈：不满意
  thumbDown: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M17 13.5V4h2.5a1 1 0 0 1 1 1v7.5a1 1 0 0 1-1 1z"/><path d="M17 13.5l-4.1 7a1.7 1.7 0 0 1-2.5-1.5V14.7H5.7a2 2 0 0 1-2-2.3l1.1-6.6A2 2 0 0 1 6.8 4H17"/></svg>`,
  files: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h6"/></svg>`,
  skill: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 4 14h6l-1 8 9-12h-6z"/></svg>`,
  palette: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a9 9 0 1 0 0 18c.83 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.24-.27-.39-.62-.39-1.01 0-.83.67-1.5 1.5-1.5H16a5 5 0 0 0 5-5c0-4.42-4.03-8-9-8z"/><circle cx="7.5" cy="12" r="1.05" fill="currentColor" stroke="none"/><circle cx="9.5" cy="7.8" r="1.05" fill="currentColor" stroke="none"/><circle cx="14.5" cy="7.8" r="1.05" fill="currentColor" stroke="none"/></svg>`,
  // 外部通道（对话气泡）——接入微信/企业微信等聊天平台
  channel: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-8.5 8.5 8.5 8.5 0 0 1-3.8-.9L3 21l1.9-5.7A8.38 8.38 0 0 1 4 11.5 8.5 8.5 0 0 1 12.5 3 8.38 8.38 0 0 1 21 11.5z"/></svg>`,
  // 插件（拼图块）——可扩展的能力包
  plugin: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3v2.4a1.6 1.6 0 0 0 3.2 0V3H17a1 1 0 0 1 1 1v3.8h-2.4a1.6 1.6 0 0 0 0 3.2H18V15a1 1 0 0 1-1 1h-3.8v-2.4a1.6 1.6 0 0 0-3.2 0V16H6a1 1 0 0 1-1-1v-3.8h2.4a1.6 1.6 0 0 0 0-3.2H5V4a1 1 0 0 1 1-1z"/></svg>`,
  translate: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5h12M9 2v3m3 0a16 16 0 0 1-9 12M6 9a16 16 0 0 0 5 6m1 6 4.5-12L21 21m-7.5-4h6"/></svg>',
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2 7V5a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2ZM2 10h20"/></svg>',
  collect: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 13V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8M8 7h8m-8 3h5M2 14h6l2 3h4l2-3h6v5a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 6.8V12l3.3 2.3"/></svg>',
  // 知识库（书本）
  book: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M19 17H6a2 2 0 0 0-2 2"/></svg>`,
  // MCP 服务（插头/连接）
  mcp: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 2v6M15 2v6M7 8h10v3a5 5 0 0 1-10 0z"/><path d="M12 16v6"/></svg>`,
  // 系统提醒（铃铛）——顶栏那颗「有没读过的提醒」的入口，点开直达「运行日志」里的系统提醒
  bell: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8.5a6 6 0 1 0-12 0c0 5-2 6.5-2 6.5h16s-2-1.5-2-6.5z"/><path d="M10.5 19a1.8 1.8 0 0 0 3 0"/></svg>`,
  // 运行日志（带文本行的文档）——查看引擎/后端运行日志、排障
  logs: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M8 13h8M8 17h5"/></svg>`,
  // 网关（堆叠的服务器机架 + 状态指示点）——各外部通道的网关运行状态总览
  gateway: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="6" rx="1.5"/><rect x="4" y="14" width="16" height="6" rx="1.5"/><path d="M8 7h.01M8 17h.01"/></svg>`,
  // 工作组（多人）——多个 AI 角色与人在同一房间协作
  group: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.2"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><path d="M16 5.2a3 3 0 0 1 0 5.8"/><path d="M17.5 14.2A5.2 5.2 0 0 1 20.5 19"/></svg>`,
  // AI 大数据·销售线索（放大镜 + 靶心）——按地区/行业查企业与销售线索（获客）
  leads: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.5" cy="10.5" r="6.5"/><circle cx="10.5" cy="10.5" r="2.6"/><path d="M10.5 1.8v2.4M10.5 16.8v2.4M1.8 10.5h2.4M16.8 10.5h2.4"/><path d="m20.5 20.5-4.2-4.2"/></svg>`,
  // 语音合成（喇叭 + 声波）——朗读嗓音/语速/音调配置（模块20）
  voice: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.5h3l4.5-3.6v12.2L7 14.5H4z"/><path d="M15.5 9a4 4 0 0 1 0 6"/><path d="M18 6.5a7.5 7.5 0 0 1 0 11"/></svg>`,
  // 内置浏览器（地球）——篇18§6 右侧实时画面入口
  browser: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14.5 14.5 0 0 1 0 18 14.5 14.5 0 0 1 0-18z"/></svg>`,
  // 专家模式（灯泡）——多模型会诊 / 循环深度思考，答前更审慎的思考
  expert: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6"/><path d="M10 21h4"/><path d="M12 3a6 6 0 0 0-3.5 10.9c.6.44 1 1.12 1 1.85V16h5v-.25c0-.73.4-1.41 1-1.85A6 6 0 0 0 12 3z"/></svg>`,
  // 录屏创作（场记板）——视频封面 / 背景海报 / 录音转字幕等 AI 编排
  studio: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="12.5" rx="1.6"/><path d="M3 12h18"/><path d="M8 8 5.5 12M13 8l-2.5 4M18 8l-2.5 4"/></svg>`,
  // 关闭（叉）——面板、弹窗、抽屉的关闭按钮都用这一枚
  close: line('<path d="M6 6l12 12M18 6 6 18"/>'),
  check: line('<path d="m5 12.5 4.6 4.6L19.5 7.2"/>'),
  scissors: line('<circle cx="6" cy="6.5" r="2.7"/><circle cx="6" cy="17.5" r="2.7"/><path d="M8.3 8 20.5 17M8.3 16 20.5 7"/>'),
  film: line('<rect x="3" y="4.5" width="18" height="15" rx="2.2"/><path d="M7.5 4.5v15M16.5 4.5v15M3 9.5h4.5M3 14.5h4.5M16.5 9.5H21M16.5 14.5H21"/>'),
  convert: line('<path d="M4.2 10A8 8 0 0 1 18.8 7.6M19.8 14A8 8 0 0 1 5.2 16.4"/><path d="M19.2 3.4v4.4h-4.4M4.8 20.6v-4.4h4.4"/>'),
  wave: line('<path d="M3 12h2.5L8 6.5l3.5 11 3.5-13 3 9.5 1-2H21"/>'),
  // 以下给工具列表、步骤状态和自动化模块用
  wrench: line('<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-8 8l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 8-8z"/>'),
  question: line('<circle cx="12" cy="12" r="9"/><path d="M9.3 9.4a2.8 2.8 0 0 1 5.4.9c0 1.9-2.7 2.3-2.7 4M12 17.2v.05"/>'),
  terminal: line('<rect x="3" y="4.5" width="18" height="15" rx="2.2"/><path d="m7 9 3 3-3 3M12.5 15H17"/>'),
  window: line('<rect x="3" y="4.5" width="18" height="15" rx="2.2"/><path d="M3 9.2h18M6.2 6.9h.01M8.8 6.9h.01"/>'),
  pointer: line('<path d="M5 4.5 19 10l-6 2.4L10.4 18z"/><path d="m13.5 13 5.5 5.5"/>'),
  target: line('<circle cx="12" cy="12" r="7.5"/><circle cx="12" cy="12" r="2.6"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>'),
  eye: line('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>'),
  cube: line('<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>'),
  branch: line('<path d="M3 12h5l4.5-6H20M8 12l4.5 6H20"/><path d="M17.2 3.2 20 6l-2.8 2.8M17.2 15.2 20 18l-2.8 2.8"/>'),
  link: line('<path d="M10 13.5a4 4 0 0 0 5.8.4l3-3a4 4 0 0 0-5.7-5.7l-1.4 1.4"/><path d="M14 10.5a4 4 0 0 0-5.8-.4l-3 3a4 4 0 0 0 5.7 5.7l1.4-1.4"/>'),
  todo: line('<path d="m3.5 6.7 1.8 1.8L8.8 5M3.5 16.7l1.8 1.8L8.8 15M12.5 7h8M12.5 17h8"/>'),
  play: line('<path d="M7.5 4.8v14.4L19 12z"/>'),
  skip: line('<path d="M6 5.5v13l9.5-6.5zM18.5 5.5v13"/>'),
  stop: line('<circle cx="12" cy="12" r="9"/><path d="M9.2 9.2h5.6v5.6H9.2z"/>'),
  warn: line('<path d="M10.4 4.3 2.7 17.6a1.9 1.9 0 0 0 1.6 2.8h15.4a1.9 1.9 0 0 0 1.6-2.8L13.6 4.3a1.9 1.9 0 0 0-3.2 0z"/><path d="M12 9.2v4.6M12 17v.05"/>'),
  slides: line('<path d="M3 4.5h18M4.5 4.5v11h15v-11M12 15.5v2.3M8.5 20.5l3.5-2.7 3.5 2.7"/><path d="M9 12v-1.5M12 12V8M15 12V9.5"/>'),
  star: line('<path d="m12 3.6 2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z"/>'),
};

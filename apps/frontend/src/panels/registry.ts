// 工具分类、工作区入口与全局搜索共用这份面板注册表。
import { ICONS } from '../utils/icons';
import { lazyView } from '../utils/lazyView';
import type { Component } from 'vue';

import type { SettingsSection } from '../utils/settingsNav';

export interface PanelPlugin {
  key: string;
  label: string;
  hint: string;
  icon: string;
  keywords: string;
  perm?: string; // auth.can 权限键；缺省＝人人可见；adminOnly 优先于它
  adminOnly?: boolean;
  route?: string;
  showKey?: string;
  tab?: { ref: 'memoryTab' | 'knowledgeTab'; value: string };
  group: SettingsSection;
  /** X-21（2026-09-12）：面板根元素选择器——缺省＝.overlay（绝大多数面板）；
   *   全屏页型面板（RPA=.rpa-page、实时翻译=.tl-mask）的根不是 .overlay，冒烟/审计量具据此认对「真打开了」。 */
  rootClass?: string;
  /** 组件型面板的懒加载组件（注册即挂载——模板循环只认有 component 的项）。 */
  component?: Component;
}

export const PANEL_PLUGINS: PanelPlugin[] = [
  { key: 'conversation', label: '对话', hint: '新建、导出或清空对话', group: 'chat', icon: ICONS.chat, keywords: 'conversation 对话 duihua 新对话 xinduihua 导出 daochu 清空 qingkong chat 会话 huihua 历史 聊天记录', perm: 'chat', showKey: 'showConversation' , component: lazyView(() => import('../components/ConversationPanel.vue')) },
  { key: 'settings', label: '设置', hint: '个人偏好、工作空间、连接与系统管理', group: 'display', icon: ICONS.gear, keywords: 'appearance 外观 waiguan 使用体验 shiyongtiyu settings 设置 shezhi 偏好 主题 zhuti 字号 大字 字体 ziti zihao font 动效 dongxiao 语音 yuyin 朗读 langdu 嗓音 快捷键 关于 about', perm: 'settings', showKey: 'showSettings' , component: lazyView(() => import('../components/SettingsPanel.vue')) },
  { key: 'models', label: '模型配置', hint: '添加服务商或切换模型', group: 'assistant', icon: ICONS.models, keywords: 'model 模型 服务商 api moxing 切换模型 模型设置', perm: 'models', showKey: 'showModels' , component: lazyView(() => import('../components/ModelManager.vue')) },
  { key: 'setup', label: '新手引导', hint: '逐步配置常用功能', group: 'assistant', icon: ICONS.gear, keywords: 'setup 引导 yinDao xinshou 新手 onboarding 向导 xiangdao 配置向导 五步 wubu 初始化', perm: 'models', route: '/setup' },
  { key: 'expert', label: '专家模式', hint: '多模型协作与深度思考', group: 'assistant', icon: ICONS.expert, keywords: 'expert 专家模式 zhuanjia 会诊 huizhen 多模型 duomoxing moa 深度思考 shendusikao 深思 recurrent 循环', perm: 'models', showKey: 'showExpert' , component: lazyView(() => import('../components/ExpertPanel.vue')) },
  { key: 'translate-live', label: '实时翻译', hint: '麦克风语音实时翻译', group: 'chat', icon: ICONS.translate, keywords: 'translate 翻译 fanyi 实时翻译 shishifanyi 同声传译 tongshengchuanyi 麦克风 maikefeng 说话 shuohua live', perm: 'chat', showKey: 'showTranslate', rootClass: '.tl-mask' },
  // 2026-10-19（Harness² 借鉴）：系统自己的任务经验——有证据、限量注入、可删（「绝不偷偷学」的可干预面）。
  { key: 'lessons', label: '经验账本', hint: '查看和管理任务经验', group: 'library', icon: ICONS.book, keywords: 'lessons 经验 jingyan 账本 zhangben 教训 jiaoxun 自我改进 harness', perm: 'memory', showKey: 'showLessons' , component: lazyView(() => import('../components/LessonsPanel.vue')) },
  { key: 'memory', label: '我的记忆', hint: '查看和编辑长期记忆', group: 'library', icon: ICONS.history, keywords: 'memory 记忆 jiyi 偏好 事实 长期记忆', perm: 'memory', showKey: 'showMemory', tab: { ref: 'memoryTab', value: 'memory' } , component: lazyView(() => import('../components/MemoryPanel.vue')) },
  { key: 'brandStyle', label: '品牌风格', hint: '统一标志、配色与字体', group: 'creation', icon: ICONS.palette, keywords: 'brand 品牌 pinpai 风格 fengge logo 配色 peise 字体 ziti 水印 shuiyin vi 设计 sheji', perm: 'memory', showKey: 'showMemory', tab: { ref: 'memoryTab', value: 'brand' } },
  { key: 'jobs', label: '定时任务', hint: '按计划自动执行任务', group: 'automation', icon: ICONS.clock, keywords: 'jobs 定时任务 dingshi 任务 renwu 计划 自动 schedule cron 定时 闹钟 提醒 日程', perm: 'jobs', showKey: 'showJobs' , component: lazyView(() => import('../components/JobsPanel.vue')) },
  { key: 'profiles', label: '角色 / 人设', hint: '切换或编辑助手角色', group: 'assistant', icon: ICONS.users, keywords: 'profiles 角色 juese 人设 renshe persona 助手 assistant 切换角色 切换助手', perm: 'profiles', showKey: 'showProfiles' , component: lazyView(() => import('../components/ProfilesPanel.vue')) },
  { key: 'files', label: '我的交付物', hint: '查看或下载生成的文件', group: 'creation', icon: ICONS.files, keywords: 'files 文件 wenjian 交付物 jiaofuwu 文档 图片 tupian 下载 download 产出 chanchu 生成文件 成果 附件', perm: 'files', showKey: 'showFiles' , component: lazyView(() => import('../components/DeliverablesPanel.vue')) },
  { key: 'studio', label: '录屏创作', hint: '录制屏幕、剪辑与字幕', group: 'creation', icon: ICONS.studio, keywords: 'studio 录屏 luping 创作 chuangzuo 封面 fengmian 海报 haibao 字幕 zimu 视频 shipin cover poster subtitle', perm: 'studio', showKey: 'showStudio' },
  { key: 'skills', label: '技能', hint: '保存和复用常用指令', group: 'assistant', icon: ICONS.skill, keywords: 'skills 技能 jineng 快捷指令 kuaijie 模板 muban 常用 changyong prompt', perm: 'skills', showKey: 'showSkills' , component: lazyView(() => import('../components/SkillsPanel.vue')) },
  { key: 'channels', label: '外部通道', hint: '接入微信、飞书等平台', group: 'connections', icon: ICONS.channel, keywords: 'channels 外部通道 微信 weixin wechat 企业微信 飞书 feishu 钉钉 dingtalk 通道 tongdao 接入 jieru clawbot 消息', perm: 'channels', showKey: 'showChannels' , component: lazyView(() => import('../components/ChannelsPanel.vue')) },
  { key: 'plugins', label: '插件', hint: '管理工具与面板入口', group: 'extensions', icon: ICONS.plugin, keywords: 'plugins 插件 chajian 扩展 kuozhan 能力包 extension mcp 面板', perm: 'plugins', showKey: 'showPlugins' , component: lazyView(() => import('../components/PluginsPanel.vue')) },
  { key: 'rpa', label: 'RPA 流程自动化', hint: '录制并复用操作流程', group: 'automation', icon: ICONS.plugin, keywords: 'rpa 流程自动化 liucheng zidonghua 录制 luzhi 机器人 robot 自动化 流程 automation workflow', perm: 'plugins', showKey: 'showRpa', rootClass: '.rpa-page' , component: lazyView(() => import('../components/RpaPanel.vue')) },
  { key: 'mcp', label: 'MCP 服务', hint: '接入外部工具服务', group: 'extensions', icon: ICONS.mcp, keywords: 'mcp 服务 fuwu model context protocol 工具 gongju 连接 工具服务', perm: 'plugins', showKey: 'showMcp' , component: lazyView(() => import('../components/McpPanel.vue')) },
  { key: 'knowledge', label: '知识库', hint: '管理资料与检索内容', group: 'library', icon: ICONS.book, keywords: 'knowledge 知识库 zhishiku 资料 ziliao rag 检索 jiansuo faq 文档', perm: 'memory', showKey: 'showKnowledge', tab: { ref: 'knowledgeTab', value: 'entries' } , component: lazyView(() => import('../components/KnowledgePanel.vue')) },
  { key: 'folderkb', label: '文件夹整理成知识库', hint: '批量导入本机文件', group: 'library', icon: ICONS.folder, keywords: 'folder 文件夹 wenjianjia 批量 piliang 整理 知识库 zhishiku 本地 local 大文件夹', perm: 'memory', showKey: 'showKnowledge', tab: { ref: 'knowledgeTab', value: 'organize' } },
  { key: 'materials', label: '微信资料整理', hint: '归集微信文件与音视频', group: 'library', icon: ICONS.collect, keywords: 'materials 微信资料 weixin ziliao wechat 整理 zhengli 归集 guiji 附件 fujian 明文 知识库 zhishiku', perm: 'memory', showKey: 'showKnowledge', tab: { ref: 'knowledgeTab', value: 'materials' } },
  { key: 'logs', label: '运行日志', hint: '查看系统提醒与错误', group: 'system', icon: ICONS.logs, keywords: 'logs 日志 rizhi 排障 错误 log paizhang cuowu 运行 yunxing 后端 提醒 tixing 系统提醒 通知 tongzhi 通知中心 收件箱 shoujianxiang 告警 gaojing inbox notification alert 问题 报错 故障', perm: 'logs', showKey: 'showLogs' , component: lazyView(() => import('../components/LogsPanel.vue')) },
  { key: 'gateways', label: '网关管理', hint: '检查通道连接状态', group: 'connections', icon: ICONS.gateway, keywords: 'gateways 网关 wangguan 连接状态 健康 health 通道 tongdao 状态 zhuangtai', perm: 'gateways', showKey: 'showGateways' , component: lazyView(() => import('../components/GatewaysPanel.vue')) },
  { key: 'groupchat', label: '工作组', hint: '与成员和多个角色协作', group: 'chat', icon: ICONS.group, keywords: 'group 工作组 gongzuozu 群聊 qunliao 房间 协作 多角色 fangjian xiezuo', perm: 'group_chat', showKey: 'showGroupChat' , component: lazyView(() => import('../components/GroupChatPanel.vue')) },
  { key: 'bigdata', label: 'AI 大数据', hint: '查询企业销售线索', group: 'analytics', icon: ICONS.leads, keywords: 'bigdata 大数据 dashuju 销售线索 xiansuo 获客 lead 企业查询', perm: 'ai_big_data', showKey: 'showBigData' , component: lazyView(() => import('../components/BigDataPanel.vue')) },
  { key: 'projects', label: '用户分析', hint: '查看对话与生成内容', group: 'analytics', icon: ICONS.chart, keywords: 'projects 用户分析 yonghufenxi 用户 yonghu 客户 kehu 项目 xiangmu 品牌 pinpai 台账 taizhang 交付 jiaofu 工作台 算力 用量 usage 运行分析 成本 质量', perm: 'chat', showKey: 'showProjects', component: lazyView(() => import('../components/ProjectsPanel.vue')) },
  { key: 'users', label: '用户管理', hint: '管理账号和权限', group: 'accounts', icon: ICONS.users, keywords: 'user 用户 账号 权限 yonghu', adminOnly: true, showKey: 'showUsers' , component: lazyView(() => import('../components/UserManager.vue')) },
  { key: 'cleanup', label: '垃圾清理', hint: '清理无主或过期文件', group: 'backup', icon: ICONS.trash, keywords: 'cleanup 垃圾清理 laji qingli 磁盘 disk 留存 清理 空间 回收', perm: 'settings', adminOnly: true, showKey: 'showCleanup' , component: lazyView(() => import('../components/CleanupPanel.vue')) },
];

/** Esc 弹层关闭链的面板段顺序（BUG-11 链序唯一处·原先第 4 份手推清单——现并入注册表）：
 *  会话日志/画布两个「有值即开」层固定最前（在 ChatHome 组链时前置），其后按本表顺序逐层关。
 *  链上含 studio（录屏创作·组件在 App 顶层但显隐键在此）。新面板要进链＝把 key 加进本表。 */
export const ESC_PANEL_ORDER: readonly string[] = [
  'translate-live', 'settings', 'conversation', 'skills', 'channels', 'plugins', 'rpa', 'mcp', 'expert',
  'knowledge', 'logs', 'cleanup', 'studio', 'gateways', 'groupchat', 'bigdata', 'files', 'profiles',
  'jobs', 'memory', 'lessons', 'models', 'projects', 'users', // lessons：2026-10-19 经验账本，排在记忆之后（同域、轻量）
];

/** 内容层面板（「UI 也是插件」第三刀之二）：不由菜单/命令面板召唤，由内容驱动开合——浏览器/画布标注改图/
 *  PPT 就地精修/通道对话记录/会话日志。stateKey＝显隐状态（布板或有值即开）；valueProp＝把状态值传给组件的 prop 名；
 *  transition＝外层过渡名（与收编前逐字节一致）。ChatHome 模板第二循环统一挂载。 */
export interface LayerPlugin {
  key: string;
  component: Component;
  stateKey: string;
  valueProp?: string;
  transition?: string;
  /** true＝进 Esc 关闭链（数组顺序即链序·2026-08-23 补齐 BUG-11 类缺口：通道记录/浏览器/PPT 精修层原先按 Esc 纹丝不动）。 */
  esc?: boolean;
  /** true＝这一层自己带「未保存守卫」：Esc 命中时先问它 canClose，为假就只请它弹自己的确认条，
   *  绝不替它关掉——不许一枚 Esc 吞掉用户还没另存的改动（T172·2026-09-05）。 */
  guarded?: boolean;
  /** 自己没挂弹层指令的层，写明和面板谁盖着谁：above＝盖在面板上面，below＝会被面板的遮罩盖住。
   *  按 Esc 时靠它判断最上面的是哪一层。会话日志挂了指令，不用写。 */
  versusPanels?: 'above' | 'below';
  /** true＝停在右侧、不盖住左边的对话：开着时侧栏、工作台、新对话的快捷键照常用。 */
  docked?: boolean;
}

// 数组顺序＝Esc 链序（全屏层在前·右侧层在后；后开的先关）。
export const LAYER_PLUGINS: LayerPlugin[] = [
  { key: 'journal', component: lazyView(() => import('../components/JournalView.vue')), stateKey: 'journalConvId', valueProp: 'convId', esc: true },
  { key: 'channel-records', component: lazyView(() => import('../components/ChannelRecordsView.vue')), stateKey: 'showChannelRecords', esc: true, versusPanels: 'above' },
  { key: 'canvas', component: lazyView(() => import('../components/CanvasPanel.vue')), stateKey: 'canvasSrc', valueProp: 'src', transition: 'browser-expand', esc: true, versusPanels: 'below', docked: true },
  { key: 'pptedit', component: lazyView(() => import('../components/PptEditPanel.vue')), stateKey: 'pptEditDoc', valueProp: 'doc', transition: 'browser-expand', esc: true, versusPanels: 'below', guarded: true },
  { key: 'browser', component: lazyView(() => import('../components/BrowserPanel.vue')), stateKey: 'showBrowser', transition: 'browser-expand', esc: true, versusPanels: 'below', docked: true },
];

/** 有没有盖住整页的内容层开着。visible 按 stateKey 回答这一层开没开。 */
export function fullLayerOpen(visible: (stateKey: string) => boolean): boolean {
  return LAYER_PLUGINS.some(p => !p.docked && visible(p.stateKey));
}

/**
 * 这一下 Esc 归谁处理。会响应的有两处：首页的关闭链先执行，遮罩自己的指令（v-backdrop-close）随后。
 * 两处关的不是同一层时，一次就会关掉两层，下面那层没保存的内容也跟着没了。
 *   overlay：最上面是遮罩，下面还开着别的层。交给指令，关闭链不动；
 *   layer：最上面是通道记录。交给关闭链，指令不动；
 *   same：只开着一层，两处关的是同一层。
 * depth＝开着几层归指令关的遮罩（overlayDepth），visible 按 stateKey 回答内容层开没开。
 */
export function escOwner(depth: number, visible: (stateKey: string) => boolean): 'overlay' | 'layer' | 'same' {
  const open = (place: LayerPlugin['versusPanels']) => LAYER_PLUGINS.some(p => p.versusPanels === place && visible(p.stateKey));
  if (open('above')) return 'layer';
  return depth > 1 || (depth === 1 && open('below')) ? 'overlay' : 'same';
}


/**
 * 系统能力插件目录（用户 2026-08-15 目标：「所有 agent 能力都由插件组合而成，全部在插件页面看到」）。
 *
 * OwlAgent 的每一项能力——模型接入、工具、技能、会话、沙箱、存储、循环、调度、UI——在这里登记为一个
 * 「系统插件模块」（ModuleSpec 的落地版）：带类别、依赖、当前状态、替换/扩展指引与（存在真实机制的）开关。
 * 系统核心只负责登记/加载/卸载与依赖关系展示；能力本体通过既有的独立机制（模型页/工具开关/技能页/通道页）替换。
 * 诚实边界：只有**存在真实开关机制**的模块才给开关（工具=引擎减法名单；技能/通道=各自页面），
 * 其余为「内置运行件」如实标注——绝不放假开关。
 */
import { TOOL_CATALOG } from '../tools/catalog.js';

export interface SystemModule {
  id: string;
  name: string;
  desc: string;
  deps: string[];
  source: 'builtin' | 'user';
  /** 可替换/扩展的指引（产品语言：用户怎么换掉或扩展这个能力，无需改源码）。 */
  replace: string;
  /** switchable＝true 时 switchKind 指明走哪个真实机制。 */
  switchable: boolean;
  switchKind?: 'engine-tools' | 'skill' | 'channel';
  /** 动态状态文案（如「已配 火山方舟 · doubao-seed-2.5」/「已启用 12 项技能」）。 */
  state?: string;
}

export interface SystemModuleCategory {
  id: string;
  name: string;
  desc: string;
  modules: SystemModule[];
}

/** 模型用途 → 插件页/模型页的标签（与 ModelManager 七类同口径）。 */
const MODEL_ROLES: Array<{ role: string; label: string; desc: string }> = [
  { role: 'chat', label: '对话模型', desc: '主力问答与任务执行的大模型接入' },
  // 识图没有单独的用途标签：跟随对话模型（2026-09-25 自检 F-25：总览里原先没有这一项，改了模型也确认不了是谁在看图）
  { role: 'vision', label: '识图模型', desc: '读图片 / 截图 / 扫描件的模型——跟随对话模型' },
  { role: 'coding', label: '编程模型', desc: '写代码 / 技术任务的模型接入' },
  { role: 'image', label: '生图模型', desc: '画图 / PPT 配图的模型接入' },
  { role: 'video', label: '视频模型', desc: '文生 / 图生 / 多模态参考视频的模型接入' },
  { role: 'threed', label: '3D 模型', desc: '图生 3D / 文生 3D 的模型接入' },
  { role: 'voice', label: '语音合成', desc: '文字转语音 / 朗读的模型接入' },
  { role: 'asr', label: '语音识别', desc: '语音输入 / 音视频转写的模型接入' },
  { role: 'music', label: '音乐生成', desc: '作曲写歌的模型接入' },
  { role: 'embedding', label: '向量模型', desc: '知识库 / 记忆语义检索的向量模型接入' },
];

/**
 * 组装当前用户/角色的系统能力插件目录（动态部分注入真实状态）。
 * deps 传依赖 store（都可选——缺的就显示「未配置/0」，页面照样全量可见）。
 */
export function buildSystemModules(deps: {
  models?: {
    defaultProviderId?: string;
    defaultModel?: string;
    roles?: Record<string, { providerId?: string; model?: string }>;
    providers?: Array<{ id: string; name?: string }>;
    /** 媒体几路**实际会用**哪个（chat/mediaresolve.mediaRoutingFor·与生成工具同一处解析）；不给＝老调用，照旧按用途配置显示。 */
    media?: Record<string, { model: string; provider?: string; fallback?: string } | null>;
    /** 知识库**实际**用的向量模型（knowledge/embedding-source.embeddingRoutingFor·与检索、体检同一处解析）；null＝随包内置本地；不给＝老调用。 */
    embedding?: { model: string; failing?: string } | null;
  };
  skills?: { total: number; enabled: number };
  channels?: { total: number; enabled: number };
  disabledToolUnits?: string[];
}): SystemModuleCategory[] {
  const providerName = (providerId?: string): string =>
    (deps.models?.providers || []).find((p) => p.id === providerId)?.name || '';
  const modelState = (role: string, label: string): string => {
    if (role === 'chat') {
      const name = providerName(deps.models?.defaultProviderId);
      return deps.models?.defaultProviderId ? `当前：${name || '默认服务商'}${deps.models?.defaultModel ? ` · ${deps.models.defaultModel}` : ''}` : '未指定（对话页可随时点选）';
    }
    // 媒体几路显示**实际会用**的那个（2026-09-25 自检 F-01：原先显示用途里指定的名字——它所在服务商不在了、生成工具却悄悄回落到别的，
    //   总览与真调用就对不上）。回落时明说「当前回落到 X（原因）」，名字永远和真调用、试运行回执一致。
    const med = deps.models?.media;
    if (med && role in med) {
      const m = med[role];
      if (!m) return `${label}未配（模型页可配）`;
      const who = `${m.provider || '已配服务商'} · ${m.model}`;
      return m.fallback ? `当前回落到 ${who}（${m.fallback}；模型页可指定）` : `当前：${who}`;
    }
    if (role === 'vision') return '跟随对话模型（它看不了图就自动借备用模型里能看图的那个，读图回执写明用的是谁）';
    const r = deps.models?.roles?.[role];
    // 语音识别没指定≠转不了：语音输入与音视频转写都走本机转写引擎（2026-09-25 自检 F-25：原先只写「未指定」，模型以为转写不了）
    if (role === 'asr' && !r?.model) return '未指定：语音输入与音视频转写用本机转写引擎（本机没装就转不了；模型页可配云端识别）';
    // 向量模型没指定≠没有向量：知识库语义检索走随包的内置本地向量模型（2026-09-24 自检 M01：原先写「未指定」，模型以为只有关键词检索）
    const emb = deps.models?.embedding;
    if (role === 'embedding' && emb !== undefined) { // 与知识库检索、体检提醒同一个来源（2026-09-27 本机自检 F-04）
      if (!emb) return '当前：内置本地向量模型（模型页可换成云端向量模型）';
      return emb.failing ? `选的是 ${emb.model}，现在用不了（${emb.failing}），知识库正按关键词查（换个可用的模型名即可恢复语义检索）` : `当前：${emb.model}`;
    }
    if (role === 'embedding' && !r?.model) return '当前：内置本地向量模型（模型页可换成云端向量模型）';
    return r?.model ? `当前：${providerName(r.providerId) || '已配服务商'} · ${r.model}` : `${label}未指定（模型页可配）`;
  };

  const modelCats: SystemModuleCategory = {
    id: 'model',
    name: '模型',
    desc: '各类大模型接入插件——在「模型」页自由更换服务商与型号（火山方舟 / DeepSeek / 通义 / MiniMax / 中转站 / 本地 Ollama…），无需改源码',
    modules: MODEL_ROLES.map((r) => ({
      id: `model.${r.role}`,
      name: r.label,
      desc: r.desc,
      deps: ['服务商密钥（模型页配置）'],
      source: 'user' as const,
      replace: r.role === 'vision' ? '换对话模型，或在备用模型里加一个能看图的，即时生效' : '「模型」页对应标签里换任意服务商或型号，即时生效',
      switchable: false,
      state: modelState(r.role, r.label),
    })),
  };

  const toolCats: SystemModuleCategory = {
    id: 'tool',
    name: '工具',
    desc: `${TOOL_CATALOG.length} 个内置能力单元（做文档 / 查线索 / 生图 / 视频 / 剪辑 / 联网 / 编程…）——每个都能在下方「工具管理」里按角色开关与调参数`,
    modules: [
      {
        id: 'tool.units',
        name: `内置工具 × ${TOOL_CATALOG.length}`,
        desc: `全部内置能力单元；当前已启用 ${TOOL_CATALOG.length - (deps.disabledToolUnits?.length || 0)} 个`,
        deps: ['引擎执行循环'],
        source: 'builtin',
        replace: '在下方「工具管理」按角色开关；出厂参数可由管理员覆盖；还可装外部插件/MCP 扩展新工具',
        switchable: true,
        switchKind: 'engine-tools',
        state: `已启用 ${TOOL_CATALOG.length - (deps.disabledToolUnits?.length || 0)} / ${TOOL_CATALOG.length}`,
      },
      {
        id: 'tool.mcp',
        name: '外部工具（MCP）',
        desc: '接入任意外部 MCP 服务器，把它的工具扩展进对话（模型自动可用）',
        deps: [],
        source: 'user',
        replace: '「工具 → MCP」页添加服务器，无需改源码',
        switchable: false,
      },
      {
        id: 'tool.delegate',
        name: '子代理编排',
        desc: '复杂任务拆给多个子代理并行处理（调研 / 编程两档，隔离工作区 + 确定性合并）',
        deps: ['内置工具', '引擎执行循环'],
        source: 'builtin',
        replace: '对话中说「把这三个任务分头调研再汇总」即可触发；最多 3 个并行',
        switchable: false,
      },
    ],
  };

  const skillCats: SystemModuleCategory = {
    id: 'skill',
    name: '技能',
    desc: '可复用的工作流插件（提示词+流程），按需启用、可自建、可订阅知识源',
    modules: [
      {
        id: 'skill.units',
        name: `技能 × ${deps.skills?.total || 0}`,
        desc: '内置 + 自建技能，命中场景自动应用',
        deps: [],
        source: 'user',
        replace: '「技能」页新建 / 编辑 / 启停；岗位推荐技能仅管理员可改',
        switchable: true,
        switchKind: 'skill',
        state: deps.skills ? `已启用 ${deps.skills.enabled} / ${deps.skills.total}` : '',
      },
    ],
  };

  const sessionCats: SystemModuleCategory = {
    id: 'session',
    name: '会话',
    desc: '对话的存储、审计与恢复能力',
    modules: [
      { id: 'session.store', name: '会话存储', desc: '对话记录权威落盘（刷新 / 重启不丢、换机可用备份恢复）', deps: ['存储·安全存储'], source: 'builtin', replace: '数据都在本地数据根；换机用「设置 → 一键备份/一键恢复」整体迁移', switchable: false },
      { id: 'session.journal', name: '会话日志（事件流）', desc: '每次运行仅追加记录：系统提示词、上下文注入、思维链、工具调用与结果、子代理调度、方案选择——按来源查看、检索、分叉共用这一份事件流', deps: ['会话存储'], source: 'builtin', replace: '对话右键菜单「会话日志」查看与分叉', switchable: false },
      { id: 'session.inbox', name: '定时收件箱', desc: '定时任务结果自动投回所属对话', deps: ['调度·定时调度'], source: 'builtin', replace: '', switchable: false },
    ],
  };

  const sandboxCats: SystemModuleCategory = {
    id: 'sandbox',
    name: '沙箱',
    desc: '受控执行环境（文件改动有备份、命令走安全闸）',
    modules: [
      { id: 'sandbox.coding', name: '编程工作台', desc: '编程任务的隔离工作区：文件改动逐个备份、体检引用、素材台账', deps: ['工具·命令执行'], source: 'builtin', replace: '按对话隔离，无需配置', switchable: false },
      { id: 'sandbox.studio', name: '剪辑工作台', desc: '视频剪辑的工程沙箱（预览与导出同链）', deps: ['存储·媒体库'], source: 'builtin', replace: '', switchable: false },
    ],
  };

  const storageCats: SystemModuleCategory = {
    id: 'storage',
    name: '存储',
    desc: '各类数据的本地存储与检索',
    modules: [
      { id: 'storage.media', name: '媒体库', desc: '生成的图片 / 视频 / 文档落本人媒体目录（一人一目录、同源访问）', deps: [], source: 'builtin', replace: '文件根可用环境变量指到大卷', switchable: false },
      { id: 'storage.knowledge', name: '知识库', desc: '知识条目 + 向量检索（内置本地向量，可切云端）', deps: ['模型·向量模型'], source: 'builtin', replace: '知识库面板导入 / 整理 / 切换向量源', switchable: false },
      { id: 'storage.memory', name: '长期记忆', desc: 'AI 记住的偏好与事实（透明可改删）', deps: [], source: 'builtin', replace: '「我的记忆」页管理', switchable: false },
    ],
  };

  const loopCats: SystemModuleCategory = {
    id: 'loop',
    name: '智能引擎',
    desc: '让 AI 干活的核心引擎——多协议对话循环、断点续写、值守重试，充分发挥大模型能力',
    modules: [
      { id: 'loop.agent', name: '执行循环', desc: '多协议对话执行循环（火山/OpenAI/Anthropic 兼容），流式输出 + 工具调用', deps: ['模型·对话模型'], source: 'builtin', replace: '换模型即换循环后端，协议自动适配', switchable: false },
      { id: 'loop.resume', name: '断点续写', desc: '流中途断线从断点接着写、长稿断点续做', deps: ['执行循环'], source: 'builtin', replace: '', switchable: false },
      { id: 'loop.retry', name: '值守重试', desc: '限流 / 网络抖动自动值守重试不放弃', deps: ['执行循环'], source: 'builtin', replace: '', switchable: false },
    ],
  };

  const schedCats: SystemModuleCategory = {
    id: 'sched',
    name: '调度',
    desc: '定时与外部通道调度',
    modules: [
      { id: 'sched.jobs', name: '定时调度', desc: '重复 / 一次性定时任务，到点自动执行并把结果投回对话或外部通道', deps: ['会话·定时收件箱'], source: 'builtin', replace: '「定时任务」面板管理', switchable: false },
      { id: 'sched.channels', name: '外部通道网关', desc: '个人微信 / 企业微信 / 钉钉 / 飞书接入，同一引擎三面一致', deps: [], source: 'user', replace: '「外部通道」页扫码绑定 / 启停', switchable: true, switchKind: 'channel', state: deps.channels ? `已启用 ${deps.channels.enabled} / ${deps.channels.total}` : '' },
    ],
  };

  const uiCats: SystemModuleCategory = {
    id: 'ui',
    name: 'UI',
    desc: '界面能力（面板即插件：按需打开，互不依赖）',
    modules: [
      { id: 'ui.panels', name: '功能面板', desc: '知识库 / 大数据 / 画布 / PPT 编辑 / 定时任务 / 技能 / 记忆 / 剪辑器 / 模型… 每个面板懒加载、随开随用', deps: [], source: 'builtin', replace: '控制面板（Ctrl+K，苹果电脑按 ⌘K）搜索直达任何面板', switchable: false },
      { id: 'ui.command', name: '控制面板', desc: '全局命令入口（Ctrl+K，苹果电脑按 ⌘K）', deps: [], source: 'builtin', replace: '', switchable: false },
    ],
  };

  const brandCats: SystemModuleCategory = {
    id: 'brand',
    name: '品牌',
    desc: '品牌风格与视觉规范——上传 LOGO 后所有生成内容自动套用品牌配色/字体/调性',
    modules: [
      { id: 'brand.style', name: '品牌风格', desc: 'LOGO / 品牌配色 / 字体偏好 / 禁用词 / 语气调性——开启后生图、做 PPT、出海报自动套用', deps: ['存储·媒体库（LOGO 落盘）'], source: 'user', replace: '「品牌风格」页上传 LOGO、调配色、设禁用词；主题关即恢复默认', switchable: false },
    ],
  };

  const rpaCats: SystemModuleCategory = {
    id: 'rpa',
    name: 'RPA 流程自动化',
    desc: '第十一大类能力插件——把人员示范录制为可理解、可微调、可审计的流程，由机器人稳定执行（复用浏览器/桌面/调度/安全，不建独立平台）',
    modules: [
      { id: 'rpa.recorder', name: '录制器', desc: '浏览器/桌面操作录制→去噪→语义化步骤+多级定位器+截图证据', deps: ['工具·内置浏览器', '工具·操作电脑'], source: 'builtin', replace: 'RPA 面板点「开始录制」，正常操作即可', switchable: false },
      { id: 'rpa.designer', name: '可视化设计器', desc: '步骤编辑、变量、条件、循环、异常处理、人工审批——业务人员无需写代码', deps: ['UI·功能面板'], source: 'builtin', replace: '', switchable: false },
      { id: 'rpa.runner', name: '回放引擎', desc: '按 DSL 确定性执行——每步走统一动作网关（先策略再分派），高风险须一次性票据', deps: ['智能引擎·执行循环', 'RWR·S02 票据+S03 能力边界+T10 动作网关'], source: 'builtin', replace: '', switchable: false },
      { id: 'rpa.chat', name: '对话接面', desc: '对话里直接跑流程/建流程/查失败——rpa_list_flows、rpa_run_flow（带变量）、rpa_generate_flow（描述→DSL 草稿）、rpa_analyze_failure（失败账分析）；未授权动作如实失败绝不伪装成功', deps: ['RPA·回放引擎', '智能引擎·执行循环'], source: 'builtin', replace: '对话里说「跑一下 XX 流程」「帮我做个流程」即可', switchable: false },
      { id: 'rpa.scheduler', name: '流程调度', desc: '定时触发 RPA 流程——复用现有调度器+崩溃恢复（崩溃五点收口·恰一次投递）', deps: ['调度·定时调度', 'RWR·D06 调度尝试'], source: 'builtin', replace: '', switchable: false },
      { id: 'rpa.audit', name: '流程审计', desc: '每次执行的运行历史落盘（最近 20 次可查），失败可逐步复盘', deps: ['RPA·回放引擎', '存储·安全存储'], source: 'builtin', replace: '', switchable: false },
    ],
  };

  return [modelCats, toolCats, skillCats, sessionCats, sandboxCats, storageCats, loopCats, schedCats, uiCats, brandCats, rpaCats];
}

/** 给引擎注入的「能力自知」紧凑总览（model-first：模型知道的能力等于存在）。 */
export function buildCapabilityBrief(modules: SystemModuleCategory[]): string {
  const lines = ['【系统能力插件总览（你已知道自己有哪些能力——做任务时主动、精准地用它们，别再说不知道/做不到）】'];
  for (const c of modules) {
    const states = c.modules.map((m) => `${m.name}${m.state ? `（${m.state}）` : ''}`).join('、');
    lines.push(`· ${c.name}：${states}`);
  }
  lines.push('以上能力都可在「模型 / 工具 / 技能 / 外部通道」等页面由用户替换或扩展；用户没配的能力如实说明怎么配，绝不假装能用。');
  return lines.join('\n');
}

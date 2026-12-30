/**
 * 各面「接不住结果」的工具——减法名单的唯一真源（2026-09-18·假回执清理）。
 *
 * 引擎按 payload 把工具暴露给模型，可好些工具的结果要靠后端那一面去落实：存记忆、加待办、存进知识库、
 * 停掉整理任务、把方案卡推到界面上、把生成的文件交到人手里、把拉好的本地模型登记进列表……
 * 哪一面不落实哪一类结果，就必须在那一面把对应工具关掉——否则模型照常回「已记住 / 已加进待办 / 已存入知识库 /
 * 正在中止 / 方案卡已发给你 / 文档已生成」，实际什么都没发生（假回执）。
 * 2026-09-15 定时任务先关了写记忆 / 待办四件（jobs/executor.ts 的 JOB_WRITE_BACK_TOOLS＝这里的 MEMORY_TODO_TOOLS）；
 * 这里把其余几面一并理清。哪一面日后定下要真落实某一类：从那一面的名单里拿掉、在那一面接上事件消费，
 * 三面清单（docs/three-face-manifest.json）同步改。
 * 只做减法：名单只会让暴露给模型的工具更少，绝不打开任何本来没授予的能力。名单里每个名字都必须是引擎真有的工具
 * （unit/face-uncarried-tools.test.ts 对着插件目录逐个核——插件目录又由回归测试对着引擎真身核，写错名字＝没关上）。
 */

/** 写记忆 / 用户画像 / 遗忘 / 待办：结果要后端落进这个工作区（网页对话、外部通道落；定时任务按用户 2026-09-16 拍板保持只读）。 */
export const MEMORY_TODO_TOOLS: readonly string[] = ['remember', 'update_profile', 'forget', 'manage_todo'];
/** 存入知识库（网页对话、外部通道、定时任务落）。 */
export const KNOWLEDGE_WRITE_TOOLS: readonly string[] = ['add_to_knowledge'];
/** 中止「文件夹整理成知识库」任务：只有网页对话真去停。 */
export const KB_TASK_CANCEL_TOOLS: readonly string[] = ['cancel_knowledge_task'];
/** 方案选择卡：网页对话出卡，外部通道 / 定时任务退成编号文字（无人值守档）；对外接口与群聊没有能点卡的界面、也不在无人值守档。 */
export const PLAN_CARD_TOOLS: readonly string[] = ['propose_plans'];

/** 外部通道：一件不关——通道都是用户自己接的（用户 2026-09-18），网页对话里能做的这里都真做（中止整理任务也真去停）。 */
export const CHANNEL_UNCARRIED_TOOLS: readonly string[] = [];
/** 定时任务：写记忆 / 待办四件另由 JOB_WRITE_BACK_TOOLS 关；这里补上无人值守不该做、也从没接过的中止整理任务。 */
export const JOB_UNCARRIED_TOOLS: readonly string[] = [...KB_TASK_CANCEL_TOOLS];
/** 对外接口：程序对程序调用——不往调用者工作区写记忆 / 待办 / 知识（三面清单已定），也没有能点方案卡的界面。 */
export const API_UNCARRIED_TOOLS: readonly string[] = [
  ...MEMORY_TODO_TOOLS,
  ...KNOWLEDGE_WRITE_TOOLS,
  ...KB_TASK_CANCEL_TOOLS,
  ...PLAN_CARD_TOOLS,
];
/** 群聊：写回（记忆 / 待办 / 知识 / 中止整理）与方案卡接不住；文档、图片与本地模型登记 2026-09-18 起真交付（groupchat/deliver.ts）。 */
export const GROUPCHAT_UNCARRIED_TOOLS: readonly string[] = [
  ...MEMORY_TODO_TOOLS,
  ...KNOWLEDGE_WRITE_TOOLS,
  ...KB_TASK_CANCEL_TOOLS,
  ...PLAN_CARD_TOOLS,
];

/** 本角色在插件页关掉的工具 + 这一面接不住的工具（去重·保持先后）。 */
export function withUncarried(roleDisabled: readonly string[] | undefined, uncarried: readonly string[]): string[] {
  return [...new Set([...(roleDisabled || []), ...uncarried])];
}

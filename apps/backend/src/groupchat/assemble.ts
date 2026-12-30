import type { SkillsStore } from '../skills/store.js';
import { sharedSkillsKeyFor, SKILL_TURN_BUDGET_MS } from '../skills/store.js';
import type { MemoryStore } from '../memory/store.js';
import type { MediaStore } from '../media/store.js';
import { resolveBrandStyle } from '../chat/brand-style.js';
import { arbitrateContextBudget, contextBudgetFor } from '../context/budget.js';
import { expandFollowUpQuery, prevUserTextOf } from '../knowledge/fusion.js';
import type { GroupMessage } from './messages-store.js';

/**
 * 群聊这一轮查知识库用的问题（2026-09-25·与网页对话 / 外部通道同一把尺）：「总部在哪」这类短追问，带上**这位发言人自己**的上一句一起查；
 * 别人（其他人、AI 成员）说的一句都不拼，多人同房不串台；长句 / 自带主语的新问题原样。只改检索用的问题，成员看到的原话不变。
 */
export function groupKbQuery(history: ReadonlyArray<Pick<GroupMessage, 'sender' | 'text'>>, fromName: string, text: string): string {
  const own = history.filter((m) => m.sender?.kind === 'human' && m.sender.name === fromName).map((m) => ({ role: 'user', content: m.text }));
  return expandFollowUpQuery(text, prevUserTextOf(own, text));
}

/**
 * 群聊一轮回复的上下文补齐（2026-09-16 用户拍板「群聊补齐三件」）——与网页对话 / 外部通道 / 定时任务同口径：
 *  ① 已启用技能：以用户这条消息作相关度，自动召回本工作区技能（订阅了共享技能库就并入共享键）；
 *  ② 品牌风格：本工作区配置的 LOGO / 品牌色 / 口吻守则随每位成员的调用下发，出稿自动套用；
 *  ③ 全局预算仲裁：本轮应答成员里最长的那份人设钉住占位（恒注入、不裁），技能 > 知识按档让位——人多料多也不撑爆模型窗口。
 * 群聊记录原文不进仲裁：它有自己的压缩与条数上限，而仲裁按「保头截尾」裁，会把最新的发言截掉。
 * 知识库检索仍在路由里走统一知识网关（口径与门禁都钉在那一处），这里只接它的产物做预算。
 * 任何一路失败都优雅回落为空（绝不挡群聊回复）。
 */
export interface GroupTurnDeps {
  skills?: SkillsStore;
  memory?: MemoryStore;
  media?: MediaStore;
}

export interface GroupTurnContext {
  /** 过了预算仲裁的知识块（没超预算＝原样）。 */
  knowledgeBlock: string;
  /** 过了预算仲裁的技能块（空串＝本轮没召回到技能或没有技能库）。 */
  skillsBlock: string;
  /** 本工作区的品牌风格（品牌主题与来源水印都关＝null，不下发）。 */
  brandStyle: ReturnType<typeof resolveBrandStyle>;
}

export async function assembleGroupTurn(
  deps: GroupTurnDeps,
  who: { account: string; workspaceKey: string },
  text: string,
  ctxWindow: number,
  memberPersonas: string[],
  knowledgeBlock: string,
): Promise<GroupTurnContext> {
  let skillsBlock = '';
  if (deps.skills) {
    try {
      const shared = sharedSkillsKeyFor(deps.skills, who.account);
      const r = await deps.skills.autoInject(who.workspaceKey, text, { ...(shared ? { extraKeys: [shared] } : {}), budgetMs: SKILL_TURN_BUDGET_MS });
      skillsBlock = r?.block || '';
    } catch {
      skillsBlock = ''; // 技能召回失败绝不挡群聊回复
    }
  }
  let brandStyle: ReturnType<typeof resolveBrandStyle> = null;
  if (deps.memory) {
    try {
      brandStyle = resolveBrandStyle(deps.memory, deps.media, who.workspaceKey);
    } catch {
      brandStyle = null; // 读不到品牌风格绝不挡群聊回复
    }
  }
  const pinnedPersona = memberPersonas.reduce((a, b) => (b.length > a.length ? b : a), '');
  const budgeted = arbitrateContextBudget(
    [
      { tier: 'persona', text: pinnedPersona, pinned: true },
      { tier: 'skills', text: skillsBlock },
      { tier: 'knowledge', text: knowledgeBlock },
    ],
    contextBudgetFor(ctxWindow),
  );
  return { knowledgeBlock: budgeted.byTier.knowledge || '', skillsBlock: budgeted.byTier.skills || '', brandStyle };
}

import { firstRanked } from './modelOrder.js';
import { modelFitsRole } from './modelkinds.js';

/** 只在首次配置、没有指定或待修复的对话时，联动同一服务商的 GPT 5.5 及更新型号。 */
export function pairedChatModelForImage(providerModels: readonly string[]): string | undefined {
  const candidates = providerModels.filter(id => {
    const version = /^gpt-(\d+)(?:\.(\d+))?(?=-|$)/i.exec(id);
    if (!version || !(+version[1] > 5 || (+version[1] === 5 && +version[2] >= 5))) return false;
    return !/(?:^|-)(?:codex|review|legacy|deprecated|audio|realtime|transcribe|tts)(?:-|$)/i.test(id)
      && modelFitsRole(id, 'openai-compatible', 'chat');
  });
  // 只在同一代的别名之间优先原有 Sol 款。
  return firstRanked(candidates.sort((a, b) => Number(/-sol$/i.test(b)) - Number(/-sol$/i.test(a))));
}


/**
 * 「生图」标签下某个模型卡是否为当前"使用中"（用户 2026-07-04 实测 bug：选中中转站别的生图模型时
 * gpt-image-2 也跟着高亮、还取消不掉——「生图选中两个不合理」）。生图是**单选**：一次只用一个模型。
 *
 * 判据＝**精确匹配** {服务商, 模型}：生图角色真的选了 {这个服务商, 这个模型} 才算选中；
 * 绝不能因为角色指向该服务商的**别的**模型（如 gemini-3.1-flash-image-preview）就把同站别的卡也点亮
 * （那就成了"选中两个·取消不掉"）。
 *
 * 抽成纯函数（零 DOM、零组件依赖）是为「真跑门禁」：后端 tsx 直接 import 断言选中判定对不对，改坏＝当场红灯。
 */
export function imageChipActive(
  chipProviderId: string,
  chipModel: string,
  role: { providerId?: string; model?: string } | null | undefined,
): boolean {
  if (!role) return false;
  return role.providerId === chipProviderId && role.model === chipModel;
}

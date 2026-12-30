import { ui as uiText } from '../i18n/ui.js';
/**
 * 模型面板·向量分页的嵌入源状态族（T117·2026-09-05 从 ModelManager.vue 状态下沉）。
 * 「正在重建 / 算不出向量 / 云端源不可用」三态判读的纯函数，加一台把它们跑起来的小状态机（useVecStatus）：
 * 打开向量分页期间轮询 /api/knowledge/vector/status，把「重建中 → 已就绪」与「云端到底怎么了」如实回显。
 * 组件只剩模板接线。
 */
import { ref, computed, type ComputedRef, type Ref } from 'vue';
import { apiGet } from '../api/client.js';

/** /api/knowledge/vector/status 里 embedding 那一段（当前嵌入源 + 换源重建进度）。 */
export interface VecEmbInfo {
  mode: 'local' | 'remote';
  model: string;
  stale: boolean;
  rebuilding: boolean;
  /** 上次重建没成、这一刻仍在走关键词回退（等自动重试）。有它才能把「正在重建」和「算不出向量」如实分开，别让失败态永远显示「正在重建…」。 */
  failed: boolean;
}

/** T117：当前云端嵌入源的健康（永久错时带云端原话 + 冷却到点毫秒）；本地嵌入不带这段。 */
export interface VecEmbHealth {
  ok: boolean;
  reason: string;
  cooldownUntil: number;
}

/** 「正在重建」只在真有望建好时显示：重建在途，或刚切源、还没失败的短暂待建。失败冷却态归到 isVecFailed，绝不再被当成 busy 永远转圈。 */
export function isVecRebuildBusy(e: VecEmbInfo | null | undefined): boolean {
  return !!e && (e.rebuilding || (e.stale && !e.failed));
}

/** 这个云端向量模型算不出向量：上次重建没成、又不在重试中（此刻走关键词回退、冷却期内等自动重试）。如实告知，绝不显示成永远「正在重建」。 */
export function isVecFailed(e: VecEmbInfo | null | undefined): boolean {
  return !!e && e.failed && !e.rebuilding;
}

/**
 * T117：云端嵌入源不可用时的**一句人话**（带云端原话）。健康/没这段 → 空串（面板天然不显示，修好即自动消失）。
 * 口径：先说清「功能没坏、已自动走关键词」，再说「多久自动重试」，最后给一条用户自己就能做的路——换模型名即刻重试。
 */
export function embedHealthText(h?: VecEmbHealth | null, now = Date.now()): string {
  if (!h || h.ok) return '';
  const left = Math.max(0, Math.ceil(((h.cooldownUntil || 0) - now) / 60000));
  const when = left > 0 ? uiText('约 {0} 分钟后自动重试', [left]) : uiText('马上会再试一次');
  const why = (h.reason || '').trim();
  return (
    uiText('✗ 云端嵌入模型暂时用不了{0}——', [why ? `（云端返回：${why}）` : '']) +
    uiText('知识库检索 / 技能匹配 / 记忆召回已自动走关键词，功能不受影响；{0}，换一个向量(嵌入)模型名可立刻重试。', [when])
  );
}

/**
 * 向量分页状态机（用户 2026-07-03·向量模型可切换）：切了模型后后端会用块原文自动重建向量；
 * 这里在向量分页打开期间轮询，把过程如实回显（重建期间检索自动走关键词，功能不断）。
 * 轮询 2.5 秒一拍——远快于「60 秒内出现在面板」的要求，模型名一改错，下一拍就带着云端原话显出来。
 */
export function useVecStatus(): {
  vecChunks: Ref<number>;
  vecEmb: Ref<VecEmbInfo | null>;
  vecDoneFlash: Ref<boolean>;
  vecRebuildBusy: ComputedRef<boolean>;
  vecFailed: ComputedRef<boolean>;
  vecHealthText: ComputedRef<string>;
  pollVecStatus: () => Promise<void>;
  startVecPolling: () => void;
  stopVecPolling: () => void;
} {
  const vecChunks = ref(0);
  const vecEmb = ref<VecEmbInfo | null>(null);
  const vecHealth = ref<VecEmbHealth | null>(null); // T117：云端嵌入源健康（永久错的云端原话 + 冷却到点）
  const vecDoneFlash = ref(false); // 刚重建完的短暂"✓ 已就绪"提示
  let vecTimer: ReturnType<typeof setInterval> | null = null;
  let vecFlashTimer: ReturnType<typeof setTimeout> | null = null;
  const vecRebuildBusy = computed(() => isVecRebuildBusy(vecEmb.value));
  const vecFailed = computed(() => isVecFailed(vecEmb.value));
  // T117：云端原话那一句（健康 / 本地嵌入 → 空串 → 面板天然不显示，修好即自动消失）。
  const vecHealthText = computed(() => embedHealthText(vecHealth.value));
  async function pollVecStatus(): Promise<void> {
    try {
      const s = await apiGet<{ chunks?: number; embedding?: VecEmbInfo; embedHealth?: VecEmbHealth }>('/api/knowledge/vector/status');
      const wasBusy = vecRebuildBusy.value;
      vecChunks.value = s.chunks || 0;
      vecEmb.value = s.embedding || null;
      vecHealth.value = s.embedHealth || null;
      if (wasBusy && vecEmb.value && !vecEmb.value.stale && !vecEmb.value.rebuilding) {
        vecDoneFlash.value = true; // 重建刚转完 → 给个明确的"已就绪"，几秒后自动消失
        if (vecFlashTimer) clearTimeout(vecFlashTimer);
        vecFlashTimer = setTimeout(() => (vecDoneFlash.value = false), 5000);
      }
    } catch {
      vecEmb.value = null; // 没权限/接口异常就不显示状态行，不打扰
      vecHealth.value = null;
    }
  }
  const startVecPolling = (): void => {
    void pollVecStatus();
    if (!vecTimer) vecTimer = setInterval(() => void pollVecStatus(), 2500);
  };
  /** 停轮询 + 清计时器（切走分页/组件卸载都调——绝不留回调去写已废弃组件的 ref）。 */
  const stopVecPolling = (): void => {
    if (vecTimer) clearInterval(vecTimer);
    vecTimer = null;
    if (vecFlashTimer) clearTimeout(vecFlashTimer);
    vecFlashTimer = null;
  };
  return { vecChunks, vecEmb, vecDoneFlash, vecRebuildBusy, vecFailed, vecHealthText, pollVecStatus, startVecPolling, stopVecPolling };
}

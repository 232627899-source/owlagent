import { defineAsyncComponent, defineComponent, h, type Component } from 'vue';
import { isChunkLoadError, markChunkRecovered, recoverFromChunkError } from './chunkRecovery';

/**
 * 召唤式面板的「按需异步加载」统一封装（08 篇性能 + 健壮性）。
 *
 * 背景：把召唤式重面板从「静态导入打进首屏主包」改成「各自独立 chunk、打开哪个才下哪个」后，
 * 多了一个新的失败面——某次打开面板时，它那个 chunk 可能因网络抖动或冷启动磁盘繁忙一时没拉下来。
 * 同时提供两道交互兜底：
 *   1. 超过 140ms 仍在加载时立即显示轻量加载遮罩（热缓存 0 闪烁，冷启动不再让人觉得「点了没反应」）；
 *   2. 重试带短退避，彻底失败时渲染可关闭的提示层，发出 close 把父级 showX 复位为 false，杜绝面板永久失灵。
 */
/** 加载失败的重试决策（导出供测试）：第 `attempts` 次失败后，≤3 则再试一次、超过则放弃。绝不无限重试。 */
export function shouldRetryLoad(attempts: number): boolean {
  return attempts <= 3;
}

/** 第 `attempts` 次重试的退避毫秒数（导出供测试）：避免 4 次尝试在 1ms 内瞬间耗尽。 */
export function retryBackoffMs(attempts: number): number {
  return Math.min(800, Math.max(1, attempts) * 180);
}

const LazyPanelLoading = defineComponent({
  name: 'LazyPanelLoading',
  emits: ['close'],
  setup(_props, { emit }) {
    return () =>
      h(
        'div',
        {
          class: 'overlay',
          style: 'z-index:55;display:flex;align-items:center;justify-content:center;',
          onClick: (e: MouseEvent) => {
            if (e.target === e.currentTarget) emit('close');
          },
        },
        [
          h(
            'div',
            {
              style:
                'padding:18px 24px;border-radius:14px;background:var(--glass,rgba(30,34,46,0.9));border:1px solid var(--glass-border,rgba(255,255,255,0.14));color:var(--fg,#eef2ff);font-size:13.5px;box-shadow:0 16px 40px rgba(0,0,0,0.28);',
            },
            '正在打开面板…',
          ),
        ],
      );
  },
});

const LazyPanelError = defineComponent({
  name: 'LazyPanelError',
  emits: ['close'],
  setup(_props, { emit }) {
    return () =>
      h(
        'div',
        {
          class: 'overlay',
          style: 'z-index:55;display:flex;align-items:center;justify-content:center;',
          onClick: (e: MouseEvent) => {
            if (e.target === e.currentTarget) emit('close');
          },
        },
        [
          h(
            'div',
            {
              style:
                'max-width:340px;padding:20px 22px;border-radius:14px;background:var(--glass,rgba(30,34,46,0.94));border:1px solid var(--glass-border,rgba(255,255,255,0.16));color:var(--fg,#eef2ff);font-size:13.5px;line-height:1.6;text-align:center;box-shadow:0 18px 48px rgba(0,0,0,0.32);',
            },
            [
              h('div', { style: 'margin-bottom:14px;' }, '面板加载未完成，请关闭后再点一次试试。'),
              h(
                'button',
                {
                  type: 'button',
                  style:
                    'padding:6px 18px;border-radius:8px;border:1px solid var(--glass-border,rgba(255,255,255,0.2));background:var(--primary-fill,#264f99);color:#fff;font-size:13px;cursor:pointer;',
                  onClick: () => emit('close'),
                },
                '关闭',
              ),
            ],
          ),
        ],
      );
  },
});

export function lazyView<T extends Component = Component>(loader: () => Promise<{ default: T }>): T {
  return defineAsyncComponent({
    loader: () =>
      loader().then((m) => {
        markChunkRecovered(); // 有 chunk 真加载成功＝新旧版本已对齐 → 清掉「自动重载」记戳（下次真故障还能再自愈）
        return m;
      }),
    loadingComponent: LazyPanelLoading,
    errorComponent: LazyPanelError,
    delay: 140,
    // 兜底时间上界：面板 chunk 都很小、正常远低于此；极端卡住到 60s 仍没来才判这次失败、进重试。
    timeout: 60_000,
    onError(err, retry, fail, attempts) {
      // 瞬断自愈：最多重试 3 次（带短退避，攒到第 4 次才真判失败），覆盖冷启动磁盘繁忙与网络瞬断。
      if (shouldRetryLoad(attempts)) {
        setTimeout(retry, retryBackoffMs(attempts));
        return;
      }
      // 重试也救不回：若是「懒加载 chunk 拉不到」（升级后旧标签页撞 404）→ 温和提示+只自动重载一次，
      //   绝不静默死在原页（黑盒 OA-20260819-02：原先这里 fail() 之后毫无动静，用户只能新开标签页）。
      if (isChunkLoadError(err)) recoverFromChunkError();
      fail();
    },
  }) as unknown as T;
}

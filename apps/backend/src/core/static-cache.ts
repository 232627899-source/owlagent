/**
 * 静态产物的缓存口径（2026-10-19 从 bootstrap.mountStatic 抽出——为了能单测，也为了把教训钉住）。
 *
 * 三条硬口径：
 *   ① index.html（含 SPA 回退）**永远 no-store**：黑盒 OA-20260819-02——升级后旧标签页必须拿到新入口，
 *      否则点了懒加载面板撞旧 chunk 404、普通刷新也救不回。
 *   ② /assets/*（内容哈希文件名）**不要设 immutable 长缓存**：实测它会和升级链打架——
 *      e2e-chunk-recovery 里浏览器把旧入口/旧 chunk 从缓存里复活，新页面被旧模块接管，恢复链要多重载一次、面板打不开。
 *      （同一份代码：加 immutable 必红、去掉必绿。）本机那几次 304 很便宜，不值得拿「升级后旧代码复活」去换。
 *   ③ 推荐技能目录 skill-catalog.json：不是哈希名、也不会被旧页面按旧名引用，给 5 分钟（升级后最多 5 分钟拿到新目录）。
 */
export type StaticCacheRule = 'no-store' | 'catalog' | 'default';

/** 纯函数：按文件路径给出该用哪条缓存口径（便于单测；bootstrap 只负责把口径写进响应头）。 */
export function staticCacheRule(filePath: string): StaticCacheRule {
  const p = String(filePath || '').split('\\').join('/');
  if (p.endsWith('/index.html') || p === 'index.html') return 'no-store';
  if (p.endsWith('/skill-catalog.json') || p === 'skill-catalog.json') return 'catalog';
  return 'default';
}

/** 对应的 Cache-Control 值；null＝不设（交给 express 默认，保持可校验/可刷新）。 */
export function cacheControlFor(filePath: string): string | null {
  switch (staticCacheRule(filePath)) {
    case 'no-store':
      return 'no-store';
    case 'catalog':
      return 'public, max-age=300';
    default:
      return null;
  }
}

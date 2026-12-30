import type { RequestHandler, Router } from 'express';

/** 挂载顺序与前置鉴权保持不变。首次并发请求共用一次路由构造，初始化失败交给原错误中间件。 */
export function lazyRouter(load: () => Promise<Router>, paths?: RegExp): RequestHandler {
  let router: Router | undefined;
  let pending: Promise<Router> | undefined;
  return async (req, res, next) => {
    // 共享挂载点的子路由需要保留原始路径，未命中时直接交给下一项。
    if (paths && !paths.test(req.path)) return next();
    try {
      if (!router) {
        pending ??= load().finally(() => { pending = undefined; });
        router = await pending;
      }
      if (!res.destroyed && !res.writableEnded) router(req, res, next);
    } catch (error) {
      next(error);
    }
  };
}

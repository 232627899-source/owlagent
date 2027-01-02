import type { Express } from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

/** 对外仍声明空闲 5 秒。客户机恢复运行时，可能还没处理到关闭通知就发出下一条请求。
 * 仅给已完成响应的空闲连接多留 20 秒，不延长读请求头、收包或等待模型的时限。 */
export function createBackendHttpServer(app: Express): http.Server {
  return http.createServer({ keepAliveTimeout: 5_000, keepAliveTimeoutBuffer: 20_000 }, app);
}

/** 服务可以早于网页启动。缺文件时仍保留 API，等入口和它引用的资源都可用再放行到静态服务。 */
export async function waitForFrontend(app: Express, dist: string, render: () => string): Promise<boolean> {
  const checks = {
    frontend: dist, join: path.join, readText: fs.readFileSync,
    isFile(file: string) {
      try {
        const stat = fs.statSync(file);
        return stat.isFile() && stat.size > 0;
      } catch { return false; }
    },
  };
  const policy = new URL('../../../../scripts/supervisor-policy.mjs', import.meta.url);
  const { frontendFileProblem }: { frontendFileProblem(input: typeof checks): string } = await import(policy.href);
  if (!frontendFileProblem(checks)) return true;

  let available = false;
  app.use((req, res, next) => {
    if (available || req.path.startsWith('/api/') || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
    if (!frontendFileProblem(checks)) {
      available = true;
      return next();
    }
    res.set('Cache-Control', 'no-store');
    if (req.path !== '/index.html' && path.posix.extname(req.path)) {
      res.status(404).type('text/plain').send('网页资源还未就绪');
      return;
    }
    res.set('X-OwlAgent-Starting', '1').type('html').send(req.method === 'HEAD' ? '' : render());
  });
  return false;
}

/** 仅在网页入口可以提供服务时挂载。启动页用图片跨源探测，不能让丢失的图标阻塞双击启动。 */
export function mountSplashProbe(app: Express): void {
  app.get('/favicon.svg', (req, res, next) => {
    if (req.query.owlagent !== 'start') return next();
    res.set('Cache-Control', 'no-store').type('image/svg+xml')
      .send('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"/>');
  });
}

/** 给 HTTP 服务两轮事件循环，分别接入连接和读取排队的请求。空闲时无需等固定时长。 */
export function yieldForHealthChecks(): Promise<void> {
  return new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
}

/**
 * 先挂健康检查和启动状态，再装配业务路由。请求仍走同一个 Express 栈，鉴权和请求体上限不变。
 * 等待期间不往下走，避免加载到一半时返回 404，或让未装好权限检查的接口收到请求。
 * 只有整个装配成功后才放行。失败时让入口按启动异常退出，不提供半套服务。
 */
export function createRouteLoader<T>(app: Express, install: () => Promise<T>): () => Promise<T> {
  let mounted = false;
  let pending: Promise<T> | undefined;
  // 入口在 listen 成功后调用。如果有请求先到，它和入口也只装一次。失败后不在半套路由上重试。
  const load = () => pending ??= yieldForHealthChecks().then(install).then((result) => {
    mounted = true;
    return result;
  });
  app.use(async (req, res, next) => {
    if (!mounted) {
      try {
        await load();
      } catch {
        if (!res.destroyed && !res.headersSent) res.status(503).json({ error: '业务服务启动失败' });
        return;
      }
    }
    if (!req.aborted && !res.destroyed && !res.writableEnded) next();
  });
  return load;
}

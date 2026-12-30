import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let client: typeof import('undici') | undefined;

/** 首次实际联网再载入。请求、连接池、代理与 WebSocket 必须用同一份 npm undici。 */
export function undici(): typeof import('undici') {
  return client ??= require('undici');
}

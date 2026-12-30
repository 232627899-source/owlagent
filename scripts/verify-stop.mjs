#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function emit(value, code) {
  process.stdout.write(JSON.stringify(value));
  process.exitCode = code;
}

// 没有运行档案不能推出「已经停止」。用户可能改过端口，而且只读安装无法留下端口文件。
// 这里忠实返回守卫核对结果。停止脚本再按实际进程入口、看护和监听者确认是否已经停止。
async function main() {
  const [appArg, entryArg] = process.argv.slice(2);
  if (!appArg || !entryArg) {
    emit({ ok: false, reason: 'usage: verify-stop.mjs <app-data> <backend-entry>' }, 64);
    return;
  }
  const appDataRoot = path.resolve(appArg);
  const expectedEntry = path.resolve(entryArg);
  const modulePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../apps/backend/dist/runtime/process-guard.js');
  try {
    const guardModule = await import(pathToFileURL(modulePath).href);
    const result = new guardModule.ProcessGuard(appDataRoot, { expectedEntry }).verifyStopTarget();
    emit(result, result.ok || result.reason === 'pid-not-alive' ? 0 : 2);
  } catch {
    emit({ ok: false, reason: 'helper-error（无法加载守卫模块或完成核验）' }, 3);
  }
}

await main();

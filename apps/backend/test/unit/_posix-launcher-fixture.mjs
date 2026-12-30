import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

export const SCRIPTS = ['posix-launcher.mjs', 'posix-upgrade.mjs', 'posix-autostart.mjs', 'process-mark.mjs', 'package-manifest.mjs', 'supervisor-policy.mjs', 'launcher-state.mjs'];

// 跟安装包一样让子进程加载 JS。每个文件只转换一次，慢机器上也不用每次查状态都加载 TS 工具和解析源码。
const compiled = new Map();
const templates = new Map();
const runtime = ['runtime/posix-process', 'runtime/install-guard'];
const guardedRuntime = [...runtime, 'runtime/process-guard', 'core/safe-store', 'core/persist-timing', 'core/logger', 'config/paths'];

export function prepareRuntime({ guarded = false, service = false } = {}) {
  if (process.platform === 'win32') return;
  for (const name of guarded ? guardedRuntime : runtime) {
    const file = new URL(`../../src/${name}.ts`, import.meta.url);
    if (!compiled.has(name)) compiled.set(name, stripTypeScriptTypes(fs.readFileSync(file, 'utf8'), { mode: 'transform' }));
  }
  if (service) for (const name of SCRIPTS) {
    templates.set(name, fs.readFileSync(new URL(`../../../../scripts/${name}`, import.meta.url), 'utf8'));
  }
}

export function putRuntime(put, { guarded = false, unit } = {}) {
  for (const name of guarded ? guardedRuntime : runtime) put(`app/apps/backend/dist/${name}.js`, compiled.get(name));
  if (unit) for (const [name, text] of templates) {
    put(`app/scripts/${name}`, text.replaceAll('/etc/systemd/system/owlagent.service', unit));
  }
}

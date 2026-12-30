/**
 * 可选组件（浏览器、视频处理、语音、文档转换）装在哪——macOS / Linux 的唯一真源（2026-12-23 跨平台版）。
 *
 * 程序目录在 macOS 上是签过名的 .app，往里写东西会破坏签名、更新时也会整个换掉，所以组件另放一处：
 * 环境变量 OWLAGENT_COMPONENTS_DIR，缺省是应用数据根旁边的 components。里面的子路径与 Windows 相同（engines/…、vendor/…）。
 * Windows 仍用程序目录里的「本地多模态」和 vendor，不走这里。
 */
import os from 'node:os';
import path from 'node:path';
import { resolveAppDataRoot } from '../../config/paths.js';

/** 只展开当前用户的主目录前缀，保留路径中其余字符。 */
export function expandHome(file: string): string {
  return file === '~' || file.startsWith('~/') || (process.platform === 'win32' && file.startsWith('~\\'))
    ? os.homedir() + file.slice(1) : file;
}

export function componentsDir(): string {
  const explicit = (process.env.OWLAGENT_COMPONENTS_DIR || '').trim();
  return explicit ? path.resolve(expandHome(explicit)) : path.join(path.dirname(resolveAppDataRoot()), 'components');
}

/**
 * 流程做好的文件怎么从引擎交到后端：引擎每做完一步就把文件写进这个目录，步骤行里只带文件名；后端收进媒体库，再删掉这一份。
 * 不放进那一行 JSON 里传：几 MB 的图片、PPT 会把一行撑得很长，而且引擎中途被结束时，还没交出来的就全没了。
 * 目录在 rpa/logs 下面，备份不打包 logs（core/zip.ts 的 backupExcluded）。写的那一头是引擎 cli_parser._hand_over，两边目录要一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { saveProducedFile, type ProducedFileRaw } from '../chat/file-delivery.js';
import { createLogger } from '../core/logger.js';
import { retryBusySync } from '../core/safe-store.js';
import type { MediaStore } from '../media/store.js';
import { rpaDataRoot } from './data-root.js';

const log = createLogger('rpa');
const boxDir = (): string => path.join(rpaDataRoot(), 'rpa', 'logs', 'outputs');
/** 流程跑完才来取，有的流程要连着跑几天，所以放满七天没人取的才清。 */
const KEEP_MS = 7 * 86400_000;

/** 步骤里的一件产物。handoff＝交接目录里的文件名；lost＝引擎没能写进去的原因；两样都没有＝这一步复用了上次的结果，没有做新文件。 */
interface StepOutput { kind?: ProducedFileRaw['kind']; name?: string; mime?: string; ext?: string; handoff?: string; lost?: string }
/** 给用户看的一件产物：留下来的有 url，没留下来的有 error。 */
export interface RunFile { stepId: string; name: string; type: string; url?: string; error?: string }

/** 把这些步骤做好的文件收进媒体库。步骤里只留名字和类型。 */
export function collectOutputs(media: MediaStore, profileDir: string, steps: unknown): RunFile[] {
  const files: RunFile[] = [];
  for (const s of (Array.isArray(steps) ? steps : []) as Array<{ id?: string; outputs?: StepOutput[] }>) {
    if (!Array.isArray(s.outputs)) continue;
    for (const o of s.outputs) {
      if (!o.handoff && !o.lost) continue;
      const kind = o.kind || 'file';
      const told = { stepId: s.id || '', type: kind };
      try {
        const got = takeIn(media, profileDir, kind, o);
        files.push({ ...told, name: o.name || got.name, url: got.url });
      } catch (e) {
        const { code, syscall, message } = e as NodeJS.ErrnoException;
        const error = syscall ? `读不到引擎交来的文件（${code}）` : message; // 系统原话是英文，还带着内部路径
        log.warn(`流程做好的文件没有保存下来：${o.name || kind}：${error}`);
        files.push({ ...told, name: o.name || kind, error });
      }
    }
    s.outputs = s.outputs.map(({ kind: _kind, handoff: _handoff, lost: _lost, ext: _ext, ...kept }) => kept);
  }
  sweep();
  return files;
}

function takeIn(media: MediaStore, profileDir: string, kind: ProducedFileRaw['kind'], o: StepOutput): { name: string; url: string } {
  if (o.lost) throw new Error(o.lost);
  // 只认引擎起的那种名字，带路径的一律不收：不然能把别处的文件读出来、再删掉
  if (!/^[0-9a-f]{32}$/.test(String(o.handoff))) throw new Error('文件名不对，没有收');
  const file = path.join(boxDir(), String(o.handoff));
  // Windows 上杀毒软件可能正在扫刚写好的文件，等一下再试
  const got = retryBusySync(() => saveProducedFile(media, profileDir, {
    kind, name: o.name, ext: o.ext, mime: o.mime, source_path: file,
    b64: kind === 'image' ? fs.readFileSync(file).toString('base64') : undefined,
  }, boxDir()));
  try { retryBusySync(() => fs.unlinkSync(file), { retries: 2 }); } catch { /* 还被占着：已经收好了，这一份到期再清 */ }
  return got;
}

/** 清掉没人来取的：引擎写到一半被结束，或者后端没来得及收就退出了。 */
function sweep(): void {
  let names: string[];
  try { names = fs.readdirSync(boxDir()); } catch { return; } // 还没有流程做过文件
  for (const n of names) {
    const file = path.join(boxDir(), n);
    try { if (Date.now() - fs.statSync(file).mtimeMs > KEEP_MS) fs.unlinkSync(file); } catch { /* 被占着或刚被收走：下次再说 */ }
  }
}

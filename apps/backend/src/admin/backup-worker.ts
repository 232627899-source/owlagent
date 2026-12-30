/**
 * T96 · 备份打包工作线程。
 *
 * 把「全同步的 readFileSync/writeSync 打包」搬离主线程——几百 MB 的数据根不再把事件循环焊住十几秒
 * （那会儿对话、四条 IM 长连接、/api/health 探针全卡，还会被 T97 的事件循环看门狗当成卡死收走）。
 * 主线程只等一条消息。
 */
import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import { zipFileListToChunks, type ZipFileInput } from '../core/zip.js';

const { entries, destPath } = workerData as { entries: ZipFileInput[]; destPath: string };

void (async () => {
  const fd = fs.openSync(destPath, 'w', 0o600); // 包里可能带主密钥，同机其他用户不该读得到
  try {
    const meta = await zipFileListToChunks(entries, (b) => {
      let off = 0;
      while (off < b.length) off += fs.writeSync(fd, b, off, b.length - off); // 短写补齐，绝不丢字节
    });
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    parentPort?.postMessage({ ok: true, ...meta });
  } catch (e) {
    try {
      fs.closeSync(fd);
    } catch {
      /* 已关就算了 */
    }
    parentPort?.postMessage({ ok: false, error: (e as Error).message });
  }
})();

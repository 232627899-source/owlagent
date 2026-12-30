import { getAuth } from '../auth/middleware.js';
import fs from 'node:fs';
import type { Response } from 'express';
import { runEngineStudio } from '../core/engine-run.js';
import type { MediaStore } from '../media/store.js';
import type { ResolvedVideoFormat } from '../chat/video-format.js';
import { ndjsonHead } from './upload.js';

export async function streamExportRunAndSave(
  subcmd: 'studio-timeline-export' | 'studio-timeline-export-multi' | 'studio-timeline-export-composite' | 'studio-oneclick' | 'studio-textvideo',
  payload: Record<string, unknown>,
  outPath: string,
  media: MediaStore,
  profileDir: string,
  res: Response,
  failMsg: string,
  videoFormat?: ResolvedVideoFormat,
  applyDimensions = false,
): Promise<void> {
  const writeLine = ndjsonHead(res);
  const fairKey = getAuth(res)?.username || profileDir;
  try {
    const out = await runEngineStudio(subcmd, payload, {
      timeoutMs: 1800000, fairKey, client: res,
      onStatus: (text) => writeLine({ type: 'status', text }),
    });
    if (!out.data) {
      writeLine({ type: 'error', error: out.error || failMsg });
    } else {
      const data = out.data as { report?: unknown; outPath?: string; exportReport?: unknown };
      const finalPath = typeof data.outPath === 'string' && data.outPath ? data.outPath : outPath;
      if (!fs.existsSync(finalPath)) {
        writeLine({ type: 'error', error: '导出已完成但没找到成片文件' });
      } else {
        let deliveryPath = finalPath;
        const container = videoFormat?.enabled ? videoFormat.container : 'mp4';
        if (videoFormat?.enabled) {
          const formattedPath = finalPath.replace(/\.[^.]+$/, `.formatted.${container}`);
          writeLine({ type: 'status', text: '按视频格式输出…' });
          const formatted = await runEngineStudio('video-format', {
            srcPath: finalPath, outPath: formattedPath, format: videoFormat,
            logoB64: videoFormat.logoB64, applyDimensions,
          }, { timeoutMs: 1800000, fairKey, client: res, onStatus: (text) => writeLine({ type: 'status', text }) });
          if (!formatted.data) {
            writeLine({ type: 'error', error: formatted.error || '按视频格式输出失败' });
            res.end();
            return;
          }
          deliveryPath = formattedPath;
        }
        writeLine({ type: 'status', text: '保存成片…' });
        const saved = await media.saveStream(profileDir, fs.createReadStream(deliveryPath), {
          name: `timeline-export.${container}`,
          mime: container === 'mov' ? 'video/quicktime' : 'video/mp4',
        });
        writeLine({
          type: 'result',
          data: { url: saved.url, bytes: saved.bytes, report: data.report, ...(data.exportReport !== undefined ? { exportReport: data.exportReport } : {}) },
        });
      }
    }
  } catch (e) {
    writeLine({ type: 'error', error: (e as Error).message || failMsg });
  }
  res.end();
}

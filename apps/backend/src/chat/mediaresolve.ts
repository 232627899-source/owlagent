/** 对话媒体模型选择和参考图读取。单次请求内共用配置，公开的能力说明只包含显示信息。 */
import { readFileSync } from 'node:fs';
import type { ModelStore } from '../models/store.js';
import type { MediaStore } from '../media/store.js';
import { mediaAccessForWorkspace, resolveMediaUrl, type MediaAccess } from '../media/access.js';
import type { OutputStore } from './outputs.js';
import { hasRoleModel, modelConnection, modelRouteIssue, pickGenImageModel, pickRoleModel } from '../models/model-kinds.js';
import { LOCAL_ROLE_PROVIDER, type ProviderConfig } from '../models/types.js';
import { healthBaseURL, keyHealthStatus } from '../models/health-state.js';
import { resolveKbEmbedding } from '../knowledge/embedding-source.js';

/** 媒体连接（含用户全面参数）——chat/routes.ts 与本族共用形状。 */
export type ImageGenConn = NonNullable<ReturnType<ModelStore['resolveRole']>>;
export type MediaGenConn = ImageGenConn & {
  userParams?: Record<string, unknown>;
  /** 服务商显示名（2026-09-25 自检 F-23：回执写「中转站（openai-compatible）」这类，不只是协议类型）。 */
  providerName?: string;
  /** 这一路没用上用户指定的模型、按「默认服务商 → 任一服务商」自动挑的——为什么（F-01：回落要明说，绝不悄悄换）。 */
  fallback?: string;
  /** 这家服务商最近一次密钥巡检的结论（F-12 / F-26·试运行回执转述；不带原始报错——里面可能有接口地址）。没巡检过就没有。 */
  keyCheck?: { ok: boolean; keyInvalid: boolean; at: number };
};

const labels = { image: '生图', video: '视频', threed: '3D', voice: '语音合成', music: '音乐' };
type MediaRole = keyof typeof labels;
type PickRole = MediaRole | 'asr';
type Selection = { provider: ProviderConfig; model: string; fallback?: string };
export interface MediaRoute { model: string; provider?: string; fallback?: string }

/**
 * 同一轮只读一次分配、只解密实际调用的服务商。绝不把解密后的连接放进跨轮缓存。
 * 显式分配可使用自定义模型名，未分配时优先选已登记的模型，最后才尝试官方接口的默认生图模型。
 */
export function mediaForTurn(store: ModelStore, workspaceKey: string) {
  const cfg = store.getConfig(workspaceKey);
  const providers = cfg.providers || [];
  const first = providers.find(p => p.id === cfg.defaultProvider);
  const ordered = first ? [first, ...providers.filter(p => p.id !== first.id)] : providers;
  const selected = new Map<PickRole, Selection | null>();
  const keys = new Map<string, string | undefined>();

  function choose(role: PickRole): Selection | null {
    const assigned = cfg.roles?.[role];
    if (assigned?.providerId === LOCAL_ROLE_PROVIDER) return null;
    const owner = assigned?.model ? ordered.find(p => p.id === assigned.providerId) : undefined;
    if (owner && assigned?.model) {
      // 不把已明确选择的专用操作偷偷改成另一家可能收费的生成操作。
      if (modelRouteIssue(assigned.model, role, owner.baseURL)) return null;
      if (hasRoleModel(owner, assigned.model, role)) return { provider: owner, model: assigned.model };
    }
    if (role === 'asr') return null; // 未指定云端识别时走本地，绝不自动发送录音。
    const fallback = assigned?.model
      ? '「' + labels[role] + '」指定的「' + assigned.model + '」' + (owner ? '已下架或不支持该用途' : '所在服务商已不在（删掉了或共享被收回）')
      : '「' + labels[role] + '」没指定模型';
    for (const provider of ordered) {
      const model = pickRoleModel(provider, role);
      if (model) return { provider, model, fallback };
    }
    if (role === 'image') {
      for (const provider of ordered) {
        const model = pickGenImageModel(provider);
        if (model) return { provider, model, fallback };
      }
    }
    return null;
  }

  function selection(role: PickRole) {
    if (!selected.has(role)) selected.set(role, choose(role));
    return selected.get(role);
  }

  function connection(role: PickRole): MediaGenConn | null {
    const chosen = selection(role);
    if (!chosen) return null;
    const { provider: p, model, fallback } = chosen;
    if (!keys.has(p.id)) keys.set(p.id, store.getApiKey(workspaceKey, p.id));
    const params = cfg.mediaParams?.[p.id]?.[model];
    const h = keyHealthStatus().find(k => k.username === workspaceKey && k.providerId === p.id);
    return {
      ...modelConnection(p, model, keys.get(p.id)),
      ...(p.name ? { providerName: p.name } : {}),
      ...(fallback ? { fallback } : {}),
      ...(params && typeof params === 'object' && !Array.isArray(params) && Object.keys(params).length ? { userParams: params } : {}),
      ...(h ? { keyCheck: { ok: h.ok, keyInvalid: h.keyInvalid, at: h.at } } : {}),
    };
  }

  function describe(role: MediaRole): MediaRoute | null {
    if (role === 'voice' && cfg.roles?.voice?.providerId === LOCAL_ROLE_PROVIDER) {
      return { model: cfg.roles.voice.model || '本机语音合成', provider: '本机' };
    }
    const item = selection(role);
    return item ? { model: item.model, provider: item.provider.name, fallback: item.fallback } : null;
  }

  function routing(): Record<MediaRole, MediaRoute | null> {
    return { image: describe('image'), video: describe('video'), threed: describe('threed'), voice: describe('voice'), music: describe('music') };
  }
  // 引擎的五种生成能力。识别录音的连接只用于后端转写，不能随生成参数下发。
  function generation() {
    return {
      imageGen: connection('image'), videoGen: connection('video'), threedGen: connection('threed'),
      musicGen: connection('music'), speechGen: connection('voice'),
    };
  }
  return { connection, routing, generation };
}

export function resolveImageGen(store: ModelStore, workspaceKey: string): MediaGenConn | null {
  return mediaForTurn(store, workspaceKey).connection('image');
}
export function resolveVideoGen(store: ModelStore, workspaceKey: string): MediaGenConn | null {
  return mediaForTurn(store, workspaceKey).connection('video');
}
export function resolveThreedGen(store: ModelStore, workspaceKey: string): MediaGenConn | null {
  return mediaForTurn(store, workspaceKey).connection('threed');
}
export function resolveSpeechGen(store: ModelStore, workspaceKey: string): MediaGenConn | null {
  return mediaForTurn(store, workspaceKey).connection('voice');
}
export function resolveAsrGen(store: ModelStore, workspaceKey: string): MediaGenConn | null {
  return mediaForTurn(store, workspaceKey).connection('asr');
}
export function resolveMusicGen(store: ModelStore, workspaceKey: string): MediaGenConn | null {
  return mediaForTurn(store, workspaceKey).connection('music');
}

export function mediaRoutingFor(store: ModelStore, workspaceKey: string): Record<MediaRole, MediaRoute | null> {
  return mediaForTurn(store, workspaceKey).routing();
}

/** 取对话里最近一张图的字节（供"把上面这张图做成视频"的图生视频首帧）。data:／同源 /api/media/ 都支持；取不到回 undefined。 */
function decodeImageSrc(
  src: string,
  media: MediaStore | undefined,
  access?: MediaAccess,
): { mime: string; b64: string } | undefined {
  if (src.startsWith('data:')) {
    const m = /^data:([^;]+);base64,(.+)$/.exec(src);
    if (m) return { mime: m[1], b64: m[2] };
  } else if (src.startsWith('/api/media/') && media) {
    const resolved = resolveMediaUrl(media, src, access);
    if (resolved.kind === 'ok') {
      try {
        const p = resolved.path;
        const buf = readFileSync(p);
        const ext = (p.split('.').pop() || 'png').toLowerCase();
        const mime =
          ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/png';
        return { mime, b64: buf.toString('base64') };
      } catch {
        /* 读盘失败 → 上层继续找别的图 */
      }
    }
  }
  return undefined;
}

export function resolveLastImage(
  messages: Array<{ images?: unknown }>,
  media: MediaStore | undefined,
  access?: MediaAccess,
): { b64: string; mime: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const imgs = messages[i]?.images;
    if (!Array.isArray(imgs) || !imgs.length) continue;
    const hit = decodeImageSrc(String(imgs[imgs.length - 1] || ''), media, access);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Seedance 2.x「多模态参考生视频·多张参考图」（用户 2026-08-15）：把本对话**最近几张图**
 * （从新到旧、去重、最多 9 张＝官方参考图上限）一并带给引擎，供 make_video 的
 * reference_last_images「用这几张图做视频」用。来源两路合并：请求消息里用户带的图 +
 * 本对话已记录的产出图（OutputStore，含 AI 生成过的图——参考素材最常见的正是刚生成的那几张）。
 */
export function resolveRecentImages(
  messages: Array<{ images?: unknown }>,
  media: MediaStore | undefined,
  outputs: OutputStore | undefined,
  workspaceKey: string,
  convId: string,
  limit = 9,
  access?: MediaAccess,
): { b64: string; mime: string }[] {
  const owner = access ?? mediaAccessForWorkspace(media, workspaceKey);
  const out: { b64: string; mime: string }[] = [];
  const seen = new Set<string>();
  const push = (x: { b64: string; mime: string } | undefined): void => {
    if (!x || seen.has(x.b64) || out.length >= limit) return;
    seen.add(x.b64);
    out.push(x);
  };
  // ① 请求消息里的图（新→旧：后出现的更近）
  for (let i = messages.length - 1; i >= 0 && out.length < limit; i--) {
    const imgs = messages[i]?.images;
    if (!Array.isArray(imgs) || !imgs.length) continue;
    for (let j = imgs.length - 1; j >= 0 && out.length < limit; j--) {
      push(decodeImageSrc(String(imgs[j] || ''), media, owner));
    }
  }
  // ② 本对话产出图（OutputStore 只记图片类、按时间新→旧；AI 生成的图只有这里有）
  if (out.length < limit && media && outputs) {
    const recs = (outputs.listFor(workspaceKey, [convId])[convId] || [])
      .slice()
      .sort((a, b) => b.at - a.at);
    for (const r of recs) {
      if (out.length >= limit) break;
      if (!r.url) continue;
      const resolved = resolveMediaUrl(media, r.url, owner);
      if (resolved.kind !== 'ok') continue;
      try {
        const p = resolved.path;
        const buf = readFileSync(p);
        const ext = (p.split('.').pop() || 'png').toLowerCase();
        const mime =
          r.mime || (ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png');
        push({ b64: buf.toString('base64'), mime });
      } catch {
        /* 读盘失败跳过这张 */
      }
    }
  }
  return out;
}

/**
 * 能力总览里「向量模型」那一句（2026-09-27 本机自检 F-04：总览读的是用途配置、体检提醒读的是知识库解析出的那个，两处说法打架）：
 * 与知识库检索、体检探活同一处解析（knowledge/embedding-source.resolveKbEmbedding）；最近一次巡检说这条用不了，就照实写
 * 「现在用不了、正按关键词查」——只转「HTTP 状态码」，别的原始报错不转（可能带地址）。回 null＝用的是随包内置本地向量模型。
 */
export function embeddingRoutingFor(store: ModelStore, workspaceKey: string): { model: string; failing?: string } | null {
  let remote: { baseURL: string; model: string } | undefined;
  try {
    remote = resolveKbEmbedding(store, workspaceKey).remote;
  } catch {
    return null;
  }
  if (!remote) return null;
  const { baseURL, model } = remote;
  const h = keyHealthStatus().find(k => k.providerId === 'embedding' && k.username === workspaceKey &&
    (!k.embeddingModel || k.embeddingModel === model) && k.baseURL === healthBaseURL(baseURL));
  return { model: remote.model, ...(h && !h.ok ? { failing: /^HTTP \d{3}$/.test(h.error || '') ? (h.error as string) : '用不了' } : {}) };
}

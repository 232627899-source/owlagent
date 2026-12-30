import { Router } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import type { PluginsStore } from './store.js';
import { buildSystemModules, buildCapabilityBrief } from './capability-catalog.js';
import type { ModelStore } from '../models/store.js';
import { mediaRoutingFor, embeddingRoutingFor } from '../chat/mediaresolve.js'; // F-01 媒体几路 / 本机自检 F-04 向量模型：显示实际会用的那个（与生成工具、检索同一处解析）
import type { SkillsStore } from '../skills/store.js';
import type { ToolSettingsStore } from '../tools/store.js';
import type { PresetStore } from './presets.js'; // 插件预设（2026-10-18）：只组合工具开关，不碰模型/人设

/** 系统能力插件目录的动态依赖（都可选：哪个没接就显示占位状态，目录仍全量可见）。 */
export interface CapabilityDeps {
  modelStore?: ModelStore;
  skillsStore?: SkillsStore;
  toolSettings?: ToolSettingsStore;
  channelsCount?: (workspaceKey?: string) => { total: number; enabled: number };
  /** 预设存储（缺省＝这组接口不挂，旧部署零影响）。 */
  presets?: PresetStore;
}

/**
 * 插件管理（05 篇模块 7 / 权限 plugins）：列出 / 安装 / 更新 / 卸载 / 启用禁用。
 * ⑧ 按「当前角色的工作区」隔离（a.workspaceKey）：每个角色一套独立插件；默认角色＝既有数据。
 * 插件清单管理层；真实加载与子命令/适配器/记忆提供方注册由引擎插件系统接入（06 篇）。
 * 2026-08-15 起另有「系统能力插件」目录（GET /system-modules）：模型/工具/技能/会话/沙箱/存储/循环/调度/UI
 * 九大类全部能力登记为插件模块，插件页可见、标依赖与替换指引（用户「所有 agent 能力都由插件组合而成」）。
 */
export function createPluginsRouter(store: PluginsStore, caps?: CapabilityDeps): Router {
  const r = Router();
  const perm = requirePermission('plugins');

  // —— 系统能力插件目录（用户 2026-08-15：所有 agent 能力=插件，全部在插件页可见）——
  r.get('/system-modules', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    const mc = caps?.modelStore?.getConfig(a.workspaceKey);
    const skills = caps?.skillsStore?.list(a.workspaceKey);
    const disabled = caps?.toolSettings?.getDisabledUnits(a.workspaceKey) || [];
    const channels = caps?.channelsCount?.(a.workspaceKey) || { total: 0, enabled: 0 };
    const modules = buildSystemModules({
      models: mc
        ? {
            defaultProviderId: mc.defaultProvider,
            defaultModel: mc.defaultModel,
            roles: mc.roles,
            media: caps?.modelStore ? mediaRoutingFor(caps.modelStore, a.workspaceKey) : undefined, // F-01：与对话里的能力总览同一处解析
            embedding: caps?.modelStore ? embeddingRoutingFor(caps.modelStore, a.workspaceKey) : undefined, // 本机自检 F-04：向量模型也同一处解析
            providers: mc.providers.map((p) => ({ id: p.id, name: (p as { name?: string }).name })),
          }
        : undefined,
      skills: skills ? { total: skills.skills.length, enabled: skills.skills.filter((s) => !skills.mutedIds.includes(s.id)).length } : undefined,
      channels,
      disabledToolUnits: disabled,
    });
    res.json({ modules, brief: buildCapabilityBrief(modules) });
  });


  // —— 插件预设（2026-10-18·阶段③第一刀）：名字 + 一组「关掉的能力单元」。应用＝写当前角色的减法名单。 ——
  r.get('/presets', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    if (!caps?.presets) {
      res.json({ presets: [] });
      return;
    }
    res.json({ presets: caps.presets.list(a.workspaceKey) });
  });

  r.post('/presets', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    if (!caps?.presets) {
      res.status(503).json({ error: '预设功能未启用' });
      return;
    }
    // 预设重版（2026-10-18）：把**当前默认对话模型**一并记进这条预设（前端不必知道模型在哪），应用时再切回它。
    // 取不到（没配模型/旧数据）就不带 model 字段——只管工具，绝不瞎猜一个模型。
    const body = (req.body ?? {}) as Record<string, unknown>;
    let model: { providerId: string; model: string } | undefined;
    try {
      const mc = caps?.modelStore?.getConfig(a.workspaceKey);
      if (mc?.defaultProvider && mc?.defaultModel) model = { providerId: mc.defaultProvider, model: mc.defaultModel };
    } catch {
      /* 读配置失败 → 这条预设只管工具 */
    }
    const out = caps.presets.create(a.workspaceKey, { name: body.name, disabledUnits: body.disabledUnits, model });
    if (out.error) {
      res.status(400).json({ error: out.error });
      return;
    }
    res.json({ ok: true, preset: out.preset, presets: caps.presets.list(a.workspaceKey) });
  });

  r.delete('/presets/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    if (!caps?.presets) {
      res.status(503).json({ error: '预设功能未启用' });
      return;
    }
    const out = caps.presets.remove(a.workspaceKey, req.params.id);
    if (!out.removed) {
      res.status(400).json({ error: out.error || '删不掉' });
      return;
    }
    res.json({ ok: true, presets: caps.presets.list(a.workspaceKey) });
  });

  /** 应用预设：把这份减法名单写进当前角色的工具设置（与 /api/tools/settings 同一处真源）。 */
  r.post('/presets/:id/apply', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    if (!caps?.presets || !caps?.toolSettings) {
      res.status(503).json({ error: '预设功能未启用' });
      return;
    }
    const preset = caps.presets.get(a.workspaceKey, req.params.id);
    if (!preset) {
      res.status(404).json({ error: '预设不存在' });
      return;
    }
    const disabled = caps.toolSettings.setDisabledUnits(a.workspaceKey, preset.disabledUnits);
    // 预设重版：带模型的预设一并切默认对话模型；切不动（服务商/模型已删）如实回报，工具那半照常生效。
    let modelApplied = false;
    let modelError: string | undefined;
    if (preset.model) {
      try {
        const mc = caps.modelStore?.getConfig(a.workspaceKey);
        const prov = mc?.providers.find((x) => x.id === preset.model!.providerId);
        if (!prov) modelError = '这条预设里的服务商已经不在了（模型配置里找不到），只切了工具开关';
        else if (!(prov.models || []).includes(preset.model.model)) modelError = `这条预设里的模型「${preset.model.model}」已经不在该服务商的清单里，只切了工具开关`;
        else {
          caps.modelStore!.setDefault(a.workspaceKey, preset.model.providerId, preset.model.model);
          modelApplied = true;
        }
      } catch (e) {
        modelError = '切换模型失败：' + (e as Error).message;
      }
    }
    res.json({ ok: true, applied: preset.id, disabled, modelApplied, ...(modelError ? { modelError } : {}) });
  });

  // 能力目录（command/channel/memory/tool），供前端渲染"安装插件"表单。
  r.get('/capabilities', requireAuth, perm, (_req, res) => {
    res.json({ capabilities: store.capabilities() });
  });

  r.get('/', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json(store.list(a.workspaceKey));
  });

  // 安装插件＝登记一份清单。
  r.post('/', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const p = store.install(a.workspaceKey, (req.body ?? {}) as Record<string, unknown>);
    if (!p) {
      res.status(400).json({ error: '缺少插件名称（或插件数已达上限）' });
      return;
    }
    res.json({ ok: true, plugin: p, ...store.list(a.workspaceKey) });
  });

  r.put('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const p = store.update(a.workspaceKey, req.params.id, (req.body ?? {}) as Record<string, unknown>);
    if (!p) {
      res.status(404).json({ error: '插件不存在' });
      return;
    }
    res.json({ ok: true, plugin: p, ...store.list(a.workspaceKey) });
  });

  r.post('/:id/enabled', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const enabled = !!(req.body as { enabled?: unknown })?.enabled;
    const p = store.setEnabled(a.workspaceKey, req.params.id, enabled);
    if (!p) {
      res.status(404).json({ error: '插件不存在' });
      return;
    }
    res.json({ ok: true, plugin: p, ...store.list(a.workspaceKey) });
  });

  // 卸载插件。
  r.delete('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const ok = store.remove(a.workspaceKey, req.params.id);
    res.status(ok ? 200 : 404).json({ ok, ...store.list(a.workspaceKey) });
  });

  return r;
}

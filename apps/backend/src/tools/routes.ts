import { Router, type Request, type Response, type NextFunction } from 'express';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { TOOL_CATALOG } from './catalog.js';
import { TOOL_SPECS, isEditableEngineTool } from './spec.js';
import type { ToolSettingsStore } from './store.js';

/**
 * 工具/插件纳管（用户 2026-07-04·#437 / 2026-07-05·#438 Part C）：把引擎全部内置工具在插件页展示出来。
 *  · GET  /catalog                    全部能力单元（静态权威目录，供插件页分组展示）——全员可读。
 *  · GET  /settings                   当前角色关掉了哪些能力单元。
 *  · PUT  /settings                   覆盖设置当前角色关掉的能力单元。
 *  · POST /restore-factory            当前角色恢复出厂（一个都不关）。
 *  —— 以下「编辑工具·出厂参数覆盖」仅**管理员**可用（#438 Part C / Part B：普通用户只能开关、不能改工具本身）——
 *  · GET  /overrides                  每个工具的运作过程(说明书) + 可调安全项定义 + 当前全局覆盖值。
 *  · PUT  /overrides/:toolId          覆盖设置某工具的出厂参数（净化后落盘）。
 *  · POST /overrides/:toolId/restore  某工具恢复出厂（删掉它的覆盖）。
 *
 * ⑧ 开关类按「当前角色的工作区」隔离（a.workspaceKey）：一个角色 / 用户改不动另一个角色 / 用户的开关。
 * 权限：开关类沿用插件页（requirePermission('plugins')）；出厂参数覆盖是**全局**改动、影响所有人，硬性仅管理员（adminOnly）。
 * 安全：开关只存**减法名单**（关掉哪些工具）绝不放开被授权门关着的高危工具；覆盖只开放**层面安全**的项（字体 / 颜色 /
 *   追加文本 / 夹了范围的数字·见 spec.ts），怎么填都不会把版面 / 生成搞坏，且引擎侧再校验一遍脏值回出厂。
 */
export function createToolsRouter(store: ToolSettingsStore): Router {
  const r = Router();
  const perm = requirePermission('plugins');
  // 出厂参数覆盖是全局改动（影响所有人），硬性仅管理员——普通用户 / 代登态一律拒（Part B：普通用户只能开关、不能改工具本身）。
  const adminOnly = <P>(_req: Request<P>, res: Response, next: NextFunction): void => {
    if (getAuth(res)?.role === 'admin') {
      next();
      return;
    }
    res.status(403).json({ error: '仅管理员可编辑工具的出厂参数' });
  };

  // 权威目录（全部能力单元）：静态，与用户无关，供前端渲染分组开关。
  r.get('/catalog', requireAuth, perm, (_req, res) => {
    res.json({ catalog: TOOL_CATALOG });
  });

  // 当前角色关掉了哪些能力单元。
  r.get('/settings', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ disabled: store.getDisabledUnits(a.workspaceKey) });
  });

  // 覆盖设置当前角色关掉的能力单元（净化后落盘；未知 id 忽略）。
  r.put('/settings', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const disabled = store.setDisabledUnits(a.workspaceKey, (req.body as { disabled?: unknown })?.disabled);
    res.json({ ok: true, disabled });
  });

  // 恢复出厂：清空当前角色的减法名单。
  r.post('/restore-factory', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    store.restoreFactory(a.workspaceKey);
    res.json({ ok: true, disabled: store.getDisabledUnits(a.workspaceKey) });
  });

  // ── 编辑工具·出厂参数覆盖（仅管理员）──
  // 说明书（每个工具的运作过程 + 可调安全项定义）＋当前全局覆盖值。前端据此渲染「编辑」弹窗。
  r.get('/overrides', requireAuth, adminOnly, (_req, res) => {
    res.json({ specs: TOOL_SPECS, overrides: store.getToolOverridesFlat() });
  });

  // 覆盖设置某工具的出厂参数（body＝该工具的扁平 knob 值；净化后落盘）。未知 / 不可编辑工具→404。
  r.put('/overrides/:toolId', requireAuth, adminOnly, (req, res) => {
    const toolId = req.params.toolId;
    if (!isEditableEngineTool(toolId)) {
      res.status(404).json({ error: '该工具不开放出厂参数编辑' });
      return;
    }
    const saved = store.setToolOverride(toolId, (req.body as { overrides?: unknown })?.overrides);
    res.json({ ok: true, tool: toolId, overrides: saved });
  });

  // 某工具恢复出厂：删掉它的覆盖节点。未知 / 不可编辑工具→404。
  r.post('/overrides/:toolId/restore', requireAuth, adminOnly, (req, res) => {
    const toolId = req.params.toolId;
    if (!isEditableEngineTool(toolId)) {
      res.status(404).json({ error: '该工具不开放出厂参数编辑' });
      return;
    }
    store.restoreToolOverride(toolId);
    res.json({ ok: true, tool: toolId, overrides: store.getToolOverridesFlat()[toolId] || {} });
  });

  return r;
}

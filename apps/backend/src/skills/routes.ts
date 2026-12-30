import { Router } from 'express';
import { computeSkillEffects, type EffectConv } from './effect.js'; // 技能成效账（2026-09-21）
import { DiscoverStore, type DiscoverSuggestion } from './discover.js'; // 自动发现该存成技能的事（2026-09-21）
import { requireAuth, requirePermission, getAuth, requireAdmin } from '../auth/middleware.js';
import { SHARED_SKILLS_KEY, RECOMMEND_CATALOG_KEY, SKILLS_PKG_KIND, type SkillsStore, type SkillMatchMethod } from './store.js';
import type { PersonaStore } from '../personas/store.js';
import type { AccountStore } from '../auth/accounts.js';
import type { KnowledgeStore } from '../knowledge/store.js';
import { refreshSubscribedKnowledge } from './subscriptions.js';
export { refreshSubscribedKnowledge, refreshAllSubscribedSkills } from './subscriptions.js';
import type { MediaStore } from '../media/store.js'; // 技能附带文件落盘（2026-09-21·带东西）
import path from 'node:path';
import { parseResolution } from '../core/import-resolution.js';
import { createLogger } from '../core/logger.js';
import { skillMatchModelKey } from '../core/workspace-key.js'; // T131：技能匹配取模型的键＝当前角色工作区（单源）

/** 技能备份区操作审计（FR5 §8.9「全程留痕」）：只记元信息（谁/何时/删了几条/释放多少字节），**绝不记技能正文**，防机密随日志泄露。 */
const log = createLogger('skills-routes');

/**
 * 技能管理（05 篇模块 6 / 权限 skills）：增删改查 + 启用/禁用。
 * ⑧ 按「当前角色的工作区」隔离（a.workspaceKey）：每个角色有自己独立的一套技能；默认角色＝既有数据。
 * v1 技能＝可复用指令；前端"使用"时把指令填进输入框（不经后端，纯前端交互）。
 */
/**
 * 成效账 + 自动发现（优化清单第 6 条·2026-09-21）的接线件：都可缺省（缺省→对应路由 503 如实说，别的路由零回归）。
 *  - listConversations：读本工作区会话（成效账要对 👍/👎；自动发现要读用户说过的话）。
 *  - discover：跑一次「反复在做却还没技能」的发现（bootstrap 接向量 / 模型）；store：忽略键与上次结果的小文件。
 */
export interface SkillsExtraDeps {
  listConversations?: (workspaceKey: string) => EffectConv[];
  discover?: (workspaceKey: string) => Promise<{ suggestions: DiscoverSuggestion[]; method: 'vector' | 'token'; note: string }>;
  discoverStore?: DiscoverStore;
  /** 技能附带文件（2026-09-21·带东西）：文件经本人媒体目录落盘（MediaStore.saveFileB64）；缺省→上传路由 503。 */
  media?: MediaStore;
}

export function createSkillsRouter(store: SkillsStore, personas?: PersonaStore, accounts?: AccountStore, knowledge?: KnowledgeStore, extra: SkillsExtraDeps = {}): Router {
  const r = Router();
  const perm = requirePermission('skills');

  const adminOnly = requireAdmin; // FR10 §12.3 跨用户下发/克隆专属（与用户管理同一口径·已归一 auth/middleware）

  /** 该用户**自己**所有角色工作区键的集合（默认角色＝用户名 + 各角色 r:<id>）。用于校验复制目标必须是"自己的角色"。 */
  const ownWorkspaceKeys = (username: string): string[] => {
    const keys = [username]; // 默认角色（默认助手）＝用户名工作区
    if (personas) {
      try {
        for (const p of personas.list(username).personas) if (p.workspaceKey) keys.push(p.workspaceKey);
      } catch {
        /* 角色解析异常不影响主流程：至少允许默认角色 */
      }
    }
    return keys;
  };

  /** 该用户「可作为复制目标的其他角色」清单（含默认助手，**排除当前所在角色**），带可读名称供前端选择。 */
  const copyTargets = (username: string, currentKey: string): Array<{ workspaceKey: string; name: string }> => {
    const out: Array<{ workspaceKey: string; name: string }> = [];
    let defaultName = '默认助手';
    if (personas) {
      try {
        const { personas: list, defaultRole } = personas.list(username);
        if (defaultRole?.name) defaultName = defaultRole.name;
        out.push({ workspaceKey: username, name: defaultName });
        for (const p of list) if (p.workspaceKey) out.push({ workspaceKey: p.workspaceKey, name: p.name });
      } catch {
        out.length = 0;
        out.push({ workspaceKey: username, name: defaultName });
      }
    } else {
      out.push({ workspaceKey: username, name: defaultName });
    }
    return out.filter((t) => t.workspaceKey !== currentKey); // 复制目标＝当前角色之外的角色
  };

  r.get('/', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json(store.list(a.workspaceKey));
  });

  // 能力层白名单目录（FR3 §六层能力包③「能力层·真能干活」）：返回 [{tag,label}]，供前端编辑器渲染「可调用系统能力」复选框、
  // 并把 tag→人话名对齐到后端唯一真相（前端不再各写一份能力清单——同一逻辑只留一处）。静态目录、不含用户数据。
  // 放在 /:id 之前注册（且本路由器无 GET /:id），路径不冲突。
  r.get('/capabilities', requireAuth, perm, (_req, res) => {
    res.json({ capabilities: store.capabilityCatalog() });
  });

  // 一键补齐（用户 2026-06-30）：技能编辑页「保存修改 / 取消」之间那个按钮——把**还没填**的可选字段
  //   （触发词 / 示例问法 / 可调用系统能力 / 多步编排 / 技能专属知识库 / 产出模板），用本账号的对话大模型按「已填内容」自动补齐成草稿回前端
  //   （用户过目后再保存）。走 skills 权限即可（「在用技能」编辑者、「岗位推荐技能」管理员都用得上同一个编辑器）；
  //   T131：模型按**当前角色工作区**选用（modelKey = skillMatchModelKey(a)，与召回的对话模型法同一把尺；
  //   该工作区没配模型时由 bootstrap 的 modelKeyForRun 回落到账号，绝不因换角色就补齐不了）。
  //   **只读不落库**：补齐结果交前端填进空框，保存仍走既有 create/update（同一逻辑只留一处）。
  //   没配对话模型 / 调用失败 / 没解析出 → 后端如实回 400 + 原因（前端原样提示，不假装补齐成功）。放在 /:id 之前注册，路径不冲突。
  r.post('/autofill', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const r2 = await store.autofillSkillFields(skillMatchModelKey(a), (req.body ?? {}) as Record<string, unknown>);
    if (!r2.ok) {
      res.status(400).json({ error: r2.error || '自动补齐失败，请稍后再试' });
      return;
    }
    res.json({ ok: true, filled: r2.filled });
  });

  // 知识订阅·可订阅知识源清单（FR7 §十）：返回本工作区知识库的条目（id/标题/启停/字数），供编辑器渲染「订阅知识源」勾选。
  // 走 skills 权限（技能编辑者即可订阅自己工作区的知识，不额外要 memory 权限——避免反向耦合知识权限）；只回元信息不回正文（省流量、订阅选择够用、不泄正文）。
  // knowledge 未注入（理论上不会）→ 回空清单，绝不报错。放在 /:id 之前注册（本路由器无 GET /:id），路径不冲突。
  r.get('/knowledge-sources', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    if (!knowledge) {
      res.json({ sources: [] });
      return;
    }
    const sources = knowledge.list(a.workspaceKey).entries.map((e) => ({
      id: e.id,
      title: e.title,
      enabled: e.enabled,
      length: (e.content || '').length,
    }));
    res.json({ sources });
  });

  // 一键批量导出：把当前工作区的全部技能导成「固定格式技能包」（前端据此触发下载、可在别处一键导入批量安装）。
  // 放在 /:id 之前注册（且本路由器无 GET /:id），路径不冲突。
  r.get('/export', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json(store.exportAll(a.workspaceKey));
  });

  // 选择性导出（FR9 §11.3）：传技能 id 列表 → 只把所选技能导成技能包（保持列表原顺序）。
  // id 列表走 body 故用 POST；不存在的 id 静默跳过、空列表 → 空包。放在 /:id 之前注册，路径不冲突。
  r.post('/export-selected', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const raw = (req.body as { ids?: unknown })?.ids;
    const ids = Array.isArray(raw) ? (raw.filter((x) => typeof x === 'string') as string[]) : [];
    res.json(store.exportMany(a.workspaceKey, ids));
  });

  // 导入预扫描（dry-run，FR9 §11.4）：吃技能包 → 只读分类（全新/相同自动略过/同名冲突/非法），回冲突清单供前端裁决。绝不改库。
  // 放在 /:id 之前注册，路径不冲突。
  r.post('/import/preview', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { kind?: unknown; items?: unknown };
    if (body.kind !== SKILLS_PKG_KIND) {
      res.status(400).json({ error: '这不是技能包文件（格式不符），请选择由「批量导出」导出的技能包' });
      return;
    }
    res.json(store.previewImport(a.workspaceKey, body.items));
  });

  // 一键批量导入：吃技能包 → 校验是技能包 → 批量建技能。
  //  · 无 resolution（旧调用）＝按「名称＋内容」去重：同名但内容不同＝都装、连内容一字不差才跳过、不覆盖既有、无数量上限；
  //  · 带 resolution（FR9 §11.4）＝对同名冲突按用户裁决：覆盖(旧版先备份可回滚)/跳过/都留；相同自动略过。
  // 回执含旧字段(imported/skippedDup/skippedInvalid 向后兼容) + 新明细 result(新增/覆盖/跳过/都留/相同略过/非法)。
  r.post('/import', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { kind?: unknown; items?: unknown; resolution?: unknown };
    if (body.kind !== SKILLS_PKG_KIND) {
      res.status(400).json({ error: '这不是技能包文件（格式不符），请选择由「批量导出」导出的技能包' });
      return;
    }
    const resolution = parseResolution(body.resolution);
    const detail = store.importWithResolution(a.workspaceKey, body.items, resolution);
    res.json({
      ok: true,
      imported: detail.added + detail.kept,
      skippedDup: detail.identicalSkipped,
      skippedInvalid: detail.invalid,
      result: detail,
      ...store.list(a.workspaceKey),
    });
  });

  // 覆盖备份区（FR9 §11.4「覆盖可回滚」）：列出 / 恢复 / 删除被覆盖式导入替换掉的旧版技能。放在 /:id 之前注册，路径不冲突。
  r.get('/backups', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json(store.listBackups(a.workspaceKey));
  });
  // 版本对比（FR5 §8.8「与当前版并排看 changeSummary」/ Q5「用户怎么区分哪个版本是哪个」）：两侧 ref＝'current:<skillId>'（当前在用版）或 备份 id（历史版本）
  //   → 逐字段差异（短文本整段对照 / 长正文字数+开头预览 / 清单逐项+新增移除）。任一侧缺 → 400；解析不到（已删）→ 404。静态路径，放在 /backups/:id 之前注册不冲突。
  r.post('/backups/compare', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { a?: unknown; b?: unknown };
    const aRef = typeof body.a === 'string' ? body.a : '';
    const bRef = typeof body.b === 'string' ? body.b : '';
    if (!aRef || !bRef) {
      res.status(400).json({ error: '请提供要对比的两个版本' });
      return;
    }
    const cmp = store.compareVersions(a.workspaceKey, aRef, bRef);
    if (!cmp) {
      res.status(404).json({ error: '版本不存在（可能已删除）' });
      return;
    }
    res.json(cmp);
  });
  r.post('/backups/:id/restore', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const s = store.restoreBackup(a.workspaceKey, req.params.id);
    if (!s) {
      res.status(404).json({ error: '备份不存在' });
      return;
    }
    res.json({ ok: true, skill: s, ...store.list(a.workspaceKey) });
  });
  // 回到这个版本（FR5 §8.8「一键回滚·可逆·不丢」）：把该备份内容就地设回当前生效，回滚前先把当前版存进时间线（origin=rollback）→ 当前版不丢、可再回滚。
  // 目标技能已删时退化为「恢复成新技能」（recoveredAsNew=true）。同时回传刷新后的技能列表与备份时间线（时间线会多出"回滚前的版本"一条）。
  r.post('/backups/:id/rollback', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const r0 = store.rollbackToBackup(a.workspaceKey, req.params.id);
    if (!r0) {
      res.status(404).json({ error: '备份不存在' });
      return;
    }
    res.json({ ok: true, skill: r0.skill, recoveredAsNew: r0.recoveredAsNew, ...store.list(a.workspaceKey), ...store.listBackups(a.workspaceKey) });
  });
  r.delete('/backups/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const ok = store.removeBackup(a.workspaceKey, req.params.id);
    if (ok) log.info('备份删除·单条', { user: a.username, workspace: a.workspaceKey, id: req.params.id });
    res.status(ok ? 200 : 404).json({ ok, ...store.listBackups(a.workspaceKey) });
  });

  // —— 备份区·版本清理与收藏（FR5 §8.9）——以下四条均放在 /:id 之前注册，路径以 /backups 开头不与 /:id 冲突。
  // 收藏/取消收藏一条备份（§8.9「收藏保护」）：收藏＝标为基准/稳定版，默认不参与「一键清理」、也不被软上限自动淘汰。
  r.post('/backups/:id/star', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const starred = !!(req.body as { starred?: unknown })?.starred;
    const b = store.setBackupStarred(a.workspaceKey, req.params.id, starred);
    if (!b) {
      res.status(404).json({ error: '备份不存在' });
      return;
    }
    res.json({ ok: true, backup: b, ...store.listBackups(a.workspaceKey) });
  });

  // 给某条备份「改名 / 清除自定义名」（FR5 §8.7 label「用户可改名」，让版本时间线更好认）：传空串＝清除、回落按技能名/来源显示。
  r.post('/backups/:id/label', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const raw = (req.body as { label?: unknown })?.label;
    const label = typeof raw === 'string' ? raw : '';
    const b = store.setBackupLabel(a.workspaceKey, req.params.id, label);
    if (!b) {
      res.status(404).json({ error: '备份不存在' });
      return;
    }
    res.json({ ok: true, backup: b, ...store.listBackups(a.workspaceKey) });
  });

  // 批量删除（§8.9「手动删除·多选/全选」）：按 id 一次性真删多条（不进回收站）。收藏的也可被显式勾选删除（尊重用户主动选择）。
  r.post('/backups/remove', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const raw = (req.body as { ids?: unknown })?.ids;
    const ids = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
    if (!ids.length) {
      res.status(400).json({ error: '未选择要删除的备份' });
      return;
    }
    const { removed, backups } = store.removeBackups(a.workspaceKey, ids);
    if (removed > 0) log.info('备份删除·多选', { user: a.username, workspace: a.workspaceKey, removed });
    res.json({ ok: true, removed, backups });
  });

  // 一键清理·预览（§8.9 dry-run）：算出"只保留最近 N 版 ＋ 我收藏的"将删清单，绝不改库，供用户过目确认。
  r.post('/backups/cleanup/preview', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const keepN = Number((req.body as { keepN?: unknown })?.keepN);
    const preview = store.previewBackupCleanup(a.workspaceKey, Number.isFinite(keepN) ? keepN : 0);
    res.json(preview);
  });

  // 一键清理·执行（§8.9「确认后真删、释放空间」）：保留"最近 N 版非收藏 ＋ 全部收藏"，其余物理删除。
  r.post('/backups/cleanup', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const keepN = Number((req.body as { keepN?: unknown })?.keepN);
    const { removed, freedApprox, backups } = store.cleanupBackups(a.workspaceKey, Number.isFinite(keepN) ? keepN : 0);
    if (removed > 0)
      log.info('备份一键清理', { user: a.username, workspace: a.workspaceKey, keepN, removed, freedApprox });
    res.json({ ok: true, removed, freedApprox, backups });
  });

  // 自动清理策略（§8.9「可选自动清理，默认关」）：读 / 设；开启后超过 N 版自动删最老的非收藏旧版（绝不碰收藏/当前）。
  r.get('/backups/retention', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ policy: store.getRetentionPolicy(a.workspaceKey) });
  });
  r.post('/backups/retention', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { enabled?: unknown; keepN?: unknown };
    const patch: { enabled?: boolean; keepN?: number } = {};
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
    if (body.keepN !== undefined && Number.isFinite(Number(body.keepN))) patch.keepN = Number(body.keepN);
    const r2 = store.setRetentionPolicy(a.workspaceKey, patch);
    log.info('备份自动清理策略已更新', {
      user: a.username,
      workspace: a.workspaceKey,
      enabled: r2.policy.enabled,
      keepN: r2.policy.keepN,
      removed: r2.removed,
      freed: r2.freed,
    });
    res.json({ ok: true, ...r2 });
  });

  // 召回（自动触发 / 可解释，需求文档 FR2）：给「当轮用户输入草稿」→ 回「与之相关的已启用技能」(身份+可解释理由，**不含指令正文**)。
  // 供前端在输入时提示"要不要用这些技能"；置顶技能视作常驻始终在列。放在 /:id 之前注册，路径不冲突。
  r.post('/recall', requireAuth, perm, async (req, res) => {
    const a = getAuth(res)!;
    const text = typeof (req.body as { text?: unknown })?.text === 'string' ? (req.body as { text: string }).text : '';
    // ★一站式按本角色「技能匹配方式」算**一次**当轮 override（关键词/向量/对话模型），同一张表产出四段诊断 + 阈值——
    //   matches＝命中(与真实注入同口径)、nearMisses＝差一点、mutedHits＝被否决挡下、disabledHits＝被停用挡下；
    //   非关键词方式下四段也走同一次匹配结果（口径统一、只算一次省开销）。技能按工作区隔离；
    //   T131：向量法/对话模型法取模型也按**当前角色工作区**（与对话本身同一套模型链），此前按账号 username 会拿错角色的模型。
    const { matches, nearMisses, mutedHits, disabledHits, threshold } = await store.recallAll(a.workspaceKey, text, {
      limit: 12,
      modelKey: skillMatchModelKey(a),
    });
    res.json({ matches, nearMisses, mutedHits, disabledHits, threshold });
  });

  // 自动调用记录（需求文档 FR2 line192 / NFR「可解释·可观测·可审计」）：回看本工作区**每一轮自动应用了哪些技能**
  //   （时间 + 问题前 80 字 + 技能名/置信度/理由，绝不含指令正文）。供技能面板「自动调用记录」分区展示。
  //   ?limit=N 限条数（缺省/非法 → 回最近 50 条；已被环形上限 100 封顶）。静态路径，放在 /:id 之前注册不冲突。
  r.get('/audit', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const raw = Number((req.query as { limit?: unknown })?.limit);
    const limit = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 100) : 50;
    res.json({ entries: store.listAudit(a.workspaceKey, limit) });
  });

  // 自动触发策略（FR2「可控：默认按角色开、灵敏度可调、可按角色关闭」）：读 / 设。按当前角色工作区隔离。
  // 放在 /:id 之前注册：两段路径 /recall/policy 不会被 /:id 或 /:id/xxx 捕获，路径不冲突。
  r.get('/recall/policy', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ policy: store.getAutoTriggerPolicy(a.workspaceKey) });
  });
  r.post('/recall/policy', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { enabled?: unknown; minScore?: unknown; method?: unknown };
    const patch: { enabled?: boolean; minScore?: number; method?: SkillMatchMethod } = {};
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
    if (body.minScore !== undefined && Number.isFinite(Number(body.minScore))) patch.minScore = Number(body.minScore);
    // 技能匹配方式（关键词/向量大模型/对话大模型）：只透传字符串，store.setAutoTriggerPolicy 内部 normalizeMatchMethod 归一（脏值回落 keyword）。
    if (typeof body.method === 'string') patch.method = body.method as SkillMatchMethod;
    const policy = store.setAutoTriggerPolicy(a.workspaceKey, patch);
    log.info('自动触发策略已更新', { user: a.username, workspace: a.workspaceKey, enabled: policy.enabled, minScore: policy.minScore, method: policy.method });
    res.json({ ok: true, policy });
  });

  // 工作流自沉淀（FR6 US4「连续三次做同一串就提议存成技能」/ Q2「主动提议·可一键采纳/忽略」）：
  //   ① 列出当前应主动提议的合并组合（从审计记录里挖「同一组技能常被自动一起用」、未被处理、现在还合得起来的）。
  //   ② 一键忽略：之后绝不再就同一组合重复提议。 ③ 一键采纳：把这组技能六层合并成一个新技能并落库。
  //   三段都是静态两段路径 /workflow/xxx，放在 /:id 之前注册不冲突。读挖不碰对话热路径；只读技能名（审计本就脱敏）。
  r.get('/workflow/suggestions', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ suggestions: store.workflowSuggestions(a.workspaceKey) });
  });
  r.post('/workflow/dismiss', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const key = (req.body as { key?: unknown })?.key;
    const ok = store.dismissWorkflow(a.workspaceKey, typeof key === 'string' ? key : '');
    if (!ok) {
      res.status(400).json({ error: '无效的组合' });
      return;
    }
    log.info('工作流提议已忽略', { user: a.username, workspace: a.workspaceKey });
    res.json({ ok: true, suggestions: store.workflowSuggestions(a.workspaceKey) });
  });
  r.post('/workflow/adopt', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const key = (req.body as { key?: unknown })?.key;
    const skill = store.adoptWorkflow(a.workspaceKey, typeof key === 'string' ? key : '');
    if (!skill) {
      res.status(400).json({ error: '这组技能已不足两个、合不起来（可能已删除）' });
      return;
    }
    log.info('工作流提议已采纳·合并成技能', { user: a.username, workspace: a.workspaceKey, skill: skill.name });
    res.json({ ok: true, skill, suggestions: store.workflowSuggestions(a.workspaceKey) });
  });

  // ═════════════════════════════════════════════════════════════════
  // 技能成效账 + 自动发现该存成技能的事（优化清单第 6 条·2026-09-21）：
  //   GET /effect：审计记录 × 会话里那条助手回复的 👍/👎（钥匙＝convId + assistantAt）→ 每个技能用了几次 / 赞 / 踩 / 踩的原因。
  //   GET /discover：上次发现结果 + 忽略过的；POST /discover/run：现在跑一次（读会话里用户说的话 → 聚簇 → 候选 → 模型起草）；
  //   POST /discover/dismiss {key}：以后不再提议这类事；POST /discover/adopt {key, name?, triggers?, prompt?}：按草稿（可改）建成技能。
  //   静态两段 / 三段路径，放在 /:id 之前注册不冲突；没接线（extra 缺省）→ 503 如实说。
  // ═════════════════════════════════════════════════════════════════
  r.get('/effect', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    if (!extra.listConversations) return res.status(503).json({ error: '成效账要读会话，这套环境没接（重启一次程序后再试）' });
    res.json(computeSkillEffects(store.listAudit(a.workspaceKey), extra.listConversations(a.workspaceKey)));
  });
  r.get('/discover', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    if (!extra.discoverStore) return res.status(503).json({ error: '自动发现没接线（重启一次程序后再试）' });
    const cur = extra.discoverStore.get(a.workspaceKey);
    res.json({ suggestions: cur.suggestions, lastRunAt: cur.lastRunAt ?? null, handled: cur.handled.length });
  });
  r.post('/discover/run', requireAuth, perm, async (_req, res) => {
    const a = getAuth(res)!;
    if (!extra.discover || !extra.discoverStore) return res.status(503).json({ error: '自动发现没接线（重启一次程序后再试）' });
    try {
      const r0 = await extra.discover(a.workspaceKey);
      extra.discoverStore.setSuggestions(a.workspaceKey, r0.suggestions);
      log.info('技能自动发现', { user: a.username, workspace: a.workspaceKey, found: r0.suggestions.length, method: r0.method });
      res.json({ ok: true, ...r0, lastRunAt: Date.now() });
    } catch (e) {
      res.status(500).json({ error: '发现没能完成：' + ((e as Error).message || String(e)) });
    }
  });
  r.post('/discover/dismiss', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    if (!extra.discoverStore) return res.status(503).json({ error: '自动发现没接线' });
    const key = (req.body as { key?: unknown })?.key;
    if (typeof key !== 'string' || !key) return res.status(400).json({ error: '无效的条目' });
    extra.discoverStore.markHandled(a.workspaceKey, key);
    res.json({ ok: true, suggestions: extra.discoverStore.get(a.workspaceKey).suggestions });
  });
  r.post('/discover/adopt', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    if (!extra.discoverStore) return res.status(503).json({ error: '自动发现没接线' });
    const body = (req.body ?? {}) as { key?: unknown; name?: unknown; triggers?: unknown; prompt?: unknown };
    const key = typeof body.key === 'string' ? body.key : '';
    const sug = extra.discoverStore.get(a.workspaceKey).suggestions.find((s) => s.key === key);
    if (!sug) return res.status(404).json({ error: '这条提议已不在（可能已采纳或忽略）' });
    // 用户在面板上改过的名字 / 触发词 / 做法优先；没改就按草稿。做法说明为空 → 400 让用户填（技能没有做法等于空壳）。
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : sug.draft.name;
    const prompt = typeof body.prompt === 'string' && body.prompt.trim() ? body.prompt.trim() : sug.draft.prompt;
    const triggers = Array.isArray(body.triggers) ? body.triggers.filter((t): t is string => typeof t === 'string') : sug.draft.triggers;
    if (!name || !prompt) return res.status(400).json({ error: '请填上技能名和做法说明再采纳' });
    const skill = store.create(a.workspaceKey, { name, prompt, triggers: triggers.join(', '), description: `由「自动发现」沉淀：你反复做过 ${sug.count} 次的一类事` });
    if (!skill) return res.status(400).json({ error: '技能没建成（名字或做法不合规）' });
    extra.discoverStore.markHandled(a.workspaceKey, key);
    log.info('自动发现·采纳建成技能', { user: a.username, workspace: a.workspaceKey, skill: skill.name });
    res.json({ ok: true, skill, suggestions: extra.discoverStore.get(a.workspaceKey).suggestions });
  });

  // ═════════════════════════════════════════════════════════════════
  // 技能附带文件（优化清单第 7 条·2026-09-21·「技能能带东西」）：
  //   POST /:id/assets {name, dataUrl|b64, mime?}：文件经本人媒体目录落盘（与品牌 LOGO 同一条 saveFileB64），
  //     技能记下 {name, url, path}——注入时一行「附带文件：名 → 绝对路径」，模型用 read_file 读（媒体目录本就在引擎可读根里）。
  //   DELETE /:id/assets/:name：只解除挂接，文件仍留在媒体库（不误删别处还在用的文件）。关联流程（flows）走普通 PUT /:id 保存。
  // ═════════════════════════════════════════════════════════════════
  r.post('/:id/assets', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    if (!extra.media) return res.status(503).json({ error: '附带文件没接上媒体库（重启一次程序后再试）' });
    const cur = store.list(a.workspaceKey).skills.find((s) => s.id === req.params.id);
    if (!cur) return res.status(404).json({ error: '技能不存在' });
    const body = (req.body ?? {}) as { name?: unknown; dataUrl?: unknown; b64?: unknown; mime?: unknown };
    const name = typeof body.name === 'string' ? path.basename(body.name.trim()).slice(0, 80) : '';
    if (!name) return res.status(400).json({ error: '缺少文件名' });
    let b64 = typeof body.b64 === 'string' ? body.b64 : '';
    let mime = typeof body.mime === 'string' ? body.mime : '';
    if (!b64 && typeof body.dataUrl === 'string') {
      const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(body.dataUrl);
      if (m) {
        mime = mime || m[1] || '';
        b64 = m[3] || '';
      }
    }
    if (!b64) return res.status(400).json({ error: '缺少文件内容' });
    if (b64.length > 28 * 1024 * 1024) return res.status(413).json({ error: '文件太大（附带文件最多 20MB）' });
    const ext = path.extname(name).replace(/^\./, '').toLowerCase() || 'bin';
    try {
      const url = extra.media.saveFileB64(a.profileDir, b64, ext, mime || 'application/octet-stream', name);
      const disk = extra.media.resolveByUrl(a.profileDir, url);
      if (!disk) return res.status(500).json({ error: '文件存进媒体库了，但没能定位到它的磁盘路径' });
      const asset = { name, url, path: disk.diskPath, mime: mime || undefined, size: Math.floor((b64.length * 3) / 4) };
      const assets = [...(cur.assets || []).filter((x) => x.name !== name), asset];
      const skill = store.update(a.workspaceKey, cur.id, { assets });
      if (!skill) return res.status(400).json({ error: '技能没能更新' });
      log.info('技能附带文件已挂接', { user: a.username, workspace: a.workspaceKey, skill: skill.name, file: name });
      res.json({ ok: true, skill, asset });
    } catch (e) {
      res.status(400).json({ error: '文件没能存下：' + ((e as Error).message || String(e)) });
    }
  });
  r.delete('/:id/assets/:name', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const cur = store.list(a.workspaceKey).skills.find((s) => s.id === req.params.id);
    if (!cur) return res.status(404).json({ error: '技能不存在' });
    const name = String(req.params.name || '');
    if (!(cur.assets || []).some((x) => x.name === name)) return res.status(404).json({ error: '这个技能没有挂这份文件' });
    const skill = store.update(a.workspaceKey, cur.id, { assets: (cur.assets || []).filter((x) => x.name !== name) });
    res.json({ ok: true, skill, note: '已解除挂接；文件本身仍在媒体库里，需要的话去媒体库删' });
  });

  // 错例考题（FR5/US3 需求文档 line149「错例存成考题防再犯」/ 开发文档 §五 line365「自动触发误判·不该用乱用」/ line221「受控考题回归验证」）：
  //   把一次"乱命中"固化成考题——记下「这句话不该自动触发任何技能」，之后一键「回归自检」在**当前召回口径**下逐句重跑、看有没有回潮。
  //   ① 列出 ② 新增（存一句话）③ 回归自检（重跑全部）④ 删除某条。静态两段/三段路径 /exam-cases[/run|/:id]，放在 /:id 之前注册不冲突。
  //   诚实边界：自动复盘改写技能那半需模型、本轮不做；这里是 model-free 的"记忆 + 回归校验"基座。
  r.get('/exam-cases', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ cases: store.listExamCases(a.workspaceKey) });
  });
  r.post('/exam-cases', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const text = typeof (req.body as { text?: unknown })?.text === 'string' ? (req.body as { text: string }).text : '';
    const c = store.addExamCase(a.workspaceKey, text);
    if (!c) {
      res.status(400).json({ error: '请填写一句话作为错例（不能为空）' });
      return;
    }
    log.info('错例考题已新增', { user: a.username, workspace: a.workspaceKey });
    res.json({ ok: true, case: c, cases: store.listExamCases(a.workspaceKey) });
  });
  r.post('/exam-cases/run', requireAuth, perm, async (_req, res) => {
    const a = getAuth(res)!;
    res.json({ ok: true, ...(await store.runExamCases(a.workspaceKey)) });
  });
  r.delete('/exam-cases/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    res.json({ ok: true, cases: store.delExamCase(a.workspaceKey, req.params.id) });
  });

  // 角色间复制（FR10 §12.2）：列出"当前用户自己的其他角色"作为复制目标（排除当前所在角色）。放在 /:id 之前注册，路径不冲突。
  r.get('/copy-targets', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ targets: copyTargets(a.username, a.workspaceKey) });
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 模块G·共享技能库（开发文档 §九「共享技能库：与共享知识库同构（保留键 + adminOnly + 用户只读可选用），让标准工作流也能统一下发」）：
  //   保留键 SHARED_SKILLS_KEY 复用 SkillsStore 存储（零新表）。权限与模块C 共享知识库完全同口径——
  //   **管理员写**（增 / 改 / 启停 / 置顶 / 删）、**全员只读**（查看 + 本人订阅开关）、**每用户一个订阅开关**（默认开，关掉只影响本人对话注入）。
  //   对话注入侧：本人订阅且共享库非空时，把共享技能并入候选（走既有首席聚合同一条 autoInject 聚合路），见 chat/routes.ts。
  //   ★全部注册在 /:id 系列之前；「/shared…」前缀与单段 /:id 的段数/字面均不同，永不相撞（本路由器无裸单段 /:id 路由）。
  // ════════════════════════════════════════════════════════════════════════════

  // —— 全员只读：查看共享技能（附本人订阅状态，供前端渲染「查看 + 使用开关」，普通用户隐藏所有编辑入口）——
  r.get('/shared', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ ...store.list(SHARED_SKILLS_KEY), subscribed: store.isSharedSubscribed(a.username) });
  });

  // —— 每用户「只读订阅开关」（默认开；关掉只影响本人对话注入，绝不动共享库数据，与模块C §5.2 同口径）——
  r.get('/shared/subscription', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ subscribed: store.isSharedSubscribed(a.username) });
  });
  r.post('/shared/subscription', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const on = !!(req.body as { subscribed?: unknown })?.subscribed;
    store.setSharedSubscribed(a.username, on);
    res.json({ ok: true, subscribed: store.isSharedSubscribed(a.username) });
  });

  // —— 管理员写：增 / 改 / 启停 / 置顶 / 删（普通用户一律 403；与上面「全员只读」分权）——
  r.post('/shared', requireAuth, adminOnly, (req, res) => {
    const s = store.create(SHARED_SKILLS_KEY, (req.body ?? {}) as Record<string, unknown>);
    if (!s) {
      res.status(400).json({ error: '缺少技能名称或指令内容（或技能数已达上限）' });
      return;
    }
    log.info('共享技能库·新增标准技能', { admin: getAuth(res)?.username, id: s.id });
    res.json({ ok: true, skill: s, ...store.list(SHARED_SKILLS_KEY) });
  });
  r.put('/shared/:id', requireAuth, adminOnly, (req, res) => {
    const s = store.update(SHARED_SKILLS_KEY, req.params.id, (req.body ?? {}) as Record<string, unknown>);
    if (!s) {
      res.status(404).json({ error: '共享技能不存在' });
      return;
    }
    res.json({ ok: true, skill: s, ...store.list(SHARED_SKILLS_KEY) });
  });
  r.post('/shared/:id/enabled', requireAuth, adminOnly, (req, res) => {
    const enabled = !!(req.body as { enabled?: unknown })?.enabled;
    const s = store.setEnabled(SHARED_SKILLS_KEY, req.params.id, enabled);
    if (!s) {
      res.status(404).json({ error: '共享技能不存在' });
      return;
    }
    res.json({ ok: true, skill: s, ...store.list(SHARED_SKILLS_KEY) });
  });
  // 置顶＝标准技能「常驻恒列」（管理员把某标准工作流设为对所有订阅者每轮必注入，不受相关度阈值影响；与单库 /:id/pinned 同口径）。
  r.post('/shared/:id/pinned', requireAuth, adminOnly, (req, res) => {
    const pinned = !!(req.body as { pinned?: unknown })?.pinned;
    const s = store.setPinned(SHARED_SKILLS_KEY, req.params.id, pinned);
    if (!s) {
      res.status(404).json({ error: '共享技能不存在' });
      return;
    }
    res.json({ ok: true, skill: s, ...store.list(SHARED_SKILLS_KEY) });
  });
  r.delete('/shared/:id', requireAuth, adminOnly, (req, res) => {
    const ok = store.remove(SHARED_SKILLS_KEY, req.params.id);
    if (ok) log.info('共享技能库·删除标准技能', { admin: getAuth(res)?.username, id: req.params.id });
    res.status(ok ? 200 : 404).json({ ok, ...store.list(SHARED_SKILLS_KEY) });
  });

  // ════════════════════════════════════════════════════════════════════════════
  // 模块·岗位推荐技能（用户 2026-06-30「岗位推荐技能可以让管理员用户修改，仅限管理员可改，普通用户无法修改」）：
  //   与共享技能库同口径——**管理员写**（新增 / 改写 / 删除自定义条目 + 隐藏内置条目）、**全员只读**（看目录、照常安装）。
  //   岗位推荐技能目录 = 代码内置静态目录（前端 SUGGESTIONS）减去「管理员隐藏名单 hidden」，再并上「管理员自定义条目（保留键 RECOMMEND_CATALOG_KEY）」。
  //   内置项是源码常量改不了 → 管理员「改某条内置」＝隐藏原内置(按 name) + 另存一条改后的自定义条目；「删某条内置」＝只记进隐藏名单。
  //   ★这是「目录草稿」库，**不参与任何对话注入/召回**（注入只认用户自己工作区 + 共享库 SHARED_SKILLS_KEY，本保留键没接进 chat 注入路径，天然惰性）。
  //   ★全部注册在裸单段 /:id（PUT/DELETE）之前；「/recommend-catalog…」前缀与单段 /:id 段数不同，永不相撞。
  // ════════════════════════════════════════════════════════════════════════════
  /** 目录回执：管理员自定义条目 + 内置隐藏名单（前端据此合并出最终目录；普通用户只读、不渲染任何编辑入口）。 */
  const recommendPayload = () => ({ skills: store.list(RECOMMEND_CATALOG_KEY).skills, hidden: store.recommendHidden() });

  // —— 全员只读：取「管理员自定义条目 + 内置隐藏名单」，前端合并进岗位推荐目录 ——
  r.get('/recommend-catalog', requireAuth, perm, (_req, res) => {
    res.json(recommendPayload());
  });

  // —— 管理员写：新增自定义岗位推荐条目（普通用户 403）——
  r.post('/recommend-catalog', requireAuth, adminOnly, (req, res) => {
    const s = store.create(RECOMMEND_CATALOG_KEY, (req.body ?? {}) as Record<string, unknown>);
    if (!s) {
      res.status(400).json({ error: '缺少技能名称或指令内容（或条目数已达上限）' });
      return;
    }
    log.info('岗位推荐技能·新增自定义条目', { admin: getAuth(res)?.username, id: s.id });
    res.json({ ok: true, skill: s, ...recommendPayload() });
  });

  // —— 管理员写：改写自定义岗位推荐条目 ——
  r.put('/recommend-catalog/:id', requireAuth, adminOnly, (req, res) => {
    const s = store.update(RECOMMEND_CATALOG_KEY, req.params.id, (req.body ?? {}) as Record<string, unknown>);
    if (!s) {
      res.status(404).json({ error: '自定义岗位推荐条目不存在' });
      return;
    }
    res.json({ ok: true, skill: s, ...recommendPayload() });
  });

  // —— 管理员写：设「内置条目隐藏名单」（全量替换语义，前端传最终名单）。改/删内置项都靠它落地 ——
  r.post('/recommend-catalog/hidden', requireAuth, adminOnly, (req, res) => {
    const names = (req.body as { hidden?: unknown })?.hidden;
    store.setRecommendHidden(Array.isArray(names) ? (names as unknown[]).map((x) => String(x)) : []);
    log.info('岗位推荐技能·更新内置隐藏名单', { admin: getAuth(res)?.username, count: store.recommendHidden().length });
    res.json({ ok: true, ...recommendPayload() });
  });

  // —— 管理员写：删除自定义岗位推荐条目 ——
  r.delete('/recommend-catalog/:id', requireAuth, adminOnly, (req, res) => {
    const ok = store.remove(RECOMMEND_CATALOG_KEY, req.params.id);
    if (ok) log.info('岗位推荐技能·删除自定义条目', { admin: getAuth(res)?.username, id: req.params.id });
    res.status(ok ? 200 : 404).json({ ok, ...recommendPayload() });
  });

  // 角色间复制（FR10 §12.2）：把某技能一键复制给「当前用户自己的另一个角色」，生成独立副本。
  //  · 安全边界：toWorkspaceKey 必须是调用者**自己**的某个角色工作区（默认角色或 r:<id>）——绝不允许写入他人工作区
  //    （跨用户下发是 §12.3 管理员专属，另立端点）；也不允许复制到"当前角色自己"（无意义）。
  //  · 同名冲突：复用 §11.4 策略（resolution：覆盖留备份/跳过/都留；相同自动略过），回执与导入同口径。
  r.post('/:id/copy-to-role', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { toWorkspaceKey?: unknown; resolution?: unknown };
    const toKey = typeof body.toWorkspaceKey === 'string' ? body.toWorkspaceKey : '';
    if (!toKey || !ownWorkspaceKeys(a.username).includes(toKey)) {
      res.status(400).json({ error: '目标角色无效（只能复制到你自己的其他角色）' });
      return;
    }
    if (toKey === a.workspaceKey) {
      res.status(400).json({ error: '不能复制到当前角色自己，请选择另一个角色' });
      return;
    }
    const resolution = parseResolution(body.resolution);
    const detail = store.copySkill(a.workspaceKey, req.params.id, toKey, resolution);
    if (!detail) {
      res.status(404).json({ error: '技能不存在' });
      return;
    }
    res.json({ ok: true, result: detail });
  });

  // ===== FR10 §12.3 管理员·跨用户批量下发 / 技能档案克隆（admin-only，另立端点）=====
  // 说明：以上 /api/skills 全部端点都只作用于"调用者自己的工作区"，没有跨用户写入路径；跨用户下发是★管理员专属的新建端点。
  // 目标＝{用户, 角色} 二元组 → 工作区键（默认角色＝用户名；命名角色＝r:<id>）。复用 §11.4 同名冲突策略与统一导入管道。

  /** 解析「目标用户名」对应的某角色显示名（默认助手 / 命名角色）。 */
  const roleNameOf = (username: string, workspaceKey: string): string => {
    if (workspaceKey === username) {
      if (personas) {
        try {
          return personas.list(username).defaultRole?.name || '默认助手';
        } catch {
          /* 角色解析异常 → 用通用名兜底 */
        }
      }
      return '默认助手';
    }
    if (personas) {
      try {
        const p = personas.list(username).personas.find((x) => x.workspaceKey === workspaceKey);
        if (p) return p.name;
      } catch {
        /* 同上 */
      }
    }
    return workspaceKey;
  };

  type ResolvedTarget =
    | { ok: true; user: string; workspaceKey: string; roleName: string }
    | { ok: false; user: string; workspaceKey?: string; error: string };
  /**
   * 把请求里的一个下发目标 {user, workspaceKey?} 归一并严格校验：
   *  · 目标用户必须真实存在（accounts.findByUsername）；
   *  · 目标 workspaceKey 必须确属该用户的某角色工作区（缺省＝默认角色＝用户名）；
   * 任一不满足 → ok:false 带原因（逐目标软失败，不连累其余目标）。
   */
  const resolveTarget = (raw: unknown): ResolvedTarget => {
    const t = (raw && typeof raw === 'object' ? raw : {}) as { user?: unknown; workspaceKey?: unknown };
    const user = typeof t.user === 'string' ? t.user.trim() : '';
    if (!user) return { ok: false, user: '', error: '目标用户为空' };
    if (!accounts || !accounts.findByUsername(user)) return { ok: false, user, error: '目标用户不存在' };
    const wk = typeof t.workspaceKey === 'string' && t.workspaceKey ? t.workspaceKey : user; // 缺省＝默认角色（用户名）
    if (!ownWorkspaceKeys(user).includes(wk)) return { ok: false, user, workspaceKey: wk, error: '目标角色不属于该用户' };
    return { ok: true, user, workspaceKey: wk, roleName: roleNameOf(user, wk) };
  };

  // 下发目标清单：列出所有用户及其各角色工作区（默认助手 + 命名角色），供前端构建"下发给谁"的选择器。
  // 仅回元信息（用户名/角色名/工作区键/是否拥有 skills 功能权限/是否停用），绝不回技能正文。
  r.get('/admin/users', requireAuth, adminOnly, (_req, res) => {
    if (!accounts) {
      res.json({ users: [] });
      return;
    }
    const users = accounts.list().map((u) => {
      const roles: Array<{ workspaceKey: string; name: string; isDefault: boolean }> = [];
      let defaultName = '默认助手';
      if (personas) {
        try {
          const { personas: list, defaultRole } = personas.list(u.username);
          if (defaultRole?.name) defaultName = defaultRole.name;
          roles.push({ workspaceKey: u.username, name: defaultName, isDefault: true });
          for (const p of list) if (p.workspaceKey) roles.push({ workspaceKey: p.workspaceKey, name: p.name, isDefault: false });
        } catch {
          roles.length = 0;
          roles.push({ workspaceKey: u.username, name: defaultName, isDefault: true });
        }
      } else {
        roles.push({ workspaceKey: u.username, name: defaultName, isDefault: true });
      }
      return {
        username: u.username,
        role: u.role,
        disabled: !!u.disabled,
        // 诚实口径：这里只反映"是否拥有技能这项功能权限"，下发本身不改动它（§12.3 不静默改对方权限）。
        hasSkillsPermission: u.role === 'admin' || !!u.permissions?.skills,
        roles,
      };
    });
    res.json({ users });
  });

  // 预览某目标工作区现有技能（下发前后核对 / "对被下发用户可见"）：只读，回该工作区技能清单。
  // workspaceKey 须确属某真实用户的某角色（走 resolveTarget 同一校验），否则 400，避免乱探任意键。
  r.get('/admin/peek', requireAuth, adminOnly, (req, res) => {
    const t = resolveTarget({ user: req.query.user, workspaceKey: req.query.workspaceKey });
    if (!t.ok) {
      res.status(400).json({ error: t.error });
      return;
    }
    res.json(store.list(t.workspaceKey));
  });

  // 跨用户批量下发：把当前管理员工作区里所选的多条技能，一次性下发到多个 {用户,角色} 目标。
  //  · 源＝管理员当前工作区(a.workspaceKey)；目标须存在的用户 + 属于该用户的角色工作区。
  //  · 复用 §11.4 统一导入管道与同名冲突策略；被下发用户侧旧版自动备份可回滚（origin=admin-dispatch）。
  //  · 逐目标软处理：单目标无效（用户不存在/角色不属于该用户/与源相同）只标该目标失败或跳过，不影响其余目标。
  //  · 全程审计（谁→给谁下发几条、总体结果），绝不记技能正文。
  r.post('/admin/dispatch', requireAuth, adminOnly, (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { skillIds?: unknown; targets?: unknown; resolution?: unknown };
    const skillIds = Array.isArray(body.skillIds) ? body.skillIds.filter((x): x is string => typeof x === 'string') : [];
    const rawTargets = Array.isArray(body.targets) ? body.targets : [];
    if (!skillIds.length) {
      res.status(400).json({ error: '未选择要下发的技能' });
      return;
    }
    if (!rawTargets.length) {
      res.status(400).json({ error: '未选择下发目标（用户/角色）' });
      return;
    }
    const resolution = parseResolution(body.resolution);
    let okTargets = 0;
    let dispatched = 0;
    const results = rawTargets.map((raw) => {
      const t = resolveTarget(raw);
      if (!t.ok) return { ok: false, user: t.user, ...(t.workspaceKey ? { workspaceKey: t.workspaceKey } : {}), error: t.error };
      if (t.workspaceKey === a.workspaceKey)
        return { ok: false, user: t.user, workspaceKey: t.workspaceKey, roleName: t.roleName, self: true, error: '目标与当前管理员工作区相同，已跳过（避免自我复制）' };
      const detail = store.copySkills(a.workspaceKey, skillIds, t.workspaceKey, resolution);
      okTargets++;
      dispatched += detail.added + detail.overwritten + detail.kept;
      return { ok: true, user: t.user, workspaceKey: t.workspaceKey, roleName: t.roleName, result: detail };
    });
    log.info('管理员跨用户下发', { admin: a.username, source: a.workspaceKey, skillCount: skillIds.length, targets: rawTargets.length, okTargets, dispatched });
    res.json({ ok: true, source: a.workspaceKey, results });
  });

  // 技能档案整套克隆：把某来源工作区（缺省＝管理员当前工作区）的**全部技能**整套克隆到多个目标。
  //  · 诚实边界：克隆技能本体 ＋ 启用/置顶状态，**不含**账号级 skills 功能权限（权限仍由「用户管理」显式开关）。
  //  · 来源可显式指定 from.workspaceKey，但**只能是管理员自己的某个角色**（不允许指定他人工作区为源，避免越权读取他人技能）。
  r.post('/admin/clone-profile', requireAuth, adminOnly, (req, res) => {
    const a = getAuth(res)!;
    const body = (req.body ?? {}) as { from?: unknown; targets?: unknown; resolution?: unknown };
    let fromKey = a.workspaceKey;
    const fromRaw = (body.from && typeof body.from === 'object' ? body.from : {}) as { workspaceKey?: unknown };
    if (typeof fromRaw.workspaceKey === 'string' && fromRaw.workspaceKey) {
      if (!ownWorkspaceKeys(a.username).includes(fromRaw.workspaceKey)) {
        res.status(400).json({ error: '来源工作区无效（只能以你自己的角色作为克隆来源）' });
        return;
      }
      fromKey = fromRaw.workspaceKey;
    }
    const rawTargets = Array.isArray(body.targets) ? body.targets : [];
    if (!rawTargets.length) {
      res.status(400).json({ error: '未选择克隆目标（用户/角色）' });
      return;
    }
    const resolution = parseResolution(body.resolution);
    let okTargets = 0;
    let cloned = 0;
    const results = rawTargets.map((raw) => {
      const t = resolveTarget(raw);
      if (!t.ok) return { ok: false, user: t.user, ...(t.workspaceKey ? { workspaceKey: t.workspaceKey } : {}), error: t.error };
      if (t.workspaceKey === fromKey)
        return { ok: false, user: t.user, workspaceKey: t.workspaceKey, roleName: t.roleName, self: true, error: '目标与来源相同，已跳过' };
      const detail = store.cloneProfile(fromKey, t.workspaceKey, resolution);
      okTargets++;
      cloned += detail.added + detail.overwritten + detail.kept;
      return { ok: true, user: t.user, workspaceKey: t.workspaceKey, roleName: t.roleName, result: detail };
    });
    log.info('管理员技能档案克隆', { admin: a.username, source: fromKey, targets: rawTargets.length, okTargets, cloned });
    res.json({ ok: true, source: fromKey, results });
  });

  r.post('/', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const s = store.create(a.workspaceKey, (req.body ?? {}) as Record<string, unknown>);
    if (!s) {
      res.status(400).json({ error: '缺少技能名称或指令内容（或技能数已达上限）' });
      return;
    }
    res.json({ ok: true, skill: s, ...store.list(a.workspaceKey) });
  });

  r.put('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const s = store.update(a.workspaceKey, req.params.id, (req.body ?? {}) as Record<string, unknown>);
    if (!s) {
      res.status(404).json({ error: '技能不存在' });
      return;
    }
    res.json({ ok: true, skill: s, ...store.list(a.workspaceKey) });
  });

  r.post('/:id/enabled', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const enabled = !!(req.body as { enabled?: unknown })?.enabled;
    const s = store.setEnabled(a.workspaceKey, req.params.id, enabled);
    if (!s) {
      res.status(404).json({ error: '技能不存在' });
      return;
    }
    res.json({ ok: true, skill: s, ...store.list(a.workspaceKey) });
  });

  // 置顶/取消置顶（05 篇模块6"置顶/排序"）：置顶的技能在列表与快捷菜单里浮到最前。
  r.post('/:id/pinned', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const pinned = !!(req.body as { pinned?: unknown })?.pinned;
    const s = store.setPinned(a.workspaceKey, req.params.id, pinned);
    if (!s) {
      res.status(404).json({ error: '技能不存在' });
      return;
    }
    res.json({ ok: true, skill: s, ...store.list(a.workspaceKey) });
  });

  // 一键否决 / 撤销（FR2 line187「用户一键否决」+ line188「任何自动动作都给撤销」）：把某技能加入/移出本角色「不自动推荐」名单。
  //  否决后该技能既不自动推荐(recall)、也不自动注入上下文(renderBlock)，但仍可在快捷菜单手动点选；muted=false 即撤销恢复。
  //  回执带最新 list（含 mutedIds），前端据此即时刷新"已静音·恢复"状态。
  r.post('/:id/auto-mute', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const muted = !!(req.body as { muted?: unknown })?.muted;
    const s = store.setSkillMuted(a.workspaceKey, req.params.id, muted);
    if (!s) {
      res.status(404).json({ error: '技能不存在' });
      return;
    }
    log.info('技能自动推荐否决状态已更新', { user: a.username, workspace: a.workspaceKey, id: s.id, muted });
    res.json({ ok: true, skill: s, ...store.list(a.workspaceKey) });
  });

  // 一键回退到「旧版纯指令行为」/ 恢复新版能力（FR11 line184「升级带灰度开关、出问题能退回旧行为」/ line185「可一键回退到旧版技能行为」）：
  //  回退后该（第二代六层）技能被召回/点选时只注入入口层指令、能力·知识·模板三层暂不注入（旧层零损失保留、可一键恢复）；恢复即按六层能力包行为注入。
  //  行为开关、不改内容、不产版本（见 store.setLegacy）；回执带最新 list，前端据此即时刷新「已回退·恢复」状态。本路由器无 GET /:id，故 /:id/legacy 不冲突。
  r.post('/:id/legacy', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const legacy = !!(req.body as { legacy?: unknown })?.legacy;
    const s = store.setLegacy(a.workspaceKey, req.params.id, legacy);
    if (!s) {
      res.status(404).json({ error: '技能不存在' });
      return;
    }
    log.info('技能旧版行为回退状态已更新', { user: a.username, workspace: a.workspaceKey, id: s.id, legacy });
    res.json({ ok: true, skill: s, ...store.list(a.workspaceKey) });
  });

  // 记一次使用（05 篇模块6"技能用量统计"）：前端点"使用"该技能时调用，useCount +1。
  r.post('/:id/use', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const s = store.recordUse(a.workspaceKey, req.params.id);
    if (!s) {
      res.status(404).json({ error: '技能不存在' });
      return;
    }
    res.json({ ok: true, skill: s });
  });

  // 技能清单 / manifest（FR1 §三「每个技能带一份清单描述身份/触发/能力类型/资源/版本」+ FR11 形态识别）：
  // 只读派生该技能的「一眼看懂」自描述（身份/触发/六层能力类型/资源体量/版本时间线/第一代 vs 第二代形态）。
  // 纯派生、不改数据；技能不存在→404。本路由器无 GET /:id，故 /:id/manifest 路径不冲突。
  r.get('/:id/manifest', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const m = store.manifest(a.workspaceKey, req.params.id);
    if (!m) {
      res.status(404).json({ error: '技能不存在' });
      return;
    }
    res.json({ manifest: m });
  });

  // 技能复盘（FR5 §八「失败/纠正/低分→复盘→改进」）：只读派生该技能的「健康体检」——一句话结论 + 逐条诊断（命中表现/触发信号/形态/用量）
  // + 可落地的改进方向。纯派生、不改数据；技能不存在→404。本期只给确定性诊断与方向，"据复盘自动改写并经你确认"为后续里程碑（不假装已有）。
  // 本路由器无 GET /:id，故 /:id/review 路径不冲突。
  r.get('/:id/review', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const rv = store.review(a.workspaceKey, req.params.id);
    if (!rv) {
      res.status(404).json({ error: '技能不存在' });
      return;
    }
    res.json({ review: rv });
  });

  // FR5 自我进化·确认闸（需求文档 FR5「改进 → **改进须你点确认才生效**」/ Q1「不分高危低危都要确认」）：
  //  ① GET /:id/evolution＝**预览**（只读·不改数据）：确定性算出"该删哪些过宽/脏触发词 + 复验前后误命中数"；技能不存在→404。
  //  ② POST /:id/evolution/apply＝**确认应用**（写·这道闸是 Q1 的落点）：服务端**重算**提案（不信任前端回传）后才落库为新版本（origin='evolve'·可回滚）；
  //     applied=false＝重算后已无可应用改进（如实回执、不空写版本）。本路由器无 GET/POST /:id，故 /:id/evolution[/apply] 不冲突。
  r.get('/:id/evolution', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const p = store.proposeEvolution(a.workspaceKey, req.params.id);
    if (!p) {
      res.status(404).json({ error: '技能不存在' });
      return;
    }
    res.json({ proposal: p });
  });
  r.post('/:id/evolution/apply', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const out = store.applyEvolution(a.workspaceKey, req.params.id);
    if (!out) {
      res.status(404).json({ error: '技能不存在' });
      return;
    }
    if (out.applied) log.info('技能自我进化·已应用', { user: a.username, workspace: a.workspaceKey, id: req.params.id, removed: out.proposal.removals.length });
    res.json({ ok: true, applied: out.applied, proposal: out.proposal, ...(out.skill ? { skill: out.skill } : {}), ...store.list(a.workspaceKey) });
  });

  // 知识订阅·立即同步（FR7 §十「刷新」）：把本技能订阅到的知识条目最新正文刷进知识层（带可追溯标注、若有变化旧版自动备份可回滚、幂等）。
  // knowledge 未注入 → 503 如实告知（绝不假装同步）。返回真合进的条目数 synced、已失效（删/禁用/正文空）数 unavailable、知识层是否真变化 changed + 最新 list。
  r.post('/:id/refresh-knowledge', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    if (!knowledge) {
      res.status(503).json({ error: '知识库未就绪，无法同步' });
      return;
    }
    const out = refreshSubscribedKnowledge(store, knowledge, a.workspaceKey, req.params.id);
    if (!out.ok) {
      res.status(404).json({ error: '技能不存在' });
      return;
    }
    log.info('技能知识订阅同步', { user: a.username, workspace: a.workspaceKey, id: req.params.id, synced: out.synced, unavailable: out.unavailable, changed: out.changed });
    res.json({ ok: true, skill: out.skill, synced: out.synced, unavailable: out.unavailable, changed: out.changed, ...store.list(a.workspaceKey) });
  });

  r.delete('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const ok = store.remove(a.workspaceKey, req.params.id);
    res.status(ok ? 200 : 404).json({ ok, ...store.list(a.workspaceKey) });
  });

  return r;
}

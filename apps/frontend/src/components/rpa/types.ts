// C21 RpaPanel 拆分（2026-09-22）·父子共享的类型：原样从 RpaPanel.vue 脚本搬出并 export，父级与 rpa/ctx.ts 同一份。
import type { TplPreview } from '../../utils/rpaTplVars';
import type { VerDiffRow } from '../../utils/rpaformat';

export interface Flow {
  id: string;
  name: string;
  status: string;
  version: number;
  risk_level: string;
  steps: Array<{ id: string; kind: string; risk: string; locator?: Record<string, unknown>; locator_candidates?: Array<Record<string, unknown>> }>; // locator/locator_candidates：健康徽章算易碎度用（列表接口回全量步骤）
  variables?: Record<string, { desc?: string; type?: string; default?: string }>; // default：默认值（运行填参预填/留空回落·2026-08-18）
  last_run?: { status?: string; at?: number; unverified?: number; duration_ms?: number; step_count?: number; vision_calls?: number; model_calls?: number };
  last_refused?: string; // 上面那次之后又点过继续、但没跑起来，这是原因（没有就不出现）
  running?: boolean; // 后台正在跑它，或跑到了它自动触发的下一个：流程卡上给「停止」
  finishing?: boolean; // 停下来了，后台还在记结果：这时的 last_run 可能还是更早那次的，过几秒要再查
  recording_metadata?: { quality_score?: number; quality_label?: string };
  group?: string; // 流程分组（2026-08-18·可选·老流程没有＝「未分组」，兼容不迁移）
  on_success_flow?: string; // 链式触发（2026-08-18·可选·老流程没有＝无链，兼容不迁移）：成功后自动跑哪个流程
  pacing_ms?: number; // 回放节奏（2026-08-19·可选·没有＝默认 300）：desktop 动作之间的间隔毫秒（0 紧凑/300 默认/1000 稳）
  archived?: boolean; // 归档（2026-08-18·可选·老流程没有＝未归档，兼容不迁移）：收进「已归档」·不被运行/链式/统计波及
  updated_at: number;
}

/** 填参卡正在填的流程。resume 有值＝填好后接着上次暂停的地方跑（里头是续跑要带的内容）；没有＝从头执行。 */
export interface RunVarsFlow extends Flow { resume?: Record<string, unknown> }

/** 流程做好的一件文件：保存好了有 url，没能保存下来有 error（原因）。 */
export interface RunFile { stepId?: string; name?: string; type?: string; url?: string; error?: string }

export interface RunResult {
  flow_id?: string;
  flow_name: string;
  status: string;
  steps: Array<{ id: string; kind: string; status: string; detail?: string; index?: number; input_required?: boolean; input_secret?: boolean }>;
  error?: string;
  files?: RunFile[];
  lost?: boolean; // 没收到结果（连接断了、一开始就没连上）：status 写的是 failed，但流程可能还在后台跑
  notify?: { sent?: boolean; text?: string; error?: string };
  triggered_by?: string; // 链式触发标注：这次运行是被谁成功后自动触发的
  chain?: Array<{ flow_id?: string; flow_name?: string; status?: string; reason?: string }>; // 成功后自动触发的下游，先跑的在前；reason＝没跑、没跑成的原因
  rpa_granted?: string[]; // 本次运行已按 RPA 默认授权启用的能力（管理员·如实标注）
  rpa_missing?: string[]; // 本次运行差的权限（普通用户·点名去哪开，绝不静默拒）
}

export interface PrecheckIssue { type?: string; label?: string }

export interface PrecheckReport {
  issues: PrecheckIssue[];
  granted?: string[];
  missing?: string[];
  screen?: { w?: number; h?: number; changed?: boolean; recorded_w?: number; recorded_h?: number } | null;
}

export interface FlowVersion { version: number; updated_at?: number; name?: string; step_count?: number; current?: boolean }

export interface VerDiff { va: number; vb: number; add: number; mod: number; del: number; rows: VerDiffRow[] }

export interface RepairDraft {
  flowId: string;
  stepId: string;
  original: Record<string, unknown>;
  fixed: Record<string, unknown>;
  warnings: string[];
}

export interface CalItem { jobId: string; name: string; flowName: string; flowId: string; time: string }

export interface TplHeatRow { name: string; count: number; kind: 'builtin' | 'custom' | 'gone' }

export interface TplSummary { id: string; name: string; desc: string; risk_level: string; step_count: number; variables: string[]; custom?: boolean; visibility?: string }

export interface TplDetail { id: string; name: string; desc?: string; variables: Record<string, { type?: string; desc?: string; default?: string }>; steps?: Array<{ id?: string; kind?: string }>; preview?: TplPreview }

export interface BuilderField { key: string; label: string; type: string; required?: boolean; default?: unknown; placeholder?: string; help?: string; options?: string[]; min?: number; max?: number; }

export interface RpaModule {
  id: string; kind: string; label: string; desc: string; category: string; risk: string;
  builtin?: boolean; tool?: string; gated?: string; danger?: string; default_risk?: string;
  fields?: BuilderField[]; argsSchema?: { properties?: Record<string, { type?: string; description?: string; enum?: unknown[]; default?: unknown }>; required?: string[] };
  paramsTemplate?: Record<string, unknown>; locatorTemplate?: Record<string, unknown>;
  successTemplate?: Record<string, unknown>; onErrorDefault?: string; needsIdempotency?: boolean;
}

export interface BuilderStep {
  id: string; kind: string; label: string; desc: string;
  values: Record<string, string | number>; // 表单值；布尔存 true/false 串、数组/对象存 JSON 串（toFlow 按 schema 还原）
  module: RpaModule | null;              // 来源模块（null=从既有流程反解出的未知 kind）
  risk: string; on_error: string; idempotency_key: string;
  checkType: string; checkValue: string; // 成功条件（not_empty/contains/equals/regex + 值）
  expanded: boolean; rawError?: string;
  origCandidates?: Array<Record<string, unknown>>; // 录制留下的候选定位（含坐标）：表单里不显示，保存时原样带过——丢了坐标，控件改名后就没得退
  origLocator?: Record<string, unknown>; // 载入时留存的原定位器（表单未覆盖的键保存时不丢·BUG-32）
  note?: string; // 步骤注记（如录制转换的「由录制的打字+回车智能识别」——保存时原样带过不丢）
}

export interface BrowseEntry { name: string; path: string; dir: boolean }
export interface BrowseData { cwd: string; parent?: string; entries: BrowseEntry[] }

export interface ModuleGroup { category: string; modules: RpaModule[] }

export interface BatchItem { name: string; status: string; brief?: string }

/** 批量运行的进度。note＝在等什么；quit＝用户点了「后面的不跑了」；folded＝进度卡折成了一个小条。 */
export interface Batch { k: number; n: number; current: string; items: BatchItem[]; done: boolean; startedAt: number; stoppedByFail: boolean; note: string; quit: boolean; folded: boolean }

export interface NotifySettings { enabled: boolean; channel: string; onSuccess: boolean }

export interface BatchConfirmRow { f: Flow; group: string; varsBrief: string; highRisk: number; fragile: number }

export interface RunRecord { status?: string; started_at?: number; finished_at?: number; error?: string; unverified?: number; verified?: number; duration_ms?: number; step_count?: number; vision_calls?: number; model_calls?: number; files?: RunFile[]; steps?: unknown[]; triggered_by?: string; not_started?: boolean; resume_refill?: string[] } // resume_refill：接着跑之前要重新填的凭据名

export interface TourStep { title: string; text: string; sels: string[] } // sels＝候选定位（从前往后取第一个可见的）

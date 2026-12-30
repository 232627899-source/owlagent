import { apiGet, apiPost } from './client';

/** 「服务商+具体模型」引用（用户 2026-07-04：参与会诊要能精确到子模型，而非整家服务商）。 */
export interface ExpertModelRef {
  providerId: string;
  model: string;
}

/**
 * 专家模式（多模型会诊 + 循环深度思考）：按 用户/角色 隔离，控制答前更审慎的思考方式。
 *   moaOn＝多模型会诊开关；deepOn＝循环深度思考开关（两者可各自独立开、也可叠加）；
 *   moaModels＝参与会诊的「服务商+模型」子集（空＝每个服务商各取一个代表模型参与，绝不把中转站几十个模型全拉进来）；
 *   synthModel＝「汇总模型」的服务商+模型（null＝自动，用参与会诊的主模型汇总）。
 */
export interface PublicExpert {
  moaOn: boolean;
  deepOn: boolean;
  moaModels: ExpertModelRef[];
  synthModel: ExpertModelRef | null;
}

/**
 * 可选模型条目（脱敏）：供「参与会诊」勾选与「汇总模型」下拉。
 * **每个服务商把它名下的每个模型各列一条**（中转站里 52 个模型就 52 条、可各自勾）；isDefault＝该服务商的代表模型（默认在前）。
 */
export interface ExpertCandidate {
  providerId: string;
  name: string;
  model: string;
  isDefault: boolean;
}

/** 面板回显：开关 + 已选项 + 全部候选模型。 */
type Revision = { workspace: string; revision: string };
export type ExpertState = PublicExpert & { candidates: ExpertCandidate[]; inventory?: Revision };

/** 保存入参：只带用户改过的字段，后端按生效配置逐条校验并落盘（全默认＝不落记录）。 */
export interface ExpertInput {
  inventory?: Revision;
  moaOn?: boolean;
  deepOn?: boolean;
  moaModels?: ExpertModelRef[];
  synthModel?: ExpertModelRef | null;
}

export function getExpert() {
  return apiGet<ExpertState>('/api/models/expert');
}

export function saveExpert(input: ExpertInput) {
  return apiPost<{ ok: boolean } & ExpertState>('/api/models/expert', input);
}

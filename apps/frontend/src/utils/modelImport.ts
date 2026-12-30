import { hasRoleModel, modelPurposes, pickRoleModel, type UsageRole } from './modelkinds.js';

type Defaults = Partial<Record<UsageRole, string>>;
type Source = { type: string; baseURL: string; models: string[] };

export function importChoice(source: Source, role: UsageRole, preferred?: string) {
  if (preferred && hasRoleModel(source, preferred, role)) return preferred;
  return pickRoleModel(source, role);
}

/** 首次配置可补全预设用途。已有配置只改用户确认的当前用途。 */
export function planImport(
  source: Source, chosen: string, category?: UsageRole, presets?: Defaults, configured = false,
): Defaults {
  const plan: Defaults = {};
  const primary = category || modelPurposes(chosen, source.type, source.baseURL)[0];
  if (!configured && presets) {
    for (const role of Object.keys(presets) as UsageRole[]) {
      if (role === 'embedding') continue;
      const id = importChoice(source, role, presets[role]);
      if (id) plan[role] = id;
    }
  }
  if (primary && (category || primary !== 'embedding') && hasRoleModel(source, chosen, primary)) {
    plan[primary] = chosen;
  }
  return plan;
}

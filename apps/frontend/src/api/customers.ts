/**
 * 客户档案 API（T81 工作区即客户·2026-09-04）：管理员管理面用。
 * 口径：客户=账号；一键补挂 dryRun 先预览、再落盘（幂等）。
 */
import { apiGet, apiFetch } from './client';

export interface Customer {
  id: string;
  name: string;
  industry?: string;
  contact?: string;
  note?: string;
  createdAt: number;
  updatedAt: number;
}
export interface LinkPlanItem {
  username: string;
  linkedCustomerId?: string;
  action: 'skip-admin' | 'skip-already' | 'exact' | 'fuzzy-unique' | 'ambiguous' | 'none';
  customerId?: string;
  customerName?: string;
  candidates?: Array<{ id: string; name: string }>;
}
export interface AccountLinkRow {
  username: string;
  role: 'admin' | 'user';
  customerId: string;
  customerName: string;
}

export function listCustomers() {
  return apiGet<{ ok: boolean; customers: Customer[] }>('/api/customers');
}
export function createCustomer(input: { name: string; industry?: string; contact?: string; note?: string }) {
  return apiFetch<{ ok: boolean; customer: Customer }>('/api/customers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}
export function updateCustomer(id: string, patch: Partial<Pick<Customer, 'name' | 'industry' | 'contact' | 'note'>>) {
  return apiFetch<{ ok: boolean; customer: Customer }>(`/api/customers/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
}
export function removeCustomer(id: string) {
  return apiFetch<{ ok: boolean }>(`/api/customers/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
export function accountLinks() {
  return apiGet<{ ok: boolean; accounts: AccountLinkRow[] }>('/api/customers/accounts');
}
export function linkCustomer(username: string, customerId: string) {
  return apiFetch<{ ok: boolean }>(`/api/customers/link/${encodeURIComponent(username)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ customerId }),
  });
}
/** 交接包预检回执（T134·只读）：点「交接包」之前先看这包多大、要等多久。 */
export interface HandoffPrecheck {
  ok: boolean;
  /** 媒体 + 交付物 + 向量索引的条目数（直读源盘的大件）。 */
  files: number;
  /** 上面这些大件的字节和。 */
  bytes: number;
  /** 随包的 JSON 清单份数（只报份数——子树是导出时现算的，报字节只能瞎猜）。 */
  docs: number;
  /** 保守耗时估算（秒），只作提示、绝不参与任何拦截。 */
  estSeconds: number;
  breakdown: { media: number; deliveries: number; vectors: number };
}
/** 交接包预检（只读·管理员）：先看体积与预计耗时，再决定点不点下载。只提示，绝不预拒——多大都导得出。 */
export function precheckHandoff(username: string) {
  return apiGet<HandoffPrecheck>(`/api/customers/handoff/${encodeURIComponent(username)}/precheck`);
}

export function linkAuto(dryRun: boolean) {
  return apiFetch<{ ok: boolean; dryRun: boolean; applied: number; created: number; plan: LinkPlanItem[] }>('/api/customers/link-auto', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dryRun }),
  });
}

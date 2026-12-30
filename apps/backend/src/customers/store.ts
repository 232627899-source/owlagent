import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { readJsonSafe, writeJsonAtomic } from '../core/safe-store.js';

/**
 * 客户档案（W8·T81「工作区即客户」2026-09-04）：多客户代运营的产品化底座。
 * 口径：客户=账号（username）——usage 分账 / deliveries / files 全按 username 组织，
 * Account.customerId 一个字段全链生效；工作区键（r:<id> 或用户名）经 personas 反查 username 归到客户。
 * 管理员写、全员只读自己的；「一键补挂」见 link.ts（按用户名精确+唯一模糊匹配建档案回填，幂等）。
 */
export interface Customer {
  id: string;
  name: string; // 客户名（与账号用户名对齐最省心，补挂即按它匹配）
  industry?: string; // 行业
  contact?: string; // 联系人/电话
  note?: string; // 备注
  createdAt: number;
  updatedAt: number;
}
interface CustomersFile {
  customers: Customer[];
}

export class CustomerStore {
  private readonly file: string;

  constructor(appDataRoot: string) {
    this.file = path.join(appDataRoot, 'customers.json');
  }

  private load(): CustomersFile {
    return readJsonSafe<CustomersFile>(this.file, { customers: [] });
  }

  private save(data: CustomersFile): void {
    writeJsonAtomic(this.file, data);
  }

  list(): Customer[] {
    return this.load().customers;
  }

  byId(id: string): Customer | undefined {
    return this.load().customers.find((c) => c.id === id);
  }

  byName(name: string): Customer | undefined {
    const n = String(name || '').trim();
    if (!n) return undefined;
    return this.load().customers.find((c) => c.name === n);
  }

  create(input: { name: string; industry?: string; contact?: string; note?: string }): Customer {
    const name = String(input.name || '').trim();
    if (!name) throw new Error('客户名不能为空');
    const data = this.load();
    if (data.customers.some((c) => c.name === name)) throw new Error(`已存在同名客户「${name}」`);
    const now = Date.now();
    const c: Customer = {
      id: 'cus_' + randomBytes(6).toString('hex'),
      name,
      industry: input.industry?.trim() || undefined,
      contact: input.contact?.trim() || undefined,
      note: input.note?.trim() || undefined,
      createdAt: now,
      updatedAt: now,
    };
    data.customers.push(c);
    this.save(data);
    return c;
  }

  update(id: string, patch: Partial<Pick<Customer, 'name' | 'industry' | 'contact' | 'note'>>): Customer {
    const data = this.load();
    const c = data.customers.find((x) => x.id === id);
    if (!c) throw new Error('客户不存在');
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!name) throw new Error('客户名不能为空');
      if (data.customers.some((x) => x.name === name && x.id !== id)) throw new Error(`已存在同名客户「${name}」`);
      c.name = name;
    }
    if (patch.industry !== undefined) c.industry = patch.industry.trim() || undefined;
    if (patch.contact !== undefined) c.contact = patch.contact.trim() || undefined;
    if (patch.note !== undefined) c.note = patch.note.trim() || undefined;
    c.updatedAt = Date.now();
    this.save(data);
    return c;
  }

  /** 删除档案（挂在它上面的账号自动解链——账号不删，只清 customerId）。 */
  remove(id: string): Customer {
    const data = this.load();
    const i = data.customers.findIndex((x) => x.id === id);
    if (i < 0) throw new Error('客户不存在');
    const [c] = data.customers.splice(i, 1);
    this.save(data);
    return c;
  }
}

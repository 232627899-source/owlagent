/** 涉及本轮任务的条目才参与召回。用户明确保存的凭据不随无关记忆或后台提取请求发送。
 * 未启用 gate 的本地管理操作仍能读取原始内容。 */
import { tokenize } from './text-match.js';

export type SensitiveKind = 'account' | 'id' | 'phone' | 'secret';

const KIND_LABEL: Record<SensitiveKind, string> = { account: '银行卡 / 账号', id: '证件号', phone: '电话', secret: '密码 / 密钥' };

const CARD_RE = /(?<!\d)\d(?:[ -]?\d){15,18}(?!\d)/; // 16~19 位（可带空格 / 连字符分组）＝卡号的形状
const ACCOUNT_WORD_RE = /(银行|卡号|账号|帐号|账户|帐户|开户|户名|对公|收款人)/;
const LONG_DIGITS_RE = /\d{8,}/;
const ID_RE = /(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/;
const ID_WORD_RE = /(身份证|护照|证件号|驾驶证|社保号)/;
const ID_VALUE_RE = /[A-Za-z]?\d{7,}/;
const MOBILE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/;
const PHONE_WORD_RE = /(电话|座机|手机|联系方式|传真)/;
const LANDLINE_RE = /(?<!\d)0\d{2,3}[- ]?\d{7,8}(?!\d)/;
const SECRET_RE = /(?:密码|口令|密钥|秘钥|PIN\s*码|(?:api[ _-]?)?token|api[ _-]?key|password|passphrase|access[ _-]?key)\s*(?:是|为|:|：|=)\s*\S{4,}/i; // 真带着值才算（「别把密码发给别人」不算）

/** 这一轮话里提到这些事，就是用得着这类信息（照常注入）。 */
const TOPIC_RE: Record<SensitiveKind, RegExp> = {
  account: /(银行|账号|帐号|账户|帐户|卡号|开户|付款|收款|汇款|转账|打款|结算|发票|开票|报价|合同|对公|财务|报销|工资|货款|定金|尾款|支付|缴费)/,
  id: /(身份证|证件|实名|护照|签证|合同|入职|报名|登记|开户|社保)/,
  phone: /(电话|手机|号码|联系方式|联系|名片|签名|落款|通讯录|拨打|打给|短信|合同|报价|邀请|海报)/,
  secret: /密码|口令|密钥|秘钥|PIN\s*码|\b(?:token|password|passphrase|api[ _-]?(?:key|token)|access[ _-]?key)\b/i,
};

/** 话里提到这条记忆里的人 / 事时也算用得着（「约张总」→「张总手机 139…」）；这些字太常见，撞上了不算。 */
const STOP = new Set([
  '我的', '你的', '他的', '她的', '我们', '你们', '他们', '一个', '一下', '这个', '那个', '帮我', '给我', '请你', '可以', '什么',
  '怎么', '没有', '就是', '还是', '然后', '现在', '今天', '明天', '昨天', '一些', '这些', '那些', '不是', '的是', '一份', '一张',
  '一条', '一篇', '的话', '如果', '但是', '因为', '所以', '还有', '需要', '应该', '已经', '自己', '大家', '非常', '比较', '问题',
  '内容', '东西', '文件', '文档', '资料', '时候', '知道', '记住', '以后', '之前', '我是', '是我', '用户', '客户', '公司',
]);

/** 这条记忆带着哪几类敏感信息（一类都没有＝普通记忆，照常走相关度）。 */
export function sensitiveKinds(text: string): SensitiveKind[] {
  const s = String(text || '');
  const out: SensitiveKind[] = [];
  if (ID_RE.test(s) || (ID_WORD_RE.test(s) && ID_VALUE_RE.test(s))) out.push('id');
  if ((CARD_RE.test(s) && !ID_RE.test(s)) || (ACCOUNT_WORD_RE.test(s) && LONG_DIGITS_RE.test(s))) out.push('account');
  if (MOBILE_RE.test(s) || (PHONE_WORD_RE.test(s) && LANDLINE_RE.test(s))) out.push('phone');
  if (SECRET_RE.test(s)) out.push('secret');
  return out;
}

/** 这一轮用不用得着：话里提到这类事，或提到这条记忆里的人 / 事（去掉数字和太常见的字）。 */
export function neededNow(query: string, text: string, kinds: SensitiveKind[]): boolean {
  const q = String(query || '');
  if (!q.trim()) return false;
  if (kinds.includes('secret')) return TOPIC_RE.secret.test(q);
  if (kinds.some((k) => TOPIC_RE[k].test(q))) return true;
  const mine = new Set(tokenize(text).filter((t) => !/^\d+$/.test(t) && !STOP.has(t)));
  return tokenize(q).some((t) => t.length >= 2 && mine.has(t));
}

/** 调用方（四面的记忆注入）传进来的开关与收件盒：onDemand 里放着要交给引擎的那一包（形状与 skills_on_demand 一样）。 */
export interface SensitiveScope {
  text?: string;
  sensitive?: 'gate';
  onDemand?: Array<{ name: string; text: string; note?: string }>;
  withheld?: Map<string, SensitiveKind[]>;
}

export const ON_DEMAND_MEMORY_NAME = '敏感信息';

/**
 * 注入视图里的一道闸：开了 sensitive: 'gate' 时，这一轮用不着的敏感记忆先不进注入候选，记进 scope 的收件盒（按正文去重——
 * 注入与来源标注用同一个 scope 各走一遍也只记一份）；没开＝原样返回（逐字节零回归）。
 */
export function withholdSensitive<T extends { text: string }>(items: T[], scope: SensitiveScope): T[] {
  if (scope.sensitive !== 'gate') return items;
  const kept: T[] = [];
  for (const it of items) {
    const kinds = sensitiveKinds(it.text);
    if (!kinds.length || neededNow(scope.text || '', it.text, kinds)) {
      kept.push(it);
      continue;
    }
    if (!kinds.includes('secret') && scope.onDemand) (scope.withheld ??= new Map()).set(it.text, kinds);
  }
  if (scope.withheld?.size && scope.onDemand) {
    const all = [...scope.withheld.values()].flat();
    const note = (Object.keys(KIND_LABEL) as SensitiveKind[]).filter((k) => all.includes(k)).map((k) => KIND_LABEL[k]).join('、');
    const text = [...scope.withheld.keys()].map((t) => '- ' + t).join('\n');
    scope.onDemand.splice(0, scope.onDemand.length, { name: ON_DEMAND_MEMORY_NAME, text, note: `${scope.withheld.size} 条·${note}` });
  }
  return kept;
}

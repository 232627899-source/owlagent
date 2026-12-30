/**
 * 交付偏好族（T127·2026-09-05 从 memory/store.ts 拆出·纯函数零依赖）：
 *   用户说过一次「以后长产出都做成 Word 并存桌面」，这条口径就该记在**这个工作区**上、以后自动照办，
 *   而不是每轮重说一遍。本族只管三件确定的事——
 *     ① 格式/位置的合法枚举与**缺省推断**（模型漏填结构化字段时从条目正文推出来，绝不因为漏填就丢能力）；
 *     ② 「哪条偏好才是交付偏好」的判别（isDeliveryFilePref）——同为 category='delivery'，
 *        带结构化字段或正文含「自动出文件」的那条才是**默认成文件**这条单值口径，
 *        其余交付口径条目（T121 记的「要成品 / 一步一步做 / 不要 XX 说辞」）照常走偏好渲染；
 *     ③ 注入块里那一行固定文案的**唯一渲染处**（renderDeliveryLine）——引擎侧
 *        prompt.parse_delivery_preference 与后端 chat/delivery.ts 都按这一行的形状解析，改口径只动这里。
 *
 * 拆成独立文件而不是堆进 store.ts：store.ts 是热点文件、有封顶门禁；本族是一撮自洽的纯函数，
 * 正合「按功能域拆族」的既定做法（与 brandstyle.ts 同款）。
 */

/** 默认做成哪种文件。 */
export type DeliveryFormat = 'docx' | 'pdf' | 'pptx' | 'xlsx';
/** 默认存到哪：本机桌面 / 专属交付文件夹（云端） / 只给下载卡片。 */
export type DeliveryLocation = 'desktop' | 'folder' | 'download';

const DELIVERY_FORMATS = new Set<DeliveryFormat>(['docx', 'pdf', 'pptx', 'xlsx']);
const DELIVERY_LOCATIONS = new Set<DeliveryLocation>(['desktop', 'folder', 'download']);
/** 注入行里位置的中文说法（引擎解析同吃这三种字面）。 */
export const DELIVERY_LOC_CN: Record<DeliveryLocation, string> = { desktop: '存桌面', folder: '存交付文件夹', download: '只给下载' };

/** 条目里与交付偏好相关的那几个字段（renderDeliveryLine 只需要这些，故不依赖 MemoryItem 全形）。 */
export interface DeliveryPrefFields {
  text: string;
  deliveryFormat?: DeliveryFormat;
  deliveryLocation?: DeliveryLocation;
}

/** 归一交付格式：合法枚举才留；模型漏填时**从条目正文推断**（漏填也不丢能力），推不出按 docx。 */
export function normDeliveryFormat(v: unknown, text: string): DeliveryFormat {
  if (typeof v === 'string' && DELIVERY_FORMATS.has(v as DeliveryFormat)) return v as DeliveryFormat;
  const t = text || '';
  if (/pptx?|幻灯|演示|ppt/i.test(t)) return 'pptx';
  if (/xlsx?|excel|表格/i.test(t)) return 'xlsx';
  if (/pdf/i.test(t)) return 'pdf';
  return 'docx';
}

/** 归一交付位置：合法枚举才留；漏填时正文提到桌面就 desktop，否则 download（只给下载卡片·最保守）。 */
export function normDeliveryLocation(v: unknown, text: string): DeliveryLocation {
  if (typeof v === 'string' && DELIVERY_LOCATIONS.has(v as DeliveryLocation)) return v as DeliveryLocation;
  return /桌面|desktop/i.test(text || '') ? 'desktop' : 'download';
}

/**
 * 这条 category='delivery' 的偏好是不是「**默认成文件**」那条单值口径？
 * 判据：带了结构化字段（模型按 schema 填了 format/location），或正文含「自动出文件」这四个字
 * （remember 的工具描述要求写进去，也正是用户日后一句 forget「别再自动出文件」能命中的关键词）。
 * 不是的话就是普通交付口径（T121 的「要成品 / 一步一步做 / 不要 XX 说辞」），照常走偏好渲染、绝不被当成文件默认值。
 */
export function isDeliveryFilePref(fmt: unknown, loc: unknown, text: string): boolean {
  if (typeof fmt === 'string' && DELIVERY_FORMATS.has(fmt as DeliveryFormat)) return true;
  if (typeof loc === 'string' && DELIVERY_LOCATIONS.has(loc as DeliveryLocation)) return true;
  return /自动出文件/.test(text || '');
}

/**
 * 把「默认成文件」那条交付偏好与其余偏好分家：它**不占相关度排序名额**（不参与 INJECT_CAP 择优）、单独固定渲一行。
 * store.ts 的 renderBlock / renderBlockSmart / collectProvenance / collectProvenanceSmart **四处同用这一处**，
 * 杜绝「注入了却不在来源清单里」（显示的==真注入的·模块H 铁律）。泛型＝只认这三个字段，不与 MemoryItem 全形耦合。
 */
export function splitDelivery<T extends { category?: string; deliveryFormat?: unknown; deliveryLocation?: unknown }>(
  list: T[],
): { delivery?: T; rest: T[] } {
  let delivery: T | undefined;
  const rest: T[] = [];
  for (const it of list) {
    if (!delivery && it.category === 'delivery' && (it.deliveryFormat || it.deliveryLocation)) delivery = it;
    else rest.push(it);
  }
  return { delivery, rest };
}

/**
 * 交付偏好固定行（**唯一渲染处**）：格式/位置**按条目真实字段现渲**（绝不写死 docx·桌面），
 * 并把用户原话原样带上（信息只增不减）。hinted=false → 带「·首次」标记，
 * 引擎据此在第一次自动出文件时顺带告诉用户「怎么取消」，之后由真出了文件的那一侧回写、标记消失。
 */
export function renderDeliveryLine(it: DeliveryPrefFields, quote: string, hinted: boolean): string {
  const fmt = normDeliveryFormat(it.deliveryFormat, it.text);
  const loc = normDeliveryLocation(it.deliveryLocation, it.text);
  return `【交付偏好】默认成 ${fmt}·${DELIVERY_LOC_CN[loc]}${hinted ? '' : '·首次'}（原话：${quote}）`;
}

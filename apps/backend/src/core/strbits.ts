/**
 * 字符串/标识小件原语（2026-08-25 全后端同款归一·同一逻辑只留一处）：
 * clampStr（字符串裁剪：非字符串→空、去首尾空白、截到上限——原 16 个 store 逐字节十六头）、
 * newId（毫秒 base36 + 随机 6 位·原 9 个 store 九头）、sha256（hex 摘要·原 apiservice/store 与 auth/tokens 双头）、
 * isAlive（pid 存活探针 process.kill(pid, 0)·原 runtime/execution-attempt 与 storage/revision-store 双头）。
 * 刻意不收的变体（行为真不同，各留本地）：brandstyle 的 clampStr 不去空白、bigdata/routes 的 clampStr 会 String(v) 强转、
 * groupchat/store 的 clampInt 用 Math.round（token 上限四舍五入·与 floor 边界真不同）且吃 lim 对象参数、
 * studio/projects 的 newId 随机位取 8 位（更长）。
 */
import { createHash } from 'node:crypto';
import path from 'node:path';

/** 字符串裁剪：非字符串→空串、去首尾空白、截到 max。 */
export function clampStr(v: unknown, max: number): string {
  // engineerin-08（2026-09-12）：单源化时曾把非字符串升成 String(v)——既有测试钉死「非字符串→空」，
  // 门禁红了就照它的口径来（那是被钉死的行为，不是我发明空间）。bigdata/brandstyle 的调用方本就只传字符串。
  return (typeof v === 'string' ? v : '').trim().slice(0, max);
}

/** 新 id：毫秒时刻 base36 + 随机 6 位 base36（同毫秒碰撞靠随机段消化）。 */
export function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

const SHARD_PLAIN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SHARD_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/**
 * 分片落盘用的路径段（X-04·2026-09-16 从 chat/conv-shards.ts 收归这里：对话库按会话分片、知识库按工作区分片共用同一把尺）：
 * 纯小写字母数字 _ -、不以 _ 开头、不是 Windows 保留名、不超 64 → 原样；其余一律 '~' + sha256 前 32 位
 * （Windows 不分大小写，带大写的一律散列，杜绝 Admin / admin 落进同一个目录；原值都存在文件里，不靠反解段名）。
 */
export function shardSeg(raw: string): string {
  const s = String(raw ?? '');
  if (SHARD_PLAIN.test(s) && !SHARD_RESERVED.test(s)) return s;
  return '~' + createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 32);
}

/** 已鉴权的工作区键含账号和角色。完整 id 参与计算，避免截断、大小写和替换符碰撞。
 *  ~ 不在旧版原样目录的字符集内。未传工作区键时保留旧目录名，用于旧文件归属核对和外部通道。 */
export function conversationScope(workspaceKey: string | undefined, convId: string): string {
  if (!workspaceKey || !convId) return '';
  return shardSeg(JSON.stringify([workspaceKey, convId]));
}

export function journalName(workspaceKey: string | undefined, convId: string): string {
  return conversationScope(workspaceKey, convId) || String(convId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'unknown';
}

/** 是不是 shardSeg 产得出的段（原样段或散列段）——认自家分片文件用，别的名字一律不碰。 */
export function isShardSeg(seg: string): boolean {
  return (SHARD_PLAIN.test(seg) && !SHARD_RESERVED.test(seg)) || /^~[0-9a-f]{32}$/.test(seg);
}

/** sha256 hex 摘要。 */
export function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/** pid 是否还活着（signal 0 只探不发）。 */
export function isAlive(pid: number): boolean {
  // 0 和负数在 macOS / Linux 的 kill 里代表「整组 / 全部进程」，信号 0 会探测成功而误报「活着」。
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 把整篇文本按行切成 ≤max 的块（绝不在行中间切，免截断某条消息/某段）；极少数超长单行才硬切。
 *  原 chatlog/executor 与 kbcompile/executor 各持一份逐字节相同的副本（2026-08-25 归一于此）；
 *  一键导入按此切条入库——任一块超过存储层 MAX_CONTENT(200 万) 会被 clamp 悄悄截断丢尾，故须先切到 ≤KB_MAX。 */
export interface ChunkDetail {
  content: string;
  separatorBefore: '' | '\n';
}

export function chunkByLinesDetailed(text: string, max: number): ChunkDetail[] {
  if (!Number.isInteger(max) || max <= 0) throw new Error('分块上限必须是正整数');
  const out: ChunkDetail[] = [];
  const push = (content: string, separatorBefore: '' | '\n'): void => {
    out.push({ content, separatorBefore: out.length ? separatorBefore : '' });
  };
  let buf: string[] = [];
  let size = 0;
  for (const ln of text.split('\n')) {
    const add = ln.length + 1;
    if (add > max) {
      if (buf.length) {
        push(buf.join('\n'), '\n');
        buf = [];
        size = 0;
      }
      for (let i = 0; i < ln.length; i += max) push(ln.slice(i, i + max), i === 0 ? '\n' : '');
      continue;
    }
    if (size + add > max && buf.length) {
      push(buf.join('\n'), '\n');
      buf = [];
      size = 0;
    }
    buf.push(ln);
    size += add;
  }
  if (buf.length) push(buf.join('\n'), '\n');
  return out;
}

export function joinChunkDetails(parts: ChunkDetail[]): string {
  return parts.map((part, index) => (index ? part.separatorBefore : '') + part.content).join('');
}

export function chunkByLines(text: string, max: number): string[] {
  return chunkByLinesDetailed(text, max).map((part) => part.content);
}

/** 把任意输入钳成 [min,max] 内的整数：只认 number/数字字符串（其它一律 NaN→默认值），Math.floor 取整。
 *  原 logs/store 与 kbtask/store 与 chat/deliveries-sweep 三份（2026-08-25 归一；deliveries-sweep 的 clampDays 即本件传默认/上下限）。 */
export function clampInt(v: unknown, dft: number, min: number, max: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  if (!Number.isFinite(n)) return dft;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/** ★安全目录名（2026-08-28 体检收口：MediaStore/UploadStaging 两份私有方法逐字复制·抽单源）。只留安全字符、绝不穿越。 */
export function safeSeg(s: string, fallback: string): string {
  const t = (s || '').replace(/[^A-Za-z0-9._一-龥-]/g, '_').replace(/^\.+/, '');
  return t || fallback;
}

/**
 * 单个文件名别超过系统上限（2026-12-23）：Linux 按**字节**算、最多 255，一个汉字占 3 字节，八十几个字的标题就会保存失败；
 * macOS 与 Windows 按字数算，现有的字数截断够用，原样返回。
 * 超了才截：按整字截、保留扩展名，再补一小段由完整原名算出来的短码——只在末尾不同的两个长名不会撞成一个。
 */
export function clampFileName(name: string, platform: NodeJS.Platform = process.platform, maxBytes = 255): string {
  if (platform !== 'linux' || Buffer.byteLength(name) <= maxBytes) return name;
  const rawExt = path.extname(name);
  const ext = Buffer.byteLength(rawExt) <= 32 ? rawExt : '';
  const tail = `~${sha256(name).slice(0, 8)}${ext}`;
  let room = maxBytes - Buffer.byteLength(tail);
  let head = '';
  for (const ch of name.slice(0, name.length - ext.length)) {
    room -= Buffer.byteLength(ch);
    if (room < 0) break;
    head += ch;
  }
  return head.replace(/[. ]+$/, '') + tail;
}

/**
 * 不撞车的路径段（2026-09-16 从 jobs/run-steps.ts 抽单源：定时任务过程日志与引擎私有工作区共用同一把尺）：
 * 本来就只含安全字符（字母数字 _ -、不超过 80 个）的原样用；否则整段转十六进制（取前 80 字节）——拼不出穿越路径，
 * 「a b」与「a_b」这种只差不安全字符的输入也不会落进同一个目录。
 * 与 safeSeg 刻意分开：safeSeg 把不安全字符换成 _，只适合做展示用的目录名，不能拿来当隔离边界。
 */
export function hexSafeSeg(s: string): string {
  const v = String(s || '');
  return /^[a-zA-Z0-9_-]{1,80}$/.test(v) ? v : 'x' + Buffer.from(v, 'utf-8').toString('hex').slice(0, 160);
}

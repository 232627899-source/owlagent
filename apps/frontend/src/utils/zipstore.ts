/**
 * 极简「仅存储（store · 不压缩）」ZIP 打包器 —— 零依赖、纯函数、可在 Node 里跑门禁。
 *
 * 用途：把对话里「批量下载」的多张图收成一个整齐的 zip 一次下完，免得几十张散图落满下载夹、
 * 还每次弹「允许下载多个文件」。图片本身已是压缩格式（PNG/JPG），存储模式打包既快又无损。
 *
 * 只做基础 ZIP：无 ZIP64、单文件与整包各 < 4GB（图片场景足够）；文件名用 UTF-8 并置通用标志位 11，
 * 中文名在 Windows 资源管理器里不乱码。多字节整数一律小端。CRC-32 错一位 Windows 就打不开，故单独钉门禁。
 */

// CRC-32 查表（标准反射多项式 0xEDB88320）——ZIP 每个条目都要正确校验和。
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

/**
 * 把多个文件打成一个「仅存储」ZIP 的字节。纯函数：喂 {name,data}[]，吐 Uint8Array。
 * 结构 = 各条目[本地头+数据] + 各条目中央目录头 + 中央目录结束记录(EOCD)。
 */
export function zipStoreBytes(entries: ZipEntry[]): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0; // 当前条目「本地头」在整个 zip 里的字节偏移（写进中央目录，供解压定位）

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const crc = crc32(e.data);
    const size = e.data.length >>> 0;

    // —— 本地文件头（定长 30 字节 + 文件名 + 数据）——
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true); // 本地头签名 PK\x03\x04
    lv.setUint16(4, 20, true); // 解压所需版本 2.0
    lv.setUint16(6, 0x0800, true); // 通用标志位：bit11 = 文件名为 UTF-8
    lv.setUint16(8, 0, true); // 压缩方法 0 = store（不压缩）
    lv.setUint16(10, 0, true); // 修改时间（0 = 00:00:00，固定即可）
    lv.setUint16(12, 0x21, true); // 修改日期（0x21 = 1980-01-01，固定即可）
    lv.setUint32(14, crc, true); // CRC-32
    lv.setUint32(18, size, true); // 压缩后大小 = 原大小（store）
    lv.setUint32(22, size, true); // 原大小
    lv.setUint16(26, nameBytes.length, true); // 文件名长度
    lv.setUint16(28, 0, true); // 额外字段长度 0
    lh.set(nameBytes, 30);
    locals.push(lh, e.data);

    // —— 中央目录头（定长 46 字节 + 文件名）——
    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true); // 中央目录头签名 PK\x01\x02
    cv.setUint16(4, 20, true); // 打包版本
    cv.setUint16(6, 20, true); // 解压所需版本
    cv.setUint16(8, 0x0800, true); // 通用标志位（UTF-8 文件名）
    cv.setUint16(10, 0, true); // 压缩方法 store
    cv.setUint16(12, 0, true); // 修改时间
    cv.setUint16(14, 0x21, true); // 修改日期
    cv.setUint32(16, crc, true); // CRC-32
    cv.setUint32(20, size, true); // 压缩后大小
    cv.setUint32(24, size, true); // 原大小
    cv.setUint16(28, nameBytes.length, true); // 文件名长度
    cv.setUint16(30, 0, true); // 额外字段长度
    cv.setUint16(32, 0, true); // 文件注释长度
    cv.setUint16(34, 0, true); // 起始磁盘号
    cv.setUint16(36, 0, true); // 内部属性
    cv.setUint32(38, 0, true); // 外部属性
    cv.setUint32(42, offset, true); // 本地头在 zip 内的偏移
    ch.set(nameBytes, 46);
    centrals.push(ch);

    offset += lh.length + size; // 下一条目本地头的偏移
  }

  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const centralOffset = offset; // 中央目录紧接在所有本地记录之后

  // —— 中央目录结束记录 EOCD（定长 22 字节，无注释）——
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // EOCD 签名 PK\x05\x06
  ev.setUint16(4, 0, true); // 本磁盘号
  ev.setUint16(6, 0, true); // 中央目录所在磁盘号
  ev.setUint16(8, entries.length, true); // 本磁盘上的条目数
  ev.setUint16(10, entries.length, true); // 条目总数
  ev.setUint32(12, centralSize, true); // 中央目录总大小
  ev.setUint32(16, centralOffset, true); // 中央目录起始偏移
  ev.setUint16(20, 0, true); // 整包注释长度 0

  const total = offset + centralSize + eocd.length;
  const out = new Uint8Array(total);
  let p = 0;
  for (const b of locals) {
    out.set(b, p);
    p += b.length;
  }
  for (const b of centrals) {
    out.set(b, p);
    p += b.length;
  }
  out.set(eocd, p);
  return out;
}

// C25-E · net/cn-ranges.ts 补测（此前只有 net/vless.ts 的 4 条点断言间接碰过它）。
//
// 这张表是「国内直连 / 国外走 VPN」分流的唯一依据：表一旦排错序，二分查找会静默漏判——
// 国内地址被判成国外（白白绕一圈 VPN、慢且可能不通），或国外地址被判成国内（该走 VPN 的没走）。
// 都不会报错，只会「有时候上不去网」。
//
// 口径：做**全表不变量**，不做抽样。抽样＝弱化——3899 个区间里错一个，抽样十条大概率照样绿。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CN_RANGES } from '../../src/net/cn-ranges.js';
import { isCnIp } from '../../src/net/vless.js';

const int2ip = (n: number): string => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

test('C25·国内网段①全表不变量：偶数长度 / 每段起≤止 / 全在 uint32 内 / 全是整数', () => {
  assert.equal(CN_RANGES.length % 2, 0, '拍平存的是 [起,止] 对，长度必须是偶数（奇数＝最后一段缺了止地址，二分会读到 undefined）');
  const badPair: string[] = [];
  const badInt: string[] = [];
  const badRange: string[] = [];
  for (let i = 0; i < CN_RANGES.length; i += 2) {
    const s = CN_RANGES[i]!;
    const e = CN_RANGES[i + 1]!;
    if (!Number.isInteger(s) || !Number.isInteger(e)) badInt.push(`#${i / 2}`);
    if (s < 0 || e > 0xffffffff) badRange.push(`#${i / 2}`);
    if (s > e) badPair.push(`#${i / 2} ${s}>${e}`);
  }
  assert.deepEqual(badInt, [], '每个值都必须是整数（小数/NaN 会让二分永远比不中）');
  assert.deepEqual(badRange, [], '每个值都必须落在 0..4294967295（IPv4 的 uint32 值域）');
  assert.deepEqual(badPair, [], '每段的起地址不得大于止地址（倒挂的区间永远匹配不到，等于这段网段丢了）');
});

test('C25·国内网段②全表不变量：严格升序且互不重叠（二分查找成立的前提，错一处就静默漏判）', () => {
  const bad: string[] = [];
  for (let i = 2; i < CN_RANGES.length; i += 2) {
    const prevEnd = CN_RANGES[i - 1]!;
    const curStart = CN_RANGES[i]!;
    if (prevEnd >= curStart) bad.push(`#${i / 2 - 1} 止=${prevEnd} 与 #${i / 2} 起=${curStart}`);
  }
  assert.deepEqual(bad, [], '相邻两段必须 上一段止 < 下一段起（等号也不行：重叠或首尾相接都说明生成脚本没聚合干净）');
});

test('C25·国内网段③条目数只涨不降（棘轮）：重抓上游表可以变多，绝不许悄悄变少', () => {
  const pairs = CN_RANGES.length / 2;
  // 2026-09-06 实测 3899 段。上游 chnroutes2 更新后段数会变——**只许 ≥**，
  // 真要变少（上游聚合更狠）就有意识地把这个数字改下来并在提交说明写清依据，绝不让它无声缩水。
  assert.ok(pairs >= 3899, `国内网段至少 3899 段（2026-09-06 实测值），现有 ${pairs} 段——变少了就说明表被截断或生成脚本漏了`);
});

test('C25·国内网段④边界命中：每段的首地址与末地址都必须判为国内（二分的闭区间边界）', () => {
  const missStart: string[] = [];
  const missEnd: string[] = [];
  for (let i = 0; i < CN_RANGES.length; i += 2) {
    if (!isCnIp(int2ip(CN_RANGES[i]!))) missStart.push(int2ip(CN_RANGES[i]!));
    if (!isCnIp(int2ip(CN_RANGES[i + 1]!))) missEnd.push(int2ip(CN_RANGES[i + 1]!));
  }
  assert.deepEqual(missStart.slice(0, 5), [], `每段首地址都应判国内，漏了 ${missStart.length} 个`);
  assert.deepEqual(missEnd.slice(0, 5), [], `每段末地址都应判国内，漏了 ${missEnd.length} 个`);
});

test('C25·国内网段⑤邻边未命中：段与段之间的缝隙必须判为国外（区间没被撑宽）', () => {
  // 表的第一段之前、最后一段之后：一定在表外
  assert.equal(isCnIp(int2ip(CN_RANGES[0]! - 1)), false, '第一段起地址的前一个必须判国外');
  assert.equal(isCnIp(int2ip(CN_RANGES[CN_RANGES.length - 1]! + 1)), false, '最后一段止地址的后一个必须判国外');
  // 表中间所有**真有缝隙**的位置（上一段止 + 1 < 下一段起）逐个验：缝隙里的地址必须判国外
  const leaked: string[] = [];
  for (let i = 1; i + 1 < CN_RANGES.length; i += 2) {
    const gapStart = CN_RANGES[i]! + 1;
    if (gapStart < CN_RANGES[i + 1]!) {
      if (isCnIp(int2ip(gapStart))) leaked.push(int2ip(gapStart));
    }
  }
  assert.deepEqual(leaked.slice(0, 5), [], `段间缝隙里的地址必须判国外，漏判了 ${leaked.length} 个（说明某段的止地址被撑宽了）`);
});

test('C25·国内网段⑥点断言：典型国内/国外地址与非法输入（分流口径的人话对照）', () => {
  assert.equal(isCnIp('114.114.114.114'), true, '国内公共 DNS → 国内直连');
  assert.equal(isCnIp('223.5.5.5'), true, '国内公共 DNS（另一家）→ 国内直连');
  assert.equal(isCnIp('8.8.8.8'), false, '境外公共 DNS → 走 VPN');
  assert.equal(isCnIp('1.1.1.1'), false, '境外公共 DNS（另一家）→ 走 VPN');
  assert.equal(isCnIp('1.2.3'), false, '不是四段的串 → 直接 false，不抛');
  assert.equal(isCnIp(''), false, '空串 → false');
  assert.equal(isCnIp('999.999.999.999'), false, '越界数字 → false（正则只管形状，值越界的落不进任何区间）');
  assert.equal(isCnIp('::1'), false, 'IPv6 → false（本表只覆盖 IPv4，如实返回而不是抛）');
});

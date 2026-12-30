// 前后端共用。只给候选项排序，绝不改写服务商清单和用户已指定的型号。
export type ModelSort = 'smart' | 'name' | 'source' | 'assigned';

interface Release {
  family: string;
  version: number[];
  date: number;
  tier: number;
  latest: boolean;
  specialist: boolean;
  legacy: boolean;
}

// 版本在同系列内比较。忽略命名空间、参数量、上下文长度、量化精度和快照日期。
function releaseOf(id: string): Release {
  let name = id.slice(id.lastIndexOf('/') + 1).normalize('NFKC').toLowerCase().replace(/[\s_:–—]+/g, '-');
  // 同系列新旧写法。只规范比较用的名称，实际请求仍使用原 ID。
  name = name.replace(/^doubao-(?=1-\d-)/, 'doubao-seed-')
    .replace(/^k(?=\d)/, 'kimi-k').replace(/^claude-(?:fable|mythos)-(?=\d)/, 'claude-')
    // Vidu 的 Q 指代模型代际，普通本地模型的 Q4_K_M 仍然表示量化格式。
    .replace(/^vidu(?:-?video)?-?q(?=\d)/, 'vidu-video-v')
    .replace(/^vidu-image-q(?=\d)/, 'vidu-image-v')
    .replace(/^kling-(video|image)-o(?=\d)/, 'kling-$1-v')
    .replace(/^kling-v(\d+(?:\.\d+)?)-video(?=-|$)/, 'kling-video-v$1')
    .replace(/^kling-(?=v\d)/, 'kling-video-')
    .replace(/^minimax-(?:video-h|hailuo-|video-v)(?=\d)/, 'minimax-video-v');
  let date = 0;
  name = name.replace(/(?:^|-)((?:20)?2\d)[.-]?(0[1-9]|1[0-2])(?:[.-]?(0[1-9]|[12]\d|3[01]))?(?=-|$)/g,
    (_, year: string, month: string, day?: string) => {
      date = (2000 + Number(year.slice(-2))) * 10000 + Number(month) * 100 + Number(day || 0);
      return '-';
    });
  name = name.replace(/-(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?=-|$)/g, (_, month: string, day: string) => {
    date ||= Number(month) * 100 + Number(day);
    return '-';
  });
  const base = name.replace(/(?:^|-)(?:q\d+_[\w-]+|(?:int|fp|bf)\d+)(?=-|$)/g, '-').replace(/3d(?=-|$)/g, 'threed').replace(/(?:^|-)(?:a?\d+(?:[.]\d+)?(?:[bkmgts]|bit)|[qif]\d+\w*|fp\d+|int\d+)(?=-|$)/g, '-');
  const match = base.match(/(?<!\d)(\d{1,3}(?:[.]\d{1,3}){0,2})(?!\d)(?:-(\d{1,2})(?!\d|[a-z]))?/);
  const version = match ? match[1].split('.').map(Number) : [];
  if (match?.[2] && version.length === 1) version.push(Number(match[2]));
  const family = (base.split(/\d/, 1)[0] || name)
    .replace(/-?(?:opus|sonnet|haiku|ultra|pro|max|plus|mini|lite|flash|nano|旗舰|专业版?)(?=-|$)/g, '')
    .replace(/-?v-?$/, '').replace(/-+$/, '');
  const lite = /(?:^|-)(?:mini|nano|lite|tiny|flashx?|haiku|air|small|fast)(?:-|$)|轻量|极速/.test(name);
  const flagship = /(?:^|-)(?:ultra|max|opus|flagship)(?:-|$)|旗舰/.test(name);
  const pro = /(?:^|-)(?:pro|plus|sonnet|large|advanced)(?:-|$)|专业|增强/.test(name);
  return {
    family, version, date, tier: lite ? 3 : flagship ? 0 : pro ? 1 : 2,
    specialist: /(?:^|-)(?:role|character|review|router|experimental|exp|vision|audio|realtime|moderation|rerank|clone|rigging|retopology|erase|format|transcribe|shouweizhen|cankaosheng|xuxie|zaishengcheng|i2v|s2v|r2v|videoref|image2video|motion-control|fl)(?:-|$)/.test(name),
    latest: /(?:^|-)latest(?:-|$)|最新/.test(name),
    legacy: /(?:^|-)(?:legacy|deprecated|obsolete)(?:-|$)|旧版|已弃用/.test(name),
  };
}

function compareVersion(a: Release, b: Release) {
  for (let i = 0; i < 3; i++) {
    const d = (b.version[i] || 0) - (a.version[i] || 0);
    if (d) return d;
  }
  return 0;
}

// 先在每个系列内排代际，再比较同一代的型号标记。不同厂商的版本号没有可比性。
// 无法从名称判断的型号保留原始相对顺序。相同 ID 在不同服务商下都保留。
export function modelRanks(ids: Iterable<string>) {
  const groups = new Map<string, Release[]>();
  const releases = new Map<string, Release>();
  for (const id of ids) {
    if (releases.has(id)) continue;
    const release = releaseOf(id);
    releases.set(id, release);
    const group = groups.get(release.family) || [];
    group.push(release);
    groups.set(release.family, group);
  }
  const generations = new Map<Release, number>();
  for (const group of groups.values()) {
    // 已退役的预览版不应把同系列的最新可用版本降一档。
    group.sort((a, b) => Number(a.legacy) - Number(b.legacy) || compareVersion(a, b));
    let generation = 0;
    for (let i = 0; i < group.length; i++) {
      if (i && compareVersion(group[i], group[i - 1])) generation++;
      const r = group[i];
      // "latest" 可能只是某一旧版本的滚动别名，不能覆盖明确的代际差异。
      generations.set(r, r.latest && !r.version.length ? 0 : generation);
    }
  }
  const order = [...releases].sort(([, a], [, b]) =>
    Number(a.legacy) - Number(b.legacy) ||
    generations.get(a)! - generations.get(b)! ||
    Number(a.specialist) - Number(b.specialist) ||
    Number(b.latest) - Number(a.latest) ||
    Number(!!b.version.length) - Number(!!a.version.length) ||
    a.tier - b.tier ||
    b.date - a.date);
  return new Map(order.map(([id], i) => [id, i]));
}

/** 仅在显式选择不可用时使用。专用接口、旧快照等由调用方先做用途过滤。 */
export function firstRanked(ids: string[]) {
  if (ids.length < 2) return ids[0] as string | undefined;
  return modelRanks(ids).keys().next().value;
}

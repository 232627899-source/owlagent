/**
 * 技能正文里引用了模型手上没有的东西（2026-09-27·F-20 的存量体检）：建技能时引擎已在回执里点出（sidetools.skill_foreign_refs），
 * 可早先建好的技能没人再查——系统体检把全部启用的技能过一遍同一把尺。两边各一份（引擎在建技能那一刻、后端在体检时），
 * 口径由同一份语料钉着（engine/tests/fixtures/skill_foreign_refs_corpus.json）。只作提醒，绝不改技能。
 */
import fs from 'node:fs';
import os from 'node:os';
import { TOOL_CATALOG } from '../tools/catalog.js';

export type ForeignRefKind = 'tools' | 'unknown' | 'ordinal' | 'place' | 'path';

/** 别家的工具名 → 这里对应的工具（与引擎 _FOREIGN_TOOLS 同表）。 */
const FOREIGN_TOOLS: Record<string, string> = {
  Read: 'read_file', Write: 'write_file', Edit: 'edit_file', MultiEdit: 'edit_file', NotebookEdit: 'edit_file',
  Bash: 'run_command', Grep: 'search_files', Glob: 'search_files', WebFetch: 'web_fetch', WebSearch: 'web_search', TodoWrite: 'manage_todo',
};
const TOOL_RE = new RegExp(`(?<![A-Za-z0-9_\\-./])(${Object.keys(FOREIGN_TOOLS).sort((a, b) => b.length - a.length).join('|')})(?![A-Za-z0-9_\\-])`, 'g');
const CJK = /[一-鿿]/;
const ORDINAL_RE = /技能(?:[一二三四五六七八九十]{1,3}|\d{1,2})(?=[/／、，。,.;；:：）)」』\s]|$|的|里|中|调用|和|与|或)/g;
const PLACE_RE = /本文件夹|本目录|同一?目录|上[一两二三]级(?:目录|文件夹)?|上级目录|当前目录/g;
const PATH_TAIL = /[^\s，。；、,;）)」』"'<>|*?]+/.source;
const DRIVE_PATH = /(?<![A-Za-z])[A-Za-z]:[\\/]/.source + PATH_TAIL;
// 与 sidetools 一致，只认常用目录。用 Unicode 字母和数字对齐 Python 的 \w，排除行文、网址和相对路径。
const POSIX_PATH = /(?<![\p{L}\p{N}_.~:/])(?:~|\/(?:Users|home|Volumes|mnt|media|private|tmp|var|opt|srv|data))\//u.source + PATH_TAIL;
const WIN_PATH_RE = new RegExp(DRIVE_PATH, 'g');
const POSIX_PATH_RE = new RegExp(DRIVE_PATH + '|' + POSIX_PATH, 'gu');
/** 形如工具名（大小写拼接 / 带下划线）又紧跟「工具 / 插件」、这里却没有的（与引擎 _TOOLISH_RE 同一把尺·2026-09-27 云端自检 F-08）。 */
//   另认驼峰写法、名字本身以 Tool / Plugin 结尾的（「用 FooBarTool 处理」·2026-09-27 本机自检）。
const TOOLISH_RE = /(?<![A-Za-z0-9_\-./])(?:([A-Za-z][a-z0-9]*(?:[A-Z][a-z0-9]+)+|[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+)\s*(?:工具|插件)|([A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)*(?:Tool|Plugin))(?![A-Za-z0-9_]))/g;
/** 「工具 / 插件」后面紧跟的英文名（「调用第三方工具ChatGPT与Claude」·2026-09-28 云端自检 F-003）：用「与 / 和 / 及 / 、 / ， / /」连着的一串都算；
 *  Excel / PDF / Python 这类格式名、语言名不算。与引擎 _TOOL_AFTER_RE 同一把尺（共用语料钉着）。 */
const TOOL_AFTER_RE = /(?:工具|插件)\s*[：:「“"']?\s*([A-Za-z][A-Za-z0-9_.\-]{1,40}(?:\s*(?:与|和|及|、|,|，|\/)\s*[A-Za-z][A-Za-z0-9_.\-]{1,40})*)/g;
const TOOL_SEP_RE = /\s*(?:与|和|及|、|,|，|\/)\s*/;
const TOOL_GENERIC = new Set(['excel', 'word', 'ppt', 'pptx', 'pdf', 'api', 'sdk', 'url', 'http', 'https', 'json', 'csv', 'md', 'markdown',
  'txt', 'html', 'docx', 'xlsx', 'xls', 'doc', 'python', 'py', 'js', 'javascript', 'node', 'sql']);
const OWN_TOOLS = new Set(TOOL_CATALOG.flatMap((u) => u.tools));

export interface ForeignRef {
  kind: ForeignRefKind;
  items: string[];
}

/** 逐项找出来（空＝没有）。publicMode＝云端：不替人探本机路径在不在，本机路径一律算「用不上」。 */
export function skillForeignRefs(text: string, opts: {
  publicMode?: boolean; exists?: (p: string) => boolean; platform?: NodeJS.Platform; home?: string;
} = {}): ForeignRef[] {
  const t = String(text || '');
  const out: ForeignRef[] = [];
  const tools: string[] = [];
  for (const m of t.matchAll(TOOL_RE)) {
    const at = m.index ?? 0;
    const before = t.slice(0, at).trimEnd().slice(-1);
    const after = t.slice(at + m[0].length).trimStart().slice(0, 1);
    const ctx = (before && (CJK.test(before) || '「『（(、'.includes(before))) || (after && (CJK.test(after) || '」』）)、'.includes(after)));
    if (ctx && !tools.includes(m[1])) tools.push(m[1]);
  }
  if (tools.length) out.push({ kind: 'tools', items: tools });
  const named = [...t.matchAll(TOOLISH_RE)].map((m) => m[1] ?? m[2]);
  for (const m of t.matchAll(TOOL_AFTER_RE)) named.push(...m[1].split(TOOL_SEP_RE).map((x) => x.replace(/^[.-]+|[.-]+$/g, '')).filter((x) => !TOOL_GENERIC.has(x.toLowerCase())));
  const unknown = [...new Set(named.filter((x) => x && !OWN_TOOLS.has(x) && !(x in FOREIGN_TOOLS)))];
  if (unknown.length) out.push({ kind: 'unknown', items: unknown.slice(0, 4) });
  const nums = [...new Set([...t.matchAll(ORDINAL_RE)].map((m) => m[0]))];
  if (nums.length) out.push({ kind: 'ordinal', items: nums.slice(0, 4) });
  const places = [...new Set([...t.matchAll(PLACE_RE)].map((m) => m[0]))];
  if (places.length) out.push({ kind: 'place', items: places.slice(0, 3) });
  const pattern = (opts.platform ?? process.platform) === 'win32' ? WIN_PATH_RE : POSIX_PATH_RE;
  const paths = [...new Set([...t.matchAll(pattern)].map((m) => m[0].replace(/[.:：]+$/, '')))];
  const exists = opts.exists ?? ((p: string): boolean => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
  const bad = opts.publicMode ? paths : paths.filter((p) => {
    // 只在本机检查时展开 ~/，提示沿用原文，不提前折叠路径中的 ..。
    const local = p.startsWith('~/') ? (opts.home ?? os.homedir()).replace(/\/+$/, '') + p.slice(1) : p;
    return !exists(local);
  });
  if (bad.length) out.push({ kind: 'path', items: bad.slice(0, 3) });
  return out;
}

/** 给人看的一句（体检回执用）。 */
export function describeForeignRefs(refs: ForeignRef[], publicMode = false): string {
  return refs
    .map((r) =>
      r.kind === 'tools'
        ? `别家工具名 ${r.items.join('、')}（这里对应 ${[...new Set(r.items.map((x) => FOREIGN_TOOLS[x]))].join('、')}）`
        : r.kind === 'unknown'
          ? `这里没有的工具 ${r.items.join('、')}`
          : r.kind === 'ordinal'
          ? `「${r.items.join('」「')}」这类编号`
          : r.kind === 'place'
            ? `「${r.items.join('」「')}」这类相对位置`
            : publicMode
              ? `本机路径 ${r.items.join('、')}（云端用不上）`
              : `找不到的路径 ${r.items.join('、')}`,
    )
    .join('；');
}

import { ui as uiText } from '../i18n/ui.js';
// 参数按位置传给进程，不使用 shell。简单命令行保留原来的空格分隔输入，复杂参数用 JSON 无损回填。
export function formatMcpArgs(args: string[]): string {
  if (args.some((s) => /[\s"']/.test(s) || s.startsWith('['))) return JSON.stringify(args);
  return args.join(' ');
}

export function parseMcpArgs(input: string): string[] {
  const raw = input.trim();
  let args: string[];
  if (raw.startsWith('[')) {
    let values: unknown;
    try { values = JSON.parse(raw); } catch { throw new Error(uiText('参数数组格式有误，请使用 JSON 字符串数组。')); }
    if (!Array.isArray(values) || !values.every((v) => typeof v === 'string')) {
      throw new Error(uiText('参数数组中每一项都应为字符串。'));
    }
    args = values;
  } else {
    args = [];
    let word = '', quote = '', started = false;
    for (const ch of raw) {
      if (quote) {
        if (ch === quote) quote = '';
        else word += ch;
      } else if (/\s/.test(ch)) {
        if (started) args.push(word);
        word = '';
        started = false;
      } else {
        if (!started && (ch === '"' || ch === "'")) quote = ch;
        else word += ch;
        started = true;
      }
    }
    if (quote) throw new Error(uiText('参数的引号未闭合，请补全或使用 JSON 字符串数组。'));
    if (started) args.push(word);
  }
  if (args.length > 50 || args.some((arg) => !arg.trim() || arg.trim() !== arg || arg.length > 300 || arg.includes('\0'))) {
    throw new Error(uiText('最多 50 个参数，每个限 1 至 300 字符，不能有首尾空白或空字符。'));
  }
  return args;
}

export function parseMcpPairs(text: string, headers = false): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  const seen = new Set<string>();
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    const i = line.indexOf('=');
    const key = line.slice(0, i).trim();
    const value = line.slice(i + 1).trim();
    const id = headers ? key.toLowerCase() : key;
    const prefix = (headers ? uiText('请求头') : uiText('环境变量')) + (uiText('第') + ' ') + (index + 1) + (' ' + uiText('行'));
    if (i < 1 || !key || !value || key === '__proto__' || /[\s\0]/.test(key) || /[\r\0]/.test(value) ||
        (headers && !/^[!#$%&'*+.^_\x60|~\w-]+$/.test(key))) {
      throw new Error(prefix + uiText('格式有误，请填写 KEY=VALUE。'));
    }
    if (seen.has(id)) throw new Error(prefix + uiText('与上方的键重复。'));
    if (key.length > 100 || value.length > 4000 || seen.size >= 50) {
      throw new Error(prefix + uiText('超出限制，每组最多 50 行，键最多 100 字符，值最多 4000 字符。'));
    }
    seen.add(id);
    result[key] = value;
  }
  return result;
}

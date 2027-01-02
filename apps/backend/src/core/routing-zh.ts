import fs from 'node:fs';
import path from 'node:path';
import { PROGRAM_ROOT } from '../config/paths.js';

// 只供意图判定。不要将这个结果写回原文、路径、模型参数、授权或检索词。
// 两端复用同一份小词表，先匹配长词再折叠单字，不加载全量转换库。
type RouteMap = { terms: Record<string, string>; from: string; to: string };
let fold: ((text: string) => string) | undefined;

function loadRouteMap() {
  const file = path.join(PROGRAM_ROOT, 'engine', 'owlagent_engine', 'routing_zh.json');
  const { terms, from, to } = JSON.parse(fs.readFileSync(file, 'utf8')) as RouteMap;
  const words = Object.keys(terms).sort((a, b) => b.length - a.length);
  if (from.length !== to.length || !words.every(k => /^[一-鿿]+$/.test(k)) || !/^[一-鿿]+$/.test(from)) {
    throw new Error('Invalid routing_zh.json');
  }
  const table = new Map(Object.entries(terms));
  for (let i = 0; i < from.length; i++) table.set(from[i], to[i]);
  const pattern = new RegExp(words.join('|') + '|[' + from + ']', 'g');
  return (text: string) => text.replace(pattern, word => table.get(word) ?? word);
}

export function routingZh(text: string): string {
  if (!/[一-鿿]/.test(text)) return text;
  if (!fold) {
    try { fold = loadRouteMap(); }
    catch { fold = original => original; } // 兼容仅部署后端的开发工作区。
  }
  return fold(text);
}

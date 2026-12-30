import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from '../core/strbits.js';
import { writeTextAtomic } from '../core/safe-store.js';

/**
 * 「文件夹整理成知识库」的分段文件：每整理好一批存一个 part_000001-<原文指纹>.txt，汇总时按号顺着读。旧版存的没有指纹，照样读。
 *
 * 有一批没整理成，断点就停在它前面；它后面的批次照常整理、照常存成分段。续跑从断点重读文件夹，后面这些批次会再来一遍，
 * 所以先把断点后面的分段改名放到一边（redo_<原文指纹>.txt）：同一批原文再来时直接用上次整理好的，不再花一次模型调用，
 * 也不会同一批存成两份。没再来的不进这次的汇总，但一直留着：文件可能只是暂时读不出来，下次来了还能用。
 *
 * 每一批里有哪些文件、内容指纹是什么，记在 sources.jsonl 里。续跑补完先拿它对账（reconcile）：
 * 上次整理进知识库的内容这次都还在，才能换掉原来那篇。
 */
const PART = /^part_(\d+)(?:-([0-9a-f]{16}))?\.txt$/;
const REDO = /^redo_([0-9a-f]{16})\.txt$/;
const SOURCES = 'sources.jsonl';

/** 一批原文的指纹：同一个任务里原文一样，整理出来的就能通用。 */
export function batchKey(text: string): string {
  return sha256(text).slice(0, 16);
}

/** 一批里的一个文件。认不认得出来只看内容指纹，路径用来告诉用户是哪个文件。 */
export interface SourceFile {
  path: string;
  fp: string;
}
/** 批次的原文指纹 → 这一批里有哪些文件。 */
export type SourceBook = Map<string, SourceFile[]>;

/**
 * 把一批原文按文件拆开。引擎攒批时在每个文件前面写一行「〔文件：路径〕」；一个大文件拆成的几批，后面几批没有这一行。
 * 不能拿整批的指纹对账：往文件夹里加一个文件，它会和别的文件攒进同一批，后面各批的分界也跟着挪，原来的内容其实都还在。
 */
export function sourcesOf(text: string, files: readonly string[]): SourceFile[] {
  return text.split(/\n\n(?=〔文件：)/).map((piece) => {
    const head = /^〔文件：(.*)〕\n/.exec(piece);
    return { path: head?.[1] ?? files[0] ?? '', fp: batchKey(head ? piece.slice(head[0].length) : piece) };
  });
}

/** 读出对账本。写到一半断了的那一行跳过：少一条记录只会更保守，不会误换。 */
export function readBook(dir: string): SourceBook {
  const book: SourceBook = new Map();
  let text = '';
  try {
    text = fs.readFileSync(path.join(dir, SOURCES), 'utf8');
  } catch {
    return book; // 还没记过
  }
  for (const line of text.split('\n')) {
    try {
      const { key, files } = JSON.parse(line) as { key?: string; files?: SourceFile[] };
      if (key && Array.isArray(files)) book.set(key, files);
    } catch {
      /* 空行或者坏行 */
    }
  }
  return book;
}

/** 记下这一批里有哪些文件，记过的不重复记。换行写在前面：上一行就算没写完，也不会连累这一行。 */
export function noteSources(dir: string, book: SourceBook, key: string, files: SourceFile[]): void {
  if (book.has(key)) return;
  book.set(key, files);
  try {
    fs.appendFileSync(path.join(dir, SOURCES), `\n${JSON.stringify({ key, files })}`);
  } catch {
    /* 没记成：对账时这一批只认整批的指纹，同样只会更保守 */
  }
}

/** 对账时没找到的一个文件：属于哪一批、路径。旧版的分段没有记录，路径是空串。 */
interface Missing {
  key: string;
  path: string;
}

/**
 * want 这些批次里，哪些文件的内容在 have 里找不到。只看内容，文件改了名、挪了位置不算丢；没有记录的批次只认整批。
 * renewed 这几批里出现过的文件，内容变了也算在。
 */
function lacking(book: SourceBook, want: readonly string[], have: readonly string[], renewed: readonly string[] = []): Missing[] {
  const filesOf = (keys: readonly string[]): SourceFile[] => keys.flatMap((key) => book.get(key) ?? []);
  const here = new Set([...have, ...filesOf(have).map((f) => f.fp)]);
  const paths = new Set(filesOf(renewed).map((f) => f.path));
  return want.flatMap((key) => {
    if (here.has(key)) return [];
    const files = book.get(key);
    if (!files) return [{ key, path: '' }];
    return files.filter((f) => !here.has(f.fp) && !paths.has(f.path)).map((f) => ({ key, path: f.path }));
  });
}

/**
 * 续跑补完之后对账。last 是上次入库时的情况，keys 是这次整理好的批次，missed 是这次没整理成的批次。
 * 不能只比两次各失败了几批：文件挪走了、暂时读不出来时，引擎不发那一批，也不算失败；新加的文件失败了，也不等于原来缺的没补上。
 *  · fuller：上次整理进去的内容都还在，又多了新的。只有这样才能换掉知识库里那篇。
 *  · gone：上次整理进去的，这次连原文都没读到一样的。
 *  · waiting：上次没整理成的批次，这次还是没读到原文。文件改过再来的不算，它已经按新的内容读过了。
 */
export function reconcile(
  book: SourceBook,
  last: { keys: readonly string[]; missed: readonly string[] },
  keys: readonly string[],
  missed: readonly string[],
): { fuller: boolean; gone: Missing[]; waiting: string[] } {
  const read = [...keys, ...missed];
  const before = new Set(last.keys);
  // 只认这次新读出来的批次：一个大文件拆成几批时，断点以内还存着它的前几批，不能因此当成整个文件又读到了
  const renewed = read.filter((key) => !before.has(key));
  return {
    fuller: !lacking(book, last.keys, keys).length && lacking(book, keys, last.keys).length > 0,
    gone: lacking(book, last.keys, read),
    waiting: [...new Set(lacking(book, last.missed, read, renewed).map((m) => m.key))],
  };
}

/** 以前整理好的一批。counted＝它就在断点以内、文件还在原位，再遇到同一批不用重新存。 */
export interface DoneBatch {
  file: string;
  counted: boolean;
}

/** 存一个分段。目录没了说明任务刚被删掉，不能又把目录建出来。 */
export function writePart(dir: string, no: number, key: string, text: string): void {
  if (!fs.existsSync(dir)) throw new Error('分段目录已经不在了');
  writeTextAtomic(path.join(dir, `part_${String(no).padStart(6, '0')}-${key}.txt`), text);
}

/**
 * 开跑前按断点整理一遍分段：前 keep 个留在原位，后面的放到一边备用。
 * 返回实际留下几个：断点以内的缺了任何一个就是 0，这时只能从头读文件夹，剩下的分段仍然都备着用。
 */
export function rewindParts(dir: string, keep: number): { kept: number; done: Map<string, DoneBatch> } {
  const parts = fs.readdirSync(dir).flatMap((name) => {
    const m = PART.exec(name);
    return m ? [{ name, no: Number(m[1]), key: m[2] as string | undefined }] : [];
  });
  const kept = new Set(parts.filter((p) => p.no <= keep).map((p) => p.no)).size < keep ? 0 : keep;
  for (const p of parts) {
    if (p.no <= kept) continue;
    const from = path.join(dir, p.name);
    if (p.key) fs.renameSync(from, path.join(dir, `redo_${p.key}.txt`));
    else fs.rmSync(from, { force: true }); // 旧版的没有指纹，对不上是哪一批；这一批反正要重做
  }
  const done = new Map<string, DoneBatch>();
  for (const name of fs.readdirSync(dir)) {
    const redo = REDO.exec(name);
    if (redo) done.set(redo[1], { file: path.join(dir, name), counted: false });
  }
  for (const p of parts) if (p.key && p.no <= kept) done.set(p.key, { file: path.join(dir, p.name), counted: true });
  return { kept, done };
}

/** 按号读出全部分段；读不出来的跳过，目录没了就是空的。key 是原文指纹，旧版的分段没有指纹，用它的编号。 */
export function readParts(dir: string): Array<{ key: string; text: string }> {
  const parts: Array<{ key: string; text: string }> = [];
  try {
    for (const name of fs.readdirSync(dir).sort()) {
      const m = PART.exec(name);
      if (!m) continue;
      try {
        const text = fs.readFileSync(path.join(dir, name), 'utf8');
        if (text.trim()) parts.push({ key: m[2] ?? m[1], text });
      } catch {
        /* 跳过坏分段 */
      }
    }
  } catch {
    /* 目录读失败 → 一段都没有 */
  }
  return parts;
}

/** 以前整理好的正文；没有或者读不出来就是空串，照常重新整理。 */
export async function readDone(done: DoneBatch | undefined): Promise<string> {
  return done ? fs.promises.readFile(done.file, 'utf8').catch(() => '') : '';
}

/** 只留分段（放在一边的也留）和对账本，清掉汇总稿和汇总断点。清不掉就抛错：旧的汇总稿留着，下次续跑会把它当成新的。 */
export function keepOnlyParts(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!PART.test(name) && !REDO.test(name) && name !== SOURCES) fs.rmSync(path.join(dir, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface TsWorkerLaunch {
  url: URL;
  cleanup: () => void;
}

function sourceGraph(entry: string): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  const visit = (file: string): void => {
    const resolved = path.resolve(file);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    files.push(resolved);
    const text = fs.readFileSync(resolved, 'utf8');
    for (const match of text.matchAll(/(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g)) {
      const specifier = match[1];
      if (!specifier.startsWith('.') || !specifier.endsWith('.js')) continue;
      const candidate = path.resolve(path.dirname(resolved), specifier).replace(/\.js$/, '.ts');
      if (fs.existsSync(candidate)) visit(candidate);
    }
  };
  visit(entry);
  return files;
}

const liveDirectories = new Set<string>();

function cleanupOnProcessExit(): void {
  for (const directory of liveDirectories) {
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* 退出收尾不覆盖原退出码 */ }
  }
  liveDirectories.clear();
}

function trackDirectory(directory: string): void {
  if (liveDirectories.size === 0) process.once('exit', cleanupOnProcessExit);
  liveDirectories.add(directory);
}

function cleanupDirectory(directory: string): void {
  fs.rmSync(directory, { recursive: true, force: true });
  liveDirectories.delete(directory);
  if (liveDirectories.size === 0) process.removeListener('exit', cleanupOnProcessExit);
}

function tryDirectoryLink(source: string, target: string): boolean {
  try {
    fs.symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    return false;
  }
}

// 无法创建目录链接时，临时 ESM 仍按后端本身解析依赖。只处理导入声明，避免改写注释和字符串。
function resolveWorkerPackages(source: string, ts: typeof import('typescript')): string {
  for (const ref of ts.preProcessFile(source, true, true).importedFiles.reverse()) {
    const id = ref.fileName;
    if (id.startsWith('.') || id.includes(':') || path.isAbsolute(id)) continue;
    if (source.slice(ref.pos + 1, ref.end + 1) !== id) continue;
    let url: string;
    try {
      url = import.meta.resolve(id);
    } catch {
      continue; // 可选依赖保留原来的错误处理
    }
    source = source.slice(0, ref.pos) + JSON.stringify(url) + source.slice(ref.end + 2);
  }
  return source;
}

export function prepareTsWorker(entry: URL, isTs: boolean): TsWorkerLaunch {
  if (!isTs) return { url: entry, cleanup: () => {} };
  const plan = stageTsWorker(entry);
  try {
    plan.esbuild.buildSync(plan.options);
    return plan.finish();
  } catch (error) {
    plan.cleanup();
    throw error;
  }
}

// 备份等可等待的任务用异步编译，避免首次启动 esbuild 时把主线程按住。
export async function prepareTsWorkerAsync(entry: URL): Promise<TsWorkerLaunch> {
  const plan = stageTsWorker(entry);
  try {
    // 子进程只返回内容。若主进程在编译中退出，清理后不会再有人把产物写回临时目录。
    const { outputFiles } = await plan.esbuild.build({ ...plan.options, write: false });
    for (const output of outputFiles) {
      fs.mkdirSync(path.dirname(output.path), { recursive: true });
      fs.writeFileSync(output.path, output.contents);
    }
    return plan.finish();
  } catch (error) {
    plan.cleanup();
    throw error;
  }
}

function stageTsWorker(entry: URL) {
  const source = fileURLToPath(entry);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-ts-worker-'));
  trackDirectory(directory);
  try {
    const require = createRequire(import.meta.url);
    const modulesRoot = path.dirname(path.dirname(path.dirname(require.resolve('esbuild'))));
    const linked = tryDirectoryLink(modulesRoot, path.join(directory, 'node_modules'));
    const ts = linked ? undefined : require('typescript') as typeof import('typescript');
    const esbuild = require('esbuild') as typeof import('esbuild');
    const mirrorRoot = path.join(directory, 'src');
    const sourceRoot = path.resolve(path.dirname(source), '..');
    const modelsRoot = path.resolve(sourceRoot, '..', 'models');
    const needsModels = fs.existsSync(modelsRoot) && !tryDirectoryLink(modelsRoot, path.join(directory, 'models'));
    const inputs = sourceGraph(source).map((file) => {
      const target = path.join(mirrorRoot, path.relative(sourceRoot, file));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const text = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(target, ts ? resolveWorkerPackages(text, ts) : text, 'utf8');
      return { file, target, text };
    });
    fs.writeFileSync(path.join(directory, 'package.json'), '{"type":"module"}\n', 'utf8');
    const outfile = path.join(directory, 'out', path.relative(sourceRoot, source)).replace(/\.ts$/, '.js');
    const options: import('esbuild').BuildOptions = {
      entryPoints: inputs.map((item) => item.target),
      bundle: false,
      define: needsModels ? {
        'process.env.OWL_EMBED_MODELS_DIR': JSON.stringify(process.env.OWL_EMBED_MODELS_DIR?.trim() || modelsRoot),
      } : undefined,
      packages: 'external',
      platform: 'node',
      format: 'esm',
      target: 'node22',
      outdir: path.join(directory, 'out'),
      outbase: mirrorRoot,
      outExtension: { '.js': '.js' },
      sourcemap: 'linked',
      logLevel: 'silent',
    };
    const cleanup = () => cleanupDirectory(directory);
    const finish = (): TsWorkerLaunch => {
      for (const { file, target, text } of inputs) {
        const generated = path.join(directory, 'out', path.relative(mirrorRoot, target)).replace(/\.ts$/, '.js');
        const mapFile = generated + '.map';
        const map = JSON.parse(fs.readFileSync(mapFile, 'utf8')) as { sourceRoot?: string; sources?: string[]; sourcesContent?: string[] };
        map.sourceRoot = '';
        map.sources = [pathToFileURL(file).href];
        map.sourcesContent = [text];
        fs.writeFileSync(mapFile, JSON.stringify(map), 'utf8');
      }
      return { url: pathToFileURL(outfile), cleanup };
    };
    return { esbuild, options, finish, cleanup };
  } catch (error) {
    cleanupDirectory(directory);
    throw error;
  }
}

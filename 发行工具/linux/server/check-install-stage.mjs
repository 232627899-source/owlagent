// 仅在中断重试时运行。两个目录合起来必须正好是一套完整的同版程序。
// 这里始终使用新解压目录里的运行时和清单，不执行目标中可能尚未复制完的代码。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [source, root, ...parts] = process.argv.slice(2);
const stage = path.join(root, '.owlagent-install');
const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

async function check() {
  const { sha256File, readManifest, MANIFEST_NAME } = await import(pathToFileURL(path.join(source, 'app/scripts/package-manifest.mjs')));
  const expected = readManifest(source);
  const names = new Set(parts);
  if (!names.has(MANIFEST_NAME) || fs.readdirSync(stage).some((name) => !names.has(name))) return false;

  function same(rel, file) {
    const actual = stat(file);
    const original = path.join(source, rel);
    if (!actual) return false;
    if (actual.isDirectory()) {
      if (!stat(original)?.isDirectory()) return false;
      const left = fs.readdirSync(original);
      const right = fs.readdirSync(file);
      return left.length === right.length && left.every((child) => same(path.join(rel, child), path.join(file, child)));
    }
    if (rel === MANIFEST_NAME) return actual.isFile() && sha256File(file) === sha256File(original);
    const want = expected.get(rel);
    if (!want) return false;
    if (want.link !== undefined) return actual.isSymbolicLink() && fs.readlinkSync(file) === want.link;
    return actual.isFile() && actual.size === want.size && (!(want.mode & 0o111) || (actual.mode & 0o100))
      && sha256File(file) === want.sha256;
  }

  for (const name of parts) {
    const pending = path.join(stage, name);
    const placed = path.join(root, name);
    const inStage = !!stat(pending);
    if (inStage === !!stat(placed) || !same(name, inStage ? pending : placed)) return false;
  }
  return true;
}

try {
  if (!await check()) process.exitCode = 1;
} catch (error) {
  console.error('核对上次安装时无法读取文件。', error.code || error.message);
  process.exitCode = 1;
}

#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { obtain } from './install-optional.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const valueOf = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : '';
const out = path.resolve(valueOf('--out') || path.join(root, 'qa_artifacts', 'office-runtime'));
const python = valueOf('--python') || 'python';
const offline = args.includes('--offline');
const sources = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'office-runtime-sources.json'), 'utf8'));
const downloads = path.join(out, '_downloads');
const staging = path.join(out, `.staging-${process.pid}`);
fs.mkdirSync(downloads, { recursive: true });
fs.mkdirSync(staging, { recursive: true });
const fail = (message) => { throw new Error(message); };
const run = (command, argv, options = {}) => {
  const result = spawnSync(command, argv, { encoding: 'utf8', windowsHide: true, timeout: 600_000, ...options });
  if (result.error) fail(`${command} 执行失败：${result.error.message}`);
  if (result.status !== 0) fail(`${command} 退出码 ${result.status}：${String(result.stderr || result.stdout || '').slice(-1200)}`);
  return result;
};
const sha256 = (file) => {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
};
// 官方只在下载目录里留最近几版，旧版会移到归档站；两个地址是同一个文件，下完按同一个摘要核对。
// 断线续传、换地址、校验都用安装器里那一份实现。
const ensureArchive = async (spec) => {
  const local = path.join(downloads, spec.archive);
  if (offline && !fs.existsSync(local)) fail(`离线模式缺安装包：${local}`);
  console.log(`准备 ${spec.archive}`);
  const urls = [spec.url, spec.archiveUrl].filter(Boolean);
  const { file } = await obtain({ name: spec.archive, bytes: spec.bytes, sha256: spec.sha256, urls }, { cache: downloads, from: downloads, log: console.log });
  if (file !== local) fs.renameSync(file, local);
  return local;
};
const findDirWithFile = (base, relative, depth = 4) => {
  const direct = path.join(base, relative);
  if (fs.existsSync(direct)) return base;
  if (depth <= 0 || !fs.existsSync(base)) return '';
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const found = findDirWithFile(path.join(base, entry.name), relative, depth - 1);
    if (found) return found;
  }
  return '';
};
const replaceDir = (source, target) => {
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.renameSync(source, target);
};
const copyLicenses = (sourceRoot, product) => {
  const target = path.join(staging, 'licenses', product);
  fs.mkdirSync(target, { recursive: true });
  let count = 0;
  const visit = (dir, depth = 0) => {
    if (depth > 8) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full, depth + 1);
      else if (/(?:license|copying|copyright|notice)/i.test(entry.name)) {
        fs.copyFileSync(full, path.join(target, `${String(count).padStart(2, '0')}-${entry.name}`));
        count++;
      }
    }
  };
  visit(sourceRoot);
  if (!count) fail(`${product} 没找到随包许可证`);
  console.log(`${product} 许可证 ${count} 件`);
};
const runtimeRequirements = () => {
  const lock = path.join(root, 'engine', 'requirements.lock');
  const body = fs.readFileSync(lock, 'utf8').split(/\r?\n/).filter((line) => {
    const text = line.trim();
    return text && !text.startsWith('#') && !/(?:^|\s)#.*\bdev-only\b/i.test(line);
  }).join('\n') + '\n';
  if (!body.includes('numpy==') || !body.includes('python-docx==')) fail('运行时依赖清单不完整');
  const file = path.join(staging, 'python-requirements.txt');
  fs.writeFileSync(file, body);
  return { file, hash: sha256(lock) };
};

try {
  if (process.platform !== 'win32') fail('这个脚本制作的是 Windows 随包运行时。macOS / Linux 不随包带，由用户安装：node scripts/install-optional.mjs office');
  const lo = sources.libreoffice;
  const poppler = sources.poppler;
  if (offline) {
    const manifestFile = path.join(out, 'manifest.json');
    const manifest = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, 'utf8')) : null;
    const valid = manifest?.format === 'owlagent-office-runtime-v1'
      && manifest.libreoffice?.sha256 === lo.sha256 && manifest.poppler?.sha256 === poppler.sha256
      && manifest.requirementsSha256 === sha256(path.join(root, 'engine', 'requirements.lock'))
      && fs.existsSync(path.join(out, 'libreoffice', 'program', 'soffice.exe'))
      && fs.existsSync(path.join(out, 'poppler', 'Library', 'bin', 'pdftotext.exe'))
      && fs.existsSync(path.join(out, 'wheels')) && fs.readdirSync(path.join(out, 'wheels')).length > 0;
    if (!valid) fail('离线缓存不完整或与当前锁不一致，请联网重新准备，不能沿用旧运行时');
    fs.rmSync(staging, { recursive: true, force: true });
    console.log(`离线复用 Office 运行时：${out}`);
    process.exit(0);
  }
  const msi = await ensureArchive(lo);
  const zip = await ensureArchive(poppler);
  const loStage = path.join(staging, 'libreoffice');
  const msiOut = path.join(staging, 'msi-extract');
  fs.mkdirSync(msiOut, { recursive: true });
  console.log('解包 LibreOffice（不安装到系统）');
  run('msiexec.exe', ['/a', msi, `TARGETDIR=${msiOut}`, '/qn', '/norestart']);
  const loRoot = findDirWithFile(msiOut, path.join('program', 'soffice.exe'));
  if (!loRoot) fail('MSI 解包后找不到 program/soffice.exe');
  replaceDir(loRoot, loStage);
  copyLicenses(loStage, 'libreoffice');

  const popStage = path.join(staging, 'poppler');
  const zipOut = path.join(staging, 'poppler-extract');
  fs.mkdirSync(zipOut, { recursive: true });
  console.log('解包 Poppler');
  run(python, ['-m', 'zipfile', '-e', zip, zipOut]);
  const popRoot = findDirWithFile(zipOut, path.join('Library', 'bin', 'pdfinfo.exe'));
  if (!popRoot) fail('Poppler ZIP 解包后找不到 Library/bin/pdfinfo.exe');
  replaceDir(popRoot, popStage);
  copyLicenses(popStage, 'poppler');

  for (const name of ['pdfinfo', 'pdftotext', 'pdftoppm']) {
    if (!fs.existsSync(path.join(popStage, 'Library', 'bin', `${name}.exe`))) fail(`Poppler 缺 ${name}.exe`);
  }
  const req = runtimeRequirements();
  console.log('按锁下载 Python wheels');
  run(python, ['-m', 'pip', 'download', '--only-binary=:all:', '--dest', path.join(staging, 'wheels'), '-r', req.file], {
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PIP_DISABLE_PIP_VERSION_CHECK: '1' },
  });
  const manifest = {
    format: 'owlagent-office-runtime-v1',
    createdAt: new Date().toISOString(),
    libreoffice: lo,
    poppler,
    requirementsSha256: req.hash,
  };
  fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  for (const entry of fs.readdirSync(staging)) replaceDir(path.join(staging, entry), path.join(out, entry));
  fs.rmdirSync(staging);
  console.log(`Office 运行时就绪：${out}`);
} catch (error) {
  fs.rmSync(staging, { recursive: true, force: true });
  console.error(error?.message || error);
  process.exitCode = 1;
}

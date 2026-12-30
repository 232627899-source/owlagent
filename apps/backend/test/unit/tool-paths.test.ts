// 可选程序的查找顺序。全部用真文件、真可执行位在临时目录里跑，不依赖这台机器装了什么。
// 引擎 toolpaths.py 读同一份位置表；最后一组用例在同一个现场各问一遍，两边必须找到同一个程序。
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { componentsDir } from '../../src/core/platform/components-dir.js';
import { PROGRAM_ROOT } from '../../src/config/paths.js';
import { engineSpawnConfig, resolveEnginePython } from '../../src/core/engine-run.js';
import { componentPath, ffmpegLacks, ffmpegPath, findTool, installHint, multimodalRoots, speechPython, toolCandidates } from '../../src/media/tool-paths.js';

const posix = { skip: process.platform === 'win32' && 'Windows 保持原来的查找方式' };
const NAMES = ['OWLAGENT_COMPONENTS_DIR', 'OWLAGENT_LOCAL_MM_DIR', 'OWLAGENT_FFMPEG_BIN', 'OWLAGENT_POPPLER', 'OWLAGENT_SPEECH_PYTHON', 'PATH'];

function scene(t: { after: (fn: () => void) => void }): { root: string; components: string; exe: (rel: string, body?: string) => string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owl-tools-')));
  const before = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const name of NAMES) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const name of NAMES) delete process.env[name];
  const components = path.join(root, '组件');
  process.env.OWLAGENT_COMPONENTS_DIR = components;
  process.env.PATH = path.join(root, 'path');
  return {
    root, components,
    exe: (rel, body = '#!/bin/sh\n') => {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body, { mode: 0o755 });
      return file;
    },
  };
}

test('PATH 保留目录名原文，忽略相对路径和重复条目', (t) => {
  const s = scene(t);
  const folders = ['本地 {exe}', ...(process.platform === 'win32' ? [] : ['应用*']), '另一份工具'];
  const entries = folders.map((folder) => path.join(s.root, folder));
  const expected = folders.map((folder) => s.exe(folder + '/pdfinfo'));
  s.exe('本地 pdfinfo/pdfinfo');
  s.exe('应用旧版/pdfinfo');
  process.env.PATH = [entries[0], '', '相对目录', ...entries, ...entries].join(path.delimiter);
  const fromPath = () => toolCandidates('pdfinfo').filter((item) => item.source === 'path').map((it) => it.file);
  assert.deepEqual(fromPath(), expected);
  fs.unlinkSync(expected[0]);
  assert.deepEqual(fromPath(), expected.slice(1));
});

test('指定工具目录和组件根目录按原名查找，位置表仍展开程序名', (t) => {
  const s = scene(t);
  for (const folder of ['工具 {exe}', ...(process.platform === 'win32' ? [] : ['工具*'])]) {
    const other = folder.replace('{exe}', 'pdfinfo').replace('*', '9');
    const exact = s.exe(folder + '/bin/pdfinfo');
    const bundled = s.exe(folder + '/vendor/poppler/bin/pdfinfo');
    s.exe(other + '/bin/pdfinfo');
    s.exe(other + '/vendor/poppler/bin/pdfinfo');
    process.env.OWLAGENT_POPPLER = path.join(s.root, folder);
    process.env.OWLAGENT_COMPONENTS_DIR = path.join(s.root, folder);
    const inScene = () => toolCandidates('pdfinfo').filter((it) => it.file.startsWith(s.root + path.sep)).map((it) => it.file);
    assert.deepEqual(inScene(), [exact, bundled]);
    fs.unlinkSync(exact);
    assert.deepEqual(inScene(), [bundled]);
    fs.unlinkSync(bundled);
    assert.deepEqual(inScene(), []);
  }
});

test('组件路径展开用户主目录，多模态路径只去掉两端空白', (t) => {
  const s = scene(t);
  t.mock.method(os, 'homedir', () => s.root);
  process.env.OWLAGENT_COMPONENTS_DIR = '  ~/自定义 组件  ';
  const tool = s.exe('自定义 组件/vendor/poppler/bin/pdfinfo');
  assert.equal(componentsDir(), path.join(s.root, '自定义 组件'));
  assert.equal(toolCandidates('pdfinfo', 'isolated')[0]?.file, tool);
  process.env.OWLAGENT_COMPONENTS_DIR = '~';
  assert.equal(componentsDir(), s.root);
  const normal = multimodalRoots();
  process.env.OWLAGENT_LOCAL_MM_DIR = '   ';
  assert.deepEqual(multimodalRoots(), normal);
  const alternate = path.join(s.root, '自定义 语音');
  process.env.OWLAGENT_LOCAL_MM_DIR = '  ' + alternate + '  ';
  assert.deepEqual(multimodalRoots(), [alternate]);
});

test('Poppler 目录不可访问时跳过错误位置，普通缺失文件仍查同目录', (t) => {
  const s = scene(t);
  const sibling = s.exe('其他目录/bin/pdfinfo');
  const bundled = s.exe('组件/vendor/poppler/bin/pdfinfo');
  const fallback = s.exe('path/pdfinfo');
  const absent = path.join(s.root, '其他目录', '不存在');
  const candidates = () => toolCandidates('pdfinfo', 'isolated').map((item) => item.file)
    .filter((file) => file.startsWith(s.root + path.sep));
  process.env.OWLAGENT_POPPLER = absent;
  assert.deepEqual(candidates(), [sibling, bundled, fallback]);
  const invalid = path.join(s.root, '其他目录', '无权访问');
  process.env.OWLAGENT_POPPLER = invalid;
  let code = '';
  t.mock.method(fs, 'statSync', new Proxy(fs.statSync, {
    apply(target, receiver, args) {
      if (args[0] === invalid) throw Object.assign(new Error(code), { code });
      return Reflect.apply(target, receiver, args);
    },
  }));
  for (code of ['EACCES', 'EIO', 'ENOTDIR', 'ELOOP']) {
    assert.deepEqual(candidates(), [bundled, fallback], code);
  }
  process.env.OWLAGENT_POPPLER = path.join(sibling, 'bin');
  assert.deepEqual(candidates(), [bundled, fallback]);
});

test('目录链接成环时继续查找 Poppler，无法探测的 ffmpeg 按全缺处理', (t) => {
  const s = scene(t);
  const loop = path.join(s.root, '断开的目录');
  const fallback = s.exe('path/pdfinfo');
  s.exe('bin/pdfinfo');
  fs.symlinkSync(loop, loop, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    process.env.OWLAGENT_POPPLER = loop;
    assert.deepEqual(toolCandidates('pdfinfo', 'isolated').filter((it) => it.file.startsWith(s.root + path.sep)),
      [{ source: 'path', file: fallback }]);
    assert.deepEqual(ffmpegLacks(loop, { encoders: ['libx264'], filters: ['subtitles'] }), ['libx264', 'subtitles']);
  } finally {
    fs.unlinkSync(loop);
  }
});

test('多模态目录探测遇到循环或无法访问时尝试下一处，只设一个无效目录时按缺失处理', async (t) => {
  const s = scene(t);
  const { packagePresent } = await import('../../src/media/local-multimodal.js');
  const loop = path.join(s.root, '循环');
  fs.symlinkSync(loop, loop, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    process.env.OWLAGENT_LOCAL_MM_DIR = loop;
    assert.equal(packagePresent(), false);
    process.env.OWLAGENT_LOCAL_MM_DIR = s.root;
    assert.equal(packagePresent(), true);
    delete process.env.OWLAGENT_LOCAL_MM_DIR;
    process.env.OWLAGENT_COMPONENTS_DIR = loop;
    assert.equal(packagePresent(), fs.existsSync(path.join(PROGRAM_ROOT, '本地多模态')));
    process.env.OWLAGENT_LOCAL_MM_DIR = s.root;
    const stat = fs.statSync;
    for (const code of ['EACCES', 'EIO']) {
      const hook = t.mock.method(fs, 'statSync', (file: fs.PathLike, ...args: []) => {
        if (file === s.root) throw Object.assign(new Error(code), { code });
        return stat(file, ...args);
      });
      try { assert.equal(packagePresent(), false); } finally { hook.mock.restore(); }
    }
  } finally {
    fs.unlinkSync(loop);
  }
});

test('子进程读取相同的组件目录和多模态目录，不受切换工作目录影响', async (t) => {
  const s = scene(t);
  const component = path.relative(process.cwd(), path.join(s.root, '组件 根'));
  const local = path.relative(process.cwd(), path.join(s.root, '另放 组件'));
  process.env.OWLAGENT_COMPONENTS_DIR = '  ' + component + '  ';
  process.env.OWLAGENT_LOCAL_MM_DIR = '  ' + local + '  ';
  const publicMode = process.env.OWLAGENT_PUBLIC_MODE;
  process.env.OWLAGENT_PUBLIC_MODE = '1';
  try {
    const { childEnv } = engineSpawnConfig();
    assert.equal(childEnv.OWLAGENT_COMPONENTS_DIR, path.resolve(component));
    assert.equal(childEnv.OWLAGENT_LOCAL_MM_DIR, path.resolve(local));
  } finally {
    if (publicMode === undefined) delete process.env.OWLAGENT_PUBLIC_MODE;
    else process.env.OWLAGENT_PUBLIC_MODE = publicMode;
  }
  await import(new URL('../../src/media/local-multimodal.ts?child', import.meta.url).href);
  const read = 'console.log(JSON.stringify([process.env.OWLAGENT_COMPONENTS_DIR, process.env.OWLAGENT_LOCAL_MM_DIR]))';
  const inherited = JSON.parse(execFileSync(process.execPath, ['-e', read], { cwd: s.root, windowsHide: true, encoding: 'utf8' }));
  if (process.platform !== 'win32') assert.equal(inherited[0], path.resolve(component));
  assert.equal(inherited[1], path.resolve(local));
});

test('环境变量 → 组件目录 → PATH；没有可执行权限的不算', posix, (t) => {
  const s = scene(t);
  const last = s.exe('path/ffmpeg');
  assert.equal(toolCandidates('ffmpeg').at(-1)?.file, last, 'PATH 排在最后');
  const component = s.exe('组件/engines/ffmpeg/ffmpeg');
  assert.equal(ffmpegPath(), component);
  const explicit = s.exe('自己指定的/ffmpeg');
  process.env.OWLAGENT_FFMPEG_BIN = explicit;
  assert.equal(ffmpegPath(), explicit);
  fs.chmodSync(explicit, 0o644);
  fs.chmodSync(component, 0o644);
  assert.ok(![explicit, component].includes(ffmpegPath()));
});

test('显式指定了多模态目录就只认它；组件装好后不用重启就能找到', posix, (t) => {
  const s = scene(t);
  assert.deepEqual(multimodalRoots(), [s.components, path.join(PROGRAM_ROOT, '本地多模态')]);
  assert.equal(speechPython(), path.join(s.components, 'engines/asr-python/bin/python3'), '没装时给出它该在的位置');
  const python = s.exe('组件/engines/asr-python/bin/python3');
  assert.equal(speechPython(), python);
  process.env.OWLAGENT_LOCAL_MM_DIR = path.join(s.root, '另放');
  assert.equal(findTool('speech-python'), null);
  assert.equal(componentPath('models/kokoro'), path.join(s.root, '另放', 'models/kokoro'));
});

test('ffmpeg 缺哪个编码器说得出来，跑不起来的按全缺算', posix, (t) => {
  const s = scene(t);
  const lean = s.exe('lean/ffmpeg', "#!/bin/sh\nprintf ' V....D libx264   H.264\\n A....D aac   AAC\\n'\n");
  assert.deepEqual(ffmpegLacks(lean, { encoders: ['libx264', 'libopencore_amrnb'] }), ['libopencore_amrnb']);
  const broken = s.exe('broken/ffmpeg', '#!/bin/sh\nexit 1\n');
  assert.deepEqual(ffmpegLacks(broken, { encoders: ['libx264'] }), ['libx264']);
});

test('安装提示：Windows 用原文案；这边给能直接粘贴的命令', () => {
  if (process.platform === 'win32') {
    for (const again of [false, true]) assert.equal(installHint('voice', '原文案', { again }), '原文案');
    return;
  }
  const text = installHint('voice', '双击 一键配置.exe');
  assert.match(text, /install-optional\.mjs" voice/);
  assert.doesNotMatch(text, /\.exe|\.cmd|--force/);
  assert.match(installHint('voice', '', { again: true }), /install-optional\.mjs" voice --force 重新安装/, '装过但坏了的，不带 --force 等于没修');
});

test('语音服务开着却用不了：给的办法真能修好；Windows 上页面自己有话说', async (t) => {
  let answer = (res: ServerResponse): void => { res.writeHead(500).end(); };
  const server = createServer((req, res) => { if (req.url === '/health') res.end('{}'); else answer(res); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const ask = async (): Promise<{ up: boolean; modelLoaded: boolean; hint?: string }> => JSON.parse(await new Promise<string>((resolve, reject) => {
    execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      "const m = await import('./src/media/local-multimodal.ts'); process.stdout.write('\\n' + JSON.stringify(await m.ttsStatus())); process.exit(0)"],
    { cwd: path.join(PROGRAM_ROOT, 'apps/backend'), env: { ...process.env, OWLAGENT_TTS_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } },
    (error, out) => (error ? reject(error) : resolve(out.trim().split('\n').at(-1)!)));
  })) as { up: boolean; modelLoaded: boolean; hint?: string };
  const busy = await ask();
  answer = (res) => { res.end(JSON.stringify({ model_loaded: false, error: '模型文件坏了' })); };
  const broken = await ask();
  for (const status of [busy, broken]) {
    assert.deepEqual([status.up, status.modelLoaded], [true, false]);
    if (process.platform !== 'win32') assert.match(status.hint!, /voice --force 重新安装/);
  }
  if (process.platform === 'win32') assert.equal(busy.hint, undefined);
  else assert.match(busy.hint!, /^请稍后再试。/);
});

test('同一个现场，引擎和后端找到的是同一个程序', posix, (t) => {
  const s = scene(t);
  const ask = (names: string[]): Record<string, string[]> => JSON.parse(execFileSync(resolveEnginePython(), ['-c',
    'import json,sys\nfrom owlagent_engine import toolpaths as t\nprint(json.dumps({n:[p for _,p in t.candidates(n)] for n in sys.argv[1:]}))', ...names],
  { cwd: path.join(PROGRAM_ROOT, 'engine'), encoding: 'utf8', env: { ...process.env, PATH: process.env.PATH, PYTHONUTF8: '1' } })) as Record<string, string[]>;
  const names = ['ffmpeg', 'ffprobe', 'soffice', 'pdfinfo', 'pdftotext', 'blender', 'speech-python', 'llama-server'];
  const both = (): void => {
    const engine = ask(names);
    for (const name of names) assert.deepEqual(engine[name], toolCandidates(name).map((item) => item.file), name);
  };
  both();
  for (const rel of ['engines/ffmpeg/ffmpeg', 'engines/ffmpeg/ffprobe', 'vendor/libreoffice/program/soffice', 'vendor/poppler/bin/pdfinfo',
    'engines/asr-python/bin/python3', 'engines/local-chat/runtime/llama-server', 'engines/animation3d/runtime/blender/blender']) s.exe(`组件/${rel}`);
  for (const name of ['ffmpeg', 'soffice', 'libreoffice', 'pdftotext', 'blender']) s.exe(`path/${name}`);
  s.exe('path/llama-server', '#!/bin/sh\nexec /snap/bin/llama-server "$@"\n');
  s.exe('我的 poppler/bin/pdftotext');
  process.env.OWLAGENT_POPPLER = path.join(s.root, '我的 poppler');
  both();
});

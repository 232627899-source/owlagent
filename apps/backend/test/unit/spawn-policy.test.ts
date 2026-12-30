/**
 * C26（2026-09-07 返工）· 「这条命令该不该经 shell 起」的行为测试。
 *
 * 病根（复核实测）：scripts/verify.mjs 的 run() 一律 `shell: process.platform === 'win32'`，
 * 而同一次收口把两处引擎 compileall 的命令从裸词 `python` 换成了受控 venv 的**绝对路径**。
 * shell:true 只做字符串拼接、不加引号——仓库一旦落在带空格的路径下，命令就在空格处被劈开，
 * 「引擎编译检查」这一关直接跑不起来。换绝对路径之前那两行传的是裸词（走 PATH，没有这个问题），
 * 所以这是收口新引入的能力弱化（铁律 0）。
 *
 * 这里两组，全部是行为断言：
 *   ① 判据表：裸词要 shell、绝对路径不要、非 Windows 一律不要（平台显式传参，Linux 上也验得动 Windows 分支）；
 *   ② **真起进程**：把一个真能跑的可执行文件放到带空格的路径下，
 *      shell:true 起不来、按判据起得来——不是「读源码看有没有写 shell:false」，是真跑真看输出。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const { needsShell } = await import(new URL('../../../../scripts/spawn-policy.mjs', import.meta.url).href) as {
  needsShell: (cmd: string, platform?: string) => boolean;
};

test('判据表：Windows 上裸词要 shell、带路径分隔符的一律不要；非 Windows 一律不要', () => {
  // 裸词命令在 Windows 上是 .cmd 包装，不经 shell 找不到——这一支能力不许丢。
  for (const bare of ['npm', 'npx', 'node', 'git']) {
    assert.equal(needsShell(bare, 'win32'), true, `${bare} 是裸词命令，Windows 上必须经 shell`);
    assert.equal(needsShell(bare, 'linux'), false, `${bare} 在非 Windows 上不需要 shell`);
  }
  // 绝对路径：盘符形态、正斜杠形态、UNC 形态，都不该经 shell。
  for (const abs of ['C:\\Program Files\\nodejs\\node.exe', 'C:/a b/python.exe', '\\\\srv\\share\\p.exe', '/usr/bin/python3']) {
    assert.equal(needsShell(abs, 'win32'), false, `${abs} 是绝对路径，不需要 PATH 解析，也不该经 shell 拼接`);
    assert.equal(needsShell(abs, 'linux'), false, `${abs} 在非 Windows 上同样不该经 shell`);
  }
  // ★2026-09-07 第二轮返工补：**相对路径**同样不该经 shell。
  // 原判据写的是「绝对路径不用 shell」，于是 needsShell('my tools/x.exe','win32') 与
  // './tools/x.exe' 都答 true——而真起进程的实测表明劈开的原因是**空格**、跟绝对相对没关系。
  // 今天没有调用点传相对路径，所以这是潜伏；判据换成「有没有路径分隔符」后两种形态一起管住。
  for (const rel of ['./tools/x.exe', 'my tools/x.exe', 'tools\\x.exe', '.\\a b\\p.exe', 'C:python.exe']) {
    assert.equal(needsShell(rel, 'win32'), false, `${rel} 由 spawn 自己按 cwd/盘符解析，不需要 PATH，也不该经 shell 在空格处被劈开`);
  }
  assert.equal(needsShell('', 'win32'), false, '空命令别去起 shell');
});

/**
 * 造一个「路径里带空格」的真可执行文件：把当前 node 硬链接到一个带空格的临时目录里。
 * 硬链接失败（跨卷/权限）时退回「当前 node 自己就在带空格的路径下」这一情形；
 * 两条都不成立就返回 null —— 那时**如实跳过**，不假装验过。
 */
function spacedExecutable(): { exe: string; cleanup: () => void } | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owl sp ace-'));
  const target = path.join(dir, path.basename(process.execPath));
  try {
    fs.linkSync(process.execPath, target);
    return { exe: target, cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清不掉无妨 */ } } };
  } catch {
    fs.rmSync(dir, { recursive: true, force: true });
    if (/\s/.test(process.execPath)) return { exe: process.execPath, cleanup: () => { /* 用的是系统自带的，别删 */ } };
    return null;
  }
}

test('★真起进程：带空格的绝对路径 —— shell:true 起不来，按判据（shell:false）起得来', () => {
  const made = spacedExecutable();
  if (!made) {
    console.log('SKIP 本机既硬链接不了 node、当前 node 路径里也没有空格，跳过这一条（未验，不算绿）');
    return;
  }
  try {
    const args = ['-e', 'process.stdout.write("ok")'];
    const viaShell = spawnSync(made.exe, args, { encoding: 'utf8', shell: true, timeout: 60_000 });
    const shellOut = `${viaShell.stdout || ''}`.trim();
    assert.notEqual(shellOut, 'ok',
      `shell:true 竟然把带空格的绝对路径起起来了——那这条判据就没有存在的理由了（输出=${JSON.stringify(shellOut)}）`);

    const viaPolicy = spawnSync(made.exe, args, { encoding: 'utf8', shell: needsShell(made.exe), timeout: 60_000 });
    assert.equal(`${viaPolicy.stdout || ''}`.trim(), 'ok',
      `按判据起应当真的跑起来：status=${viaPolicy.status} err=${`${viaPolicy.stderr || ''}`.slice(0, 300)}`);
  } finally { made.cleanup(); }
});

test('★真起进程：带空格的**相对**路径 —— shell:true 同样起不来，按判据起得来（劈开的是空格，不是「相对」）', () => {
  // 这一条是上一条的另一半：原判据把「不需要 shell」讲成「绝对路径本来就不需要 PATH 解析」，
  // 读者会以为空格这件事已经被判据本身管住了。真起一次进程看：相对路径带空格照样被劈。
  // 不复制 exe、也不硬链接（本机 node 就在 `C:\Program Files\…` 下，硬链接跨卷会失败）：
  // 直接把 cwd 挪到盘符根，用**相对路径**指向真的 node——那串相对路径天然带空格。
  const cwd = path.parse(process.execPath).root;
  const relCmd = path.relative(cwd, process.execPath);
  if (!relCmd || path.isAbsolute(relCmd) || !/\s/.test(relCmd) || !fs.existsSync(path.resolve(cwd, relCmd))) {
    console.log(`SKIP 本机 node 的相对路径里没有空格（${relCmd}），这一条造不出真样本（未验，不算绿）`);
    return;
  }
  const args = ['-e', 'process.stdout.write("ok")'];
  const viaShell = spawnSync(relCmd, args, { cwd, encoding: 'utf8', shell: true, timeout: 60_000 });
  assert.notEqual(`${viaShell.stdout || ''}`.trim(), 'ok',
    `shell:true 竟然把带空格的相对路径起起来了——那这半条判据也就没有存在的理由了（输出=${JSON.stringify(`${viaShell.stdout || ''}`.trim())}）`);

  assert.equal(needsShell(relCmd, 'win32'), false, '判据必须答「不用 shell」，否则下面这一起就是碰运气');
  const viaPolicy = spawnSync(relCmd, args, { cwd, encoding: 'utf8', shell: needsShell(relCmd), timeout: 60_000 });
  assert.equal(`${viaPolicy.stdout || ''}`.trim(), 'ok',
    `按判据起应当真的跑起来：status=${viaPolicy.status} err=${`${viaPolicy.stderr || ''}`.slice(0, 300)}`);
});

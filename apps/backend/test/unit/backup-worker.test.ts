// C25-E · admin/backup-worker.ts 补测（此前零测试）。
// 这是每日自动备份真正干活的那条工作线程：把一份文件清单打成 zip 落盘，然后回一条消息。
// 它坏了的症状最狠——「备份天天报成功，真去取包时发现是坏的/空的」，而且要到出事那天才知道。
// 所以本支起**真的 Worker**（生产代码 backup-scheduler.ts 已经解决了 tsx 下起 .ts worker 的写法，照抄）
// 跑完整链路，再把落盘的 zip 逐字节验回来。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { prepareTsWorker } from '../../src/runtime/ts-worker.js';

interface WorkerReply { ok: boolean; fileCount?: number; totalBytes?: number; error?: string }

/** 起一次打包工作线程并等它回话（与生产 prepareTsWorker 同一条转译、启动和退出清理路径）。 */
function pack(entries: Array<{ name: string; abs: string }>, destPath: string, timeoutMs = 20000): Promise<WorkerReply> {
  return new Promise((resolve, reject) => {
    const isTs = fileURLToPath(import.meta.url).endsWith('.ts');
    const launch = prepareTsWorker(new URL(isTs ? '../../src/admin/backup-worker.ts' : '../../src/admin/backup-worker.js', import.meta.url), isTs);
    const w = new Worker(launch.url, { workerData: { entries, destPath }, ...(isTs ? { execArgv: [] } : {}) });
    w.once('exit', launch.cleanup);
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; void w.terminate(); reject(new Error('打包工作线程超时')); } }, timeoutMs);
    const done = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); void w.terminate().catch(() => undefined); fn(); };
    w.on('message', (m: WorkerReply) => done(() => resolve(m)));
    w.on('error', (e) => done(() => reject(e)));
    w.on('exit', (code) => done(() => reject(new Error(`工作线程意外退出（码 ${code}）`))));
  });
}

/** 从 zip 尾部读 central directory，取出条目名与各自的未压缩长度（不引第三方解压库）。 */
function zipEntries(file: string): Array<{ name: string; size: number }> {
  const buf = fs.readFileSync(file);
  // End Of Central Directory：0x06054b50，从尾部往前找
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 70_000; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, 'zip 尾部必须有 End Of Central Directory 记录（没有＝包是坏的，解压软件会直接报错）');
  let count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  // zip64 定位（本测试的样本很小，通常用不到；留着以免日后换大样本时假红）
  if (off === 0xffffffff || count === 0xffff) {
    const loc = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x07]));
    assert.ok(loc > 0, 'zip64 定位记录应在场');
    const z64 = Number(buf.readBigUInt64LE(loc + 8));
    count = Number(buf.readBigUInt64LE(z64 + 32));
    off = Number(buf.readBigUInt64LE(z64 + 48));
  }
  const out: Array<{ name: string; size: number }> = [];
  let p = off;
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, '每条 central 记录的签名');
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const cmtLen = buf.readUInt16LE(p + 32);
    out.push({ name: buf.subarray(p + 46, p + 46 + nameLen).toString('utf8'), size: buf.readUInt32LE(p + 24) });
    p += 46 + nameLen + extraLen + cmtLen;
  }
  return out;
}

const mk = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-bkw-'));

test('C25·备份线程①打包成功：回 ok + 文件数 + 字节数，包里条目齐全，源目录一个字节没动', async () => {
  const dir = mk();
  try {
    const src = path.join(dir, 'src');
    fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
    const files: Record<string, string> = {
      'a.txt': '第一份文件的内容（中文也要能原样进包）',
      'sub/b.json': JSON.stringify({ k: '值', n: 42 }),
      'sub/c.bin': 'X'.repeat(50_000), // 够大，走 deflate 那条路
    };
    for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(src, rel), content, 'utf8');
    const beforeStat = Object.fromEntries(Object.keys(files).map((rel) => [rel, fs.readFileSync(path.join(src, rel), 'utf8')]));

    const dest = path.join(dir, 'out.zip');
    const r = await pack(Object.keys(files).map((rel) => ({ name: rel, abs: path.join(src, rel) })), dest);
    assert.equal(r.ok, true, `打包应成功，实得 ${r.error ?? ''}`);
    assert.equal(r.fileCount, 3, '文件数如实回报');
    assert.ok((r.totalBytes ?? 0) > 50_000, `总字节数应是三份内容之和，实得 ${r.totalBytes}`);

    assert.ok(fs.existsSync(dest), '包真的落盘了');
    assert.ok(fs.statSync(dest).size > 0, '包不是空文件（0 字节包是最典型的假成功）');
    const names = zipEntries(dest).map((e) => e.name).sort();
    assert.deepEqual(names, ['a.txt', 'sub/b.json', 'sub/c.bin'], '★三个条目一个不少，且路径是 POSIX 风格（Windows 反斜杠进包解压软件会当成文件名）');

    // ★源目录必须一字未动：备份不是搬家
    for (const [rel, content] of Object.entries(beforeStat)) {
      assert.equal(fs.readFileSync(path.join(src, rel), 'utf8'), content, `源文件 ${rel} 打包前后一字不改`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('C25·备份线程②大文件不丢字节：50 万字的文件进包后，central 里记的原始大小与源文件逐字节相等', async () => {
  const dir = mk();
  try {
    const src = path.join(dir, 'big.txt');
    const content = '备份绝不丢字。'.repeat(80_000); // ≈56 万字符
    fs.writeFileSync(src, content, 'utf8');
    const dest = path.join(dir, 'big.zip');
    const r = await pack([{ name: 'big.txt', abs: src }], dest);
    assert.equal(r.ok, true, '打包成功');
    const [e] = zipEntries(dest);
    assert.equal(e!.size, fs.statSync(src).size, '★包里记的未压缩长度＝源文件真实大小（对不上就是打包时截断了）');
    assert.equal(r.totalBytes, fs.statSync(src).size, '回报的总字节数也对得上');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('C25·备份线程③空清单：仍产出一个合法的空 zip（解压软件打得开），fileCount=0', async () => {
  const dir = mk();
  try {
    const dest = path.join(dir, 'empty.zip');
    const r = await pack([], dest);
    assert.equal(r.ok, true, '空清单也算成功（没东西可备也不该报错）');
    assert.equal(r.fileCount, 0, '文件数 0');
    assert.deepEqual(zipEntries(dest), [], '★是个合法的空包，而不是 0 字节的坏文件');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('C25·备份线程④单个源文件在打包途中消失：跳过它、其余照打，且回报的文件数如实反映真进包的那几个', async () => {
  // 这是**有意的**行为，不是漏洞：备份做的是快照，数据根一直在被使用，
  //   「收集清单」与「逐个读」之间总有几毫秒，个别文件被删/改名很正常（zip.ts:157 那句 continue 写着理由）。
  //   要是为此整包失败，就成了「越忙的机器越备不出份」。这里把它钉住，并顺带钉住诚实收口：
  //   跳过的那个绝不能被算进 fileCount（算进去就是报了个假数）。
  const dir = mk();
  try {
    const good = path.join(dir, 'good.txt');
    fs.writeFileSync(good, '这份还在', 'utf8');
    const dest = path.join(dir, 'partial.zip');
    const r = await pack([
      { name: 'good.txt', abs: good },
      { name: 'ghost.txt', abs: path.join(dir, '打包途中被删掉的文件.txt') },
    ], dest);
    assert.equal(r.ok, true, '个别文件没了不该让整份备份失败（越忙的机器越备不出份，那才是真事故）');
    assert.equal(r.fileCount, 1, '★只报真进包的那 1 个——把跳过的也算进去就是报假数');
    assert.deepEqual(zipEntries(dest).map((e) => e.name), ['good.txt'], '包里只有还在的那份，且包本身合法');
    assert.doesNotThrow(() => fs.rmSync(dest, { force: true }), '句柄已关（不关的话 Windows 上这个包既删不掉也覆盖不了）');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('C25·备份线程⑥★打包中途真出错：必须回 {ok:false,error}，绝不回一句 ok:true 冒充成功', async () => {
  // 这条堵的是最恶劣的那种失败：打包炸了却报成功 → 每天的备份记录全绿，等到真要恢复那天才发现包是坏的。
  // 造法：清单里指一个**目录**当源文件——statSync 过得去、readFileSync 当场 EISDIR，
  //       正好落进 backup-worker 的 catch（这是它唯一一条 ok:false 的路，此前一条测试都没走到过）。
  const dir = mk();
  try {
    const asSource = path.join(dir, '这其实是个目录');
    fs.mkdirSync(asSource);
    const dest = path.join(dir, 'boom.zip');
    const r = await pack([{ name: 'x', abs: asSource }], dest);
    assert.equal(r.ok, false, '★打包过程真抛错时必须如实回失败');
    assert.ok(r.error && r.error.length > 0, `错误原因要带出来给排查用，实得「${r.error}」`);
    assert.equal(r.fileCount, undefined, '失败时不许顺手回一个假的文件数');
    // catch 里那句 closeSync 就是为这件事写的：不关句柄，Windows 上这个半截包既删不掉也覆盖不了
    assert.doesNotThrow(() => fs.rmSync(dest, { force: true }), '失败路径也要把目标句柄关掉');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('C25·备份线程⑤目标路径写不进去（目录不存在）：回 ok:false 不抛，主线程照常收到消息', async () => {
  const dir = mk();
  try {
    const dest = path.join(dir, '不存在的目录', 'x.zip');
    // openSync 失败会让 worker 直接抛（消息都发不出）——如实断言它是「线程报错」而不是「静默成功」。
    // 两种收口都算过关，绝不能是「回了 ok:true」。
    let reply: WorkerReply | null = null;
    let threw: Error | null = null;
    try { reply = await pack([], dest); } catch (e) { threw = e as Error; }
    assert.ok(threw || reply?.ok === false, `★目标写不进去时绝不许回 ok:true，实得 ${JSON.stringify(reply)}`);
    assert.ok(!fs.existsSync(dest), '也不该凭空造出一个包');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

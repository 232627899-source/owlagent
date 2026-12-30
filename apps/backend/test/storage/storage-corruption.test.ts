// RWR-D05 · 存储故障注入（真实文件系统）：空文件/截断 JSON/重命名前崩溃残留 tmp/目录不可写——
// 六类故障都不丢最后一个完整版本；空文件绝不再静默回退（备份事故副本 + 明确报错）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openRevisionStore, EmptyFileError, readJsonStrict } from '../../src/storage/revision-store.js';
import { readJsonSafe, DataCorruptionError, writeJsonAtomic, retryBusySync, busyBackoff, isBusyError } from '../../src/core/safe-store.js';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oa-d05-'));
}

test('空文件：备份事故副本 + EmptyFileError，绝不静默当空回退默认值', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'data.json');
    fs.writeFileSync(f, ''); // 0 字节（半写/磁盘满事故形态）
    const st = openRevisionStore<{ n: number }>(f, { n: 0 });
    assert.throws(() => st.load(), (e: Error) => e instanceof EmptyFileError);
    // 事故副本留底
    const backups = fs.readdirSync(dir).filter((x) => x.startsWith('data.json.empty-'));
    assert.strictEqual(backups.length, 1, '空文件也要留事故副本');
    // 纯空白同样算
    const f2 = path.join(dir, 'blank.json');
    fs.writeFileSync(f2, '   \n\t ');
    assert.throws(() => openRevisionStore(f2, {}).load(), (e: Error) => e.name === 'EmptyFileError');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('截断 JSON：备份 + DataCorruptionError；事故副本里就是被截断的原字节（证据不丢）', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'cut.json');
    fs.writeFileSync(f, '{"users":{"alice":[{"id":"c1","title":"重要对'); // 腰斩
    assert.throws(() => readJsonSafe(f, {}), (e: Error) => e instanceof DataCorruptionError);
    const backups = fs.readdirSync(dir).filter((x) => x.includes('.corrupt-'));
    assert.ok(backups.length >= 1);
    const saved = fs.readFileSync(path.join(dir, backups[0]), 'utf-8');
    assert.ok(saved.startsWith('{"users"'), '事故副本保留原字节');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('重命名前崩溃残留的 tmp 文件：不影响读（读到的是上一个完整版本）；重跑保存可清场续写', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'd.json');
    const st = openRevisionStore<{ v: string }>(f, { v: '' });
    st.load();
    st.save({ v: '第一版' });
    // 模拟崩溃残留：一个写了一半的 tmp 躺在旁边
    fs.writeFileSync(`${f}.tmp-999-123`, '{"v":"半截');
    const st2 = openRevisionStore<{ v: string }>(f, { v: '' });
    assert.strictEqual(st2.load().v, '第一版', '读到的仍是最后一个完整版本');
    st2.save({ v: '第二版' }); // 继续保存不受残留影响（原子替换自清场语义不变）
    assert.strictEqual(openRevisionStore<{ v?: string }>(f, {}).load().v, '第二版');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('目录不可写（路径被同名文件挡住）：保存如实抛错，已写入的完整版本分毫未动', () => {
  const dir = tmp();
  try {
    // 用「同名文件挡路」模拟不可写目录（Windows 管理员对 chmod 只读目录照样能写， chmod 不可移植）
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'I am a file');
    const f = path.join(blocker, 'd.json'); // blocker 是文件 → mkdir ENOTDIR
    const st = openRevisionStore<{ v: number }>(f, { v: 0 });
    // Windows 报「不存在」→ 按默认值读（合法）；macOS / Linux 能看出是上级目录被文件顶替（ENOTDIR），读的时候就如实抛，不拿默认值冒充
    if (process.platform === 'win32') st.load();
    else assert.throws(() => st.load(), (e: NodeJS.ErrnoException) => e.code === 'ENOTDIR');
    assert.throws(() => st.save({ v: 1 }), '保存必须如实抛错');
    assert.equal(fs.readFileSync(blocker, 'utf8'), 'I am a file', '挡路的文件原样不动');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('readJsonStrict 收口：空文件不再走 readJsonSafe 的「回退默认」老路', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 's.json');
    fs.writeFileSync(f, '');
    assert.throws(() => readJsonStrict(f, { a: 1 }), (e: Error) => e.name === 'EmptyFileError');
    assert.strictEqual(readJsonStrict(path.join(dir, 'absent.json'), { a: 1 }).a, 1, '不存在仍回退默认（合法）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readJsonSafe 空文件留证（升级方案 4.3 收口·2026-08-22）：全库一处生效——空文件回退默认值**但**事故件原样备份 .empty-*，绝不无声当全新状态', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'any-store.json');
    fs.writeFileSync(f, '');
    const v = readJsonSafe(f, { users: {} });
    assert.deepEqual(v, { users: {} }, '空文件仍回退默认值（行为零回归·系统照常可用）');
    assert.ok(
      fs.readdirSync(dir).some((x) => x.startsWith('any-store.json.empty-')),
      '空文件事故件必须原样留证（.empty-*），不再无声带过',
    );
    // 不存在的文件：回退默认且**不**造任何留证（合法空≠事故）
    const absent = path.join(dir, 'absent.json');
    assert.deepEqual(readJsonSafe(absent, { a: 1 }), { a: 1 });
    assert.ok(!fs.readdirSync(dir).some((x) => x.startsWith('absent.json')), '不存在不应造留证');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-DATA-01：关键库空文件分流——账号/任务/模型/通道留证后拒绝覆盖；会话保留既有降级', async () => {
  const dir = tmp();
  try {
    // 造 5 个「半写事故」现场（0 字节 / 纯空白）
    for (const [name, content] of [
      ['users.json', ''],
      ['sessions.json', ''],
      ['jobs.json', ''],
      ['models.json', ''],
      ['channels.json', '  \n'],
    ] as const) {
      fs.writeFileSync(path.join(dir, name), content);
    }
    const { AccountStore } = await import('../../src/auth/accounts.js');
    const { TokenStore } = await import('../../src/auth/tokens.js');
    const { JobsStore } = await import('../../src/jobs/store.js');
    const { ModelStore } = await import('../../src/models/store.js');
    const { ChannelsStore } = await import('../../src/channels/store.js');
    const { Vault } = await import('../../src/core/vault.js');

    // 四类关键主数据留证后必须停止初始化；会话库既有的留证后签发能力不在本卡收紧范围。
    assert.throws(() => new AccountStore(dir).list(), (e: Error) => e instanceof EmptyFileError);
    assert.ok(new TokenStore(dir).issueSession('u').length > 0, '会话库：空文件→照常能签发新会话');
    assert.throws(() => new JobsStore(dir).list('u'), (e: Error) => e instanceof EmptyFileError);
    const vault = new Vault(dir);
    assert.throws(() => new ModelStore(dir, vault).hasModel('u'), (e: Error) => e instanceof EmptyFileError);
    assert.throws(() => new ChannelsStore(dir, vault).list('u'), (e: Error) => e instanceof EmptyFileError);

    // 每个事故件都原样留证（.empty-* 备份），恢复有据
    for (const name of ['users.json', 'sessions.json', 'jobs.json', 'models.json', 'channels.json']) {
      assert.ok(
        fs.readdirSync(dir).some((f) => f.startsWith(`${name}.empty-`)),
        `${name} 的空文件事故件必须原样留证（.empty-*）`,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ★T93 rename 故障注入（升级方案 2026-09-04·stability-2）：Windows 上杀软/云同步/索引器短暂持有刚写好的
//   .tmp 或目标文件，fs.renameSync 抛 EPERM/EBUSY/EACCES——此前一抛就把整条落盘链路顶垮。
//   现在退避重试、实在不行退到复制覆盖；非占用类错误码仍原样立刻抛（错得快才修得快）。
//   safe-store 用 `fs.renameSync(...)` 属性调用，替换 fs.renameSync 即生效。
function withRenameFault(
  plan: (call: number) => NodeJS.ErrnoException | null, // 返回 null＝放行走真 rename
  body: (state: { calls: number; warns: string[] }) => void,
): void {
  const orig = fs.renameSync;
  const origWrite = process.stderr.write.bind(process.stderr);
  const state = { calls: 0, warns: [] as string[] };
  (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((a: fs.PathLike, b: fs.PathLike) => {
    state.calls++;
    const err = plan(state.calls);
    if (err) throw err;
    return orig(a, b);
  }) as typeof fs.renameSync;
  (process.stderr as unknown as { write: (s: string) => boolean }).write = (s: string): boolean => {
    if (s.includes('[WARN]')) state.warns.push(s);
    return true;
  };
  try {
    body(state);
  } finally {
    (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = orig;
    (process.stderr as unknown as { write: typeof origWrite }).write = origWrite;
  }
}
function eperm(): NodeJS.ErrnoException {
  const e = new Error('EPERM: operation not permitted, rename') as NodeJS.ErrnoException;
  e.code = 'EPERM';
  return e;
}

test('T93 rename 撞 EPERM×2：退避重试后写成功——不抛、内容为新值、tmp 已清', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'r1.json');
    process.env.OWLAGENT_RENAME_BASE_MS = '1'; // 测试跑得快：基准 1ms（退避逻辑一字不变）
    withRenameFault(
      (n) => (n <= 2 ? eperm() : null),
      (st) => {
        assert.doesNotThrow(() => writeJsonAtomic(f, { v: '新值' }), 'EPERM×2 必须被退避重试吃掉');
        assert.equal(st.calls, 3, '第 3 次 rename 才成功（前两次被注入 EPERM）');
      },
    );
    assert.equal(JSON.parse(fs.readFileSync(f, 'utf-8')).v, '新值', '落盘内容必须是新值');
    assert.equal(fs.readdirSync(dir).filter((x) => x.includes('.tmp-')).length, 0, 'tmp 已清场');
  } finally {
    delete process.env.OWLAGENT_RENAME_BASE_MS;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T93 rename 永远 EPERM：退到复制覆盖——文件为完整新内容、tmp 被删、WARN 恰 1 条、绝不抛', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'r2.json');
    fs.writeFileSync(f, JSON.stringify({ v: '旧值' })); // 目标已存在（真实覆盖场景）
    process.env.OWLAGENT_RENAME_BASE_MS = '1';
    withRenameFault(
      () => eperm(),
      (st) => {
        assert.doesNotThrow(() => writeJsonAtomic(f, { v: '新值' }), '退避用尽也必须靠复制覆盖走通');
        assert.equal(st.calls, 7, '默认 6 次重试＝共 7 次 rename 尝试');
        assert.equal(st.warns.filter((w) => w.includes('已改复制覆盖')).length, 1, '降级必须且只记 1 条 WARN');
      },
    );
    assert.equal(JSON.parse(fs.readFileSync(f, 'utf-8')).v, '新值', '复制分支也必须是完整新内容');
    assert.equal(fs.readdirSync(dir).filter((x) => x.includes('.tmp-')).length, 0, '复制成功后 tmp 被删');
  } finally {
    delete process.env.OWLAGENT_RENAME_BASE_MS;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T93 非占用类错误（ENOENT）：原样抛、一次都不重试（错得快才修得快）', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'r3.json');
    withRenameFault(
      () => {
        const e = new Error('ENOENT: no such file or directory, rename') as NodeJS.ErrnoException;
        e.code = 'ENOENT';
        return e;
      },
      (st) => {
        assert.throws(
          () => writeJsonAtomic(f, { v: 1 }),
          (e: NodeJS.ErrnoException) => e.code === 'ENOENT',
          'ENOENT 必须原样抛（不包装、不降级复制）',
        );
        assert.equal(st.calls, 1, '非占用类错误一次都不重试');
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T93 口径唯一真源 retryBusySync：被占用就按同一节奏退避、别的错一次都不重试、次数只许比口径少（2026-09-11 从备份模块收归）', () => {
  const saved = { r: process.env.OWLAGENT_RENAME_RETRIES, b: process.env.OWLAGENT_RENAME_BASE_MS };
  const busy = (code = 'EBUSY'): NodeJS.ErrnoException => Object.assign(new Error(`${code}: 测试注入`), { code });
  try {
    process.env.OWLAGENT_RENAME_BASE_MS = '1'; // 测试跑得快：基准 1ms（退避逻辑一字不变）
    delete process.env.OWLAGENT_RENAME_RETRIES;
    assert.deepStrictEqual(busyBackoff(), { retries: 6, baseMs: 1 }, '默认 6 次；基准认环境变量');
    assert.ok(isBusyError(busy('EPERM')) && isBusyError(busy('EACCES')) && isBusyError(busy('EBUSY')));
    assert.ok(!isBusyError(busy('ENOENT')) && !isBusyError(null) && !isBusyError(new Error('x')));
    // ① 占两下、第三下成：返回值照常，共调 3 次
    let calls = 0;
    assert.strictEqual(retryBusySync(() => { calls += 1; if (calls <= 2) throw busy(); return '读到了'; }), '读到了');
    assert.strictEqual(calls, 3);
    // ② 非占用类：原样抛、一次都不重试
    calls = 0;
    assert.throws(() => retryBusySync(() => { calls += 1; throw busy('ENOENT'); }), (e: NodeJS.ErrnoException) => e.code === 'ENOENT');
    assert.strictEqual(calls, 1);
    // ③ 调用方要更少：retries=1 时一直占着就是 2 次后抛最后那个错误
    calls = 0;
    assert.throws(() => retryBusySync(() => { calls += 1; throw busy(); }, { retries: 1 }), (e: NodeJS.ErrnoException) => e.code === 'EBUSY');
    assert.strictEqual(calls, 2);
    // ④ 调用方要更多：拉不长——环境变量定成 2，传 10 也只重试 2 次
    process.env.OWLAGENT_RENAME_RETRIES = '2';
    calls = 0;
    assert.throws(() => retryBusySync(() => { calls += 1; throw busy(); }, { retries: 10 }));
    assert.strictEqual(calls, 3, '口径是 2 次重试＝共 3 次尝试；调用方绕不过环境变量');
  } finally {
    if (saved.r === undefined) delete process.env.OWLAGENT_RENAME_RETRIES; else process.env.OWLAGENT_RENAME_RETRIES = saved.r;
    if (saved.b === undefined) delete process.env.OWLAGENT_RENAME_BASE_MS; else process.env.OWLAGENT_RENAME_BASE_MS = saved.b;
  }
});

test('T98 落盘计时埋点：writeJsonAtomic 写 30MB 对象 → WARN「落盘停顿」含 bytes/totalMs 结构化字段，且写盘行为一字不变', () => {
  const dir = tmp();
  const oldWarn = process.env.OWLAGENT_PERSIST_WARN_MS;
  const oldCd = process.env.OWLAGENT_PERSIST_WARN_COOLDOWN_MS;
  process.env.OWLAGENT_PERSIST_WARN_MS = '0'; // 阈值置 0 → 本次必打（不赌机器快慢）
  process.env.OWLAGENT_PERSIST_WARN_COOLDOWN_MS = '0'; // 关冷却 → 不受同进程其它写盘影响
  let captured = '';
  const orig = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: (s: string) => boolean }).write = (s: string): boolean => {
    captured += String(s);
    return true;
  };
  try {
    const f = path.join(dir, 'big.json');
    const big = { blob: 'x'.repeat(30 * 1024 * 1024) }; // 约 30MB
    writeJsonAtomic(f, big);
    (process.stderr as unknown as { write: typeof orig }).write = orig;
    // ① 结构化 WARN 在场，分段字段齐
    assert.ok(captured.includes('落盘停顿'), `必须打「落盘停顿」（实得：${captured.slice(0, 200)}）`);
    assert.match(captured, /"bytes":\d+/, 'WARN 必须含 bytes 字段');
    assert.match(captured, /"totalMs":[\d.]+/, 'WARN 必须含 totalMs 字段');
    assert.match(captured, /"stringifyMs":[\d.]+/, 'WARN 必须含 stringifyMs 分段');
    assert.match(captured, /"writeMs":[\d.]+/, 'WARN 必须含 writeMs 分段');
    assert.match(captured, /"renameMs":[\d.]+/, 'WARN 必须含 renameMs 分段');
    assert.match(captured, /"file":"big\.json"/, 'file 记 basename、绝不记全路径');
    // ② 埋点绝不改写盘行为：内容一字不差、无 tmp 残留
    const back = JSON.parse(fs.readFileSync(f, 'utf-8')) as { blob: string };
    assert.equal(back.blob.length, 30 * 1024 * 1024, '30MB 内容原样落盘（埋点零副作用）');
    assert.equal(fs.readdirSync(dir).filter((x) => x.includes('.tmp-')).length, 0, '临时文件必须已被 rename 掉');
    // ③ bytes 是盘上真值（绝不是 Buffer.byteLength 白扫一遍算出来的）
    const m = /"bytes":(\d+)/.exec(captured);
    assert.ok(m && Number(m[1]) === fs.statSync(f).size, 'bytes 必须等于盘上真实字节数');
  } finally {
    (process.stderr as unknown as { write: typeof orig }).write = orig;
    if (oldWarn === undefined) delete process.env.OWLAGENT_PERSIST_WARN_MS;
    else process.env.OWLAGENT_PERSIST_WARN_MS = oldWarn;
    if (oldCd === undefined) delete process.env.OWLAGENT_PERSIST_WARN_COOLDOWN_MS;
    else process.env.OWLAGENT_PERSIST_WARN_COOLDOWN_MS = oldCd;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

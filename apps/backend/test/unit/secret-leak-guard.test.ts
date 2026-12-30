/**
 * 密钥不进日志（2026-09-27 自检深挖：飞书组件的报错把应用密钥整段带进了启动输出与崩溃现场）。钉死四道：
 *   ① 日志脱敏认得出 JSON 里再套一层 JSON 的转义引号（\"app_secret\":\"…\"），以及 client_secret / access_key；
 *   ② 通道组件交来的报错（包在数组里的网络库报错对象）只取名字 / 原因 / 代码 / 状态 / 地址，请求体与请求头一律不进；
 *   ③ 控制台输出守卫：第三方组件自己往控制台打的字符串与字节同样脱敏，没有密钥的原样放行；
 *   ④ 已落盘的旧账原地抹掉：等长星号、文件长度一个字节不变、其余字节原样（混着乱码字节也一样）、第二遍零动作、只动约定的那几处文件。
 * 用的全是假密钥。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { maskSecretsSameLength, redact, redactingWrite } from '../../src/core/logger.js';
import { sdkLogger } from '../../src/channels/sdk-logger.js';
import { scrubFileInPlace, scrubLeakedSecrets } from '../../src/core/secret-scrub.js';

const FAKE = 'FAKEsecretVALUE1234567';

test('① 转义引号里的密钥也抹掉；client_secret / access_key 也认；原有写法照旧', () => {
  const escaped = `data:'{\\"app_id\\":\\"cli_a1b2\\",\\"app_secret\\":\\"${FAKE}\\"}'`;
  assert.ok(!redact(escaped).includes(FAKE), redact(escaped));
  assert.ok(redact(escaped).includes('\\"app_id\\":\\"cli_a1b2\\"'), 'app_id 不是密钥，照原样');
  assert.ok(!redact(`{"client_secret":"${FAKE}"}`).includes(FAKE));
  assert.ok(!redact(`{"access_key": "${FAKE}"}`).includes(FAKE));
  assert.equal(redact('{"token":"abc123"}'), '{"token":"***"}', '原有写法输出不变');
  assert.equal(redact('"max_tokens":1024,"token_count":"5"'), '"max_tokens":1024,"token_count":"5"', '不是密钥的字段不误伤');
});

function captureStderr(marker: string, fn: () => void): string[] {
  const got: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: never[]): boolean => {
    const s = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    if (s.includes(marker)) {
      got.push(s);
      return true;
    }
    return orig(chunk, ...rest); // 别的输出（测试运行器自己的）原样放行
  }) as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stderr.write = orig as typeof process.stderr.write;
  }
  return got;
}

test('② 通道组件的网络库报错：只取名字 / 原因 / 代码 / 地址，请求体与请求头不进日志', () => {
  const err = Object.assign(new Error('write EPROTO'), {
    isAxiosError: true,
    code: 'EPROTO',
    config: {
      url: 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal?t=1',
      data: `{"app_id":"cli_a1b2","app_secret":"${FAKE}"}`,
      headers: { Authorization: 'Bearer abcdef0123456789' },
    },
    toJSON(this: { message: string; config: unknown }) {
      return { message: this.message, config: this.config };
    },
  });
  const lines = captureStderr('leakguard-scope', () => {
    const lg = sdkLogger('leakguard-scope');
    lg.error(['[ws]', err]); // 飞书组件的真实形状：报错包在数组里交来
    lg.warn({ note: '重连中', config: { data: FAKE }, headers: { cookie: FAKE } });
  });
  const all = lines.join('\n');
  assert.equal(lines.length, 2, all);
  assert.ok(all.includes('write EPROTO') && all.includes('code=EPROTO'), all);
  assert.ok(all.includes('url=https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal'), '地址留着（排障要看连的是哪），查询串去掉');
  assert.ok(!all.includes(FAKE) && !all.includes('abcdef0123456789'), '请求体、请求头里的密钥绝不进日志');
  assert.ok(all.includes('重连中'), '普通对象的其余字段照旧');
});

test('③ 控制台输出守卫：字符串与字节都脱敏，没有密钥的原样放行（同一个对象）', () => {
  const seen: unknown[] = [];
  const fake = ((chunk: unknown): boolean => {
    seen.push(chunk);
    return true;
  }) as (chunk: never) => boolean;
  const w = redactingWrite(fake);
  w(`[error]: {"app_secret":"${FAKE}"}\n` as never);
  w(Buffer.from(`Authorization: Bearer abcdef0123456789\n`, 'utf8') as never);
  const plain = Buffer.from('普通的一行输出\n', 'utf8');
  w(plain as never);
  assert.ok(!String(seen[0]).includes(FAKE));
  assert.ok(!Buffer.from(seen[1] as Uint8Array).toString('utf8').includes('abcdef0123456789'));
  assert.equal(seen[2], plain, '没有密钥：原样放行，连对象都不换');
});

test('④ 已落盘的旧账：等长星号原地覆写，其余字节原样；第二遍零动作；只动约定的几处文件', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-leakguard-'));
  try {
    const logs = path.join(root, 'logs');
    const diag = path.join(root, 'diagnostics', 'exit-3221226505-fail-fast-2026-09-27T05-26-40-000Z');
    fs.mkdirSync(logs, { recursive: true });
    fs.mkdirSync(diag, { recursive: true });
    const gbk = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]); // 一段别的编码的字节（不是合法 UTF-8）
    const leak = Buffer.from(` [error]: data:'{\\"app_id\\":\\"cli_a1b2\\",\\"app_secret\\":\\"${FAKE}\\"}'\n`, 'utf8');
    const boot = Buffer.concat([Buffer.from('backend run started\n', 'utf8'), gbk, leak, Buffer.from('后面还在写的一行\n', 'utf8')]);
    fs.writeFileSync(path.join(logs, 'backend-boot.out'), boot);
    fs.writeFileSync(path.join(diag, '现场.md'), `## 最后 200 行\n{"app_secret":"${FAKE}"}\n`, 'utf8');
    fs.writeFileSync(path.join(logs, '别的文件.txt'), `{"app_secret":"${FAKE}"}`, 'utf8');
    const r = scrubLeakedSecrets(root);
    assert.deepEqual(r, { files: 2, spots: 2 });
    const after = fs.readFileSync(path.join(logs, 'backend-boot.out'));
    assert.equal(after.length, boot.length, '文件长度一个字节不变');
    assert.ok(!after.toString('latin1').includes(FAKE));
    assert.ok(after.subarray(0, 20).equals(boot.subarray(0, 20)) && after.includes(gbk), '乱码字节与别的内容原样');
    assert.ok(after.toString('latin1').includes('*'.repeat(FAKE.length)), '换成等长星号');
    assert.ok(!fs.readFileSync(path.join(diag, '现场.md'), 'utf8').includes(FAKE), '崩溃现场也抹掉');
    assert.ok(fs.readFileSync(path.join(logs, '别的文件.txt'), 'utf8').includes(FAKE), '约定以外的文件一个字节不碰');
    assert.equal(scrubFileInPlace(path.join(logs, 'backend-boot.out')), 0, '第二遍零动作');
    assert.deepEqual(scrubLeakedSecrets(root), { files: 0, spots: 0 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('同长度抹除与日志脱敏同一套规则：日志会抹掉的，原地清旧账也抹掉', () => {
  const lines = [
    `{"app_secret":"${FAKE}"}`,
    `data:'{\\"client_secret\\":\\"${FAKE}\\"}'`,
    `https://api.example.com/v1?key=${FAKE}&x=1`,
    `vless://${FAKE}@example.com:443`,
    `Authorization: Bearer ${FAKE}`,
    `sk-${FAKE}`,
  ];
  for (const l of lines) {
    assert.ok(!redact(l).includes(FAKE), `日志脱敏：${l}`);
    const m = maskSecretsSameLength(l);
    assert.ok(!m.includes(FAKE), `原地清旧账：${l}`);
    assert.equal(Buffer.byteLength(m), Buffer.byteLength(l), '长度不变');
  }
});

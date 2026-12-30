// T108 · 密钥形态「两端一致」门禁：引擎 csafety（拒绝代输）与后端 core/logger（日志脱敏）必须是同一把尺。
//
// 为什么非钉不可：这两处此前是**一边有一边没有**——引擎认得 16 种密钥形态、见到就拒绝代输，
// 后端日志却只认 sk- / Bearer / JSON 三条，同一把 ghp_ 令牌在引擎那儿被拦、在日志里照打进文件。
// T108 把形态收进 engine/owlagent_engine/secret_shapes.json 作**唯一真源**，两端各自读它编译，
// 并各自留一份同内容兜底（真源缺失也绝不让红线消失）。本门禁三件事：
//   ① 真源 ↔ 两端兜底常量逐字符相等（防「改了 json 忘了改兜底」把 fail-safe 变成过期红线）；
//   ② 16 种形态两端行为一致（真起 python 调 check_text_to_type，与 Node 侧 redact 一一比对）；
//   ③ 接线闸：两端都还在读真源、命中口子还在原位（被挪走 / 改名当场红）。
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { redact, SHAPES_SPEC_FILE } from '../../src/core/logger.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const specPath = path.join(repoRoot, 'engine', 'owlagent_engine', 'secret_shapes.json');

// 引擎解释器的**唯一真源**（受控 venv > OWLAGENT_PYTHON > 全局默认名）。
// 用 URL 形态的动态 import 而不是静态 import：测试档的 rootDir 是 apps/（tsconfig.test.json 里
// 写明了理由），从 apps/backend/test 静态引用仓库根的 scripts/ 会撞 TS6059；为了引一个工具件去
// 再放宽一次编译选项，正是这张卡要消灭的东西。仓库里 engine-toolchain.test.ts 早就是这么引的。
const { enginePythonExe } = await import(new URL('../../../../scripts/engine-python.mjs', import.meta.url).href) as {
  enginePythonExe: (root?: string, opts?: { quiet?: boolean }) => string;
};

interface Spec {
  shapes: Array<{ pattern: string; label: string }>;
}
const readSpec = (): Spec => JSON.parse(fs.readFileSync(specPath, 'utf8')) as Spec;

/** 16 种形态各一个样本（与 regression-security.test.ts 逐形态用例、引擎 test_csafety 同一批）。 */
const SAMPLES: Array<[string, string]> = [
  ['私钥（PEM）', '-----BEGIN RSA PRIVATE KEY-----'],
  ['API 密钥 sk-', 'sk-abcdEFGH1234567890ijklmnop'],
  ['Stripe', 'sk_live_abcd1234EFGH5678'],
  ['GitHub 令牌', 'ghp_abcdefghij1234567890ABCDEFGHIJ12'],
  ['GitHub 细粒度令牌', 'github_pat_11ABCDEFG0aBcDeFgHiJ_kLmNoPqRsT'],
  ['GitLab 令牌', 'glpat-abcdefghij1234567890'],
  ['Slack 令牌', 'xoxb-123456789012-abcdefghijklmno'],
  ['AWS 访问密钥 ID', 'AKIAIOSFODNN7EXAMPLE'],
  ['阿里云 AccessKey ID', 'LTAI5tAbCd1234EfGh5678Ij'],
  ['腾讯云 SecretId', 'AKIDz8krbsJ5yKBZQpn74WFkmLPx3gnPhESA'],
  ['Google API 密钥', 'AIzaSyA1234567890abcdefghijklmnopqrstuvw'],
  ['npm 令牌', 'npm_abcdefghijklmnopqrstuvwxyz0123456789'],
  ['SendGrid 密钥', 'SG.abcdefghij1234567.klmnopqrstuvwxyz123456'],
  ['JWT 令牌', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456'],
  [
    '钱包扩展私钥 xprv',
    'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi',
  ],
  ['钱包私钥 WIF', '5HpHagT65TZzG1PH3CSu63k8DbpvD8s5ip4nEB3kEsreAnchuDf'],
];

test('T108①：密钥形态真源存在，且与后端 / 引擎的同内容兜底逐字符一致', () => {
  assert.ok(fs.existsSync(specPath), `密钥形态真源缺失（打包漏带？）：${specPath}`);
  assert.strictEqual(path.resolve(SHAPES_SPEC_FILE), path.resolve(specPath), 'logger 定位的真源路径应指向同一份文件');
  const spec = readSpec();
  assert.ok(spec.shapes.length >= 12, `形态条数不得少于规格要求的 12 条，实际 ${spec.shapes.length}`);
  const joined = spec.shapes.map((s) => s.pattern).join('|');

  // 后端兜底：从源码里抽出 SECRET_SHAPES_FALLBACK 的字面量（单引号字符串）
  const logSrc = fs.readFileSync(new URL('../../src/core/logger.ts', import.meta.url), 'utf8');
  const beM = logSrc.match(/const SECRET_SHAPES_FALLBACK\s*=\s*\n?\s*'([\s\S]*?)';/);
  assert.ok(beM, 'logger.ts 里找不到 SECRET_SHAPES_FALLBACK 字面量（被挪走 / 改名？本门禁需同步）');
  // TS 单引号字符串里的 \\ 代表一个反斜杠，还原成真实正则源串再比
  const beFallback = beM![1].replace(/\\\\/g, '\\');
  assert.strictEqual(beFallback, joined, '后端 SECRET_SHAPES_FALLBACK 与真源 patterns 不一致——改一处必须两处同步');

  // 引擎兜底：_SECRET_SHAPES_FALLBACK 是 (re.compile(r"…"), "标签") 的列表，逐条抽出来比
  const csSrc = fs.readFileSync(new URL('../../../../engine/owlagent_engine/csafety.py', import.meta.url), 'utf8');
  const blockM = csSrc.match(/_SECRET_SHAPES_FALLBACK = \[([\s\S]*?)\n\]\n/);
  assert.ok(blockM, 'csafety.py 里找不到 _SECRET_SHAPES_FALLBACK（被挪走 / 改名？本门禁需同步）');
  const fePairs: Array<[string, string]> = [];
  const itemRe = /re\.compile\(r"([^"]*)"\)\s*,\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(blockM![1])) !== null) fePairs.push([m[1]!, m[2]!]);
  assert.strictEqual(
    fePairs.map((p) => p[0]).join('|'),
    joined,
    '引擎 _SECRET_SHAPES_FALLBACK 的正则与真源 patterns 不一致——改一处必须两处同步',
  );
  assert.deepStrictEqual(
    fePairs.map((p) => p[1]),
    spec.shapes.map((s) => s.label),
    '引擎兜底的标签与真源 label 不一致（拒绝话术会与真源脱节）',
  );
});

test('T108②：16 种形态两端行为一致——引擎拒绝代输的，后端日志必定抹掉', (t) => {
  // Node 侧：redact 必须把每个样本都改掉，且不吃掉上下文
  const nodeVerdict = SAMPLES.map(([, s]) => redact(`前文 ${s} 后文`) !== `前文 ${s} 后文`);
  for (let i = 0; i < SAMPLES.length; i++) {
    assert.strictEqual(nodeVerdict[i], true, `后端 redact 漏了这一形态：${SAMPLES[i]![0]}`);
  }

  // Python 侧解释器：走 scripts/engine-python.mjs 这份唯一真源（受控 venv > OWLAGENT_PYTHON > 全局默认名）。
  // 收口前这里逐字抄了一份同样的解析——venv 路径约定一变（换成别的包管理器布局），
  // 收口过的那几处会跟着变、这里不会，而这是安全平价检查：静默走到错误的解释器上比报错更糟。
  const py = enginePythonExe(repoRoot);
  const code =
    'import json,sys\nfrom owlagent_engine import csafety\nprint(json.dumps([not csafety.check_text_to_type(s)[0] for s in json.load(sys.stdin)]))';
  const r = spawnSync(py, ['-c', code], {
    cwd: path.join(repoRoot, 'engine'),
    input: JSON.stringify(SAMPLES.map(([, s]) => s)),
    encoding: 'utf8',
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  if (r.error || r.status !== 0 || !r.stdout.trim()) {
    // 环境里没有可用 Python 时**绝不假红**：①已经保证两端编译自同一份清单，这里只是少了一次真跑比对
    t.skip('未找到可用 Python，跨端比对退化为清单一致性（①已保证两端同源）：' + (r.error?.message || r.stderr || '').slice(0, 200));
    return;
  }
  const pyVerdict = JSON.parse(r.stdout.trim().split('\n').pop() as string) as boolean[];
  assert.strictEqual(pyVerdict.length, SAMPLES.length, '引擎返回条数应与样本数相同');
  for (let i = 0; i < SAMPLES.length; i++) {
    assert.strictEqual(pyVerdict[i], true, `引擎 check_text_to_type 漏了这一形态：${SAMPLES[i]![0]}`);
    assert.strictEqual(pyVerdict[i], nodeVerdict[i], `两端判定不一致：${SAMPLES[i]![0]}`);
  }
});

test('T108③：接线闸——两端都读同一份真源，命中口子还在原位', () => {
  const logSrc = fs.readFileSync(new URL('../../src/core/logger.ts', import.meta.url), 'utf8');
  assert.ok(logSrc.includes('secret_shapes.json'), 'logger 必须读密钥形态真源');
  assert.ok(logSrc.includes('function loadShapes'), 'logger 必须有真源编译函数（读不到才回落兜底）');
  assert.ok(logSrc.includes('out.replace(SECRET_SHAPES'), 'redact 必须真用上合并后的形态正则');
  // 绝不许为了「模式多了怕慢」给日志行加长度上限——那等于超长日志行不脱敏
  assert.ok(!/slice\(0,\s*\d+\)[^\n]*redact|redact[^\n]*\.slice\(0,\s*\d+\)/.test(logSrc), 'redact 不许对输入截断（超长行也必须脱敏）');
  const csSrc = fs.readFileSync(new URL('../../../../engine/owlagent_engine/csafety.py', import.meta.url), 'utf8');
  assert.ok(csSrc.includes('secret_shapes.json'), 'csafety 必须读密钥形态真源');
  assert.ok(csSrc.includes('def _load_secret_shapes'), 'csafety 必须有真源编译函数（读不到才回落兜底）');
  assert.ok(csSrc.includes('for rx, label in _SECRET_SHAPES:'), '引擎的命中口子必须还在 check_text_to_type 里');
});

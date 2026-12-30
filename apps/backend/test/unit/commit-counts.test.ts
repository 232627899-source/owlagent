/**
 * T92 · 提交说明验证三段的判定真源（scripts/commit-counts.mjs）行为测试。
 *
 * 全部是**行为断言**：真造输入、真调函数、真看输出。
 * 一条源码 grep 都没有——「源码里有那串字」证明不了那串字为真（本仓已有前车之鉴）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// 计算出来的 URL：绕开 TS 对 .mjs 的静态解析（本模块是纯 JS 判定件，没有 .d.ts）。
const modUrl = new URL('../../../../scripts/commit-counts.mjs', import.meta.url).href;
const cc: any = await import(modUrl);

const check = (msg: string, files: string[] | null, gitState: any = null) => cc.checkCommitCounts({ msg, files, gitState });

// ── 一、文档豁免：按扩展名允许清单判，不按「哪几个文件是例外」判 ──────────────
test('T92 计数 1：只动文档/留档免检，掺一个源码文件就不再免检', () => {
  const docs = check('实施笔记追加一节', ['docs/upgrade-plan.md', 'docs/t-status.md', 'README.md', 'qa_reports/verify-a-1.json']);
  assert.equal(docs.exempt, true, '全是 .md 与留档 json 必须免检');
  assert.equal(docs.ok, true);
  assert.match(docs.exemptReason, /文档/);

  const mixed = check('实施笔记 + 顺手改了后端', ['docs/upgrade-plan.md', 'apps/backend/src/x.ts']);
  assert.equal(mixed.exempt, false, '掺了源码就不是「只动文档」');
  assert.equal(mixed.ok, false, '掺了源码且没写计数必须拦');
  assert.deepEqual(mixed.required, ['后端']);
});

test('T92 计数 2：词表/脚本/配置一律不算文档——是被扩展名规则排除的，不是被点名排除的', () => {
  // 这四条一起看才说明问题：brand-words.txt 没有被单独点名，
  // 是「.txt 不在允许清单里」把它排除的，所以往 docs/ 下新加 .py/.yml/.json 也自动落在「不豁免」一侧。
  for (const f of ['docs/brand-words.txt', 'docs/anything.txt', 'docs/tools/gen.py', 'docs/ci/verify.yml', 'docs/fixtures/x.json', '.gitignore']) {
    assert.equal(cc.isDocFile(f), false, `${f} 不许算文档（改它就是改程序行为）`);
    assert.equal(check('随手改一下', [f]).exempt, false, `${f} 单文件提交不许免检`);
  }
  // 反面：真文档照样算
  for (const f of ['docs/upgrade-plan.md', 'README.md', 'LICENSE', 'docs/图.png', 'qa_reports/verify-x.json', 'logs/a.log']) {
    assert.equal(cc.isDocFile(f), true, `${f} 应当算文档`);
  }
});

// ── 二、按改动面裁剪必填段 ────────────────────────────────────────────────
test('T92 计数 3：必填段按本次真正改动的面裁剪（只动引擎就只要引擎段）', () => {
  const engineOnly = check('C1 重排保真：引擎 5959/5959', ['engine/owlagent_engine/docx.py', 'engine/tests/test_docx.py']);
  assert.equal(engineOnly.ok, true, '只动引擎、只写引擎段就该放行');
  assert.deepEqual(engineOnly.required, ['引擎']);

  const twoFaces = check('面板收口：前端 237/237', ['apps/frontend/src/App.vue', 'engine/a.py']);
  assert.deepEqual(twoFaces.required, ['引擎', '前端'], '必填段按面排序：后端 → 引擎 → 前端');
  assert.deepEqual(twoFaces.missing, ['引擎'], '缺的那一段要点得准');
  assert.equal(twoFaces.ok, false);

  // 根脚本算后端面（改了 scripts/** 照样要跑后端套件）
  assert.deepEqual(check('门禁修偏', ['scripts/verify.mjs']).required, ['后端']);
});

test('T92 计数 4：一个面都没识别出来时只要求「至少一段」，而不是三段全要', () => {
  // package.json / .github/** 这类跨面件：不知道该点名哪一面，硬要三段＝逼人编数字。
  const one = check('依赖升级：后端 1942/1942', ['package.json', '.github/workflows/verify.yml']);
  assert.equal(one.mode, 'any-one');
  assert.equal(one.ok, true, '写了一段就该放行');

  const none = check('依赖升级', ['package.json']);
  assert.equal(none.ok, false, '一段都不写照样拦（相对现状仍是净收紧）');
  assert.deepEqual(none.triggers, ['package.json'], '要说得出是哪个文件触发的');

  // apps/ 下冒出第三个子项目：必须落进「未识别」而不是无声地什么都不要求
  const third = check('新子项目起个头', ['apps/desktop/src/main.ts']);
  assert.equal(third.mode, 'any-one');
  assert.equal(third.ok, false);
});

test('T92 计数 5：分母自检——「至少一段」这条只在没识别出面时生效，识别出面时必须走按面裁剪', () => {
  // 这条是给上一条当秤砣的：如果 any-one 分支的条件写宽了（比如漏了 faces 判断），
  // 下面这个「动了后端却只写了前端段」的用例会被错误放行。
  const wrong = check('顺手写一段：前端 237/237', ['apps/backend/src/x.ts']);
  assert.equal(wrong.mode, 'by-face', '识别得出面就必须按面判');
  assert.equal(wrong.ok, false, '写了别的面的段不算数');
  assert.deepEqual(wrong.missing, ['后端']);
});

// ── 三、段值：真数字 / 诚实占位 / 没写，三档 ──────────────────────────────
test('T92 计数 6：诚实占位＝横线打头或白名单词，散文顶不了一段', () => {
  // 认的这些：横线族打头（第一组）与「明确说这次没有数」的词（第二组，可带尾部括注）
  for (const raw of ['—（本次未动引擎）', '-', '~', '——（只改了注释）', '未跑', '没跑', '无', '不适用', 'N/A', 'skip', '未跑（本次只改注释）']) {
    const r = cc.parseSegments(`收口一下：引擎 ${raw}`);
    assert.equal(r.引擎.status, 'placeholder', `「引擎 ${raw}」应判诚实占位`);
  }
  const ok = check('只改了引擎注释：引擎 —（未跑）', ['engine/a.py']);
  assert.equal(ok.ok, true, '诚实占位必须放行——逼人编数字比不写更坏');

  // 不认的这些：描述性散文。旧口径是「值里没有数字就算占位」＝默认接受，
  // 于是下面这些真实历史写法全都能顶一段过闸（2026-09-07 复核在 400 笔真提交里量到两笔）。
  for (const raw of ['build 过，没别的', '的接口重构', '接口那块动了动', '照旧', '在跑']) {
    const r = cc.parseSegments(`收口一下：后端 ${raw}`);
    assert.equal(r.后端.status, 'absent', `「后端 ${raw}」是散文，不许顶一段占位`);
  }
  const prose = check('收口（2026-09-07）：这一轮后端 build 过，没别的', ['apps/backend/src/x.ts']);
  assert.equal(prose.ok, false, '散文顶段必须拦——这是「默认拒绝」那一侧');
  assert.deepEqual(prose.missing, ['后端']);
});

test('T92 计数 7：全角数字必须与半角同等对待（NFKC 归一，不是只认 ASCII 的 \\d）', () => {
  const r = cc.parseSegments('收口（2026-09-07）：后端 １９４２／１９４２ · 引擎 ５９５９/5959 · 前端 237/237');
  assert.equal(r.后端.status, 'counts');
  assert.equal(r.后端.pass, 1942);
  assert.equal(r.后端.total, 1942);
  assert.equal(r.引擎.pass, 5959, '全角数字 + 半角斜杠混写照样认');
  assert.equal(check('收口：后端 １９４２／１９４２', ['apps/backend/src/x.ts']).ok, true);
});

test('T92 计数 8：繁体「後端」也认（NFKC 不折繁简，这条靠写法表兜住）', () => {
  // 事实：'後端'.normalize('NFKC') 仍是 '後端'——归一化只折全角/半角，不做繁简转换。
  assert.equal('後端'.normalize('NFKC'), '後端', '前提先自证：NFKC 不把「後」折成「后」');
  const r = cc.parseSegments('收口：後端 1942/1942');
  assert.equal(r.后端.status, 'counts');
  assert.equal(r.后端.pass, 1942);
});

test('T92 计数 9：有数字却不是 N/N 一律判格式不对（枚举写法会静默放过的中间态）', () => {
  for (const raw of ['1942', '1942/', '约1900/1942', '1942 条全过']) {
    const seg = cc.parseSegments(`收口：后端 ${raw}`).后端;
    assert.equal(seg.status, 'malformed', `「后端 ${raw}」不许被当成写好了`);
  }
  const r = check('收口：后端 1942', ['apps/backend/src/x.ts']);
  assert.equal(r.ok, false, '格式不对必须拦');
  assert.equal(r.malformed[0].label, '后端');
});

test('T92 计数 10：0/0 算在场但要提醒（它看着像「跑了 0 条全过」）', () => {
  const r = check('收口：引擎 0/0', ['engine/a.py']);
  assert.equal(r.ok, true, '0/0 是合法格式，不拦');
  assert.equal(r.warnings.some((w: string) => w.includes('0/0')), true, '必须提醒一句');
});

test('T92 计数 11：数字后面跟着字也照样认得出（「后端 1942/1942 全绿」）', () => {
  const seg = cc.parseSegments('收口：后端 1942/1942 全绿，别的没动').后端;
  assert.equal(seg.status, 'counts');
  assert.equal(seg.total, 1942);
});

test('T92 计数 12：散文里提到面名不顶替一段计数', () => {
  // 左边粘着字（「修后端接口」）、右边没有分隔就接字（「后端接口重构」）——两道判据各钉一条。
  assert.equal(cc.parseSegments('修后端接口 1/1').后端.status, 'absent');
  assert.equal(cc.parseSegments('后端接口重构（2026-09-07）：改了点东西').后端.status, 'absent');
  // 这一条专量「左边粘字」那道判据：上面两条都会被「右边没分隔就接字」顺手兜住，
  // 所以把左边那道删掉它们照样绿（反向自检实测过）。「前后端」是一个词，不是「后端」那一段。
  assert.equal(cc.parseSegments('前后端 1942/1942').后端.status, 'absent');
  assert.equal(check('前端面板收口（2026-09-07）：改了点东西', ['apps/frontend/src/App.vue']).ok, false,
    '「前端面板收口」这种标题不许顶替前端段');
  // 反面：正常分隔的段一定要认出来，别把判据写过头。
  // 下面这四条是 2026-09-07 复核点名的误拦：旧判据是「左边紧贴任何字母/数字就否」，而 CJK 全是 \p{L}，
  // 于是写得完全正确的说明被判成缺段，报错还说「缺后端段」——人只会以为闸坏了。
  assert.equal(cc.parseSegments('本轮 后端 1942/1942').后端.status, 'counts', '空格分隔的段必须认');
  assert.equal(cc.parseSegments('本轮后端 1942/1942').后端.status, 'counts', '左边紧贴普通汉字照样是一段');
  assert.equal(cc.parseSegments('跑完后端 1942/1942').后端.status, 'counts');
  assert.equal(cc.parseSegments('T92后端 1942/1942').后端.status, 'counts', '左边紧贴字母数字也照样认');
  assert.equal(check('本轮后端 1942/1942', ['apps/backend/src/x.ts']).ok, true, '这种写法必须放行');
  assert.equal(cc.parseSegments('收口：后端 1942/1942').后端.status, 'counts');
});

test('T92 计数 13：一条说明里出现两组三段式，各段各自解析、绝不跨组凑数', () => {
  const msg = '引用上一轮：后端 1000/1000 · 引擎 2000/2000 · 前端 3000/3000\n本轮：后端 1942/1942 · 引擎 5959/5959 · 前端 237/237';
  const r = cc.parseSegments(msg);
  // 逐段独立解析：每一段取的都是它自己那次出现的值，不会把前一组的后端和后一组的前端凑成一组。
  assert.equal(r.后端.total, 1000);
  assert.equal(r.前端.total, 3000);
  assert.equal(check(msg, ['apps/backend/src/x.ts']).ok, true);
});

// ── 四、git 正在续做一次操作 → 免检 ───────────────────────────────────────
test('T92 计数 14：git 续做标记按命名形状匹配，读不到 git 目录按不免检处理', () => {
  for (const n of ['MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'BISECT_LOG', 'AM_UPDATE', 'SQUASH_MSG', 'REBASE_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
    assert.equal(cc.matchGitStateMarker(['HEAD', 'config', n]), n, `${n} 应当被认成「正在续做」`);
  }
  // 平时就躺在 git 目录里的那些不许命中
  assert.equal(cc.matchGitStateMarker(['HEAD', 'ORIG_HEAD', 'FETCH_HEAD', 'COMMIT_EDITMSG', 'config', 'logs', 'objects', 'refs', 'index']), null);
  assert.equal(cc.matchGitStateMarker(null), null, '读不到目录＝返回 null，调用方按不免检处理');

  const merging = check('并回分支', ['apps/backend/src/x.ts'], { resuming: true, marker: 'MERGE_HEAD' });
  assert.equal(merging.ok, true);
  assert.match(merging.exemptReason, /MERGE_HEAD/);
});

// ── 五、拿不到暂存清单 ────────────────────────────────────────────────────
test('T92 计数 15：拿不到暂存清单（null）时只要求至少一段', () => {
  assert.equal(check('随便写点什么', null).ok, false);
  assert.equal(check('随便写点什么 后端 1/1', null).ok, true);
  assert.equal(check('随便写点什么', null).mode, 'any-one');
  // 空清单在**判定强度**上与它同档（都只要求至少一段），但成因不同、提示语也不同——见计数 19。
  // 真正把 `--amend` 那一档救回来的不在这里，而在钩子：暂存区没差异时改按 HEAD^ 取清单（钩子 25）。
  assert.equal(check('随便写点什么', []).mode, 'any-one', '空清单也没有依据点名某一面');
});

// ── 六、真实历史回放：这道闸不许误拦正当提交 ──────────────────────────────
test('T92 计数 16：本仓真实提交说明样本逐条判定（拦的都拦得有道理）', () => {
  // 样本取自本仓真实历史（口径与当时的提交说明逐字一致），不是编的。
  const cases: Array<{ msg: string; files: string[]; ok: boolean }> = [
    { msg: '门禁收口：面板冒烟首轮基线入库（2026-09-06）：后端 1942/1942 · 引擎 5959/5959 · 前端 237/237', files: ['apps/backend/test/x.mjs', 'apps/frontend/src/a.vue', 'engine/a.py'], ok: true },
    { msg: '升级方案 v6 · P2 收官（T154 门禁真实化·2026-09-06）：后端 1765/1765 · 源码门禁 6/6', files: ['apps/backend/src/a.ts', 'scripts/verify.mjs', 'docs/upgrade-plan.md'], ok: true },
    { msg: '刷新编号状态表', files: ['docs/t-status.md'], ok: true },
    { msg: 'T118 懒加载验收脚本治假绿：灌数据时间戳踩中「开机自动打开最新那条」', files: ['apps/backend/test/headless-conv-lazyload.mjs'], ok: false },
  ];
  for (const c of cases) {
    assert.equal(check(c.msg, c.files).ok, c.ok, `判定与预期不符：${c.msg.slice(0, 30)}`);
  }
});

// ── 七、路径来路：git 默认会把非 ASCII 路径做 C 引用转义 ────────────────────
/** 按 git 的 C 引用规矩把路径编码回去（core.quotepath=true 时 git 输出的就是这个形状）。 */
function cQuote(p: string): string {
  let out = '"';
  for (const b of Buffer.from(p, 'utf8')) {
    if (b === 0x22 || b === 0x5c) out += `\\${String.fromCharCode(b)}`;
    else if (b < 0x20 || b >= 0x80) out += `\\${b.toString(8).padStart(3, '0')}`;
    else out += String.fromCharCode(b);
  }
  return `${out}"`;
}

test('T92 计数 17：C 引用转义过的路径必须归对面（扩展名不许变成 .md 加一个引号）', () => {
  // 前提先自证：cQuote 造出来的确实就是真 git 的输出形状（这一串是 2026-09-07 从真 git 的输出里拷下来的）
  assert.equal(cQuote('docs/说明文档.md'), '"docs/\\350\\257\\264\\346\\230\\216\\346\\226\\207\\346\\241\\243.md"');

  // 方向一：中文名的纯文档提交必须免检（旧版扩展名成了 `.md"`，不在允许清单里 → 被误拦）
  assert.equal(cc.isDocFile(cQuote('docs/说明文档.md')), true);
  const doc = check('刷新说明文档', [cQuote('docs/说明文档.md')]);
  assert.equal(doc.exempt, true, '中文名文档提交不许被拦');

  // 方向二：中文名的后端源码必须仍归后端面（旧版没命中 apps/backend/ 前缀 → 掉进 unknown → 放行）
  assert.equal(cc.faceOf(cQuote('apps/backend/src/中文模块.ts')), 'backend');
  const wrong = check('收口（2026-09-07）：前端 237/237', [cQuote('apps/backend/src/中文模块.ts')]);
  assert.equal(wrong.mode, 'by-face', '认得出面就必须按面判，不许降级成 any-one');
  assert.equal(wrong.ok, false);
  assert.deepEqual(wrong.missing, ['后端']);
  assert.deepEqual(wrong.triggers, ['apps/backend/src/中文模块.ts'], '点名依据要给人看得懂的路径，不是八进制转义');

  // 反解认不出来的一律原样退回，绝不猜（未知转义 / 八进制不足三位 / 结尾孤立反斜杠 / 压根没引号）
  for (const s of ['"a\\9b"', '"a\\12b"', '"a\\"', 'docs/x.md', '"docs/x.md']) {
    assert.equal(cc.unquoteGitPath(s), s, `${s} 认不出来就该原样退回`);
  }
  // 认得出的两类转义都要真解开：三位八进制，以及九个字面转义里的反斜杠与双引号
  assert.equal(cc.unquoteGitPath('"a\\\\b"'), 'a\\b');
  assert.equal(cc.unquoteGitPath('"a\\"b"'), 'a"b');
  assert.equal(cc.unquoteGitPath(cQuote('双击看首屏.cmd')), '双击看首屏.cmd');
});

test('T92 计数 18：非 ASCII 十进制数字要么读准、要么判格式不对，绝不放一个 NaN 出去', () => {
  // 旧版用 Number() 取值：下面前两种写法都得 NaN，闸却判成「写好了」放行，
  // 随后对账拿 NaN 去比永远不等，往 logs/commit-counts-mismatch.log 灌噪音（2026-09-07 端到端实测）。
  for (const [name, digits] of [['阿拉伯-印度', '١٩٤٢'], ['天城体', '१९४२'], ['全角', '１９４２']] as const) {
    const seg = cc.parseSegments(`收口：后端 ${digits}/${digits}`).后端;
    assert.equal(seg.status, 'counts', `${name}数字应当读得出`);
    assert.equal(seg.pass, 1942, `${name}数字的值要折对`);
    assert.equal(seg.total, 1942);
    assert.equal(Number.isFinite(seg.pass), true, '绝不许是 NaN');
  }
  // 「紧贴在上一组后面的那几组」共 5 组（U+116DA、U+1D7D8、U+1D7E2、U+1D7EC、U+1D7F6，
  // 2026-09-07 遍历 U+0000..U+1FFFF 数出来的）。但**紧贴不等于读不准**——这是模块注释上一版
  // 错得最要紧的一句：其中 4 组数学数字会被 NFKC 整组折成 ASCII，端到端读得准准的。
  for (const base of [0x1D7D8, 0x1D7E2, 0x1D7EC, 0x1D7F6]) {
    const d = String.fromCodePoint(base) + String.fromCodePoint(base + 1);
    assert.equal(String.fromCodePoint(base).normalize('NFKC'), '0', '前提先自证：这一组会被 NFKC 折成 ASCII');
    const s = cc.parseSegments(`收口：后端 ${d}/${d}`).后端;
    assert.equal(s.status, 'counts', `U+${base.toString(16).toUpperCase()} 那组数字折得动，应当读准而不是判格式不对`);
    assert.equal(s.pass, 1);
    assert.equal(s.total, 1);
  }
  // 真正落在「读不准」那一侧的只有 U+116DA 这一组：NFKC 折不动，又没有非 Nd 隔断可依。
  // 这条钉的是「读不准就说读不准」，不是「这种字必须被拒」。
  const glued = String.fromCodePoint(0x116DA) + String.fromCodePoint(0x116DB);
  assert.notEqual(String.fromCodePoint(0x116DA).normalize('NFKC'), '0', '前提先自证：这一组 NFKC 折不动');
  const seg = cc.parseSegments(`收口：后端 ${glued}/${glued}`).后端;
  assert.equal(seg.status, 'malformed', '读不准的十进制数字必须判格式不对');
  assert.equal(seg.why, 'digits-not-readable');
  assert.equal(check(`收口：后端 ${glued}/${glued}`, ['apps/backend/src/x.ts']).ok, false, '读不准就得拦，不许放行');
});

// ── 八、「至少一段」这一档的三种成因要分得开 ────────────────────────────────
test('T92 计数 19：空清单 / 拿不到清单 / 有文件但没识别出面，是三种成因（钩子按它选提示语）', () => {
  assert.equal(cc.classifyStagedFiles([]).empty, true);
  assert.equal(cc.classifyStagedFiles([]).unknown, false, '空清单不是「有归不了面的文件」');
  assert.equal(cc.classifyStagedFiles(['apps/desktop/src/main.ts']).empty, false);
  assert.equal(cc.classifyStagedFiles(['apps/desktop/src/main.ts']).unknown, true);

  assert.equal(check('随便写点什么', null).anyOneWhy, 'no-list');
  assert.equal(check('随便写点什么', []).anyOneWhy, 'empty');
  assert.equal(check('随便写点什么', ['package.json']).anyOneWhy, 'no-face');
  assert.equal(check('随便写点什么：后端 1/1', ['apps/backend/src/x.ts']).anyOneWhy, '', '按面判的那一档不设这个字段');
});

// ── 八·二、值的左边界：紧贴标签的那个符号是连接符，不是终止符 ────────────────
test('T92 计数 21：分隔符/括号紧贴标签时是连接符，不是「这一段没写」', () => {
  // 2026-09-07 复核实测的误拦：`·` 是本仓自己的三段分隔符，却和 `（` `(` `[` 一起躺在终止符表里，
  // 于是下面这些写法全被判成缺段、当场拦下，而说明里白纸黑字写着 1942/1942。
  // 这与同日修掉的「左邻粘字误拦」是同一族：判据只顾着「读到这个字就收尾」，
  // 没分清它出现在值的哪一侧。修法不是往表里补几个字，是让位置本身说话。
  for (const msg of ['后端·1942/1942', '后端 · 1942/1942', '后端（1942/1942）', '后端 [1942/1942]', '后端|1942/1942', '后端，1942/1942']) {
    const seg = cc.parseSegments(msg).后端;
    assert.equal(seg.status, 'counts', `「${msg}」写着数字，不许判成没写`);
    assert.equal(seg.pass, 1942);
    assert.equal(seg.total, 1942);
    assert.equal(check(msg, ['apps/backend/src/a.ts']).ok, true, `「${msg}」必须放行`);
  }
  // 反面四条——判据只放宽了「值还没开始」那一侧，不许顺手放宽成「一路跳到底再说」：
  assert.equal(cc.parseSegments('收口：后端 ·').后端.status, 'absent', '连接符后什么都没有＝真没写');
  assert.equal(cc.parseSegments('收口：后端 · 引擎 5959/5959').后端.status, 'absent',
    '跳过连接符撞上另一段的标签＝这一段没写（绝不把下一段的数字算到这一段头上）');
  assert.equal(cc.parseSegments('本轮改动：后端\n前端 237/237').后端.status, 'absent',
    '换行不算连接符——否则判据会跨行去抓下一行，而下一行往往是另一段');
  assert.equal(cc.parseSegments('本轮改动：后端\n1942/1942').后端.status, 'absent', '同上：值写在下一行不算这一段写了');
});

// ── 八·三、「像 N/N」不等于「是 N/N」 ────────────────────────────────────────
test('T92 计数 22：N/N 打头还不够——日期形状与「通过数大于总数」都判格式不对', () => {
  // 旧写法只要前缀像 N/N 就收下：实测「后端 2026/09/07 上线收口」被读成 pass=2026／total=9 并放行，
  // 「后端 1942/1」pass>total 也放行。这两个数的定义就摆在那儿，读出来自相矛盾就不该收下。
  const date = cc.parseSegments('收口：后端 2026/09/07 上线收口').后端;
  assert.equal(date.status, 'malformed', '日期不是「通过数/总数」');
  assert.equal(date.why, 'looks-like-a-date');
  assert.equal(date.raw, '2026/09/07', '报错要把整串日期摆出来，别只摆被读走的前半截');
  const over = cc.parseSegments('收口：后端 1942/1').后端;
  assert.equal(over.status, 'malformed', '通过数比总数还大，读出来就是自相矛盾');
  assert.equal(over.why, 'pass-over-total');
  for (const msg of ['收口：后端 2026/09/07 上线收口', '收口：后端 1942/1']) {
    assert.equal(check(msg, ['apps/backend/src/a.ts']).ok, false, `「${msg}」不许当成写好了`);
  }
  // 反面：正常的 N/N 一条都不许被这两条新判据误伤（含 0/0 与 0/N 这两个边界）
  for (const [p, t] of [[0, 0], [0, 1942], [1, 1], [1942, 1942]] as const) {
    const seg = cc.parseSegments(`收口：后端 ${p}/${t}`).后端;
    assert.equal(seg.status, 'counts', `「后端 ${p}/${t}」是合法计数`);
    assert.equal(seg.pass, p);
    assert.equal(seg.total, t);
  }
  assert.equal(cc.parseSegments('收口：后端 1942/1942 全绿，别的没动').后端.status, 'counts', '数字后面跟着字照样认');
});

// ── 八·四、清单来自 HEAD^ 那一档 ──────────────────────────────────────────
test('T92 计数 23：清单来自 HEAD^ 时按两种解释的并集判（--amend 与 --allow-empty 分不开）', () => {
  const files = ['apps/backend/src/real.ts'];
  const fromParent = (msg: string) => cc.checkCommitCounts({ msg, files, gitState: null, filesFromParent: true });

  // --amend 那一侧：写上一笔那一面的段照样放行
  assert.equal(fromParent('改了点后端（改个错别字）：后端 1/1').ok, true);
  // 一段都不写：两种解释都不满足 → 照样拦（并集不是「怎么写都行」）
  const none = fromParent('只写一句话，不改任何文件');
  assert.equal(none.ok, false);
  assert.deepEqual(none.missing, ['后端'], '拦的时候还是点得出上一笔是哪个面');
  // --allow-empty 那一侧：这一笔真的什么都没改，判据却拿上一笔的文件当依据 → 上一版实测 exit=1。
  const other = fromParent('触发一次流水线：前端 1/1');
  assert.equal(other.ok, true, '什么都没改的提交写了一段就该放行——判据不许拿上一笔把这一笔堵死');
  assert.equal(other.parentFallback, true);
  assert.equal(other.warnings.some((w: string) => w.includes('HEAD^')), true, '并集救回来的这一次要如实说一句');

  // 秤砣：同一条说明、同一份清单，不标 filesFromParent 时必须照旧按面点名——
  // 并集只许在「清单说的是上一笔」这一档生效，不许漏进正常暂存那一档。
  const strict = cc.checkCommitCounts({ msg: '触发一次流水线：前端 1/1', files, gitState: null });
  assert.equal(strict.ok, false, '正常暂存的那一档一个字都不许放松');
  assert.deepEqual(strict.missing, ['后端']);
  assert.equal(strict.parentFallback, false);
});

// ── 九、README 写下的四条细则，逐条转成行为断言 ─────────────────────────────
test('T92 计数 20：README 四条细则各自有一条行为断言咬着（字面量闸只能证明那句话还在）', () => {
  // 细则一·按改动面裁剪
  assert.deepEqual(check('x', ['engine/a.py']).required, ['引擎']);
  assert.deepEqual(check('x', ['apps/frontend/a.vue']).required, ['前端']);
  assert.deepEqual(check('x', ['apps/backend/a.ts']).required, ['后端']);
  assert.deepEqual(check('x', ['scripts/a.mjs']).required, ['后端']);
  assert.equal(check('x', ['package.json']).mode, 'any-one');
  // 细则二·占位与 N/N
  assert.equal(check('引擎 —（本次没动引擎，未跑）', ['engine/a.py']).ok, true);
  assert.equal(check('后端 1942', ['apps/backend/a.ts']).ok, false);
  assert.equal(check('后端 约1900/1942', ['apps/backend/a.ts']).ok, false);
  assert.equal(check('后端 0/0', ['apps/backend/a.ts']).warnings.some((w: string) => w.includes('0/0')), true);
  // 细则三·两类免检
  assert.equal(check('x', ['docs/a.md', 'qa_reports/verify-x.json', 'logs/a.log', 'LICENSE']).exempt, true);
  assert.equal(check('x', ['docs/brand-words.txt']).exempt, false);
  assert.equal(check('x', ['apps/backend/a.ts'], { resuming: true, marker: 'MERGE_HEAD' }).exempt, true);
  // 细则四·README 广告的那一行整句，必须真能过闸
  assert.equal(check('收口（2026-09-07）：后端 1942/1942 · 引擎 5959/5959 · 前端 237/237',
    ['apps/backend/a.ts', 'engine/a.py', 'apps/frontend/a.vue']).ok, true, 'README 拿来当范例的那一行必须真能过闸');
});

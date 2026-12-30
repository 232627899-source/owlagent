#!/usr/bin/env node
// C26（2026-09-06）· Python 版本口径自洽闸。
//
// 病根：仓库里「引擎该用哪个 Python」这句话被抄在好几个地方，改一处漏几处。收口当天实测就有五处
// 互相打架（文档说一个数、pyproject 说另一个、运行器守卫第三个、运行器的报错文案第四个、CI 矩阵第五个），
// 其中「创建 venv 失败（请确认已安装 Python X+）」那句文案和它下面十几行的守卫**当场自相矛盾**。
//
// 判据形状是**默认拒绝**，不是「盯住已知的那四处」：
//   盯四处的写法今天就已经漏了第五处，明天有人在启动脚本、打包脚本、或另一句错误文案里再写一个
//   版本号，闸看不见。这里反过来——**扫描范围内凡是「同一行提到 python 且出现版本样式」的每一个
//   版本样式，都必须落在已登记的角色里**（硬地板 / 建议版本 / CI 矩阵 / 文档口径 / 举例 /
//   「它压根不是版本号」）；没登记的当场红并打印 文件:行:那个数。
//   前提写在下面「已知的口子」里：这条默认拒绝管的是**这个扫描范围内、这种行形状**，
//   不是「源码里任何地方的任何版本号」——别把它读成后者。
//
// 2026-09-07 返工：**版本号那半原来是个枚举窗口**。
//   老判据写的是 /3\.(9|1[0-9])/——只认 3.9~3.19。端到端实测：新建一份 scripts/zz-probe-py.mjs，
//   内容只有一句「启动检查：本机必须装 Python 3.8 以上才跑得起引擎」，闸打印「全仓扫到 26 处版本字样
//   … 各处口径自洽」并退 0，与不放这份文件时**一个数都不差**——它根本没看见。把 3.8 换成 3.12
//   立刻点名判红。而这道闸要防的就是「陈旧/自相矛盾的版本声明」，最常见的陈旧写法恰恰是低于地板的旧数。
//   闸自己的★默认拒绝反向自检当时只用 3.12（正好落在窗口内），所以它永远验不出这条。
//   现在版本号那半没有窗口了：**任何 `数字.数字`（可再带若干段）都算「版本样式」**，
//   要放行必须在 REGISTRY 里登记角色——角色可以是「它压根不是版本号」（IP / 耗时 / 容量 / 许可证名 /
//   第三方库版本），但那也得写成一条**看得见的、有形状判据的**登记，而不是让正则先替它筛一遍。
//
// 2026-09-07 第二轮返工：**扫描范围原来比它自称的小两截**，两截都没写在「已知的口子」里。
//   ① 非 ASCII 路径：`git ls-files` 没加 -z、也没设 core.quotepath=false（本机 core.quotepath
//      取不到值＝默认 true），中文路径回来的是 C 转义带引号的形态，path.extname() 拿到 `.md"` /
//      `.cmd"`，整份文件不在扫描范围。端到端实测：同一句「启动检查：本机必须装 Python 3.8 以上
//      才跑得起引擎」写进 ASCII 名文件当场红并点名；一字不改写进中文名文件，闸一个字都没看见。
//      本仓今天实测 10 条这样的被跟踪路径：两支启动器 .cmd、4 份中文名 .md、4 份 .docx。
//   ② 「是不是文本」是一份**扩展名名字清单**：.sh / .bash / .vbs / .lock 一律不扫，
//      而 engine/requirements.lock 就是 .lock。同样端到端实测过：.sh / .vbs 探针静默通过。
//   两条都是「名字表挡不住没想到的写法」的同一形状。现在文件清单走 scripts/repo-files.mjs
//   （-z + quotepath=false），「是不是文本」按形状认（开头一截有没有 NUL 字节）。
//
// 已知的口子（如实写明，别当成「覆盖了全集」）：
//   · 只看「同一行里既提到 python 又有版本样式」与文件名含 python 的文件——版本号和 python 三个词
//     被拆到相邻两行时看不见；
//   · 扫描范围是**版本控制里的源码**（见 SCOPE_NOTE），盘上的依赖树/产物/历史快照副本不在内；
//   · 二进制文件（形状判据：开头一截里有 NUL）不扫——.docx / 图片里的版本字样看不见；
//     单份超过 8MB 的文本也跳过（本仓没有这样的入库文本；真出现了会静默跳过，这里如实记着）；
//   · 登记里按**文件 + 行正则**的那几条是整行放行（那一行上的所有版本样式都算已登记）——
//     文件是点名的、行正则是具体的，但同一行里再混进一个别的版本号确实看不见。
//   这几条哪天成了真被利用的绕过口，往这里补，别改判据的方向。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitFiles, readTextFile } from './repo-files.mjs'; // 「仓库有哪些源码文件、哪些是文本」的唯一真源（-z + quotepath=false + 二进制按形状剔除）

const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 「版本样式」的判据：任意 `数字.数字`，可以再带若干段（3.11 / 3.10.11 / 127.0.0.1 都算一个 token）。
// **没有版本区间窗口**——窗口就是枚举，枚举之外的那个数（比如陈旧口径 3.8）会静默穿过。
// 前后不许再挨数字或点：整段一次吃完，不在 3.10.11 中间切出个 3.10 来重复计数。
const VERSION_TOKEN_SRC = String.raw`(?<![\d.])\d+\.\d+(?:\.\d+)*(?![\d.])`;
const VERSION_TOKEN_G = new RegExp(VERSION_TOKEN_SRC, 'g');
const VERSION_TOKEN = new RegExp(VERSION_TOKEN_SRC);
const PY_RE = /python/i;

// 扫描范围：git 认识的源码（已入库 + 未入库但没被忽略）。
// 为什么不是「盘上所有文件」：仓库根下还躺着依赖树（node_modules / .venv / 随包的本地引擎环境）、
// 构建产物、以及历史验收留下的**整份仓库快照副本**——那里面几千处 python 版本字样全是别人的代码，
// 把它们算进来这道闸每天都在红，且红的没有一条与本仓口径有关。
const SCOPE_NOTE = 'git 认识的**文本**源码（已入库 + 未入库未被忽略，二进制按形状剔除），'
  + '另加下面 EXTRA_FILES 里点名的被忽略文件';

// 确实承载口径、但**可能不在盘上**的文件：点名收进来。
// 2026-09-10（T151）起 .github/workflows/ 已解除忽略、随提交入库，正常情况下由 gitFiles 就能提供，
//   这里点名只是兜底（下面有去重）。留着这条名单的理由：打包验证目录、源码导出副本这类环境里
//   .github/ 整个不会带过去，那时 CI 矩阵这条腿在盘上就是不存在的——
//   那种情况**如实跳过这条腿**，不判红（照 regression-packaging.test.ts 对「本机 git 不可用」
//   那条腿的成例：如实跳过，不假装通过）。
const EXTRA_FILES = ['.github/workflows/verify.yml'];

// 机器写的留档不在扫描范围：qa_reports/verify-*.json 里的 "python": "3.10.11" 是**某次跑的实测记录**，
// 不是谁声明的口径；它由 verify.mjs 自动写、无人手改，把它当口径声明去比对没有意义。
// pip install . 生成的 build/egg-info 也是派生物：真实声明只读源码与 pyproject，不扫生成副本。
const SCOPE_EXCLUDE = [/^qa_reports\//, /^engine\/build\//, /^engine\/[^/]+\.egg-info\//];

const HANDOFF = '换机开发说明.md';
const UNIX_RUNTIMES = '发行工具/unix-runtimes.json';
const ANIMATION = '本地多模态/engines/animation3d/';

// 同一行可以同时有解释器、第三方库和工具版本。每组三个正则分别比对数值、左边和右边，
// 仍由 REGISTRY 按文件和单个 token 判断。同行出现的其它数字不会借用这一项。
function at(file, role, why, ...patterns) {
  return patterns.map(([self, left, right]) => ({ file, role, why, shape: { self, left, right } }));
}

/**
 * 已登记的角色。每一条＝「这个文件的这种行，谈的是哪个角色的版本号」。
 * 加一条就是一次**明摆着的**决定（在 diff 里看得见），而不是一个能吞掉任何东西的通配豁免。
 */
const REGISTRY = [
  ...at('README.md', 'doc-suggested', '中英文开发指南采用引擎建议版本，硬地板仍在环境要求中单独核验。',
    [/^3\.14$/, /Node\.js 24 LTS、npm 和 Python $/, /^，并确保/],
    [/^3\.14$/, /Node\.js 24 LTS, npm and Python $/, /^ and run the commands/]),
  ...at('docs/install.md', 'doc-suggested', '开发环境和离线依赖使用建议的解释器版本。',
    [/^3\.14$/, /建议 Node\.js 24 LTS 和标准版 CPython $/, /^。把 \x60OwlAgent-public-source\.zip\x60/],
    [/^3\.14$/, /使用 Windows x64 版 Node\.js 和 Python $/, /^，并安装 npm 和 Python 启动器。/],
    [/^3\.14$/, /离线配置需标准版 CPython $/, /^，把 \x60OwlAgent-public-linux-development-deps\.zip\x60/],
    [/^3\.14$/, /Use x64 Node\.js, x64 Python $/, /^ and the Python launcher\. Extract /],
    [/^3\.14$/, /For offline setup, use standard CPython $/, /^ and place \x60OwlAgent-public-linux-development-deps\.zip\x60/]),
  ...at('docs/verify.example.yml', 'ci-template', '公开验证模板的矩阵成员，最低版本和建议版本还需由矩阵校验覆盖。',
    [/^3\.(?:10|11|14)$/, /^\s*python: '$/, /^'\s*$/]),
  ...at('THIRD_PARTY_ASSETS.md', 'component-pin', '随包 Node.js 的标签、上游许可地址和许可文件名。',
    [/^24\.24\.0$/, /\[Node\.js $/, /^\]\(https:\/\/github\.com\/nodejs\/node\/blob\/v/],
    [/^24\.24\.0$/, /github\.com\/nodejs\/node\/blob\/v$/, /^\/LICENSE\)/],
    [/^24\.24\.0$/, /\(notices\/node-v$/, /^-LICENSE\.txt\)/]),
  ...at('notices/Dependency-sources.md', 'component-pin', 'Node.js 发行目录、压缩包和声明文件指向同一个随包版本。',
    [/^24\.24\.0$/, /\[Node\.js $/, /^ 源码与校验清单\]/],
    [/^24\.24\.0$/, /nodejs\.org\/dist\/v$/, /^\/(?:\)|node-v)/],
    [/^24\.24\.0$/, /\(node-v$/, /^-LICENSE\.txt\)/],
    [/^24\.24\.0$/, /nodejs\.org\/dist\/v24\.24\.0\/node-v$/, /^\.tar\.xz\)/]),
  ...at('notices/Dependency-sources.md', 'bundled', 'Windows 与 Unix 的 CPython 补丁版本和对应的源码文件。',
    [/^3\.14\.7$/, /Windows 样本为 \[CPython $/, /^\]\(https:\/\/www\.python\.org\/ftp\/python\/3\.14\.7\/\)/],
    [/^3\.14\.11$/, /Unix 锁定 \[CPython $/, /^\]\(https:\/\/www\.python\.org\/ftp\/python\/3\.14\.11\/\)/],
    [/^3\.14\.7$/, /\[CPython $/, /^ 源码压缩包\]\(https:\/\/www\.python\.org\/ftp\/python\/3\.14\.7\//],
    [/^3\.14\.11$/, /\[CPython $/, /^ 源码压缩包\]\(https:\/\/www\.python\.org\/ftp\/python\/3\.14\.11\//],
    [/^3\.14\.7$/, /\[CPython 3\.14\.7(?: 源码压缩包)?\]\(https:\/\/www\.python\.org\/ftp\/python\/$/, /^\/(?:\)|Python-3\.14\.7\.)/],
    [/^3\.14\.11$/, /\[CPython 3\.14\.11(?: 源码压缩包)?\]\(https:\/\/www\.python\.org\/ftp\/python\/$/, /^\/(?:\)|Python-3\.14\.11\.)/],
    [/^3\.14\.7$/, /\/ftp\/python\/3\.14\.7\/Python-$/, /^\.tar\.xz\)/],
    [/^3\.14\.11$/, /\/ftp\/python\/3\.14\.11\/Python-$/, /^\.tar\.xz\)/]),
  ...at('notices/Dependency-sources.md', 'doc-suggested', 'Unix 解释器标准库中的许可文件路径。',
    [/^3\.14$/, /runtime\/python\/lib\/python$/, /^\/LICENSE\.txt/]),
  ...at('notices/Dependency-sources.md', 'dependency-marker', '证书数据包的日期版本和文档处理库的发布版本。',
    [/^2026\.11\.20$/, /\[certifi $/, /^\]\(https:\/\/pypi\.org\/project\/certifi\//],
    [/^2026\.11\.20$/, /pypi\.org\/project\/certifi\/$/, /^\/#files\)/],
    [/^2026\.11\.20$/, /certifi-$/, /^\.tar\.gz/],
    [/^1\.2\.0$/, /pypi\.org\/project\/python-docx\/$/, /^\/#files\)/],
    [/^1\.2\.0$/, /python-docx\/1\.2\.0\/#files\) \| $/, /^ \| MIT \|/],
    [/^1\.0\.2$/, /pypi\.org\/project\/python-pptx\/$/, /^\/#files\)/],
    [/^1\.0\.2$/, /python-pptx\/1\.0\.2\/#files\) \| $/, /^ \| MIT \|/]),
  ...at('notices/Dependency-sources.md', 'license-id', '证书数据包使用的 MPL 许可标识。',
    [/^2\.0$/, /certifi\/2026\.11\.20\/#files\) 标明 MPL-$/, /^，源码归档名/]),
  {
    role: 'floor', file: 'engine/pyproject.toml', re: /^\s*requires-python\s*=\s*">=\s*(\d+\.\d+)/,
    why: '硬地板：引擎**能跑**的最低版本。这是真源，运行器守卫现读它，不另存副本。',
  },
  {
    role: 'floor-note', file: 'engine/pyproject.toml', re: /engine\/\.python-version/,
    why: '紧挨着地板的说明文字，指向「建议版本」那份真源，提醒两者别混为一谈。',
  },
  {
    role: 'suggested', file: 'engine/.python-version', re: /^\s*(\d+\.\d+)\s*$/,
    why: '建议/CI 使用的版本。这是真源；它**不是**硬拒版本，不符只 WARN。',
  },
  {
    role: 'doc', file: 'README.md', re: /^环境要求：/,
    why: '对外文档口径：必须同时说清「最低能跑到哪」与「官方验证的是哪个」。',
  },
  {
    role: 'verification-history', file: 'README.md', re: /^- \*\*最低版本有真实验收依据\*\*：/,
    why: '2026-10-24 的 Node.js 与 Python 多版本兼容实测记录：只描述历史测试事实，不替换环境要求与 CI 矩阵的现行口径。',
  },
  {
    role: 'dependency-marker', file: 'engine/pyproject.toml', re: /^\s*"(?:numpy|tomli|scipy|onnxruntime|Pillow|pillow-heif|reportlab)==\d+\.\d+(?:\.\d+)*;\s*python_version/,
    why: '按解释器版本选择依赖包的环境标记；包版本与标记都不是硬地板或随包版本声明。',
  },
  {
    role: 'dependency-marker', file: 'engine/requirements.lock', re: /^\s*(?:numpy|tomli|Pillow|pillow-heif|reportlab)==\d+\.\d+(?:\.\d+)*;\s*python_version/,
    why: '锁文件里的同类依赖环境标记；支持口径仍由 pyproject 的 requires-python 决定。',
  },
  {
    role: 'dependency-marker', file: 'engine/owlagent_engine/plugins/showcase_promo/requirements.txt', re: /^(?:numpy|scipy|Pillow|onnxruntime)==\d+\.\d+(?:\.\d+)*(?:;\s*python_version)?/,
    why: '示例插件按解释器版本选择的 Python 依赖包；这些包版本与解释器环境标记都不是 OwlAgent 的 Python 版本口径。',
  },
  {
    role: 'ci-matrix', file: '.github/workflows/verify.yml', re: /^\s*python:\s*(?:\[|['"]?\d)/,
    why: 'CI 跑的版本矩阵（兼容旧 inline 列表与 matrix.include 行），必须包含硬地板和建议版本。',
  },
  {
    role: 'ci-note', file: '.github/workflows/verify.yml', re: /^\s*#/,
    why: 'CI 文件头的说明文字。',
  },
  {
    role: 'history', file: 'README.md', re: /^- \*\*安装包里的 Python 升到最新的 \d/,
    why: 'README 每日升级记录（2026-09-24）：写的是那天把随包 Python 从哪一版换到哪一版——历史事实，不是现行口径（现行口径看「环境要求」那行与 engine/.python-version）。只认这一条的开头，别的升级记录照样要逐条登记。',
  },
  {
    role: 'example', file: 'docs/decisions.md', re: /带版本后缀的命令名/,
    why: '这里的版本号是「带版本后缀的命令名」这个概念的举例（谈的是 MCP 命令白名单的匹配规则），不是引擎版本口径。',
  },
  {
    role: 'example', glob: /^docs\/weekly\/\d{4}-W\d{2}\.md$/, re: /带版本后缀的命令名|起不来/,
    why: '周报由 decisions.md 生成、逐周一份，同上条的举例会原样出现在每一期里。',
  },
  {
    role: 'history', glob: /^docs\/weekly\/\d{4}-W\d{2}\.md$/, re: /^- \d{4}-\d{2}-\d{2} · `[0-9a-f]{7,40}` · /,
    why: '周报「本周完成」一栏逐条原样抄提交标题（日期 · 提交号 · 标题）：标题里提到的 Python 版本是那笔改动当时做了什么——历史事实，不是现行口径（现行口径看 README「环境要求」那行与 engine/.python-version）。只认这种「日期 · 提交号」开头的清单行，周报里别处出现版本号照样要逐条登记。',
  },
  {
    role: 'review', file: 'docs/全面代码审查与AI修复方案-2026-10-24.md', re: /./,
    why: '用户提供的审查与候选修复方案：版本号是现状分析、拟验证环境和第三方依赖版本，不是现行支持口径或 CI 承诺；实际硬地板与建议版本仍以 engine/pyproject.toml 和 engine/.python-version 为准。',
  },
  {
    role: 'not-version', file: 'engine/owlagent_engine/plugins/showcase_promo/engine/mix.py', re: /LUFS/,
    why: '这里的 15.5 是音频响度 LUFS 的目标值，不是 Python 版本号，也不改变引擎解释器要求。',
  },
  {
    role: 'not-version', file: 'scripts/python-version-gate.mjs', re: /音频响度|LUFS/,
    why: '这条登记解释的是示例模板 mix.py 的音频响度目标值，该音频参数与 Python 版本无关。',
  },
  // 本闸自己的测试：里面的版本号是**夹具素材**（造一份最小仓库、往里写各种口径组合，再看闸红不红），
  // 不是本仓的口径声明。逐行写正则在这里没有意义——夹具本来就要摆各式各样的写法，
  // 所以按**点名的文件**整份登记；范围是两个具名文件，不是「test 目录一律放行」那种能吞掉一切的通配。
  {
    role: 'fixture', file: 'apps/backend/test/unit/python-version-gate.test.ts', re: /./,
    why: '本闸的行为测试：文件里的版本号全是夹具素材（含故意造的违例），不是口径声明。',
  },
  {
    role: 'fixture', file: 'apps/backend/test/unit/engine-toolchain.test.ts', re: /./,
    why: '引擎工具链的行为测试：版本号是夹具 pyproject 与 meetsFloor 的入参，不是口径声明。',
  },
  {
    role: 'fixture', file: 'engine/tests/test_lock_markers.py', re: /python_version/,
    why: '依赖锁条件标记的行为测试：版本号是喂给判定函数的样本。',
  },
  {
    role: 'fixture', file: 'apps/backend/test/unit/engine-pids-mocked.test.ts', re: /-m owlagent_engine/,
    why: '认进程命令行的测试样本：带版本后缀的解释器名字也要认得出是引擎。',
  },
  {
    role: 'not-version', file: 'apps/backend/src/chat/animation-format.ts', re: /'5\.2', 'python', 'bin'/,
    why: '三维软件自带的目录名，不是引擎用的 Python 版本。',
  },
  {
    role: 'fixture', file: 'apps/backend/test/unit/animation-format.test.ts', re: /python3\.13|'5\.2'/,
    why: '假的三维软件目录，用来测能不能找到它自带的解释器。',
  },
  {
    role: 'fixture', file: 'apps/backend/test/headless-animation-format.mjs', re: /python3\.13/,
    why: '同上：界面用例里的假三维软件目录。',
  },
  {
    role: 'fixture', file: 'engine/tests/test_animation3d.py', re: /python3\.1\d/,
    why: '同上：引擎侧找三维软件的测试样本。',
  },
  {
    role: 'fixture', file: 'engine/tests/test_project20.py', re: /5\.2\/python\/bin\/python3\.13/,
    why: '同上：项目用例里的假三维软件目录。',
  },
  {
    role: 'component-pin', file: 'scripts/install-optional.mjs', re: /'--python-version', '3\.12'/,
    why: '语音组件自带独立的 Python，这里按那份解释器挑依赖包，与引擎用的版本无关。',
  },
  {
    role: 'component-pin', file: 'scripts/optional-sources.json', re: /cpython-3\.12\.\d+|engines\/asr-python\/lib\/python3\.12/,
    why: '同上：语音组件自带解释器的下载清单，每个文件都有校验值。',
  },
  ...at(UNIX_RUNTIMES, 'bundled', 'Mac 和 Linux 随包解释器，文件和地址须与清单、平台和建议版本一致。',
    [/^3\.14\.\d+$/, /["/]cpython-$/, /^(?:\+|%2B)\d{8}-/i]),
  {
    role: 'dependency-pin', file: '发行工具/unix-wheels.json', re: /"(?:url|file)": "[^"]+\.(?:whl|tar\.gz)"/,
    why: '安装包里 Python 依赖包的下载清单：都是包自己的版本号，由 requirements.lock 决定。',
  },
  {
    role: 'compatibility-note', file: 'engine/owlagent_engine/filewrite.py',
    re: /^# Python 3\.10 \/ 3\.11 尚无 isjunction。只看目录联接本身的标记，不跟随到目标。$/,
    why: '说明旧解释器为何需要目录联接兼容分支，两项都是曾缺少该接口的版本。',
  },
  ...at('engine/owlagent_engine/fsafety.py', 'compatibility-note', '说明正则实现兼容引擎最低支持版。',
    [/^3\.10$/, /避免含数千个重复词的行反复从头扫到尾。兼容 Python $/, /^。$/]),
  ...at('scripts/engine-python.mjs', 'not-version', '代跑命令的注释说的是 Windows PowerShell 的输出编码。',
    [/^5\.1$/, /给 PowerShell 用：直接代跑。把路径打印出去再让它读，$/, /^ 会按本机代码页解码，/]),
  {
    role: 'history', file: '发行工具/_build-package.ps1',
    re: /^#\s+版本号不写死（2026-09-24 随包 Python 3\.11\.9 → 3\.14\.7）：按运行时里那个 python3xx\.dll 认出版本，\._pth \/ 标准库压缩包跟着它的名字走；$/,
    why: '这次升级的日期和两个补丁版本是历史事实。Windows 打包脚本实际从运行时 DLL 识别解释器。',
  },
  {
    role: 'history', file: '发行工具/_verify-upgrade.ps1',
    re: /^#\s+版本号不写死（2026-09-24 随包 3\.11\.9 → 3\.14\.7）：认和 python3xx\.dll 同名的那份 \._pth；旧版本的 \._pth 必须已被镜像清掉（只许剩一份）。$/,
    why: '升级验收记录同一次版本变更，实际核对当前 DLL 对应的路径配置文件。',
  },
  ...at('发行工具/_build-package.ps1', 'not-version', '八步打包流程中的可选组件检查步骤号。',
    [/^4\.25$/, /^\s*Step "$/, /^\/8 核对可选渲染组件来源并按锁安装文档 Python 库"$/]),
  ...at(HANDOFF, 'verification-history', '移交时在 Windows 上实际验证的 Node.js、npm 和 Python 补丁版本。',
    [/^24\.15\.0$/, /^本次验证使用 Node\.js $/, /^、npm /],
    [/^11\.12\.1$/, /、npm $/, /^ 和 Python /],
    [/^3\.14\.7$/, / 和 Python $/, /^ x64。根项目要求 Node\.js /]),
  ...at(HANDOFF, 'node-floor', '根项目的 Node.js 最低要求，与引擎解释器分开。',
    [/^22\.19\.0$/, /根项目要求 Node\.js $/, /^ 或更高。/],
    [/^22\.19\.0$/, /以上的 Linux，Node\.js $/, /^ 以上，Python /]),
  ...at(HANDOFF, 'platform-floor', 'Linux 系统的 glibc 最低版本。',
    [/^2\.28$/, /^需要 macOS 14 或 glibc $/, /^ 以上的 Linux，Node\.js /]),
  ...at(HANDOFF, 'doc-floor', 'Mac 和 Linux 开发说明中的 Python 最低版本，须与 pyproject 一致。',
    [/^\d+\.\d+$/, /以上的 Linux，Node\.js \d+\.\d+\.\d+ 以上，Python $/, /^ 以上（建议 /]),
  ...at(HANDOFF, 'doc-suggested', '开发说明中的建议版本及 Windows 启动命令，须与引擎建议版本一致。',
    [/^\d+\.\d+$/, /以上，Python \d+\.\d+ 以上（建议 $/, /^）。/],
    [/^\d+\.\d+$/, /^py -$/, /^ -m venv engine\\\.venv$/],
    [/^\d+\.\d+$/, /^'@ \| py -$/, /^ -X utf8 -$/],
    [/^\d+\.\d+$/, /把第一行的 `py -$/, /^` 换成指向 Python /],
    [/^\d+\.\d+$/, /` 换成指向 Python $/, /^ 的 `python\.exe`。/],
    [/^\d+\.\d+$/, /将最后一行的 `py -$/, /^` 换成 `python`。/]),

  // 三维组件自带解释器。路径里的 Blender 目录、组件的 Python 与其依赖各自有独立版本。
  ...['app/jsf/common.py', 'lib/kit/paths.py', 'lib/kit/render.py'].flatMap((name) =>
    at(ANIMATION + name, 'component-path', '拼接 Blender 运行目录时用到的目录名。',
      [/^5\.2$/, /os\.path\.join\((?:RUNTIME|_RT), "blender", "$/, /^", "python", "bin", "python\.exe"\)/])),
  ...at(ANIMATION + 'app/jsfilm.py', 'component-path', '菜单命令示例中的 Blender 目录。',
    [/^5\.2$/, /^\s*runtime\\\\blender\\\\$/, /^\\\\python\\\\bin\\\\python\.exe app\\\\jsfilm\.py\s+menu$/]),
  ...at(ANIMATION + 'bundle.json', 'component-path', '组件清单内的 Blender 解释器路径。',
    [/^5\.2$/, /^\s*"python": "runtime\/blender\/$/, /^\/python\/bin\/python\.exe",/]),
  ...at(ANIMATION + 'docs/版本和来源.txt', 'component-pin', 'Blender 自带解释器的补丁版本及其扩展包对应的主次版本。',
    [/^3\.13\.13$/, /^Blender 自带的 Python $/, /^ 也在里面（runtime\\blender\\/],
    [/^3\.13$/, /从 PyPI 下载的 Windows 64 位、Python $/, /^ 用的安装包，解开放进 runtime\\pylib\\/]),
  ...at(ANIMATION + 'docs/版本和来源.txt', 'component-path', '组件许可说明中的 Blender 目录。',
    [/^5\.2$/, /也在里面（runtime\\blender\\$/, /^\\python\\），连同 numpy /]),
  ...at(ANIMATION + 'docs/版本和来源.txt', 'dependency-pin', '随 Blender 分发的第三方库及产品资料包依赖。',
    [/^2\.3\.4$/, /连同 numpy $/, /^、zstandard /],
    [/^0\.25\.0$/, /、zstandard $/, /^、requests /],
    [/^2\.32\.3$/, /、requests $/, /^ 等，各自的许可在 /],
    [/^6\.1\.3$/, /^lxml $/, /^\s+BSD-3-Clause\s+runtime\\pylib\\lxml-6\.1\.3\.dist-info\\/],
    [/^3\.3\.1$/, /^XlsxWriter $/, /^\s+BSD-2-Clause\s+runtime\\pylib\\xlsxwriter-3\.3\.1\.dist-info\\/]),
  ...at(ANIMATION + 'docs/给AI助手的说明.md', 'component-path', '命令示例里的 Blender 目录。',
    [/^5\.2$/, /等于用 `runtime\\blender\\$/, /^\\python\\bin\\python\.exe app\\jsfilm\.py`。/]),
  ...at(ANIMATION + 'docs/给AI助手的说明.md', 'component-pin', '免安装 Blender 的产品版本。',
    [/^5\.2\.1$/, /免安装的 Blender $/, /^、ffmpeg、字幕字体、Python 包/]),
  {
    role: 'not-version', file: ANIMATION + 'examples/影片/搬车机器人/qa_clip.py',
    re: /^# optional: python qa_clip\.py ped=0\.95x0\.60\s+-> the pedestrian is tested as a box of that length x width \(m\) instead of a 0\.56 m disc$/,
    why: '示例按米指定行人的矩形长宽和圆形尺寸。',
  },
  ...at(ANIMATION + 'examples/影片/搬车机器人/robot_part.py', 'component-pin', '机器人零件生成示例所用的 Blender 版本。',
    [/^5\.2$/, /^Blender $/, /^:\s+blender -b --factory-startup --python build_jsm3000a\.py /]),
  ...at(ANIMATION + 'examples/影片/搬车机器人_30秒短版/compose30.py', 'example', '合成和预览样片时使用的独立解释器。',
    [/^3\.13$/, /^python$/, /^ compose30\.py cn\|en (?:OUT\.mp4 TMPDIR|OUTDIR --preview )/]),
  ...at(ANIMATION + 'examples/影片/搬车机器人_30秒短版/mix30.py', 'example', '样片混音脚本的独立运行示例。',
    [/^3\.10$/, /^python mix30\.py VOICE\.wav MUSIC\.wav OUT_MIX\.wav OUT_MUSIC_ONLY\.wav\s+\(python $/, /^: numpy\)$/]),
  ...at(ANIMATION + 'examples/影片/潜伏顶升机器人/assemble.py', 'example', '单独合并样片数据时使用的解释器。',
    [/^3\.10$/, /data files \(plain Python $/, /^, no Blender\):$/]),
  ...at(ANIMATION + 'lib/kit/README.md', 'component-pin', '工具包适用的 Blender 版本。',
    [/^5\.2$/, /^Python package for Blender $/, /^ \(`from kit import /]),
  ...at(ANIMATION + 'lib/kit/README.md', 'component-path', '手动运行工具包时的 Blender 目录。',
    [/^5\.2$/, /By hand, with `runtime\\blender\\$/, /^\\python\\bin\\python\.exe` and$/]),
  ...at(ANIMATION + 'lib/kit/README.md', 'not-version', '预览参数指定的样片时间点。',
    [/^2\.5$/, /--out film\.mp4 \[--preview $/, /^,7 --outdir D\]/]),
  ...at(ANIMATION + 'lib/kit/__init__.py', 'component-pin', '工具包简介中的 Blender 版本。',
    [/^5\.2$/, /demo-film scene kit \(Blender $/, /^ \+ plain-Python tools\)/]),
  {
    role: 'example', file: 'scripts/engine-python.mjs', re: /大版本一升就自动拒跑/,
    why: 'meetsFloor 的注释在讲「按元组比」为什么必要，举的例子是一个高于地板的大版本，不是本仓口径。',
  },
  {
    role: 'example', file: 'scripts/run-engine-tests.mjs', re: /大版本一升就自动拒跑/,
    why: '同上：运行器守卫的注释在讲那条老式子的 bug，举的例子不是本仓口径。',
  },
  {
    role: 'self', file: 'scripts/python-version-gate.mjs', re: /^\s*(?:\/\/|\*|\/\*)/,
    why: '本闸自己的注释：里面的版本号是判据说明与复现记录，不是口径声明。'
      + '只放行注释行——真在代码里写死一个版本号（那才是新造一份口径）照样红。',
  },
  {
    role: 'example', file: 'engine/owlagent_engine/pptxgen.py', re: /角度值|进度弧/,
    why: '幻灯片进度弧的角度换算注释：那几个小数是角度系数与百分比阈值，与解释器版本无关。',
  },

  // ── 形状登记：这些 token **压根不是版本号**。判据贴着 token 自己长什么样，不是「这一行里有那个词」──
  // 为什么也要登记：判据已经改成「任意 数字.数字 都算版本样式」（去掉版本窗口那个枚举），
  // 于是 IP、耗时、容量、许可证名、第三方库版本会一并撞进来。把它们**当成角色写下来**，
  // 比在正则里偷偷筛掉强：每一条都写得出为什么、看得见、也测得动。
  {
    role: 'not-version-ipv4', anyFile: true, shape: { self: /^\d{1,3}(?:\.\d{1,3}){3}$/ },
    why: 'IPv4 地址（四段各 ≤3 位）。本机回环地址常与 PYTHONUTF8 之类的环境变量写在同一行。',
  },
  {
    role: 'not-version-duration', anyFile: true,
    shape: { self: /^\d+\.\d+$/, right: /^\s*(?:[-~]\s*\d+(?:\.\d+)?)?\s*(?:ms|s|秒)(?![A-Za-z])/ },
    why: '耗时（0.5s / 0.4-0.5s / 250ms）。判据是「紧跟着时间单位」，不是「这行提到了秒」。',
  },
  {
    role: 'not-version-size', anyFile: true,
    shape: { self: /^\d+\.\d+$/, right: /^\s*(?:[KMGTP]i?B|[KMGTP]B)(?![A-Za-z])/ },
    why: '容量（3.8GB）。同样贴着 token 判：紧跟着容量单位才算。',
  },
  {
    role: 'not-version-percent', anyFile: true, shape: { self: /^\d+\.\d+$/, right: /^\s*[%％]/ },
    why: '百分比（99.5%）。',
  },
  {
    role: 'not-version-section', anyFile: true,
    shape: { self: /^\d+(?:\.\d+)+$/, left: /第\s*$/, right: /^\s*[节章条款]/ },
    why: '文档章节号（「第 4.4 节」）。判据是左边一个「第」、右边一个「节/章/条/款」，两头都得对上。',
  },
  {
    role: 'lib-version', anyFile: true,
    // 两种紧贴形态都认：散文里的「python-xxx 1.2.0」，与依赖清单里的「python-docx==1.2.0」。
    // 后者是 2026-09-07 第二轮返工扩了扫描范围（.lock 原先整份不扫）才露出来的真实写法。
    shape: { left: /python-[a-z][a-z0-9_.-]*(?:\s+v?|\s*(?:===|==|>=|<=|~=|!=)\s*)$/i },
    why: '第三方 python 库的版本号（形如「python-xxx 1.2.0」或「python-docx==1.2.0」，库名紧贴在版本号左边）——'
      + '那是库的版本，不是解释器口径。判据是左边紧挨着一个 python-开头的包名（可带版本锁定符），不是包名清单。',
  },
  {
    role: 'spec-version', anyFile: true, shape: { left: /\bXML\s+$/ },
    why: 'XML 规范版本（XML 1.0），与解释器版本无关。',
  },
  {
    role: 'license-id', anyFile: true, shape: { left: /"licen[sc]e"\s*:\s*"[A-Za-z][A-Za-z0-9]*-$/ },
    why: '依赖锁文件里的许可证标识（形如 "license": "Python-2.0"）——那是许可证名带的版本，不是解释器版本。',
  },
];

function listScopeFiles(root) {
  // 文件清单走 scripts/repo-files.mjs 那份唯一真源：它带着 `-z` 与 `core.quotepath=false`
  // （两个开关各自都够修好转义，一起用的理由写在那边）。原先两个都没有，非 ASCII 路径回来的
  // 就是 C 转义带引号的形态，扩展名一并被引号带歪，整份文件从扫描范围里消失
  // （本仓今天实测 10 条这样的被跟踪路径：两支启动器 .cmd、4 份中文名 .md、4 份 .docx——
  // 启动器恰恰最容易写下「本机需要 Python 3.x」）。
  const files = gitFiles(root);
  if (!files) return null; // null ＝ 拿不到范围（git 不可用），由调用处如实跳过
  const kept = files.filter((f) => !SCOPE_EXCLUDE.some((re) => re.test(f)));
  for (const extra of EXTRA_FILES) {
    if (!kept.includes(extra) && fs.existsSync(path.join(root, extra))) kept.push(extra);
  }
  return kept;
}

/**
 * 收集所有「在谈 Python 版本」的出现点，**按 token 而不是按行**。
 * 一行里可能有好几个版本样式（`python: ['3.11', '3.12']`），逐个记下来才谈得上逐个登记。
 * tokens 里带 left/right（这个 token 左右紧挨着的原文），供形状登记做「它压根不是版本号」的判定。
 */
export function collectOccurrences(root = SELF_ROOT, files = null) {
  const list = files || listScopeFiles(root);
  if (!list) return null;
  const out = [];
  for (const rel of list) {
    // 「是不是文本」**按形状认**（开头一截里有没有 NUL 字节），不是一份扩展名清单：
    // 清单式判据实测漏掉 .sh / .bash / .vbs / .lock（engine/requirements.lock 就是 .lock），
    // 而那几种同样写得下一句「需要 Python X」。形状判据不必每加一种后缀就回来改一次名单。
    const text = readTextFile(root, rel);
    if (text === null) continue; // 二进制 / 读不到 / 超大：不是「通过」，只是没得看
    // 文件名里带 python 的（engine/.python-version），整份文件都算「在谈 python」——
    // 那份文件的内容只有一个光秃秃的版本号，行内不会再出现 python 三个字。
    const fileIsAboutPython = PY_RE.test(rel);
    text.split(/\r?\n/).forEach((line, i) => {
      // 移交说明的两条 Windows 启动命令只写了 py 和版本选择参数。
      const pyLauncher = rel === HANDOFF && /\bpy\s+-\d+\./.test(line);
      if (!fileIsAboutPython && !PY_RE.test(line) && !pyLauncher) return;
      const tokens = [];
      VERSION_TOKEN_G.lastIndex = 0;
      for (let m = VERSION_TOKEN_G.exec(line); m; m = VERSION_TOKEN_G.exec(line)) {
        tokens.push({ text: m[0], left: line.slice(0, m.index), right: line.slice(m.index + m[0].length) });
      }
      if (!tokens.length) return;
      out.push({ file: rel, line: i + 1, text: line.trim(), tokens });
    });
  }
  return out;
}

const scopeMatches = (entry, file) => (entry.anyFile ? true : entry.file ? entry.file === file : entry.glob.test(file));

/**
 * 一个 token 有没有被登记。两种登记形态：
 *   · **按文件 + 行正则**（`file`/`glob` + `re`）：这一行归某个角色，行上的版本样式都算已登记；
 *   · **按形状**（`shape`）：判据是这个 token 自己长什么样、左右紧挨着什么——
 *     `self` 比 token 本身，`left` 比它左边那截（以 $ 结尾），`right` 比它右边那截（以 ^ 开头）。
 *     形状登记必须**贴着 token 判**，不能只看「这一行里有没有出现某个词」：
 *     否则「Python 3.8 起冷启动省 0.5s」这种一行里既有陈旧口径又有耗时的写法会被整行放行。
 */
function matchToken(occ, token) {
  return REGISTRY.find((e) => {
    if (!scopeMatches(e, occ.file)) return false;
    if (e.shape) {
      const s = e.shape;
      if (s.self && !s.self.test(token.text)) return false;
      if (s.left && !s.left.test(token.left)) return false;
      if (s.right && !s.right.test(token.right)) return false;
      return !!(s.self || s.left || s.right);
    }
    return e.re.test(occ.text);
  });
}

/** 从一个已登记角色里抠出版本号（抠不出返回 null——抠不出就别声称比对过）。 */
function valueOf(root, entry) {
  try {
    const text = fs.readFileSync(path.join(root, entry.file), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = entry.re.exec(line);
      if (!m) continue;
      const v = VERSION_TOKEN.exec(line);
      if (v) return v[0];
    }
  } catch { /* 文件不在 */ }
  return null;
}

// Unix 清单把版本放在 python.version，字段本身没有出现 python，逐行扫描读不到它。
// 发行补丁号以清单为准。四个架构的文件和下载地址都必须与对应版本、构建批次及平台一致。
function checkUnixRuntimes(root, suggested, violations) {
  const manifest = path.join(root, UNIX_RUNTIMES);
  if (!fs.existsSync(manifest)) return;
  let py;
  try {
    py = JSON.parse(fs.readFileSync(manifest, 'utf8')).python;
  } catch {
    violations.push(UNIX_RUNTIMES + ' 不是可读取的 JSON 清单');
    return;
  }
  if (typeof py?.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(py.version) || !/^\d{8}$/.test(py.release || '')) {
    violations.push(UNIX_RUNTIMES + ' 缺少 Python 补丁版本或构建日期');
    return;
  }
  if (!py.version.startsWith(suggested + '.')) {
    violations.push(UNIX_RUNTIMES + ' 的 Python ' + py.version + ' 与建议版本 ' + suggested + ' 不一致');
  }
  const platforms = {
    'darwin-arm64': 'aarch64-apple-darwin',
    'darwin-x64': 'x86_64-apple-darwin',
    'linux-x64': 'x86_64-unknown-linux-gnu',
    'linux-arm64': 'aarch64-unknown-linux-gnu',
  };
  for (const [target, platform] of Object.entries(platforms)) {
    const item = py.targets?.[target];
    const name = 'cpython-' + py.version + '+' + py.release + '-' + platform + '-install_only_stripped.tar.gz';
    const suffix = '/' + py.release + '/' + name;
    if (item?.file !== name || typeof item.url !== 'string' || !item.url.replace(/%2B/ig, '+').endsWith(suffix)) {
      violations.push(UNIX_RUNTIMES + ' 的 ' + target + ' 文件名或下载地址与 Python 清单不一致，应为 ' + name);
    }
  }
}

export function checkVersionCoherence(root = SELF_ROOT) {
  const violations = [];
  const skipped = [];
  const occurrences = collectOccurrences(root);
  const handoffVersions = [];

  // ① 默认拒绝：每个出现点都必须落在已登记角色里。
  if (occurrences === null) {
    skipped.push('本机 git 不可用，跳过「全仓未登记出现点」这条腿（如实跳过，不假装通过）');
  } else {
    // 防空转：判据不是「扫到的条数够不够多」（那是个魔数，在最小仓库上必然误报），
    // 而是**三份真源有没有被这一趟真扫到**。扫描范围漂了 / 正则漂了 / 目录被裁剪了，
    // 都会让这三份从结果里消失——那时必须红在「空转」，而不是安安静静报「没有违例」。
    const mustSee = ['floor', 'suggested', 'doc']
      .map((r) => REGISTRY.find((e) => e.role === r).file)
      .filter((f) => fs.existsSync(path.join(root, f)));
    for (const f of mustSee) {
      if (!occurrences.some((o) => o.file === f)) {
        violations.push(`门禁空转：${f} 在盘上，这一趟却没从它里面扫到任何版本字样——范围或判据漂了，不是「没有违例」`);
      }
    }
    for (const occ of occurrences) {
      for (const token of occ.tokens) {
        const match = matchToken(occ, token);
        if (match) {
          if (match.role === 'doc-floor' || match.role === 'doc-suggested') {
            handoffVersions.push({ role: match.role, value: token.text, line: occ.line });
          }
          continue;
        }
        violations.push(`${occ.file}:${occ.line} 出现了 Python 版本口径「${token.text}」，却没有登记角色：${occ.text.slice(0, 120)}\n    每一处都得说清它是哪个角色（硬地板 / 建议版本 / CI 矩阵 / 文档口径 / 举例 / 「它压根不是版本号」）——往 scripts/python-version-gate.mjs 的 REGISTRY 里加一条并写明理由。`);
      }
    }
  }

  // ② 角色之间必须自洽。
  const floor = valueOf(root, REGISTRY.find((e) => e.role === 'floor'));
  const suggested = valueOf(root, REGISTRY.find((e) => e.role === 'suggested'));
  if (!floor) violations.push('读不到硬地板（engine/pyproject.toml 的 requires-python）——读不到就不能声称口径自洽');
  if (!suggested) violations.push('读不到建议版本（engine/.python-version）——读不到就不能声称口径自洽');
  if (floor && suggested) {
    const [fa, fb] = floor.split('.').map(Number);
    const [sa, sb] = suggested.split('.').map(Number);
    if (sa < fa || (sa === fa && sb < fb)) {
      violations.push(`建议版本 ${suggested} 低于硬地板 ${floor}——建议大家用一个连自己都声明不支持的版本，说不通`);
    }
    checkUnixRuntimes(root, suggested, violations);
    for (const { role, value, line } of handoffVersions) {
      const [label, expected] = role === 'doc-floor' ? ['硬地板', floor] : ['建议版本', suggested];
      if (value !== expected) violations.push(HANDOFF + ':' + line + ' 写的是 ' + value + '，与' + label + ' ' + expected + ' 不一致');
    }
    // 文档必须同时说清两件事：最低能跑到哪、官方验证的是哪个。
    let readme = '';
    try { readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8'); } catch { /* 下面统一判 */ }
    const envLine = readme.split(/\r?\n/).find((l) => /^环境要求：/.test(l)) || '';
    if (!envLine) violations.push('README.md 里找不到「环境要求：」那一行——文档口径这条腿没得比');
    else {
      if (/Python\s+(\d+\.\d+)\s*(?:及)?以上/.exec(envLine)?.[1] !== floor) violations.push(`README 的环境要求没写硬地板 ${floor}（现为「${envLine.trim()}」）——只写一个验证版本，读者会以为低版本不能用`);
      if (/官方验证版本\s+(\d+\.\d+)(?![\d.])/.exec(envLine)?.[1] !== suggested) violations.push(`README 的环境要求没写官方验证版本 ${suggested}（现为「${envLine.trim()}」）`);
    }
    // CI 矩阵：文件在才比（干净克隆上它不入库）。
    const ciRel = fs.existsSync(path.join(root, 'docs/verify.example.yml')) ? 'docs/verify.example.yml' : REGISTRY.find((e) => e.role === 'ci-matrix').file;
    if (!fs.existsSync(path.join(root, ciRel))) {
      skipped.push(`${ciRel} 不在盘上（打包验证目录/源码导出副本这类环境不带 .github/），跳过 CI 矩阵这条腿（如实跳过，不假装通过）`);
    } else {
      const ci = fs.readFileSync(path.join(root, ciRel), 'utf8');
      const rows = ci.split(/\r?\n/).map((line) => line.replace(/\s+#.*$/, '')).filter((l) => /^\s*python:\s*(?:\[|['"]?\d)/.test(l));
      const versions = rows.flatMap((row) => row.match(new RegExp(VERSION_TOKEN_SRC, 'g')) || []);
      const majorMinor = versions.map((v) => v.split('.').slice(0, 2).join('.'));
      const shown = rows.map((row) => row.trim()).join(' | ');
      if (!versions.length) violations.push(`${ciRel} 里找不到 python 版本矩阵（inline 列表或 matrix.include 的 python 行）`);
      else {
        if (!majorMinor.includes(floor)) violations.push(`CI 矩阵没跑硬地板 ${floor}（现为「${shown}」）——最低支持版不能被其他版本替代`);
        if (!majorMinor.includes(suggested)) violations.push(`CI 矩阵没跑建议版本 ${suggested}（现为「${shown}」）——建议版本没人真跑，等于没建议`);
      }
    }
  }
  return { violations, skipped, occurrences: occurrences || [], floor, suggested };
}

if (process.argv[1] && process.argv[1].endsWith('python-version-gate.mjs')) {
  const i = process.argv.indexOf('--root');
  const root = i >= 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : SELF_ROOT;
  const r = checkVersionCoherence(root);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.violations.length ? 1 : 0);
  }
  console.log(`[py-version] 硬地板 ${r.floor || '?'} · 建议版本 ${r.suggested || '?'} · 全仓扫到 ${r.occurrences.length} 处版本字样（范围：${SCOPE_NOTE}）`);
  for (const s of r.skipped) console.log(`[py-version] 跳过：${s}`);
  if (r.violations.length) {
    console.error('\n[py-version] 版本口径不自洽：\n  · ' + r.violations.join('\n  · '));
    process.exit(1);
  }
  console.log('[py-version] 各处口径自洽');
}

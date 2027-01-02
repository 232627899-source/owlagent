/**
 * 「这条消息是不是编程任务」自动识别——让对话窗口**自己认出编程活、自动切到编程模型链**，
 * 不另设入口（用户 2026-06-20：「通过大模型来自己识别是否是编程任务，如果是编程任务，自动进入编程模式」）。
 *
 * 纯函数、无副作用、无 I/O——最安全那一类；钉成门禁，谁日后改松/改滥当场红。
 *
 * 设计取向：高精度、宁稳勿滥。
 *  · 编程信号够明确才判 true：代码围栏(``` ) / 报错栈(Traceback…) / 明确的「写代码·调试·重构·改 bug」/
 *    编程语言+动作（用 Python 写个爬虫…）/ 代码文件名（xxx.py / xxx.ts…）。
 *  · 「写文章 / 报告 / PPT / 邮件 / 总结」这类**文档生成**即便带「写」字也绝不误判成编程——那是 make_document 的活，
 *    绝不能被编程链抢走（否则用户做 PPT/报告反而被切去 GLM/DeepSeek，体验受损）。
 *  · 即便误判，代价也低：编程链只是把强编程模型排前、用对值温度/开思考——对答案只增益、不损害；
 *    但仍按高精度设计，绝不把闲聊/翻译/资料整理硬塞进编程链。
 *
 * 与引擎/前端的关系：本函数只决定**下发哪条模型链**（编程链 vs 对话链）。识别为编程 → 后端改用
 * buildCodingProviders（强编程模型排前 + 各家编程参数）；否则照旧走对话链。全程在对话窗口内、用户无感。
 */

import { routingZh } from './routing-zh.js';

/** 文档生成宾语：这些是「写」的对象时＝文档活、不是编程（即便含「写」）。绝不让做文档被切去编程链。 */
const DOC_NOUN =
  /(文章|报告|方案|计划书|策划|文案|稿子?|总结|纪要|简历|邮件|短信|通知|公告|致辞|演讲稿|发言稿|作文|论文|小说|故事|剧本|台词|诗|歌词|说明书|手册|白皮书|宣传册|画册|PPT|幻灯片|演示文稿|简报|新闻稿|软文|标题|提纲)/i;

/** 编程语言 / 框架 / 技术名（强编程指示词，但需配动作或「怎么/如何」才判编程，单独出现可能只是闲聊）。 */
const LANG =
  /(python|java(script)?|typescript|node\.?js|golang|\bgo语言\b|rust|c\+\+|c#|\.net|php|ruby|kotlin|swift|scala|perl|bash|shell|powershell|\bsql\b|html|css|react|vue|angular|svelte|django|flask|fastapi|spring|express|next\.?js|nest\.?js|tailwind|webpack|vite|docker|kubernetes|k8s|nginx|redis|mongodb|mysql|postgre|sqlite|pandas|numpy|tensorflow|pytorch)/i;

/** 明确的「编程动作/名词」——出现即判编程（不依赖语言名）。 */
const CODE_TASK =
  /(编程|写代码|敲代码|码代码|写(一个|一段|个|段|套)?(代码|程序|脚本|函数|方法|类|接口|组件|模块|算法|爬虫|sql|查询语句|正则|存储过程|api)|调试|debug|断点|重构|refactor|代码审查|(?:审查|修改|检查|重写)(?:这段|这份|一下)?代码|code\s*review|单元测试|unit\s*test|写测试|测试用例|编译|compile|报错|报这个错|这个错误|抛(出)?异常|报异常|exception|traceback|stack\s*trace|栈溢出|内存泄漏|空指针|跑不起来|运行不了|跑不通|编不过|编译不过|语法错误|syntax\s*error|改\s*bug|修\s*bug|解\s*bug|debug一下|fix\s*(the\s*)?bug|实现(这个|一个|个)?(功能|需求|接口|算法|逻辑)|push代码|提交代码|git\s*(commit|push|pull|merge|rebase|clone|diff|status|checkout)|正则表达式|regex|接口文档(里|的)?字段|调用接口|对接接口)/i;

/** 动作动词（配合语言名才判编程：写 Python 脚本 / Python 怎么读取 Excel…）。 */
const CODE_ACTION =
  /(写|改|调试?|实现|运行|跑|部署|优化|配置|搭建|连接|报错|安装|升级|集成|对接|封装|调用|读取|解析|处理|抓取|爬取|遍历|排序|序列化|导出|导入|查询|连库|建表|迁移|怎么(用|写|做|实现|读|取|连|跑|调)|如何(用|写|实现|读|取|连))/;

/**
 * 强信号：代码围栏 / 报错栈 / 代码文件名 —— 出现即强判编程，**盖过**「写文章」类文档负面词。
 * 文件扩展名只取**无歧义的代码后缀**（不含 .json/.html/.css/.yaml 这类太常见、易把"发我 data.json"误判）。
 */
const STRONG =
  /(Traceback \(most recent call last\)|File ".*", line \d+|Exception in thread|\bat [\w.$]+\([\w.$]+:\d+\)|\b[\w-]+\.(py|pyw|js|mjs|cjs|ts|tsx|jsx|java|go|rs|cpp|cc|cxx|hpp|hxx|cs|php|rb|kt|kts|swift|sql|sh|bat|ps1|vue)\b)/im;

/** 一行像不像代码：行尾分号 / 花括号、关键字开头、箭头函数、调用或定义、赋值、报错行。 */
const CODE_LINE =
  /[;{}]\s*$|^\s*(def|class|function|const|let|var|import|from|return|if|elif|else|for|while|try|catch|except|public|private|protected|static|package|#include|using|select|insert|update|delete|create|alter|echo|cd|npm|pip|git)\b|=>|^\s*[\w.$]+\s*\(.*\)\s*[:;{]?\s*$|^\s*[\w.$[\]]+\s*[+\-*/]?=\s*\S|Traceback|^\s*at\s+[\w.$]+\(|^\s*File ".*", line \d+/i;

/**
 * 围栏里装的是不是代码（2026-09-27 两份自检：用 ``` 包了一段中文输出模板就被判成编程任务——换了模型链、附上编程 / 视频 / PPT 规则、
 * 回复下面冒出编程按钮）：带了语言标记（```python）、或三成以上的行像代码才算；包着中文模板、清单、输出样例的不算。
 */
function fenceHasCode(t: string): boolean {
  const re = /(```|~~~)([^\n`~]*)\n([\s\S]*?)(?:\1|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(t))) {
    const lang = m[2].trim().toLowerCase();
    if (lang && /^[a-z0-9+#._-]{1,20}$/.test(lang) && !/^(text|txt|plain|plaintext|markdown|md)$/.test(lang)) return true;
    const lines = m[3].split('\n').filter((l) => l.trim());
    if (lines.length && lines.filter((l) => CODE_LINE.test(l)).length / lines.length >= 0.3) return true;
  }
  return false;
}

export interface CodingIntent {
  /** 是否编程任务（true ⇒ 后端改用编程链 buildCodingProviders）。 */
  coding: boolean;
  /** 命中的信号名（供日志/透明提示用；绝不写进发给模型的提示语）。 */
  signal: string;
}

/**
 * 判定一条用户消息是不是「编程任务」。纯函数。
 * 优先级：强信号(代码块/报错栈/代码文件名) > 明确编程动作 > 语言名+动作（且非文档宾语）。
 */
export function classifyCodingTask(text: string | null | undefined): CodingIntent {
  const t = routingZh((text || '').trim());
  if (!t) return { coding: false, signal: '' };

  // 1) 强信号：代码围栏 / 报错栈 / 代码文件名 → 直接编程（盖过文档负面词，因为贴了代码/报错就是来调代码的）。
  if (STRONG.test(t) || fenceHasCode(t)) return { coding: true, signal: 'code-block-or-trace' };

  // 2) 明确编程动作/名词（写代码·调试·重构·改 bug·git…）→ 编程。
  if (CODE_TASK.test(t)) return { coding: true, signal: 'coding-verb' };

  // 3) 编程语言/框架 + 动作 → 编程；但若宾语是「文档」且无明确代码名词 → 是做文档、不是编程。
  if (LANG.test(t) && CODE_ACTION.test(t)) {
    const hasCodeNoun = /(代码|程序|脚本|函数|接口|组件|模块|算法|爬虫|api|sql|查询|数据库|表)/i.test(t);
    if (DOC_NOUN.test(t) && !hasCodeNoun) return { coding: false, signal: 'doc-gen' };
    return { coding: true, signal: 'lang+action' };
  }

  return { coding: false, signal: '' };
}

/** 便捷布尔版：这条消息是不是编程任务。 */
export function isCodingTask(text: string | null | undefined): boolean {
  return classifyCodingTask(text).coding;
}

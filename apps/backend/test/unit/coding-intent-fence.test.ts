// 用 ``` 包一段中文模板不再被当成编程任务（2026-09-27 两份自检：一条办公请求里用 ``` 包了个中文输出模板，就被判成编程——
//   换了模型链、附上编程规则、回复下面冒出「预览项目 / 断点续做」这类编程按钮）。钉死：
//   ① 围栏里是中文模板 / 清单 / 输出样例、或标了 text / markdown → 不算；
//   ② 带语言标记（```python / ```js）、没标记但三成以上的行像代码 → 算；
//   ③ 报错栈、代码文件名这些强信号照旧（围栏外也算）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyCodingTask } from '../../src/core/coding-intent.js';

const FENCE = '```';

test('围栏里是中文模板 / 清单 / 输出样例，或标了 text / markdown → 不是编程任务', () => {
  const cases = [
    `帮我按下面的格式出一份周报：\n${FENCE}\n【本周完成】\n1. ……\n【下周计划】\n1. ……\n${FENCE}`,
    `对话里只回三行：\n${FENCE}\n已生成：《标题》\n要点：一句话\n下载卡片在上方\n${FENCE}`,
    `${FENCE}markdown\n# 标题\n- 要点一\n- 要点二\n${FENCE}\n照这个写一份`,
    `${FENCE}text\n客户：张总\n需求：报价单\n${FENCE}`,
  ];
  for (const t of cases) assert.equal(classifyCodingTask(t).coding, false, t.slice(0, 40));
});

test('带语言标记、或内容像代码的围栏 → 编程任务；报错栈与代码文件名照旧', () => {
  const cases = [
    `${FENCE}python\nprint("hi")\n${FENCE}`,
    `${FENCE}js\nconst a = 1;\n${FENCE}`,
    `这段为啥不对\n${FENCE}\ndef total(rows):\n    s = 0\n    for r in rows:\n        s += r\n    return s\n${FENCE}`,
    `${FENCE}\nSELECT name FROM users WHERE id = 1;\n${FENCE}`,
    '运行时报错 Traceback (most recent call last)',
    '帮我看看 main.py 哪里有问题',
  ];
  for (const t of cases) {
    const r = classifyCodingTask(t);
    assert.equal(r.coding, true, t.slice(0, 40));
    assert.equal(r.signal, 'code-block-or-trace', t.slice(0, 40));
  }
});

test('繁體程式設計會選編程鏈，製作簡報和報告仍走一般對話', () => {
  for (const text of ['請審查程式碼', '用 Python 讀取這份資料', '重構模組並執行單元測試', '請寫一個函式', '請幫我除錯']) {
    assert.equal(classifyCodingTask(text).coding, true, text);
  }
  for (const text of ['請用三頁簡報介紹 Python', '寫一份關於 Java 的報告', '請製作一份試算表']) {
    assert.equal(classifyCodingTask(text).coding, false, text);
  }
});

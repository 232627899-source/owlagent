#!/usr/bin/env node
// 回归用例会写入并清理临时附件，禁止继承服务实际使用的独立附件卷。
delete process.env.OWLAGENT_FILES_ROOT;
// npm 会把额外参数放在最后。Node 遇到第一个文件名就结束选项解析，须把并发数放在所有 glob 之前。
import { testConcurrencyArgs } from './test-concurrency.mjs';

let [, concurrency = '--test-concurrency=8'] = testConcurrencyArgs();
const args = [];
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === '--test-concurrency' || arg.startsWith('--test-concurrency=')) {
    const value = arg === '--test-concurrency' ? process.argv[++i] : arg.slice('--test-concurrency='.length);
    const [, option] = testConcurrencyArgs({ OWLAGENT_TEST_CONCURRENCY: value });
    if (!option) throw new Error('--test-concurrency 缺少数值');
    concurrency = option;
  } else {
    args.push(arg);
  }
}
process.argv.splice(2, process.argv.length - 2, '--test', concurrency, ...args);
await import('tsx/cli');

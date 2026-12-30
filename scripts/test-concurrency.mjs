export function testConcurrencyArgs(env = process.env) {
  const raw = String(env.OWLAGENT_TEST_CONCURRENCY ?? '').trim();
  if (!raw) return [];
  const concurrency = Number(raw);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new Error('OWLAGENT_TEST_CONCURRENCY 必须是 1–32 的整数；只调整测试资源，不跳过用例');
  }
  return ['--', `--test-concurrency=${concurrency}`];
}

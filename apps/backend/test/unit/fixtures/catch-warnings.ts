/** 跑 fn 的这段时间里日志打出的警告和错误，逐行收起来（不往终端打）。日志器把这两级写到标准错误。 */
export async function catchWarnings(fn: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const real = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => lines.push(String(chunk)) > 0) as typeof process.stderr.write;
  try {
    await fn();
  } finally {
    process.stderr.write = real;
  }
  return lines;
}

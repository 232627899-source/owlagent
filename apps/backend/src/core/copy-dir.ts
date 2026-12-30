import fs from 'node:fs';
import path from 'node:path';

/** Node 22.19 在 Windows 下同步递归 cp 会异常退出；按默认覆盖语义逐层复制真实文件。 */
export function copyDirSync(source: string, destination: string): void {
  if (!fs.statSync(source).isDirectory()) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
    return;
  }
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    copyDirSync(path.join(source, entry.name), path.join(destination, entry.name));
  }
}

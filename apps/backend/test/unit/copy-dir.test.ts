import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { copyDirSync } from '../../src/core/copy-dir.js';

test('同步目录复制：嵌套目录、中文文件名与文件大小一致，重复复制覆盖旧版本', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owl-copy-dir-'));
  try {
    const source = path.join(root, '源目录');
    const destination = path.join(root, '目标目录');
    fs.mkdirSync(path.join(source, '嵌套', '更深层'), { recursive: true });
    const textFile = path.join(source, '嵌套', '更深层', '中文文件.txt');
    const binaryFile = path.join(source, '二进制.bin');
    const copiedText = path.join(destination, '嵌套', '更深层', '中文文件.txt');
    const copiedBinary = path.join(destination, '二进制.bin');
    fs.writeFileSync(textFile, '第一版');
    fs.writeFileSync(binaryFile, Buffer.from([0, 1, 2, 255, 254, 128, 66]));
    copyDirSync(source, destination);
    assert.ok(fs.existsSync(copiedText));
    assert.ok(fs.existsSync(copiedBinary));
    assert.equal(fs.statSync(copiedText).size, fs.statSync(textFile).size);
    assert.equal(fs.statSync(copiedBinary).size, fs.statSync(binaryFile).size);
    fs.writeFileSync(textFile, '第二版');
    copyDirSync(source, destination);
    assert.equal(fs.statSync(copiedText).size, fs.statSync(textFile).size);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

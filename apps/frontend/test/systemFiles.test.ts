import test from 'node:test';
import assert from 'node:assert/strict';
import { withoutSystemFiles } from '../src/utils/systemFiles';

test('选文件夹：系统元数据不算资料，普通文件一个不少', () => {
  const f = (webkitRelativePath: string) => ({ name: webkitRelativePath.split('/').pop()!, webkitRelativePath });
  const kept = ['资料/报告.docx', '资料/.env.example', '资料/_草稿.docx', '资料/子/desktop.ini.txt'].map(f);
  const junk = ['资料/._报告.docx', '资料/.DS_Store', '资料/__MACOSX/报告.docx', '资料/Thumbs.db', '资料/子/Desktop.ini'].map(f);
  assert.deepEqual(withoutSystemFiles([...junk, ...kept]), kept);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileTypeClass, fileTypeIcon, fileTypeLabel } from '../src/utils/toolicons';
import { fileGlyph } from '../src/components/chat/glyphs';
import { ICONS } from '../src/utils/icons';

const officeCases = [
  {
    extension: 'docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    icon: ICONS.files,
    label: 'Word 文档',
    className: 'doc',
  },
  {
    extension: 'xlsx',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    icon: ICONS.chart,
    label: 'Excel 表格',
    className: 'xls',
  },
  {
    extension: 'pptx',
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    icon: ICONS.slides,
    label: '演示文稿',
    className: 'ppt',
  },
] as const;

for (const item of officeCases) {
  test(`Office 文件类型：${item.extension} 的图标、名称和样式一致`, () => {
    const name = `合成样品.${item.extension}`;
    assert.equal(fileTypeIcon(item.mime, name), item.icon);
    assert.equal(fileTypeLabel(item.mime, name), item.label);
    assert.equal(fileTypeClass(item.mime, name), item.className);
  });
}

test('Office 文件类型：MIME 缺省时仍按扩展名识别，CSV 不误判为 Word', () => {
  for (const item of officeCases) {
    const name = `合成样品.${item.extension.toUpperCase()}`;
    assert.equal(fileTypeIcon(undefined, name), item.icon);
    assert.equal(fileTypeLabel(undefined, name), item.label);
    assert.equal(fileTypeClass(undefined, name), item.className);
  }
  assert.equal(fileTypeIcon('text/csv', '合成样品.csv'), ICONS.chart);
  assert.equal(fileTypeLabel('text/csv', '合成样品.csv'), 'Excel 表格');
  assert.equal(fileTypeClass('text/csv', '合成样品.csv'), 'xls');
});

test('文件图标：三种 Office 文件图形不同，对话附件和外部通道的文件卡用同一枚，文件名混不进图形', () => {
  assert.equal(new Set(officeCases.map((item) => item.icon)).size, officeCases.length);
  for (const [mime, name] of [...officeCases.map((item) => [item.mime, `合成样品.${item.extension}`]), ['application/pdf', '合成样品.pdf'],
    ['audio/mpeg', '合成样品.mp3'], ['video/mp4', '合成样品.mp4'], ['application/zip', '合成样品.zip'], ['', '合成样品.xyz']]) {
    assert.equal(fileGlyph(mime, name), fileTypeIcon(mime, name), name);
  }
  const drawn = new Set(Object.values(ICONS));
  for (const bad of ['<img src=x onerror=alert(1)>.pdf', '"><svg onload=alert(1)>.xlsx', 'constructor']) {
    assert.ok(drawn.has(fileTypeIcon('', bad)) && drawn.has(fileGlyph('', bad)), bad);
  }
});

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { parse } from 'vue/compiler-sfc';

const root = path.resolve(import.meta.dirname, '..');
const publicFonts = path.join(root, 'public', 'fonts');

function properties(block: string) {
  return Object.fromEntries([...block.matchAll(/([\w-]+):\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
}

test('界面、幻灯片和字幕预览复用同一份思源可变字体，正文默认 Light；苹果设备用系统字体', () => {
  const css = readFileSync(path.join(root, 'src/styles/theme.css'), 'utf8');
  const studio = parse(readFileSync(path.join(root, 'src/components/studio/StudioPreview.vue'), 'utf8'));
  const styles = [css, ...studio.descriptor.styles.map(style => style.content)].join('\n');
  const fonts = Array.from(styles.matchAll(/@font-face\s*\{([^}]+)\}/g), m => properties(m[1]));
  const family = (value: string) => value.split(',')[0].replace(/['"]/g, '').trim();
  const tokens = properties(css.match(/:root\s*\{([^}]+)\}/)?.[1] ?? '');
  const body = properties(css.match(/\bbody\s*\{([^}]+)\}/)?.[1] ?? '');
  const resolve = (value: string) => tokens[value.replace(/^var\((--[\w-]+)\)$/, '$1')] ?? value;
  // 苹果设备换成系统字体、常规字重，思源黑体仍排在苹方后面兜底。
  const apple = properties(css.match(/:root\[data-ui='apple'\]\s*\{([^}]+)\}/)?.[1] ?? '');
  const appleStack = (apple['--ui-font'] ?? '').split(',').map(family);
  assert.deepEqual([
    family(resolve(body['font-family'])), resolve(body['font-weight']),
    appleStack[0], appleStack.filter(name => /PingFang|Source Han/.test(name)), apple['--ui-weight'],
  ], ['Source Han Sans CN', '300', '-apple-system', ['PingFang SC', 'Source Han Sans CN'], '400']);
  const files = fonts.map(face => [
    family(face['font-family']), face['font-weight'], face.src.match(/url\(['"]?([^'")]+)/)?.[1],
  ]).sort();
  assert.deepEqual(files, ['Noto Sans SC Light', 'OwlSubtitle', 'Source Han Sans CN'].map(name =>
    [name, '250 900', '/fonts/SourceHanSansCN-VF.woff2']));
  assert.ok(existsSync(path.join(publicFonts, 'SourceHanSansCN-VF.woff2')));
  assert.ok(existsSync(path.join(publicFonts, 'SourceHanSans-OFL.txt')));
  for (const old of ['NotoSansSC-VF.woff2', 'NotoSansSC-Light.ttf', 'NotoSansSC-Bold.ttf', 'NotoSansSC-Regular.ttf']) {
    assert.equal(existsSync(path.join(publicFonts, old)), false);
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importGroups, matchesBatch, scanDocuments, selectRows, type BatchRow } from '../src/utils/knowledgeBatch';

const file = (path: string, text: string) => Object.assign(new File([text], path.split('/').pop()!), { webkitRelativePath: path });
const read = (item: File) => item.text();
const signal = new AbortController().signal;

test('子目录与同名文件分开保存，按标题与正文判重，不覆盖原稿', async () => {
  const paths = ['甲/a.md', '乙/A.txt', '丙/a.txt', '丁/A.md'];
  const values = ['原稿','新稿','新稿','第三稿'];
  const progress: number[] = [];
  const rows = await scanDocuments(paths.map((path, i) => file(path, values[i])),
    [{ title: 'a', content: '原稿' }], read, signal, n => progress.push(n));
  assert.deepEqual(rows.map(row => !!row.blocked), [true, false, true, false]);
  assert.deepEqual(progress, [1,2,3,4]);
  assert.equal(rows[1].source, paths[1]);
  assert.match(rows[1].note!, /另存/);
  assert.deepEqual([...importGroups(rows)].flat().map(row => row.content), ['新稿', '第三稿']);
});

test('不支持、加密、空文件和超限都会逐一报告，不影响后续文档', async () => {
  const rows = await scanDocuments(['a.bin','b.pdf','c.md','d.txt','e.txt','f.txt'].map(name => file(name, name === 'c.md' ? '' : '正文')), [], async f => {
    if (f.name === 'a.bin') return null;
    if (f.name === 'b.pdf') throw Object.assign(new Error(), { name: 'PasswordException' });
    if (f.name === 'd.txt') return '字'.repeat(2000001);
    if (f.name === 'e.txt') return '  ';
    return f.text();
  }, signal, () => {});
  assert.deepEqual(rows.map(row => row.blocked), ['暂不支持此格式','文档需要密码','空文件','超过 2000000 字符，请拆分','未提取到文字',undefined]);
  assert.deepEqual([...selectRows(new Set(), rows, true)], ['5']);
});

test('按文件夹筛选后全选和取消只作用于筛选结果', () => {
  const rows = ['设备/演示/ABC.txt','培训/演示/01.md','设备/培训/02.pdf'].map((source,i) => ({id:String(i),title:'文件',source}));
  const visible = rows.filter(row => matchesBatch(row,'设备/'));
  const selected = selectRows(new Set(['1']), visible, true);
  assert.equal(selected.size, 3);
  assert.deepEqual([...selectRows(selected, visible, false)], ['1']);
  assert.equal(selected.size, 3);
  assert.ok(matchesBatch(rows[0],' abc '));
});

test('分批限制按字节数生效，单份文档不拆开，百份之后续传', () => {
  const row: BatchRow = { id: '1', title: '说明', source: '资料/a.txt', content: '文'.repeat(100) };
  assert.equal([...importGroups([row, row], 500)].length, 2);
  assert.deepEqual([...importGroups(Array(201).fill(row))].map(x => x.length), [100, 100, 1]);
});

test('退出扫描后不再读取下一份文件，也不加入迟到的结果', async () => {
  const ctl = new AbortController();
  let reads = 0;
  const rows = await scanDocuments([file('a.txt','甲'),file('b.txt','乙')], [], async () => {
    reads++; ctl.abort(); return '迟到的正文';
  }, ctl.signal, () => {});
  assert.equal(reads, 1);
  assert.deepEqual(rows, []);
});

test('超长目录保留来源两端，标题没有残缺的 Unicode 字符，Office 临时文件不读取', async () => {
  const path = '现场资料/' + '样机/'.repeat(70) + '文'.repeat(39) + '📋' + '字'.repeat(90) + '手册.txt';
  let reads = 0;
  const rows = await scanDocuments([file(path,'说明'),file('设备/~$开箱.docx','占位')], [], async f => {
    reads++;
    return f.text();
  }, signal, () => {});
  assert.equal(reads, 1);
  assert.equal(rows[1].blocked, '临时文件');
  assert.ok(rows[0].title.length <= 120 && rows[0].source.length <= 200);
  assert.match(rows[0].source, /^现场资料.*….*手册.txt$/);
  assert.equal(new TextDecoder().decode(new TextEncoder().encode(rows[0].title)),rows[0].title);
});

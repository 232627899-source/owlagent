/* 离线回归测试：多图角色标签的前端半（T123-c）——图片进 images 时文件名当场就丢了，
   引擎因此分不清哪张是 LOGO（传「背景图+LOGO」会把背景图贴到海报左上角）。这里钉死三件事：
     ① chatSend 发出的用户消息带一条与 images **同下标**的 imageNames，且没有图片时不带这个字段（载荷保持干净）；
     ② 两处 history 组装（首发 + 重试）都把 imageNames 一起发给后端——重试一次绝不掉角色；
     ③ imageNames 随消息**落盘 + 深拷贝**（serializeConv / cloneMessages）——刷新后重发仍分得清哪张是哪张
        （这正是本仓库反复踩过的「类型注释写了持久化、却漏存漏拷」那个坑）。
   ①② 走源码文本门禁（chatSend.ts 是重依赖组合式、离线跑不起来），③ 走真调用。 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serializeConv, cloneMessages, type Conversation, type ViewMessage } from '../src/utils/conversation';

let ok = true;
function check(name: string, cond: boolean): void {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'src', 'utils', 'chatSend.ts'), 'utf8');

// ① 并行数组：与 imgs 同一把过滤尺（同下标），且 images 仍是 string[]（绝不改成对象数组——全链都按字符串写的）
check(
  'chatSend：imgNames 与 imgs 同一把过滤尺（同下标）',
  /const imgs = atts\.filter\(\(a\) => a\.kind === 'image' && a\.dataUrl\)\.map\(\(a\) => a\.dataUrl as string\);/.test(src) &&
    /const imgNames = atts\.filter\(\(a\) => a\.kind === 'image' && a\.dataUrl\)\.map\(\(a\) => a\.name \|\| ''\);/.test(src),
);
check('chatSend：没有图片时不带 imageNames 字段（载荷干净）', /imageNames: imgs\.length \? imgNames : undefined,/.test(src));
check('chatSend：images 仍是字符串数组（未被改成对象）', !/images: imgs\.map\(\(/.test(src));

// ② 两处 history（首发 + 重试）都带上 imageNames——重试一次绝不掉角色
const histHits = src.match(/\.\.\.\(m\.role === 'user' && m\.imageNames\?\.length \? \{ imageNames: m\.imageNames \} : \{\}\),/g) || [];
check('chatSend：首发与重试两处 history 都带 imageNames', histHits.length === 2);

// ③ 落盘与深拷贝都不丢（刷新后重发仍分得清哪张是哪张）
const msg: ViewMessage = {
  role: 'user',
  content: '做张海报',
  images: ['data:image/png;base64,AAA', 'data:image/png;base64,BBB'],
  imageNames: ['背景.jpg', '公司logo.png'],
  at: 1,
};
const conv: Conversation = { id: 'c1', title: 't', renamed: false, pinned: false, updatedAt: 1, messages: [msg] };
const ser = serializeConv(conv) as { messages: Array<{ imageNames?: string[] }> };
check('serializeConv：imageNames 落盘且同下标', JSON.stringify(ser.messages[0].imageNames) === JSON.stringify(['背景.jpg', '公司logo.png']));
const cl = cloneMessages([msg]);
check('cloneMessages：imageNames 深拷贝', JSON.stringify(cl[0].imageNames) === JSON.stringify(['背景.jpg', '公司logo.png']));
check('cloneMessages：切断引用别名（改副本不动原消息）', (cl[0].imageNames!.push('x'), msg.imageNames!.length === 2));
const bare: ViewMessage = { role: 'user', content: '纯文字', at: 2 };
const ser2 = serializeConv({ ...conv, messages: [bare] }) as { messages: Array<{ imageNames?: string[] }> };
check('serializeConv：没有图片名时不写空数组', ser2.messages[0].imageNames === undefined);

console.log(ok ? '\n全部通过' : '\n有失败项');
process.exit(ok ? 0 : 1);

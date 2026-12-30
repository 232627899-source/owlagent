/* 离线回归测试：MemoryStore（长期记忆，06篇§2.2）——锁定 renderBlock 注入文本正确 + 按用户隔离(防记忆泄露)
   + 去重/夹紧/上限/增删改清。运行：cd apps/backend && npx tsx _memory_store_test.ts
   （置 backend 根，tsconfig.include 只含 src/** 故不进 dist；保留作回归守卫） */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { MemoryStore, MAX_ITEMS } from './src/memory/store.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-memory-'));
const store = new MemoryStore(dir);

// 1) add 校验 + 夹紧到 300
check('reject empty add', store.add('alice', 'fact', '   ') === false);
store.add('alice', 'fact', '字'.repeat(400));
check('text clamped to 300', store.list('alice').facts[0].text.length === 300);
store.clear('alice');

// 2) renderBlock：含事实/偏好表头与文本
store.add('alice', 'fact', '公司是杭州科宏');
store.add('alice', 'preference', '回答要简洁');
const rb = store.renderBlock('alice');
check('renderBlock 含“已知事实：”', rb.includes('已知事实：'));
check('renderBlock 含事实文本', rb.includes('公司是杭州科宏'));
check('renderBlock 含“用户偏好：”', rb.includes('用户偏好：'));
check('renderBlock 含偏好文本', rb.includes('回答要简洁'));

// 3) ★按用户隔离：bob 的记忆块不含 alice 的内容，反之亦然（防注入串号/泄露）
store.add('bob', 'fact', 'BOB的机密资料');
check('bob 块不含 alice 事实', !store.renderBlock('bob').includes('公司是杭州科宏'));
check('alice 块不含 bob 事实', !store.renderBlock('alice').includes('BOB的机密资料'));
check('bob 记忆独立', store.list('bob').facts.length === 1);

// 4) 无记忆 → 空块
check('空用户 renderBlock 为空串', store.renderBlock('nobody') === '');

// 5) 去重：近似条目替换而非堆叠
store.add('carol', 'preference', '我喜欢简洁');
store.add('carol', 'preference', '我喜欢简洁的回答');
check('去重后仅 1 条', store.list('carol').preferences.length === 1);
check('去重保留较新文本', store.list('carol').preferences[0].text === '我喜欢简洁的回答');

// 6) 按(种类+时间戳)改/删
store.add('dave', 'fact', '原始事实');
const at = store.list('dave').facts[0].at;
check('update 成功', store.update('dave', 'fact', at, '修改后的事实') === true);
check('update 生效', store.list('dave').facts[0].text === '修改后的事实');
check('remove 成功', store.remove('dave', 'fact', at) === true);
check('remove 后为空', store.list('dave').facts.length === 0);
check('remove 不存在的 at → false', store.remove('dave', 'fact', 999999) === false);

// 7) 每类存储上限（用互不为子串的文本，避开去重的子串判定）。
//    期望值不写死，直接用生产常量 MAX_ITEMS——这条断言当初被隔离，就是因为产品把每类上限从 60 调到
//    现行值之后，测试还在断那个旧数字。改成 import 常量，产品再调它也不会再过期。
const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-memory-cap-'));
const cap = new MemoryStore(d2);
for (let i = 0; i < MAX_ITEMS + 10; i++) cap.add('ed', 'fact', 'mem' + String(i).padStart(4, '0') + 'end');
check(`每类存储上限 MAX_ITEMS(${MAX_ITEMS})`, cap.list('ed').facts.length === MAX_ITEMS);

// 8) 清空：指定类只清该类；不指定清两类；返回条数
store.add('fae', 'fact', 'f1');
store.add('fae', 'preference', 'p1');
check('clear(fact) 只清事实并返回 1', store.clear('fae', 'fact') === 1 && store.list('fae').facts.length === 0 && store.list('fae').preferences.length === 1);
check('clear() 清剩余并返回条数', store.clear('fae') === 1);

// 9) 用户画像 profile（§2.7 自我进化产物，始终注入）：存取、封顶 1500、仅画像也注入
check('setProfile 返回写入文本', store.setProfile('grace', '在做外贸获客，偏好数据驱动') === '在做外贸获客，偏好数据驱动');
check('getProfile 读回', store.getProfile('grace') === '在做外贸获客，偏好数据驱动');
const gb = store.renderBlock('grace');
check('renderBlock 含【用户画像】表头', gb.includes('【用户画像】'));
check('renderBlock 含画像文本', gb.includes('在做外贸获客'));
check('仅有画像(无条目)也注入(非空)', gb.length > 0);
store.setProfile('grace', '画'.repeat(2000));
check('画像封顶 1500', store.getProfile('grace').length === 1500);

// 10) 重要度 important（范式六·可干预）：add 带标记、setImportant 增删、淘汰优先保留
const d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-memory-imp-'));
const imp = new MemoryStore(d3);
imp.add('ivy', 'fact', 'KEYSTONE重要事实', true); // important=true
for (let i = 0; i < MAX_ITEMS + 10; i++) imp.add('ivy', 'fact', 'pad' + String(i).padStart(4, '0') + 'z');
check('超上限后重要条目仍在(淘汰优先保留)', imp.list('ivy').facts.some((f) => f.text === 'KEYSTONE重要事实' && f.imp === true));
check(`列表仍封顶 MAX_ITEMS(${MAX_ITEMS})`, imp.list('ivy').facts.length === MAX_ITEMS);
imp.add('jon', 'preference', '稳定偏好X');
const jat = imp.list('jon').preferences[0].at;
check('setImportant 标记成功', imp.setImportant('jon', 'preference', jat, true) === true);
check('imp 标记生效', imp.list('jon').preferences[0].imp === true);
check('setImportant 取消生效', imp.setImportant('jon', 'preference', jat, false) === true && imp.list('jon').preferences[0].imp === undefined);
check('setImportant 不存在 at → false', imp.setImportant('jon', 'preference', 999999, true) === false);

// 11) 相关性择优注入（§2.2 轮前预取）：超 INJECT_CAP(24) 时按命中浮选 + 条数封顶，非全量塞入
const d4 = fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-memory-rel-'));
const rel = new MemoryStore(d4);
rel.add('kim', 'fact', '项目代号是ZEBRA脊背山');
for (let i = 0; i < 30; i++) rel.add('kim', 'fact', 'noise' + String(i).padStart(3, '0') + 'x');
const withCtx = rel.renderBlock('kim', '请问ZEBRA项目进展如何');
const bullets = withCtx.split('\n').filter((l) => l.startsWith('- '));
check('相关条目命中上下文被注入(从31条中浮选)', withCtx.includes('ZEBRA脊背山'));
check('注入条数按 INJECT_CAP 封顶(≤24，非全量31)', bullets.length <= 24 && bullets.length >= 1);

fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(d2, { recursive: true, force: true });
fs.rmSync(d3, { recursive: true, force: true });
fs.rmSync(d4, { recursive: true, force: true });

console.log('ALL', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);

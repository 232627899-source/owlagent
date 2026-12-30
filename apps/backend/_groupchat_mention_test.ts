/* 离线回归测试：工作组 @定向（⑧#6）——selectRespondingMembers 纯逻辑：
   默认/@所有人→全体；@某角色→只他、按房内顺序；@多个→那几个；子串防误中(@张三 不误中 张三丰)；@非成员→回退全体。
   运行：cd apps/backend && npx tsx _groupchat_mention_test.ts  （临时脚本，跑完保留作回归守卫，不进 dist） */
import { selectRespondingMembers } from './src/groupchat/run.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}
function names(ms: { name: string }[]): string {
  return ms.map((m) => m.name).join(',');
}

const members = [
  { profileId: 'p1', name: '测温专家' },
  { profileId: 'p2', name: '招商顾问' },
  { profileId: 'p3', name: '客服小美' },
];

// 1) 完全没 @ → 全体（默认@所有人）
check('no @ → all', names(selectRespondingMembers('大家看看这个方案怎么样', members)) === '测温专家,招商顾问,客服小美');

// 2) @所有人 / @all → 全体
check('@所有人 → all', names(selectRespondingMembers('@所有人 开个会', members)) === '测温专家,招商顾问,客服小美');
check('@all → all', names(selectRespondingMembers('@all please review', members)) === '测温专家,招商顾问,客服小美');

// 3) @某角色 → 只他
check('★ @测温专家 → 只测温专家', names(selectRespondingMembers('@测温专家 这款测温枪精度如何', members)) === '测温专家');

// 4) @多个 → 那几个，按房内顺序（不按@顺序）
check('★ @客服小美 @测温专家 → 房内顺序[测温专家,客服小美]', names(selectRespondingMembers('@客服小美 @测温专家 一起看下', members)) === '测温专家,客服小美');

// 5) 子串防误中：加一个名字含前者的成员
const m2 = [
  { profileId: 'a', name: '张三' },
  { profileId: 'b', name: '张三丰' },
];
check('★ @张三丰 → 只张三丰（不误中张三）', names(selectRespondingMembers('@张三丰 你怎么看', m2)) === '张三丰');
check('★ @张三 (后接空格) → 只张三', names(selectRespondingMembers('@张三 来一下', m2)) === '张三');
check('@张三 在句末 → 只张三', names(selectRespondingMembers('这事问问 @张三', m2)) === '张三');

// 6) @非成员 → 没匹配到 → 回退全体（默认@所有人）
check('@不存在的人 → 回退全体', names(selectRespondingMembers('@王老板 在吗', members)) === '测温专家,招商顾问,客服小美');

// 7) 空成员 → 空
check('empty members → []', selectRespondingMembers('@所有人', []).length === 0);

// 8) 空文本 → 全体
check('empty text → all', names(selectRespondingMembers('', members)) === '测温专家,招商顾问,客服小美');

console.log('ALL', ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);

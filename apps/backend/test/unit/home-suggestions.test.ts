// C25-E · home/suggestions.ts 补测（此前零测试）。
//
// 本卡侦察阶段的方案曾把它与 auth/password.ts 一起从「无测试文件」名单里剔掉，理由是「基名撞常见英文词」。
// 实测 `SuggestionStore` 与 `home/suggestions` 在 apps/backend/test/ 全体测试文本里**零命中**
// （测试里那几处 suggestions 全是 /workflow/suggestions 这条 HTTP 路由，与本文件无关）——是真的零测试，照实补上。
//
// 它管的是首屏「你常用的指令」：按用户名隔离（串了就是把别人发过的指令显示给你看，隐私问题）、
// 按次数排序、每用户封顶 50 条防膨胀。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SuggestionStore } from '../../src/home/suggestions.js';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'owlagent-sugg-'));

test('C25·快捷建议①：记一次、读得回来；没记过的用户读到空数组（不抛、不串到别人的）', () => {
  const dir = tmp();
  try {
    const s = new SuggestionStore(dir);
    assert.deepEqual(s.top('alice', 5), [], '还没记过 → 空数组');
    s.record('alice', '帮我整理今天的会议纪要');
    assert.deepEqual(s.top('alice', 5), ['帮我整理今天的会议纪要'], '记过就读得回来');
    assert.deepEqual(s.top('bob', 5), [], '别的用户仍是空');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C25·快捷建议②★按用户名隔离：alice 的指令绝不出现在 bob 的建议里（隐私红线）', () => {
  const dir = tmp();
  try {
    const s = new SuggestionStore(dir);
    s.record('alice', '查一下张总的手机号');
    s.record('bob', '生成本周销售周报');
    assert.deepEqual(s.top('alice', 10), ['查一下张总的手机号'], 'alice 只看得见自己的');
    assert.deepEqual(s.top('bob', 10), ['生成本周销售周报'], '★bob 绝不该看到 alice 发过什么');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C25·快捷建议③：按次数降序、同次数按时近（最常用的排最前，这是这个面板的全部价值）', () => {
  const dir = tmp();
  try {
    const s = new SuggestionStore(dir);
    for (let i = 0; i < 3; i++) s.record('u', '常用指令');
    s.record('u', '偶尔用');
    for (let i = 0; i < 5; i++) s.record('u', '最常用');
    assert.deepEqual(s.top('u', 3), ['最常用', '常用指令', '偶尔用'], '按次数从多到少');
    assert.deepEqual(s.top('u', 2), ['最常用', '常用指令'], 'n 生效：只取前 2');
    assert.deepEqual(s.top('u', 0), [], 'n=0 → 空数组');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C25·快捷建议④：去首尾空白后入库、同一条指令合并计次（前后多敲个空格不该多出一条）', () => {
  const dir = tmp();
  try {
    const s = new SuggestionStore(dir);
    s.record('u', '  写一封催款邮件  ');
    s.record('u', '写一封催款邮件');
    const top = s.top('u', 10);
    assert.deepEqual(top, ['写一封催款邮件'], '合并成一条（存的是 trim 后的）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C25·快捷建议⑤：空串/纯空白/超过 200 字的指令一律不记（不让噪声挤掉真正常用的）', () => {
  const dir = tmp();
  try {
    const s = new SuggestionStore(dir);
    s.record('u', '');
    s.record('u', '   \n\t  ');
    s.record('u', 'x'.repeat(201));
    assert.deepEqual(s.top('u', 10), [], '三条都不该入库');
    s.record('u', 'x'.repeat(200));
    assert.equal(s.top('u', 10).length, 1, '正好 200 字的入库（边界含）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C25·快捷建议⑥：每用户封顶 50 条，超了淘汰次数最少的（防无界膨胀，但常用的绝不被淘汰）', () => {
  const dir = tmp();
  try {
    const s = new SuggestionStore(dir);
    // 先把一条刷成高频，再灌 60 条只用过一次的
    for (let i = 0; i < 9; i++) s.record('u', '压舱石指令');
    for (let i = 0; i < 60; i++) s.record('u', `一次性指令-${i}`);
    const all = s.top('u', 1000);
    assert.ok(all.length <= 50, `每用户最多 50 条，实得 ${all.length}`);
    assert.equal(all[0], '压舱石指令', '★用得最多的那条绝不被淘汰（否则「随用随学」学的就是噪声）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C25·快捷建议⑦：跨实例持久化（换个进程/重启后建议还在）', () => {
  const dir = tmp();
  try {
    new SuggestionStore(dir).record('u', '导出客户名单');
    const s2 = new SuggestionStore(dir); // 另一个实例，读同一份盘上文件
    assert.deepEqual(s2.top('u', 5), ['导出客户名单'], '重开也读得到');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C25·快捷建议⑧：中文/emoji/换行原样存取（绝不丢字、绝不转义走样）', () => {
  const dir = tmp();
  try {
    const s = new SuggestionStore(dir);
    const texts = ['把「季度报表」做成 PPT', '🐱 找一下猫粮供应商', '第一行\n第二行'];
    for (const t of texts) s.record('u', t);
    const got = s.top('u', 10).sort();
    assert.deepEqual(got, [...texts].sort(), '三条原样取回（含中文书名号、emoji、换行）');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('C25·快捷建议⑨：落盘文件按机密权限写（里面是用户发过的原话，不能是普通可读）', () => {
  const dir = tmp();
  try {
    new SuggestionStore(dir).record('u', '给王总发一份报价单');
    const f = path.join(dir, 'home-suggestions.json');
    assert.ok(fs.existsSync(f), '文件确实落在 <数据根>/home-suggestions.json');
    if (process.platform !== 'win32') {
      const mode = fs.statSync(f).mode & 0o777;
      assert.equal(mode & 0o077, 0, `★同机其他用户不得可读（实得 ${mode.toString(8)}）——里面是用户发过的原话`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* 离线回归测试：工作组「手动强制压缩」——forceCompressSummary 纯逻辑（引擎注入 mock）：
   早前/最近切分正确、只摘要"早前"那部分、空历史/过短不压缩、引擎空产出如实回空（不伪造）。
   运行：cd apps/backend && npx tsx _groupchat_force_test.ts  （临时脚本，跑完即删，不进 dist） */
import { forceCompressSummary } from './src/groupchat/run.js';
import type { GroupMessage } from './src/groupchat/messages-store.js';

let ok = true;
function check(name: string, cond: boolean) {
  if (!cond) ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

function msg(i: number, text: string): GroupMessage {
  return { id: 'm' + i, sender: { kind: 'human', name: 'U' + i }, text, ts: 1000 + i };
}
// 压缩配置（只用到 keepRecent；其余字段凑齐类型）。
function cc(keepRecent?: number): any {
  return { enabled: true, triggerTokens: 8000, maxHistoryTokens: 4000, keepRecent };
}

const providers = [{ type: 'x' }];
// mock 引擎：记录收到的 user 正文，回固定摘要。
let lastContent = '';
const mockEngine = async (p: { messages: Array<{ role: string; content: string }> }) => {
  lastContent = p.messages.map((m) => m.content).join('\n');
  return { text: '【摘要】要点ABC' };
};

void (async () => {
  // 1) 空历史 → 不压缩（summary 空、olderCount 0）
  const r0 = await forceCompressSummary([], cc(6), providers, mockEngine);
  check('empty history → summary empty, olderCount 0', r0.summary === '' && r0.olderCount === 0);

  // 2) 历史短于 keepRecent → 没有"早前"可压
  const few = [msg(1, 'a'), msg(2, 'b')];
  const r1 = await forceCompressSummary(few, cc(6), providers, mockEngine);
  check('history < keepRecent → olderCount 0, keptRecent=2, summary 空', r1.olderCount === 0 && r1.keptRecent === 2 && r1.summary === '');

  // 3) ★ 历史长于 keepRecent → 摘要"早前"那部分（keepRecent=2，共10条 → older 8 条）
  lastContent = '';
  const many = Array.from({ length: 10 }, (_, i) => msg(i + 1, '内容' + (i + 1)));
  const r2 = await forceCompressSummary(many, cc(2), providers, mockEngine);
  check('★ olderCount=8, keptRecent=2', r2.olderCount === 8 && r2.keptRecent === 2);
  check('★ summary 取自引擎产出', r2.summary === '【摘要】要点ABC');
  check(
    '★ 只把"早前"喂给引擎（含 内容1/内容8，不含最近两条 内容9/内容10）',
    lastContent.includes('内容1') && lastContent.includes('内容8') && !lastContent.includes('内容9') && !lastContent.includes('内容10'),
  );

  // 4) keepRecent 缺省 → 默认 6（9 条 → older 3 条）
  const nine = Array.from({ length: 9 }, (_, i) => msg(i + 1, 't' + i));
  const r3 = await forceCompressSummary(nine, cc(undefined), providers, mockEngine);
  check('default keepRecent=6 → olderCount=3, keptRecent=6', r3.olderCount === 3 && r3.keptRecent === 6);

  // 5) ★ 引擎空产出 → summary 空（失败如实回空、不伪造），olderCount 仍如实计数
  const emptyEngine = async () => ({ text: '' });
  const r4 = await forceCompressSummary(many, cc(2), providers, emptyEngine);
  check('★ engine empty → summary 空（older 仍计 8）', r4.summary === '' && r4.olderCount === 8);

  console.log('ALL', ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
})();

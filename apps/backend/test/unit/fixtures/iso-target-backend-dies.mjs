// 被测脚本替身（只给 iso-wrapper-evidence.test.ts 用）：落一份自己的工件，然后让后端「半路倒下」、等它真没了，以 1 退出。
import fs from 'node:fs';
import path from 'node:path';

const base = process.env.OWL_UI_BASE;
const out = path.join(process.env.OWL_TEST_ARTIFACTS, 'probe');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ opened: 13, note: '面板打到一半后端没了' }), 'utf8');
await fetch(base + '/__die').catch(() => {});
for (let i = 0; i < 100; i += 1) {
  try { await fetch(base + '/api/rpa/flows'); } catch { break; } // 连不上了＝后端真没了
  await new Promise((r) => setTimeout(r, 50));
}
console.log('[target] 后端没了，这一支按失败收场');
process.exit(1);

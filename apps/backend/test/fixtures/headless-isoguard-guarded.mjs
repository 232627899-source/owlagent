// T152 夹具（不是测试·不进任何门禁清单）：形如「要外部 UI 基址」的验收脚本——源码里读那个基址环境变量，
// 用来验隔离守卫的拦与放。文件名必须以 headless- 开头，守卫才认它是验收脚本入口。
import '../_iso-guard.mjs';
const BASE = process.env.OWL_UI_BASE || 'http://127.0.0.1:8787';
console.log('GUARD_PASSED ' + BASE);
process.exit(0);

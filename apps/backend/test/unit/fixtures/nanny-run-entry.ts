/** 测试用入口：以真实子进程方式跑 nanny（与 dist/core/nanny-main.js 等价）。 */
import { runNanny } from '../../../src/core/nanny-run.js';

runNanny();
// 被测脚本替身（只给 iso-wrapper-evidence.test.ts 用）：什么都顺利，以 0 退出——跑过了就不许留任何失败现场。
const r = await fetch(process.env.OWL_UI_BASE + '/api/rpa/flows');
process.exit(r.status === 401 ? 0 : 1);

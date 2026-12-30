/* 离线回归测试：panels/registry.ts（2026-08-23 面板插件注册表·「UI 也是插件」第一刀）——
   27 面板+1 路由的入口声明唯一处（2026-10-19 增「经验账本」）：字段齐全/key 唯一/showKey 全覆盖/工具分组/顺序钉死。
   （2026-08-30：「运行分析」并入「用户分析」面板，usage 项退役——若哪天要加回独立页，先把合并理由推翻再说。） */
import { PANEL_PLUGINS, LAYER_PLUGINS, escOwner, fullLayerOpen } from '../src/panels/registry';

import { settingsNavigation } from '../src/utils/settingsNav';

let pass = 0, fail = 0;
function check(name: string, cond: boolean): void {
  if (cond) { pass++; } else { fail++; }
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

// 总数与顺序（命令面板目录顺序＝注册表顺序·少一项/乱序当场红）
const EXPECT_ORDER = [
  'conversation', 'settings', 'models', 'setup', 'expert', 'translate-live', 'lessons', 'memory', 'brandStyle',
  'jobs', 'profiles', 'files', 'studio', 'skills', 'channels', 'plugins', 'rpa', 'mcp', 'knowledge', 'folderkb',
  'materials', 'logs', 'gateways', 'groupchat', 'bigdata', 'projects', 'users', 'cleanup',
];
check('注册表 28 项且顺序钉死', JSON.stringify(PANEL_PLUGINS.map((p) => p.key)) === JSON.stringify(EXPECT_ORDER));

// key 唯一
check('key 全部唯一', new Set(PANEL_PLUGINS.map((p) => p.key)).size === PANEL_PLUGINS.length);

// 字段齐全（面板项必有 showKey；setup 走 route）
for (const p of PANEL_PLUGINS) {
  if (!p.label || !p.icon || !p.keywords) { fail++; console.log('FAIL 字段齐全：' + p.key); continue; }
  pass++; console.log('PASS 字段齐全：' + p.key);
}
check('setup 走路由（非面板）', PANEL_PLUGINS.find((p) => p.key === 'setup')?.route === '/setup');
check('面板项 showKey 全覆盖', PANEL_PLUGINS.filter((p) => !p.route).every((p) => !!p.showKey));

// 子页签预设（记忆/知识库多子页）
const tabOf = (k: string) => PANEL_PLUGINS.find((p) => p.key === k)?.tab;
check('品牌风格→记忆面板 brand 子页', tabOf('brandStyle')?.ref === 'memoryTab' && tabOf('brandStyle')?.value === 'brand');
check('文件夹整理→知识库 organize 子页', tabOf('folderkb')?.ref === 'knowledgeTab' && tabOf('folderkb')?.value === 'organize');
check('微信资料整理→知识库 materials 子页', tabOf('materials')?.value === 'materials');

// 权限：users/cleanup 仅管理员；bigdata 走 ai_big_data 权限
check('用户管理/垃圾清理仅管理员', PANEL_PLUGINS.find((p) => p.key === 'users')?.adminOnly === true && PANEL_PLUGINS.find((p) => p.key === 'cleanup')?.adminOnly === true);
check('AI 大数据权限键', PANEL_PLUGINS.find((p) => p.key === 'bigdata')?.perm === 'ai_big_data');

const groups = settingsNavigation('', PANEL_PLUGINS, true, true, []);
const pages = groups.flatMap(group => group.items);
const keysOf = (id: string) => pages.find(p => p.id === id)?.actions.map(c => c.key).join(',');
check('设置的四组导航', groups.map(g => g.title).join(',') === '个人偏好,工作空间,自动化与连接,系统管理');
check('每个功能仅有一个归属，不能从设置打开自身', pages.flatMap(p => p.actions.map(c => c.key)).sort().join(',') ===
  EXPECT_ORDER.filter(key => key !== 'settings').sort().join(','));
check('模型与角色、技能连续排列', keysOf('assistant') === 'models,expert,profiles,skills,setup');
check('知识库与两种导入方式相邻', keysOf('library') === 'knowledge,folderkb,materials,memory,lessons');
check('流程、通道、扩展分别归类', keysOf('automation') === 'jobs,rpa' && keysOf('connections') === 'channels,gateways' && keysOf('extensions') === 'plugins,mcp');
check('数据清理在备份，日志在系统', keysOf('backup') === 'cleanup' && keysOf('system') === 'logs');
const limited = PANEL_PLUGINS.filter(p => ['jobs','conversation'].includes(p.key));
const allowed = (q: string) => settingsNavigation(q, limited, false, false, ['users','jobs','jobs']).flatMap(g => g.items);
check('受限用户没有系统表单与无权限的历史记录', allowed('').map(i => i.id).join(',') === 'recent,chat,automation' &&
  allowed('')[0].actions.length === 1 && !allowed('备份').length && !allowed('系统与版本').length && !allowed('用户管理').length);
check('无设置权限仍可搜索已授权功能', allowed('定时任务')[0]?.actions[0]?.key === 'jobs');
check('精确操作优先于快捷键说明', settingsNavigation('新建对话', [{ key: 'new', label: '新建对话', group: 'search' }], true, true, [])[0]?.items[0]?.id === 'results');

// —— 内容层（LAYER_PLUGINS·第二循环挂载）——
const LKEYS = LAYER_PLUGINS.map((p) => p.key);
check('内容层 5 层钉死', JSON.stringify(LKEYS) === JSON.stringify(['journal', 'channel-records', 'canvas', 'pptedit', 'browser']));
check('内容层 stateKey 全覆盖', LAYER_PLUGINS.every((p) => !!p.stateKey && !!p.component));
check('有值层带 valueProp（journal/canvas/pptedit）', LAYER_PLUGINS.find((p) => p.key === 'journal')?.valueProp === 'convId' && LAYER_PLUGINS.find((p) => p.key === 'canvas')?.valueProp === 'src' && LAYER_PLUGINS.find((p) => p.key === 'pptedit')?.valueProp === 'doc');
check('过渡名沿用 browser-expand（三右侧层）', LAYER_PLUGINS.filter((p) => p.transition === 'browser-expand').length === 3);
// 停在右侧的层开着时，左边的对话照样露着，侧栏和新对话的快捷键要能用。
const covers = (...open: string[]) => fullLayerOpen((stateKey) => open.includes(stateKey));
check('图片标注、内置浏览器不算盖住整页', !covers() && !covers('canvasSrc') && !covers('showBrowser') && !covers('canvasSrc', 'showBrowser'));
check('会话日志、通道记录、PPT 精修盖住整页', covers('journalConvId') && covers('showChannelRecords') && covers('pptEditDoc') && covers('canvasSrc', 'pptEditDoc'));

// 按 Esc 时最上面的是哪一层。会话日志自己挂了弹层指令，其余几层都要写明和面板谁盖着谁。
const placed = (place?: string) => LAYER_PLUGINS.filter((p) => p.versusPanels === place).map((p) => p.key).join();
check('通道记录盖在面板上面，标注、PPT 精修、内置浏览器会被面板盖住', placed('above') === 'channel-records' && placed('below') === 'canvas,pptedit,browser' && placed() === 'journal');
const owner = (depth: number, ...open: string[]) => escOwner(depth, (stateKey) => open.includes(stateKey));
check('只开着一层时，关闭链照常处理', owner(0) === 'same' && owner(1) === 'same' && owner(0, 'canvasSrc') === 'same' && owner(1, 'journalConvId') === 'same');
check('叠着两层遮罩，或遮罩下面还有右侧层：交给遮罩指令', owner(2) === 'overlay' && ['canvasSrc', 'pptEditDoc', 'showBrowser'].every((key) => owner(1, key) === 'overlay'));
check('通道记录开着时由关闭链先关它', owner(0, 'showChannelRecords') === 'layer' && owner(1, 'showChannelRecords') === 'layer' && owner(2, 'showChannelRecords', 'canvasSrc') === 'layer');

console.log(fail === 0 ? `\n全部通过（${pass}）` : `\n有失败项（通过 ${pass} · 失败 ${fail}）`);
process.exit(fail === 0 ? 0 : 1);

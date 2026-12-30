/* 离线回归测试：utils/panelStack.ts（2026-08-23 从 ChatHome.vue 拆出的 Esc 弹层关闭链原语）——
   BUG-11（黑盒报告「Esc 弹层栈不一致」）修复的铁律钉死：一次只关一层、按链序命中即返回、
   打字中不关面板、有值即开/置空即关。 */
import { ref } from 'vue';
import { runEscCloseChain, boolLayer, valueLayer, isTypingTarget, onEnter, onEscape, type EscLayer } from '../src/utils/panelStack';

let pass = 0, fail = 0;
function check(name: string, cond: boolean): void {
  if (cond) { pass++; } else { fail++; }
  console.log((cond ? 'PASS ' : 'FAIL ') + name);
}

// —— runEscCloseChain ——
function fakeLayers(states: Array<[string, boolean]>): { layers: EscLayer[]; closed: string[] } {
  const closed: string[] = [];
  const layers = states.map(([name, open]) => ({
    name,
    isOpen: () => open && !closed.includes(name),
    close: () => { closed.push(name); },
  }));
  return { layers, closed };
}

// 全关着 → false、一个都不关
{
  const { layers, closed } = fakeLayers([['a', false], ['b', false], ['c', false]]);
  check('全关着：返回 false', runEscCloseChain(layers) === false);
  check('全关着：谁也不关', closed.length === 0);
}
// 链序：开着的里面**最靠前**的先关
{
  const { layers, closed } = fakeLayers([['a', false], ['b', true], ['c', true]]);
  check('按链序：返回 true', runEscCloseChain(layers) === true);
  check('按链序：只关最靠前的 b', closed.length === 1 && closed[0] === 'b');
}
// 铁律：一次只关一层（后面的绝不动）
{
  const { layers, closed } = fakeLayers([['a', true], ['b', true], ['c', true]]);
  runEscCloseChain(layers);
  check('一次只关一层（只关 a）', closed.length === 1 && closed[0] === 'a');
}
// 连按：第二次按 Esc 才轮到下一层
{
  const { layers, closed } = fakeLayers([['a', true], ['b', true]]);
  runEscCloseChain(layers);
  runEscCloseChain(layers);
  check('连按两层：逐层后退 a→b', closed.length === 2 && closed[0] === 'a' && closed[1] === 'b');
  check('全关后第三次：返回 false', runEscCloseChain(layers) === false);
}
// 空链安全
check('空链：返回 false', runEscCloseChain([]) === false);

// —— boolLayer（布板：show* = ref(false)）——
{
  const r = ref(false);
  const l = boolLayer('showSkills', r);
  check('布板：关着时 isOpen=false', l.isOpen() === false);
  r.value = true;
  check('布板：开着时 isOpen=true', l.isOpen() === true);
  l.close();
  // 经一个返回声明类型的读取口取值：直接写 r.value 会撞上 TS 的窄化（它记得上一行赋成了 true，
  // 而 l.close() 在它看来是不透明的），于是把这条真断言判成「两边没有交集」。语义一个字没改。
  const readR = (): boolean => r.value;
  check('布板：关＝置 false', readR() === false);
}

// —— valueLayer（有值即开：会话日志/画布）——
{
  const r = ref('');
  const l = valueLayer('journalConvId', r, '');
  check('有值层：空串=关着', l.isOpen() === false);
  r.value = 'conv-42';
  check('有值层：有值=开着', l.isOpen() === true);
  l.close();
  check('有值层：关＝置回空串', r.value === '');
}
{
  const r = ref<string | null>(null);
  const l = valueLayer('canvasSrc', r, null);
  check('有值层：null=关着', l.isOpen() === false);
  r.value = '/api/media/x.png';
  check('有值层：图片地址=开着', l.isOpen() === true);
  l.close();
  check('有值层：关＝置回 null', r.value === null);
}

// —— 真组合：链上混布板与有值层，行为与拆分前逐字节等价 ——
{
  const journal = ref('conv-9');
  const canvas = ref<string | null>(null);
  const translate = ref(false);
  const settings = ref(true);
  const chain = [valueLayer('journal', journal, ''), valueLayer('canvas', canvas, null), boolLayer('translate', translate), boolLayer('settings', settings)];
  check('组合链：第一次 Esc 关会话日志', runEscCloseChain(chain) === true && journal.value === '' && settings.value === true);
  check('组合链：第二次 Esc 跳过关着的、关设置', runEscCloseChain(chain) === true && settings.value === false);
  check('组合链：第三次全关返回 false', runEscCloseChain(chain) === false);
}

// —— T172：带未保存守卫的层（canClose / onCloseRequested）——
{
  const r = ref<string | null>('doc-1');
  let asked = 0;
  const l = valueLayer('pptedit', r, null, { canClose: () => false, onCloseRequested: () => { asked += 1; } });
  check('守卫层：canClose 为假时这枚 Esc 仍被这一层吃掉（返回 true·绝不顺延关下一层）', runEscCloseChain([l]) === true);
  check('守卫层：canClose 为假时绝不替它置空（用户改动还在）', r.value === 'doc-1');
  check('守卫层：canClose 为假时请它自己弹确认，且只请一次', asked === 1);
}
{
  const r = ref<string | null>('doc-1');
  let asked = 0;
  const l = valueLayer('pptedit', r, null, { canClose: () => true, onCloseRequested: () => { asked += 1; } });
  check('守卫层：canClose 为真时照旧置空', runEscCloseChain([l]) === true && r.value === null);
  check('守卫层：canClose 为真时不请确认', asked === 0);
}
{
  // BUG-11 铁律的另一面：守卫层挡住时后面那层一动不动
  const guarded = ref<string | null>('doc-1');
  const settings = ref(true);
  const chain = [valueLayer('pptedit', guarded, null, { canClose: () => false }), boolLayer('settings', settings)];
  check('守卫层挡住：返回 true', runEscCloseChain(chain) === true);
  check('守卫层挡住时后面那层纹丝不动', settings.value === true && guarded.value === 'doc-1');
}
{
  // 纯加法零回归：不传 hooks 时与加钩子之前逐字等价
  const b = ref(true);
  const v = ref<string | null>('x');
  check('不传 hooks：布板行为与改前逐字等价', runEscCloseChain([boolLayer('plain', b)]) === true && b.value === false);
  check('不传 hooks：有值层行为与改前逐字等价', runEscCloseChain([valueLayer('plain', v, null)]) === true && v.value === null);
}
{
  // 守卫层「关着」时轮不到它——canClose 一次都不该被问
  const closed = ref<string | null>(null);
  const settings = ref(true);
  let asked = 0;
  const chain = [valueLayer('pptedit', closed, null, { canClose: () => { asked += 1; return false; } }), boolLayer('settings', settings)];
  runEscCloseChain(chain);
  check('守卫层关着时：不问 canClose，直接关后面那层', asked === 0 && settings.value === false);
}

// —— isTypingTarget（打字中 Esc 交给字段自身·不关面板）——
check('打字判定：INPUT/TEXTAREA/SELECT 都算', isTypingTarget({ tagName: 'INPUT' }) && isTypingTarget({ tagName: 'TEXTAREA' }) && isTypingTarget({ tagName: 'SELECT' }));
check('打字判定：小写 tagName 也认', isTypingTarget({ tagName: 'input' }));
check('打字判定：别的元素不算', isTypingTarget({ tagName: 'DIV' }) === false && isTypingTarget({ tagName: 'BUTTON' }) === false);
check('打字判定：无焦点/无 tagName 不算', isTypingTarget(null) === false && isTypingTarget(undefined) === false && isTypingTarget({}) === false);

// onEnter 输入法合成守卫（2026-08-25 七处同款守卫收口 panelStack）
{
  let n = 0;
  onEnter({ isComposing: true, keyCode: 13 } as KeyboardEvent, () => n++);
  onEnter({ isComposing: false, keyCode: 229 } as KeyboardEvent, () => n++);
  check('onEnter：拼字途中回车（isComposing/229）绝不提交', n === 0);
  onEnter({ isComposing: false, keyCode: 13 } as KeyboardEvent, () => n++);
  const calls: string[] = [];
  const esc = (over: object) => ({ isComposing: false, keyCode: 27, defaultPrevented: false,
    preventDefault: () => calls.push('prevent'), stopPropagation: () => calls.push('stop'), ...over }) as unknown as KeyboardEvent;
  onEscape(esc({ isComposing: true }), () => calls.push('close'));
  onEscape(esc({ keyCode: 229 }), () => calls.push('close'));
  onEscape(esc({ defaultPrevented: true }), () => calls.push('close'));
  check('onEscape：拼字时、或里层已处理过的 Esc 什么都不做', calls.length === 0);
  onEscape(esc({}), () => calls.push('close'));
  check('onEscape：普通 Esc 执行动作，并拦下来不再关外层', calls.join() === 'prevent,stop,close');
  check('onEnter：正常回车照提交', n === 1);
}

console.log(fail === 0 ? `\n全部通过（${pass}）` : `\n有失败项（通过 ${pass} · 失败 ${fail}）`);
process.exit(fail === 0 ? 0 : 1);


// mediacfg 媒体参数配置族（ModelManager 下沉）行为测试：
// 参数判别纯件（select/bool/number/upload/configurable 与引擎跳过口径一致）、defaultHint、isRelayBase、
// 状态机（取 schema 填表单：已存值优先→options 默认→bool 默认；request/empty 分因；切换后旧响应丢弃防串台；
// 保存只发非空基本类型值·NaN 不发；清空回落默认）。API 面整面注入假实现。
import { test } from 'node:test';
import assert from 'node:assert';
import { ref } from 'vue';
import {
  useMediaCfg, isSelectParam, isBoolParam, isNumberParam, isUploadParam, isConfigurableParam,
  configurableParams, defaultHint, isRelayBase, type MediaCfgApi, type MediaSchema,
} from '../src/utils/mediacfg';

test('参数判别纯件：类型归族与可配置口径（prompt/notify_url/下划线/上传类一律不配）', () => {
  assert.ok(isSelectParam({ name: 'a', label: '', type: 'x', options: [{ label: '1', value: '1' }] }), '有 options 即下拉');
  assert.ok(isSelectParam({ name: 'a', label: '', type: 'enum' }));
  assert.ok(isBoolParam({ name: 'a', label: '', type: 'boolean' }));
  assert.ok(isNumberParam({ name: 'a', label: '', type: 'int' }));
  assert.ok(isUploadParam({ name: 'a', label: '', type: 'image' }));
  assert.equal(isConfigurableParam({ name: 'prompt', label: '', type: 'string' }), false, 'prompt 是正文不是配置');
  assert.equal(isConfigurableParam({ name: 'notify_url', label: '', type: 'string' }), false);
  assert.equal(isConfigurableParam({ name: '_seed', label: '', type: 'int' }), false, '下划线内部位不配');
  assert.equal(isConfigurableParam({ name: 'ref_img', label: '', type: 'image' }), false, '上传类每次现填不持久化');
  assert.ok(isConfigurableParam({ name: 'size', label: '', type: 'select' }));
  assert.deepEqual(configurableParams([{ name: 'prompt', label: '', type: 'string' }, { name: 'size', label: '', type: 'int' }]).map((p) => p.name), ['size']);
  assert.equal(defaultHint({ name: 'a', label: '', type: 'int', default: 5 }), '默认 5');
  assert.equal(defaultHint({ name: 'a', label: '', type: 'int' }), '用平台默认');
  assert.ok(isRelayBase('https://lk888.ai/v1'));
  assert.ok(!isRelayBase('https://api.openai.com'));
});

const schema: MediaSchema = {
  name: 'm1',
  display_name: '演示模型',
  params: [
    { name: 'size', label: '尺寸', type: 'select', options: [{ label: '大', value: '1024', is_default: true }, { label: '小', value: '512' }] },
    { name: 'hd', label: '高清', type: 'boolean' },
    { name: 'steps', label: '步数', type: 'int', default: 20 },
    { name: 'prompt', label: '正文', type: 'string' }, // 不可配置·不进表单
  ],
};

function mkFx(over: Partial<MediaCfgApi> = {}) {
  const effectiveCat = ref('image');
  const roles = ref<Record<string, { providerId?: string; model?: string } | null>>({ image: { providerId: 'p1', model: 'm1' } });
  const calls: string[] = [];
  const api: MediaCfgApi = {
    getSchema: async () => { calls.push('getSchema'); return { schema, params: { steps: 30 } }; },
    saveParams: async (_p, _m, params) => { calls.push('saveParams:' + JSON.stringify(params)); return { ok: true }; },
    ...over,
  };
  const ctl = useMediaCfg({ effectiveCat, roles }, api);
  return { ctl, calls, roles, effectiveCat };
}

test('activeMediaModelFor：只对中转站开放·只认当前用途由该商托管的模型', () => {
  const { ctl, roles, effectiveCat } = mkFx();
  assert.equal(ctl.activeMediaModelFor({ id: 'p1', baseURL: 'https://lk888.ai' }), 'm1');
  assert.equal(ctl.activeMediaModelFor({ id: 'p1', baseURL: 'https://api.openai.com' }), null, '非中转站不开放');
  assert.equal(ctl.activeMediaModelFor({ id: 'p2', baseURL: 'https://lk888.ai' }), null, '别家托管不归它配');
  effectiveCat.value = 'chat';
  assert.equal(ctl.activeMediaModelFor({ id: 'p1', baseURL: 'https://lk888.ai' }), null, '对话用途无媒体配置');
  effectiveCat.value = 'image';
  roles.value.image = null;
  assert.equal(ctl.activeMediaModelFor({ id: 'p1', baseURL: 'https://lk888.ai' }), null, '未指派模型');
});

test('取 schema 填表单：已存值优先·select 取 is_default·bool 默认 false·prompt 不进表单', async () => {
  const { ctl, calls } = mkFx();
  await ctl.openMediaCfg('p1', 'm1');
  assert.deepEqual(calls, ['getSchema']);
  assert.equal(ctl.mediaSchema.value?.display_name, '演示模型');
  assert.deepEqual(ctl.mediaParamVals.value, { steps: 30, size: '1024', hd: false }, '已存 30 优先·下拉取默认大·bool 默认关');
  assert.ok(!('prompt' in ctl.mediaParamVals.value), 'prompt 绝不进配置表单');
  // 再点＝收起（schema 保留不重取·模板按 isMediaCfgOpen 隐藏——与原件行为逐字节一致）
  await ctl.openMediaCfg('p1', 'm1');
  assert.equal(ctl.mediaCfg.value, null);
  assert.equal(ctl.isMediaCfgOpen('p1', 'm1'), false);
  assert.equal(calls.length, 1, '收起不再取 schema');
});

test('分因诚实：请求没成=request·目录没有=empty；收起后旧响应丢弃防串台', async () => {
  const a = mkFx({ getSchema: async () => { throw new Error('404'); } });
  await a.ctl.openMediaCfg('p1', 'm1');
  assert.equal(a.ctl.mediaSchemaError.value, 'request', '请求没成＝request（旧后端真凶）');
  const b = mkFx({ getSchema: async () => ({ schema: null, params: {} }) });
  await b.ctl.openMediaCfg('p1', 'm1');
  assert.equal(b.ctl.mediaSchemaError.value, 'empty', '目录没有＝empty');
  // 防串台：请求未回时收起 → 响应到达被丢弃
  let resolve1: (v: { schema: MediaSchema | null; params: Record<string, unknown> }) => void = () => {};
  const c = mkFx({ getSchema: () => new Promise((r) => { resolve1 = r; }) });
  const p1 = c.ctl.openMediaCfg('p1', 'm1');
  c.ctl.mediaCfg.value = null; // 用户等不及收起了
  resolve1({ schema, params: {} });
  await p1;
  assert.equal(c.ctl.mediaSchema.value, null, '收起后旧响应丢弃');
  assert.equal(c.ctl.mediaSchemaLoading.value, true, 'loading 不被旧响应误清');
});

test('保存只发真设过的非空基本类型值（NaN 不发）·清空回落默认', async () => {
  const { ctl, calls } = mkFx();
  await ctl.openMediaCfg('p1', 'm1');
  ctl.mediaParamVals.value = { size: '512', steps: Number('abc'), note: '', hd: true } as never;
  await ctl.saveMediaCfg();
  assert.deepEqual(JSON.parse(calls[1].slice('saveParams:'.length)), { size: '512', hd: true }, '空串/NaN 不发');
  assert.equal(ctl.mediaSaveState.value, 'saved');
  await ctl.clearMediaCfg();
  assert.deepEqual(JSON.parse(calls[2].slice('saveParams:'.length)), {}, '清空＝发空对象回落默认');
  assert.deepEqual(ctl.mediaParamVals.value, {}, '表单清空');
  // 失败→err
  const f = mkFx({ saveParams: async () => { throw new Error('断'); } });
  await f.ctl.openMediaCfg('p1', 'm1');
  await f.ctl.saveMediaCfg();
  assert.equal(f.ctl.mediaSaveState.value, 'err');
});

test('loadMediaSchema 直调（「重试」按钮那条路）：开态下重取真刷新表单', async () => {
  const { ctl, calls } = mkFx();
  await ctl.openMediaCfg('p1', 'm1');
  ctl.mediaParamVals.value = { steps: 99 } as never; // 用户改脏了
  await ctl.loadMediaSchema('p1', 'm1'); // 点重试
  assert.deepEqual(calls, ['getSchema', 'getSchema'], '重试真再取一次');
  assert.deepEqual(ctl.mediaParamVals.value, { steps: 30, size: '1024', hd: false }, '表单按最新已存值重播');
  // 未开态直调：响应到达时不属于任何开着的面板 → 丢弃不炸
  const c2 = mkFx();
  await c2.ctl.loadMediaSchema('p9', 'mx');
  assert.equal(c2.ctl.mediaSchema.value, null, '没开面板时重试响应丢弃');
});

test('同一型号快速收起后重开，第一次请求晚到也不会覆盖最新表单', async () => {
  let complete!: (r: { schema: MediaSchema; params: { steps: number } }) => void;
  let reads = 0;
  const { ctl } = mkFx({
    getSchema: async () => ++reads === 1 ? new Promise(resolve => { complete=resolve; }) : { schema, params: { steps: 51 } },
  });
  const first = ctl.openMediaCfg('p1','m1');
  await ctl.openMediaCfg('p1','m1');
  await ctl.openMediaCfg('p1','m1');
  assert.equal(ctl.mediaParamVals.value.steps,51);
  complete({ schema, params:{steps:12} });
  await first;
  assert.equal(ctl.mediaParamVals.value.steps,51);
});

test('清空与保存串行。旧面板保存即使成功，也不改变新型号的反馈', async () => {
  let count=0;
  let complete!: (result:{ok:boolean})=>void;
  const {ctl}=mkFx({ saveParams: () => new Promise(resolve=>{count++;complete=resolve;}) });
  await ctl.openMediaCfg('p1','m1');
  const saving=ctl.saveMediaCfg();
  await ctl.clearMediaCfg();
  assert.equal(count,1);
  await ctl.openMediaCfg('p2','m2');
  complete({ok:true});
  await saving;
  assert.equal(ctl.mediaSaveState.value,'');
  assert.equal(ctl.mediaParamVals.value.steps,30);
});

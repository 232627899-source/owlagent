import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkRows, describePurpose, groupRows, indexModels, inSection, modelPurposes, parseIds, queryModels, queryAfterAssignment, filterModels, modelInUse,
  type Inventory, type ModelSource,
} from '../src/utils/modelFilter';
import { modelKey, modelFamilies } from '../src/components/chat/modelCatalog';
import { setUiLocale } from '../src/i18n/ui';

const ids = ['banana-3-token', 'tt-image-2.6', 'tt-image-2.6-guan', 'custom'];
const first: ModelSource = { id: 'p', name: '灵刻', models: ids, type: 'openai-compatible', baseURL: 'https://example.test' };
test('管理列表支持跨字段、多词、中文、全角版本号及大小写混合的自定义 ID', () => {
  const all = indexModels([first]);
  const search = (q: string) => queryModels(all, q).map(r => r.model);
  assert.deepEqual(search('灵刻 TT Image ２.６ 官转'), ['tt-image-2.6-guan']);
  assert.deepEqual(search('香蕉 8K'), [ids[0]]);
  assert.deepEqual(search(' GIF '), ids.slice(1, 3));
  assert.deepEqual(search('custOM'), [ids[3]]);
  assert.deepEqual(search('.*'), []);
  assert.deepEqual(search('').sort(), [...ids].sort());
  assert.deepEqual(search('对话 自有'), [ids[3]]);
  assert.deepEqual(search('example.test custom'), [ids[3]]);
  assert.deepEqual(search('图片 灵刻').sort(), ids.slice(0,3));
});

test('用途区分识别与合成、专用与通用，以及非对话的未分类型号', () => {
  const purpose = (model: string) => modelPurposes(model, first.type, first.baseURL);
  assert.deepEqual(purpose('whisper-asr-voice'), ['asr']);
  assert.deepEqual(purpose('voice-pro'), ['voice']);
  assert.deepEqual(purpose('tt-image-2.6'), ['image']);
  assert.deepEqual(purpose('text-embedding-v1'), ['embedding']);
  assert.deepEqual(purpose('seed-translation-v2'), []);
  assert.deepEqual(purpose('bce-rerank'), []);
  assert.deepEqual(purpose('my-chat'), ['chat','coding','translate']);
  assert.deepEqual(purpose('seed3d-1'), ['threed']);
  assert.deepEqual(purpose('seedance-video-1'), ['video']);
});

test('1500 项跨页选择保持服务商边界，只清除本次取消的选项', () => {
  const models = Array.from({ length: 750 }, (_, i) => 'mistral-' + i);
  const rows = indexModels([{ ...first, models: [...models, models[1]] }, { ...first, id: 'q', models }]);
  assert.equal(rows.length, 1500);
  const current = rows.at(-1)!;
  const ordered = queryModels(rows, '', [current.key]);
  assert.equal(ordered[0].key, current.key);
  assert.deepEqual(new Set(ordered.map(r => r.key)), new Set(rows.map(r => r.key)));
  assert.equal(ordered.filter(r => r.key === current.key).length, 1);
  const exact = queryModels(rows, 'MISTRAL 74', [current.key]).slice(0,2);
  assert.deepEqual(exact.map(r => r.model), ['mistral-74','mistral-74']);
  assert.notEqual(exact[0].source, exact[1].source);
  const selected = checkRows(new Set(), rows, true);
  const next = checkRows(selected, exact, false);
  assert.equal(selected.size, 1500);
  assert.equal(next.size, 1498);
  assert.deepEqual(groupRows(rows.filter(r => next.has(r.key))).map(g => [g.providerId,g.models.length]), [['p',749],['q',749]]);
  assert.equal(modelFamilies(rows)[0].count, 1500);
  assert.equal(modelKey('ab/c','d') === modelKey('ab','c/d'), false);
});

test('当前用途、专家、外部引用和借入模型受保护。仅保存过参数的型号可以确认后移除', () => {
  const ref = (i: number) => ({ providerId: first.id, model: ids[i] });
  const info: Inventory = { workspace:'one', revision:'r', reserved:[ref(0)], expert:[ref(3)], params:[ref(2)], inUseElsewhere:[ref(1)], shared:['p'] };
  const rows = indexModels([first, { ...first, id:'q', shared:true, from:'同事' }], { coding:ref(3) }, info);
  assert.deepEqual(rows.map(r => r.protected), [true,true,false,true,true,true,true,true]);
  assert.deepEqual(rows[3].uses, ['编程','专家']);
  assert.equal(rows[1].other, true);
  assert.equal(rows[2].parameters, true);
  const stars = new Set([rows[5].key]);
  assert.deepEqual(rows.filter(r => inSection(r,'stars',stars)), [rows[5]]);
  assert.deepEqual(rows.filter(r => inSection(r,'used',stars)), [rows[3]]);
  assert.equal(rows.filter(r => inSection(r,'image',stars)).length,6);
  assert.equal(rows[3].purposes.includes('coding'), true);
  assert.deepEqual(queryModels(rows,'同事 共享 custom'), [rows[7]]);
});

test('粘贴型号跨行、全角标点，保留大小写及命名空间，跳过清单已有项', () => {
  assert.deepEqual(parseIds('a；b, b\r\n  a、Abc/a，X;Y\nX', ['a']), { added:['b','Abc/a','X','Y'], skipped:4 });
  assert.deepEqual(parseIds('  '), { added:[], skipped:0 });
});

test('手动添加时按用途区分中英文别名，名称中的单字和重排型号不误触发专用接口', () => {
  const ids = ['谷歌-Gemini-旗舰', '快乐助手', '图像生成-1.0', '手动-图像理解', '文生视频-2', '语音转文字',
    'speech-to-text', '文字转语音', '三维建模', '广告配乐', 'bge-m3', 'bge-reranker-v2-m3', 'model-001'];
  const { added, skipped } = parseIds([...ids, '文生视频-2'].join('，'));
  assert.equal(skipped, 1);
  const rows = indexModels([{ ...first, name: '谷歌音乐视频生图', models: added }]);
  assert.deepEqual(rows.map(r => r.purposes), [
    ['chat','coding','translate'], ['chat','coding','translate'], ['image'], ['chat','coding','translate'], ['video'], ['asr'],
    ['asr'], ['voice'], ['threed'], ['music'], ['embedding'], [], ['chat','coding','translate'],
  ]);
  assert.equal(queryModels(rows, '重排')[0]?.model, 'bge-reranker-v2-m3');
  assert.equal(rows.filter(r => inSection(r,'embedding',new Set())).length,1);
});

test('同一型号多用途、专家引用与他人使用分开统计，按能力与按实际分配有不同结果', () => {
  const own = { ...first, models:['Same-1','Same-2','seed3d-1'] };
  const ref = (model: string, providerId = 'p') => ({ providerId, model });
  const info: Inventory = { workspace:'x',revision:'a',reserved:[],expert:[ref('Same-1'),ref('Same-1')],params:[],inUseElsewhere:[ref('Same-1','q')],shared:[] };
  const rows = indexModels([own,{ ...own,id:'q',name:'另一个服务商' }],{chat:ref('Same-1'),coding:ref('Same-2')},info);
  const active = rows.filter(row=>inSection(row,'used',new Set()));
  const filter = { query:'',provider:'',series:'',sort:'smart' as const,purpose:'编程' };
  assert.equal(active.length,2);
  assert.deepEqual(active[0].uses,['对话','专家']);
  assert.deepEqual(filterModels(active,'used',filter).rows,[rows[1]]);
  const typed = { ...filter, query:'编程', purpose:'' };
  assert.deepEqual(filterModels(active,'used',typed).rows,[rows[1]]);
  assert.equal(filterModels(rows,'all',typed).rows.length,4);
  assert.deepEqual(filterModels(active,'used',{ ...typed,query:'翻译' }).rows,[]);
  assert.deepEqual(filterModels(active,'used',{ ...typed,query:'专家' }).rows,[rows[0]]);
  const capable = filterModels(rows,'all',filter);
  assert.equal(capable.rows.length,4);
  assert.deepEqual([...capable.providers.values()],[2,2]);
  assert.equal(capable.families.get('same'),4);
  const focused = filterModels(rows,'all',{...filter,query:'same-1',provider:'q',series:'same'});
  assert.deepEqual(focused.rows,[rows[3]]);
  assert.equal(focused.providers.get('p'),1);
  assert.equal(focused.families.get('same'),1);
  assert.equal(focused.purposes.get('对话'),1);
  assert.equal(focused.purposes.has('三维'),false);
  assert.deepEqual(filterModels(rows,'all',{...filter,query:'不存在'}).rows,[]);
});

test('在用优先按当前功能、服务商与完整型号判断，其他版本和未指定来源不跟着点亮', () => {
  const providers = ['a', 'b'].map(id => ({ ...first, id, models: ['demo-2', 'demo-2-pro', 'demo-3', 'demo-4'] }));
  const rows = indexModels(providers, {
    chat: { providerId: 'a', model: 'demo-2' }, coding: { providerId: 'b', model: 'demo-2-pro' },
    translate: { providerId: 'a', model: 'demo-2' },
  });
  const filters = { query:'', purpose:'', provider:'', series:'', sort:'assigned' as const };
  for (const mode of ['chat','coding','translate'] as const) {
    const current = mode === 'coding' ? rows[5] : rows[0];
    assert.deepEqual(rows.filter(r => modelInUse(r, mode)), [current]);
    assert.equal(filterModels(rows, mode, filters).rows[0], current);
  }
  const shown = filterModels(rows,'all',filters).rows;
  assert.deepEqual(new Set(shown.slice(0,2)),new Set([rows[0],rows[5]]));
  assert.equal(shown[2].model,'demo-4');
  assert.deepEqual(rows.filter(r => modelInUse(r,'all','编程')), [rows[5]]);
  assert.deepEqual(rows.filter(r => modelInUse(r,'stars','可分配')), [rows[0],rows[5]]);
  assert.equal(filterModels(rows,'all',{...filters,purpose:'编程'}).rows[0], rows[5]);
  assert.equal(filterModels(rows,'coding',{...filters,provider:'a'}).rows[0],rows[3]);
  assert.equal(filterModels(rows,'coding',{...filters,query:'demo-2'}).rows[0].model,'demo-2');
  assert.deepEqual(filterModels(rows,'coding',{...filters,sort:'source'}).rows, rows);
});

test('在用模型跨页置顶，未指定、失效和他人引用不误标，切换不改原始清单', () => {
  const models = Array.from({ length:100 }, (_,i) => 'model-' + (100-i));
  const ref = { providerId:first.id,model:models[96] };
  const prefs: Inventory = { workspace:'x',revision:'a',reserved:[ref],expert:[],params:[],inUseElsewhere:[ref],shared:[] };
  const view = (id?: string) => {
    const rows = indexModels([{...first,models}], id ? { chat:{ ...ref, model:id } } : {}, prefs);
    return filterModels(rows,'chat',{query:'',provider:'',series:'',sort:'assigned',purpose:''}).rows;
  };
  for (const id of [undefined, 'absent']) assert.equal(view(id).some(r => modelInUse(r,'chat')),false);
  for (const id of [ref.model,models[81]]) {
    const listed = view(id);
    assert.equal(listed[0].model,id);
    assert.equal(listed.filter(r => modelInUse(r,'chat')).length,1);
    assert.equal(listed[1].model,models[0]);
    assert.equal(new Set(listed.map(r => r.key)).size,100);
  }
  assert.equal(models[0], 'model-100');
  const [old] = indexModels([{ ...first, models:['music-1.5'], baseURL:'https://api.minimaxi.com/v1' }],
    {music:{providerId:first.id,model:'music-1.5'}});
  assert.ok(old.issue);
  assert.equal(modelInUse(old,'music'),false);
  assert.equal(modelInUse(old,'all'),false);
});

const allFilters = { query:'', purpose:'', provider:'', series:'', sort:'assigned' as const };
function allocationCases() {
  const ref = { providerId: first.id, model: 'demo-2' };
  return indexModels([
    { ...first, models:['demo-2', 'demo-1', 'bce-rerank'] },
    { ...first, id:'q', name:'另一个来源', models:['demo-2', 'music-1.5'], baseURL:'https://api.minimaxi.com/v1' },
  ], { translate:ref, coding:{...ref, providerId:'q'}, chat:ref, music:{providerId:'q', model:'music-1.5'} });
}

test('可分配只包含在用和未分配，专用接口及下线型号单独计数', () => {
  const rows = allocationCases();
  const byQuery = (query: string) => queryModels(rows,query).map(r=>r.key).sort();
  const all = filterModels(rows,'all',allFilters);
  assert.deepEqual(Object.fromEntries(all.statuses),{active:2,idle:1,unavailable:2});
  assert.deepEqual(byQuery('未分配'),[rows[1].key]);
  assert.deepEqual(byQuery('可分配 未分配'),byQuery('未分配'));
  assert.deepEqual(byQuery('可分配'),[rows[0].key,rows[1].key,rows[3].key].sort());
  assert.deepEqual(byQuery('暂不可分配'),[rows[2].key,rows[4].key].sort());
  assert.deepEqual(byQuery('未分配 在用'),[]);
  assert.deepEqual(byQuery('暂不可分配 可分配'),[]);
  assert.deepEqual(byQuery('已分配'),byQuery('在用模型'));
  assert.deepEqual(byQuery('灵刻 在用'),[rows[0].key]);
  assert.deepEqual(rows[0].uses,['对话','翻译']);
  assert.ok(rows[4].protected);
});

test('指定用途的在用状态按服务商与型号判断，状态条件和搜索词对实际用途的判断一致', () => {
  const rows = allocationCases();
  const byFilter = (query: string, purpose = '') => filterModels(rows,'all',{...allFilters,status:'active',query,purpose});
  assert.deepEqual(byFilter('编程').rows,[rows[3]]);
  assert.deepEqual(byFilter('对话').rows,[rows[0]]);
  assert.deepEqual(byFilter('','编程').rows,[rows[3]]);
  assert.deepEqual(queryModels(rows,'编程 在用'),[rows[3]]);
  assert.deepEqual(queryModels(rows,'在用 对话'),[rows[0]]);
  const chat = rows.filter(row => inSection(row, 'chat', new Set()));
  assert.deepEqual(filterModels(chat,'chat',{...allFilters,status:'active'}).rows,[rows[0]]);
  const idle = filterModels(chat,'chat',{...allFilters,status:'idle'});
  assert.deepEqual(new Set(idle.rows),new Set([rows[1],rows[3]]));
  assert.equal(idle.providers.get('p'),1);
  assert.equal(idle.providers.get('q'),1);
});

test('改变用途时仍可直接选择其他已分配用途，计数不受自己的筛选项干扰', () => {
  const rows = allocationCases();
  for (const status of ['','active'] as const) {
    const query = status ? '' : '在用';
    const res = filterModels(rows,'all',{...allFilters,query,status,purpose:'对话'});
    assert.deepEqual(res.rows,[rows[0]]);
    assert.deepEqual(Object.fromEntries(res.purposes),{对话:1,编程:1,翻译:1});
  }
  const forCode=filterModels(rows,'all',{...allFilters,status:'idle',purpose:'编程'});
  assert.deepEqual(new Set(forCode.rows),new Set([rows[0],rows[1]]));
  assert.deepEqual(Object.fromEntries(forCode.statuses),{active:1,idle:2});
});

test('自定义 ID 恰好为状态词时仍可按完整 ID 查找', () => {
  const rows = indexModels([{ ...first, models:['在用模型','未分配','可分配','暂不可分配','demo-2'] }],
    {chat:{providerId:first.id,model:'demo-2'}});
  for (const row of rows.slice(0,4)) assert.deepEqual(queryModels(rows,row.model),[row]);
});

test('切换语言后，模型列表的已选筛选、跨服务商分配和中英文索引保持不变', async () => {
  const initial = allocationCases();
  const records = (rows: typeof initial) => rows.map(({ key, uses, protected: locked, unavailable }) =>
    ({ key, uses, locked, unavailable }));
  const before = records(initial);
  try {
    await setUiLocale('en', false);
    assert.equal(describePurpose(['coding']), 'Coding');
    assert.equal(describePurpose([], 'bce-rerank'), 'Reranking');
    for (const rows of [initial, allocationCases()]) {
      assert.deepEqual(records(rows), before);
      assert.equal(modelInUse(rows[3], 'coding'), true);
      assert.equal(modelInUse(rows[3], 'chat'), false);
      for (const q of ['Coding active', 'ASSIGNED 编程', '编程 在用']) {
        assert.deepEqual(queryModels(rows, q), [rows[3]], q);
      }
      assert.deepEqual(queryModels(rows, 'Chat 已分配'), [rows[0]]);
      const filtered = filterModels(rows, 'all', { ...allFilters, status: 'active', purpose: '编程' });
      assert.deepEqual(filtered.rows, [rows[3]]);
      assert.equal(filtered.purposes.get('编程'), 1);
      assert.equal(filtered.activePurpose, '编程');
    }
  } finally {
    await setUiLocale('zh-CN', false);
  }
  assert.equal(describePurpose(['coding']), '编程');
  assert.deepEqual(records(allocationCases()), before);
});

test('服务商名及恰好等于英文用途或状态词的型号保留原值，按完整 ID 优先定位', async () => {
  const ids = ['Chat', 'Coding', 'assigned', 'unavailable', '设置', '删除', 'demo-1'];
  try {
    await setUiLocale('en', false);
    const rows = indexModels([{ ...first, name: '设置', models: ids }]);
    for (const row of rows) {
      assert.equal(row.source, '设置');
      const matches = queryModels(rows, row.model);
      // 服务商名与型号相同时保留该服务商的其余结果，完整 ID 排第一。
      if (row.model === row.source) {
        assert.equal(matches[0], row);
        assert.equal(matches.length, rows.length);
      } else assert.deepEqual(matches, [row]);
    }
    assert.deepEqual(groupRows(rows), [{ providerId: first.id, label: '设置', models: ids }]);
  } finally {
    await setUiLocale('zh-CN', false);
  }
});

test('繁体模型筛选区分用途和实际指派，搜索不改写同名型号或自定义 ID', async () => {
  const rows = allocationCases();
  const matches = (q: string) => queryModels(rows, q).map(r => r.key).sort();
  try {
    await setUiLocale('zh-TW', false);
    assert.equal(describePurpose(['coding', 'translate']), '程式設計 / 翻譯');
    for (const [tw, cn] of [
      ['使用中的模型', '已分配'], ['已指派', '已分配'], ['未指派', '未分配'],
      ['可指派', '可分配'], ['暫時無法指派', '暂不可分配'],
      ['對話 已指派', '对话 已分配'], ['程式設計 使用中', '编程 在用'], ['已指派 翻譯', '已分配 翻译'],
    ]) assert.deepEqual(matches(tw), matches(cn), tw);
    assert.deepEqual(queryModels(rows, '程式設計 已指派'), [rows[3]]);
    assert.deepEqual(queryModels(rows, '對話 已指派'), [rows[0]]);
    const custom = indexModels([{ ...first, name: '设置', models: ['已指派', '使用中', '设置-模型-1'] }]);
    for (const id of ['已指派', '使用中', '设置-模型-1']) {
      const byId = queryModels(custom, id);
      assert.equal(byId.length, 1);
      assert.equal(byId[0].model, id);
      assert.equal(byId[0].source, '设置');
    }
  } finally {
    await setUiLocale('zh-CN', false);
  }
});

test('分配后只去掉会隐藏在用模型的筛选词，保留型号和服务商搜索词', () => {
  for (const term of ['未指派', '未分配', 'UnAssigned']) {
    assert.equal(queryAfterAssignment(term + '  Service-1  tt-6.2-astra', 'tt-6.2-astra'), 'Service-1 tt-6.2-astra');
    assert.equal(queryAfterAssignment(term, 'tt-6.2-astra'), '');
    assert.equal(queryAfterAssignment(term, term), term);
    assert.equal(queryAfterAssignment('我的-' + term, 'custom'), '我的-' + term);
    assert.equal(queryAfterAssignment('  翻譯   服務商   ', 'custom'), '  翻譯   服務商   ');
  }
});

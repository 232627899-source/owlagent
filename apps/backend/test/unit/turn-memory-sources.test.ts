import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { MemoryStore, type MemoryProvenance, type RecallMode } from '../../src/memory/store.js';

import { keywordMatcher, tokenize } from '../../src/memory/text-match.js';
import { cosineSim } from '../../src/core/vector-math.js';

const QUERY = '项目配色';
const FACT = '展厅墙面刷成淡蓝色';
const PREF = '封面选用天青色底纹';
const KEYWORD = '项目配色仍须客户复核';
const USER = 'role-a';
type Scope = Parameters<MemoryStore['renderBlockAuto']>[2];

function fresh(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'owl-turn-sources-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  return new MemoryStore(dir);
}

function fill(store: MemoryStore, mode: RecallMode, user = USER) {
  store.setRecallMode(user, mode);
  store.add(user, 'fact', FACT);
  store.add(user, 'fact', KEYWORD);
  store.add(user, 'preference', PREF);
  // 两类都超过注入上限，确保真正进入向量分支。
  for (let i=0; i<26; i++) {
    const code = String(i).padStart(2,'0');
    store.add(user, 'fact', '档案架第'+code+'号');
    store.add(user, 'preference', '常用第'+code+'种纸张');
  }
}

async function read(store: MemoryStore, query = QUERY, scope?: Scope, user = USER) {
  const sources: MemoryProvenance[] = [];
  const block = await store.renderBlockAuto(user, query, scope, result => sources.push(result));
  assert.equal(sources.length, 1, '正文与来源同一轮返回，仅触发一次回调');
  const result = sources[0]!;
  for (const {kind,ref} of result.items) {
    if (kind !== 'profile') assert.ok(block.includes(ref), '来源必须在正文中出现 '+ref);
  }
  return { block, result, refs:result.items.map(x => x.ref) };
}

function vector(text: string) {
  return new Float32Array([QUERY,FACT,PREF].includes(text) ? [1,0] : [0,1]);
}

test('关键词档的正文、来源、排序及截断状态与同步接口一致，不解析嵌入源', async t => {
  const store = fresh(t);
  fill(store, 'keyword');
  store.setProfile(USER, '偏好简明中文');
  let resolutions = 0;
  store.setEmbeddingResolver(() => {resolutions++; throw new Error('不应调用');});
  const {block,result} = await read(store);
  assert.equal(block, store.renderBlock(USER, QUERY));
  assert.deepEqual(result, store.collectProvenance(USER, QUERY));
  assert.equal(result.items[0]?.kind, 'profile');
  assert.equal(result.truncated,true);
  assert.equal(resolutions,0);
  store.setRecallMode('empty','keyword');
  assert.deepEqual((await read(store, QUERY, undefined, 'empty')).result, {items:[],truncated:false});
});

test('解析嵌入源同步抛错时仍可收回关键词正文和来源', async t => {
  const store=fresh(t);
  fill(store,'hybrid');
  store.setEmbeddingResolver(() => {throw new Error('synthetic unavailable provider');});
  const {block,result}=await read(store);
  assert.equal(block,store.renderBlock(USER,QUERY));
  assert.deepEqual(result,store.collectProvenance(USER,QUERY));
  assert.deepEqual((await read(store,QUERY,undefined,'empty')).result,{items:[],truncated:false});
});

test('查询函数同步异常也只调用一次，恢复后下一轮可以重新查询', async t => {
  const store=fresh(t);
  fill(store,'semantic');
  let attempts=0;
  store.setEmbedder(texts=>{
    if(texts.includes(QUERY) && ++attempts===1) throw new Error('synthetic offline');
    return Promise.resolve(texts.map(vector));
  });
  const failed=await read(store);
  assert.equal(attempts,1);
  assert.equal(failed.block,store.renderBlock(USER,QUERY));
  assert.deepEqual(failed.refs,store.collectProvenance(USER,QUERY).items.map(x=>x.ref));
  assert.deepEqual((await read(store)).refs,[FACT,PREF]);
  assert.equal(attempts,2);
});

for (const mode of ['semantic','hybrid'] as const) {
  test(mode+' 档的来源和正文共用排序，两类记忆合计只算一次查询向量，下一轮重新计算', async t => {
    const store = fresh(t);
    fill(store,mode);
    const calls: string[][] = [];
    store.setEmbedder(async texts => {calls.push(texts); return texts.map(vector);});
    const first = await read(store);
    assert.equal(first.result.truncated,true);
    assert.ok(first.refs.includes(FACT) && first.refs.includes(PREF));
    assert.equal(first.refs.includes(KEYWORD),mode==='hybrid');
    assert.equal(first.block.includes(KEYWORD),mode==='hybrid');
    assert.doesNotMatch(first.block,/档案架|纸张/);
    assert.equal(calls.filter(batch => batch.includes(QUERY)).length,1);
    assert.equal(calls.filter(batch => batch.includes(FACT)).length,1);
    assert.equal(calls.filter(batch => batch.includes(PREF)).length,1);
    calls.length=0;
    const next = await read(store);
    assert.deepEqual(calls, [[QUERY]], '同源条目复用，查询不跨轮缓存');
    assert.deepEqual(next.refs, first.refs);
  });
}

test('敏感记忆只收进按需包，未授权会话记忆不进来源或嵌入输入', async t => {
  const store=fresh(t);
  fill(store,'semantic');
  const phone='合成联系人电话 13912345678';
  const scoped='仅原会话可见的预算备注';
  store.add(USER,'fact',phone,true);
  store.add(USER,'fact',scoped,true,{validity:'situational',scopeId:'conv:alpha'});
  const seen:string[]=[];
  store.setEmbedder(async texts => {seen.push(...texts);return texts.map(vector);});
  const scope={scopeId:'conv:beta',sensitive:'gate' as const,onDemand:[] as {name:string;text:string}[]};
  const {block,refs}=await read(store,QUERY,scope);
  assert.equal(scope.onDemand.length,1);
  assert.ok(scope.onDemand[0]!.text.includes(phone));
  assert.ok(!scope.onDemand[0]!.text.includes(scoped));
  for(const text of [scoped,phone]) {
    assert.ok(!refs.includes(text) && !block.includes(text) && !seen.includes(text));
  }
  const allowed=await read(store,'名片上填写联系电话',{...scope,scopeId:'conv:alpha',onDemand:[]});
  assert.ok(allowed.refs.includes(phone) && allowed.refs.includes(scoped));
});

test('异步查询失败时两类都回落关键词，失败不会污染下一轮', async t => {
  const store=fresh(t);
  fill(store,'semantic');
  let queries=0;
  store.setEmbedder(async texts => {
    if(texts.includes(QUERY) && ++queries===1) throw new Error('synthetic offline');
    return texts.map(vector);
  });
  const failed=await read(store);
  assert.equal(queries,1);
  assert.equal(failed.block,store.renderBlock(USER,QUERY));
  assert.deepEqual(failed.refs,store.collectProvenance(USER,QUERY).items.map(x=>x.ref));
  const recovered=await read(store);
  assert.equal(queries,2);
  assert.deepEqual(recovered.refs,[FACT,PREF]);
});

test('并行会话按工作区和嵌入源隔离，即使查询文本和记忆相同也不混用', async t => {
  const store=fresh(t);
  fill(store,'semantic','east');
  fill(store,'semantic','west');
  const counts=new Map<string,number>();
  store.setEmbeddingResolver(user=>({sig:user,embed:async texts=>{
    if(texts.includes(QUERY)) counts.set(user,(counts.get(user)||0)+1);
    await new Promise<void>(r=>setImmediate(r));
    return texts.map(x=>new Float32Array(x===QUERY || x===(user==='east'?FACT:PREF) ? [1,0] : [0,1]));
  }}));
  const [east,west]=await Promise.all(['east','west'].map(user=>read(store,QUERY,undefined,user)));
  assert.deepEqual(east.refs,[FACT]);
  assert.deepEqual(west.refs,[PREF]);
  assert.equal(counts.get('east'),1);
  assert.equal(counts.get('west'),1);
  assert.deepEqual((await read(store,QUERY,undefined,'east')).refs,[FACT]);
});


test('记忆关键词长短两条路径都与逐个 includes 一致，不改变输入和重复匹配', () => {
  const long = Array.from({length:320},(_, i) => '验收批次' + String.fromCharCode(0x4e00+i) + ' Model' + i).join(' ');
  for (const ctx of ['', ' ', '🔧', '旧 机 甲 A B', '机台A22，编号 SH2101', '机 型 标 QX-001B ' + long, long.repeat(5)]) {
    const match=keywordMatcher(ctx);
    const tokens=tokenize(ctx);
    assert.equal(match===null,tokens.length===0);
    const rows=['', '机 型', '旧旧 部件', '机台A22 A22', '工位号sh2101x', 'QX-001b机型', '验收批次 Model12 Model123 MODEL123', '➜机🔧型', long.slice(0,1741)];
    for (const s of rows.concat(rows.toReversed())) {
      assert.equal(match?.(s) ?? 0, tokens.filter(v=>s.toLowerCase().includes(v)).length,s.slice(0,20));
    }
  }
});

test('不需要择优时跳过向量配置读取，来源及正文仍一致', async t => {
  const store=fresh(t);
  store.setRecallMode(USER,'semantic');
  store.add(USER,'fact',FACT);
  store.add(USER,'preference',PREF);
  let resolutions=0;
  store.setEmbeddingResolver(()=>{resolutions++;throw new Error('不应读取模型配置');});
  assert.equal(await store.renderBlockAuto(USER,QUERY),store.renderBlock(USER,QUERY));
  assert.deepEqual((await read(store)).result,store.collectProvenance(USER,QUERY));
  assert.deepEqual(await store.collectProvenanceAuto(USER,QUERY),store.collectProvenance(USER,QUERY));
  assert.equal(resolutions,0);
});

test('语义检索不接受维度错位、无穷、全零或缺失向量，回落后可恢复', async t => {
  assert.equal(cosineSim(Float32Array.of(1,0),Float32Array.of(1)),0);
  assert.equal(cosineSim(Float32Array.of(1,0),Float32Array.of(Number.NaN,0)),0);
  const store=fresh(t);
  fill(store,'semantic');
  for (const [i,broken] of [[0,0],[1],[Number.NaN,1],[Infinity,0],[]].entries()) {
    const sig='test-invalid-'+i;
    let healthy=false;
    let actualCalls=0;
    store.setEmbeddingResolver(()=>({ sig,embed:async texts=>texts.map(text=>{
      if(text===FACT || text===PREF) {
        actualCalls++;
        if(!healthy)return new Float32Array(broken);
      }
      return vector(text);
    }) }));
    const result=await read(store);
    assert.equal(result.block,store.renderBlock(USER,QUERY),'无效向量 '+i);
    assert.ok(result.result.items.every(src=>Number.isFinite(src.score)));
    healthy=true;
    assert.deepEqual((await read(store)).refs,[FACT,PREF]);
    assert.equal(actualCalls,4,'无效向量不能污染后续请求');
  }
});

test('同一个向量源维度发生变化后刷新条目缓存，不混合不同代的向量', async t => {
  const store=fresh(t);
  fill(store,'semantic');
  let dim=2;
  let count=0;
  store.setEmbedder(async texts=>texts.map(text=>{
    if (text===FACT) count++;
    return dim===2 ? vector(text) : Float32Array.of(0,0,Number([QUERY,KEYWORD].includes(text)),Number(![QUERY,KEYWORD].includes(text)));
  }));
  assert.deepEqual((await read(store)).refs,[FACT,PREF]);
  dim=4;
  assert.deepEqual((await read(store)).refs,[KEYWORD]);
  assert.deepEqual((await read(store)).refs,[KEYWORD]);
  assert.equal(count,2);
});

test('无效向量不会让近义重复体检漏掉重复项，自动写入仍走文字比对', async t => {
  const store=fresh(t);
  const a='会议纪要一律使用简约蓝色页眉';
  const b='会议纪要统一使用简约蓝色页眉';
  store.add(USER,'preference',a);
  store.setEmbedder(async texts=>texts.map(()=>Float32Array.of(0,0)));
  assert.equal(await store.addAuto(USER,'preference',b),false);
  store.add(USER,'preference',b);
  const result=await store.findNearDuplicates(USER);
  assert.equal(result.method,'token');
  assert.equal(result.groups.length,1);
  assert.deepEqual(new Set(result.groups[0].items.map(x=>x.text)),new Set([a,b]));
});

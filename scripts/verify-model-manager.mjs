// Exercises the production UI against a deterministic, isolated catalog. No remote calls.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { chromium } from 'playwright'
import { actAs, modKey } from './client-os.mjs'
import { getGroups, same } from './model-catalog-fixture.mjs'

const dist = resolve(process.argv[2] || 'apps/frontend/dist')
const out = process.argv[3]
if (out) mkdirSync(out, { recursive: true })
const origin = 'http://127.0.0.1:52188'
const initial = [99,63,42,31,14]
async function scenario(browser, label, width, height, counts=initial, opts={}) {
  const page = await browser.newPage({
    viewport: { width, height }, locale:'zh-CN', serviceWorkers:'block', hasTouch:width<=800,
    reducedMotion:'reduce', permissions:['clipboard-read', 'clipboard-write'],
  })
  await actAs(page)
  if (opts.traditional) await page.addInitScript(() => localStorage.setItem('owlagent.locale', 'zh-TW'))
  page.setDefaultTimeout(5000)
  const user = {username:'qa',role:'admin',permissions:{}}
  const groups = getGroups(counts).map((g,i) => ({...g,hasKey:i!==3,baseURL:'https://models'+i+'.example.test/v1'}))
  for (const g of groups) {
    if (g.models.length >= 20) g.models.splice(12,8,'tt-image-2.6-guan','banana-3-token','seedance-2','seed3d-1','whisper-asr','my-tts','music-gen','text-embedding-v1')
  }
  const key = (i, model=same) => ({providerId:'p'+i, model})
  let chat = key(0), roles = {translate:key(2,'removed-translate-1'),image:key(0,'tt-image-2.6-guan'), coding:key(1,'Qwen3-Coder')}
  const shared = g => g.id === 'p2' || opts.incoming
  const info = {workspace:'qa',revision:'1',reserved:[chat,...Object.values(roles)],expert:[key(3,'DeepSeek-R1')],params:[],inUseElsewhere:[key(0,'kimi-k3')],shared:['p0']}
  const api={
    '/api/bootstrap/state':{loginRequired:false},'/api/auth/bootstrap-token':{hasModel:true,token:'offline',user},
    '/api/auth/me':{user},'/api/models/state':{hasModel:true},'/api/chat/conversations':{conversations:[]},
    '/api/personas':{activeId:'',personas:[]}, '/api/health':{ok:true,ready:true,mediaAvailable:true},
    '/api/models/share/targets':{myRoles:[{key:'boss',label:'管理',shared:false}],otherUsers:[],sharedProviderIds:['p0']},
  }
  const remote = Array.from({length:501},(_,i)=>'Nova-'+i+'-'+(i%3===1?'Vision':'Pro'))
  const candidates = () => groups.flatMap(g=>g.models.map((model,i)=>({providerId:g.id,model,name:g.name,isDefault:!i})))
  const expert = {moaOn:false,deepOn:false,moaModels:[],synthModel:null,get candidates(){return candidates()}}
  const version=()=>({workspace:info.workspace,revision:info.revision})
  const errors=[], writes=[], hits=[]
  let conflict=false, failure=false
  page.on('pageerror',e=>errors.push(e.message))
  page.on('console',msg=>{ if (msg.type()==='warning' && msg.text().includes('[Vue warn]')) errors.push(msg.text()) })
  await page.addInitScript(({dark,large})=>{
    localStorage.setItem('owlagent.theme', dark?'dark':'light')
    if (large) localStorage.setItem('owlagent.largeText','1')
  },opts)
  await page.routeWebSocket('**/*',ws=>ws.close())
  await page.route('**/*',async route=>{
    const req = route.request()
    const url = new URL(req.url())
    if(url.origin!==origin)return route.abort()
    const p=url.pathname
    if (!p.startsWith('/api/')) {
      const f=join(dist,p==='/'?'index.html':p)
      return f.startsWith(dist+sep)&&existsSync(f)?route.fulfill({path:f}):route.abort()
    }
    hits.push(p)
    const send=(json,status=200)=>route.fulfill({json,status})
    if(p==='/api/models/providers' && req.method()==='GET')return send({
      providers:groups.filter(g=>!shared(g)),defaultProvider:chat.providerId,defaultModel:chat.model,
      inventory:info,roles,activeRoleId:'',sharedWithMe:[{from:'qa-source',label:'项目组',providers:groups.filter(shared)}],
    })
    if(p==='/api/models/chat-picker')return send({groups,current:chat,workspace:info.workspace,activeRoleId:'',
      reasoning:{kind:'levels',level:'auto',levels:[{key:'auto',label:'自动',hint:''}]}})
    if(p==='/api/models/expert' && req.method()==='GET')return send({...expert,inventory:version()})
    if(p.startsWith('/api/models/') && req.method()==='POST'){
      const q=req.postDataJSON()
      writes.push([p,q])
      if(failure) {failure=false;return send({ok:false,error:'暂时无法写入'},503)}
      if(conflict) {conflict=false;info.revision+='!';return send({error:'模型配置已在别处更改'},409)}
      if(p.endsWith('/default')||p.endsWith('/roles')){
        assert.equal(q.inventory.revision,info.revision)
        if(q.role){
          if(q.model) roles[q.role]={providerId:q.providerId,model:q.model}
          else delete roles[q.role]
        } else chat={providerId:q.providerId,model:q.model}
        info.revision+='a'
        info.reserved=[chat,...Object.values(roles)]
        return send({ok:true,roles,inventory:info})
      }
      if(p.endsWith('/inventory')){
        assert.equal(q.workspace,'qa'); assert.equal(q.revision,info.revision)
        const provider=id=>groups.find(g=>g.id===id&&!shared(g))
        const current=provider(q.providerId)
        let changed=0
        if(q.action==='remove'){
          for(const {providerId,models} of q.groups) {
            const source=provider(providerId)
            for (const m of models) assert(![...info.reserved,...info.expert,...info.inUseElsewhere].some(r=>r.providerId===providerId&&r.model===m))
            source.models=source.models.filter(m=>!models.includes(m));changed+=models.length
          }
        } else if(q.action==='append'){
          current.models.push(...q.models); changed=q.models.length
        } else if(q.action==='settings'){
          current.maxOutputTokens=q.maxOutputTokens;if(q.name)current.name=q.name;changed=1
        } else if(q.action==='rename'){
          current.models=current.models.map(m=>m===q.model?q.next:m);changed=1
        } else if(q.action==='delete-provider'){
          groups.splice(groups.indexOf(current),1);changed=1
        }
        info.revision+='i'
        return send({ok:true,changed})
      }
      if (p.endsWith('/expert')) {
        assert.deepEqual(q.inventory,version())
        await new Promise(resolve=>setTimeout(resolve,360))
        Object.assign(expert,q)
        info.revision+='x'
        return send({...expert,ok:true,inventory:version()})
      }
      if (p.endsWith('/test')) return send({ok:true,models:remote})
      if (p.endsWith('/providers')) {
        assert.deepEqual(q.inventory,version())
        const provider={id:'p5',name:'研发网关',type:'openai-compatible',baseURL:'https://new.example.test/v1',models:q.models,hasKey:true}
        groups.push(provider)
        info.revision+='p'
        return send({provider})
      }
    }
    return send(api[p]||{ok:true,items:[],models:[],profiles:[],list:[],skills:[],personas:[]})
  })
  const loc=s=>page.locator(s)
  const choose = async (label,value) => {
    const picker=loc('.filters .model-select').filter({has:page.getByRole('combobox',{name:label})})
    await picker.locator('.model-trigger').click()
    await picker.locator('[data-value="' + value + '"]').click()
  }
  const modal=loc('[data-sheet=model-manager]')
  const search=loc('.library .model-search input')
  const items=loc('.model-line')
  const first=items.first()
  const mode=async key=>{
    if(await loc('.switches select').isVisible())await loc('.switches select').selectOption(key)
    else if(['all','stars','used','providers'].includes(key))await loc('.purpose-nav [data-section="'+key+'"]').click()
    else await loc('.mtab').nth(['chat','coding','translate','embedding','image','video','voice'].indexOf(key)).click()
  }
  const total=async()=> Number(await loc('.column-head b').textContent({timeout:3000}))
  const open=async()=>{
    await loc('.composer-input').press(modKey('k'))
    await loc('.cp-input').fill(opts.traditional ? '模型設定' : '模型配置')
    await loc('.cp-input').press('Enter')
    await search.waitFor()
  }
  const shot=async n=>{
    await page.evaluate(()=>document.fonts.ready)
    await page.waitForTimeout(100)
    if (out) await modal.screenshot({path:join(out,label+'-'+n+'.png'),animations:'disabled'})
    const issues=await modal.evaluate(el=>{
      const bounds=el.getBoundingClientRect()
      const out=[]
      if(bounds.left<-.5||bounds.right>innerWidth+.5||bounds.top<-.5||bounds.bottom>innerHeight+.5)out.push('viewport')
      for(const x of [el,...el.querySelectorAll('.content,.filters,.scroll,.bulk,.pager,.source-scroll,.switches,.grid-line,.manage,.head-title,.add-page,.detail,.ph,.purpose-nav,.append-page,.model-title,.in-use-badge')]){
        if(!x.clientWidth)continue
        if(x.scrollWidth>x.clientWidth+2)out.push(x.className+': horizontal overflow '+(x.scrollWidth-x.clientWidth))
        if(getComputedStyle(x).overflowY==='hidden' && x.scrollHeight>x.clientHeight+2)out.push(x.className+': clipped '+(x.scrollHeight-x.clientHeight))
        if(x.classList.contains('scroll')&&x.clientHeight<50)out.push('too short '+x.clientHeight)
      }
      return out
    })
    assert.deepEqual(issues,[],label+' '+n+': '+issues.join(' / '))
  }
  try{
    await page.goto(origin,{waitUntil:'domcontentloaded'})
    await loc('.composer-input').waitFor()
    const start=await page.evaluate(()=>performance.now())
    await open()
    const elapsed=await page.evaluate(()=>performance.now())-start
    assert.equal(await total(),counts.reduce((a,b)=>a+b,0))
    assert.equal(await items.count(),30)
    if (opts.traditional) {
      await search.fill('程式設計 已指派')
      assert.equal(await total(),1)
      assert.equal(await first.getAttribute('data-model'),'Qwen3-Coder')
      await search.fill('')
      await mode('translate')
      await search.fill('未指派 tt-6.2-astra')
      const target=loc('.model-line[data-provider=p1][data-model="tt-6.2-astra"]')
      await target.locator('.mtag').first().click()
      await loc('.detail [data-purpose=translate]').click()
      await target.locator('.in-use-badge').waitFor()
      assert.deepEqual(roles.translate,key(1))
      assert.equal(await search.inputValue(),'tt-6.2-astra')
      assert.equal((await target.locator('.in-use-badge').innerText()).trim(),'使用中的模型')
      await shot('assigned')
      await search.fill('')
      await mode('used')
      await search.fill('翻譯 已指派')
      assert.equal(await total(),1)
      assert.equal(await first.getAttribute('data-provider'),'p1')
      assert.equal(await first.getAttribute('data-model'),same)
      assert.equal(writes.filter(([path])=>path.endsWith('/roles')).length,1)
      assert.deepEqual(errors,[])
      return
    }
    assert.equal(await loc('.sort .value').textContent(),'在用优先')
    const activeRows=loc('.model-line.in-use')
    assert.equal(await activeRows.count(),4)
    assert.equal(await activeRows.locator('.in-use-badge').count(),4)
    assert(await items.evaluateAll(els=>els.every((el,i)=>el.classList.contains('in-use')===(i<4))))
    assert.notEqual(await first.evaluate(el=>getComputedStyle(el).backgroundColor),await items.nth(4).evaluate(el=>getComputedStyle(el).backgroundColor))
    const changeStatus=async value=>{
      const filter=loc('.status-filter')
      await filter.locator('.model-trigger').click()
      const option=filter.locator('[data-value="'+value+'"]')
      const expected=Number(await option.locator('small').textContent())
      await option.click()
      assert.equal(await total(),expected)
    }
    const size=await total()
    await changeStatus('active')
    assert.equal(await total(),4)
    assert.equal(await activeRows.count(),4)
    await search.fill('编程')
    assert.equal(await total(),1)
    assert.equal(await first.getAttribute('data-model'),'Qwen3-Coder')
    await search.fill('')
    await changeStatus('idle')
    assert.equal(await activeRows.count(),0)
    const idle=await total()
    await changeStatus('available')
    assert.equal(await total(),idle+4)
    await changeStatus('')
    assert.equal(await total(),size)
    await search.fill('在用模型')
    assert.equal(await total(),4)
    await search.fill('')
    const changeSort=async value=>{
      await loc('.sort .model-trigger').click()
      await loc('.sort [data-value="'+value+'"]').click()
    }
    await changeSort('source')
    assert.equal(await first.getAttribute('data-model'),same)
    await changeSort('name')
    const alphabetical=await items.evaluateAll(els=>els.map(el=>el.dataset.model))
    assert.deepEqual(alphabetical,[...alphabetical].sort(new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'}).compare))
    await changeSort('assigned')
    assert.equal(await first.locator('.assigned.empty').count(),0)
    await changeSort('smart')
    assert.equal(await loc('.sort .value').textContent(),'新版优先')
    await changeSort('assigned')
    assert.equal(writes.length,0)
    assert(!hits.includes('/api/chat/tts/local/status'))
    await shot('list')
    // 最后一行原本只露出“收起”，展开的操作仍被分页栏遮着。
    const tail = items.last()
    await tail.locator('.more').click()
    const action = tail.locator('.detail .line-actions button:enabled').first()
    await action.waitFor()
    await page.waitForFunction(() => {
      const b=document.querySelector('.detail .line-actions button:enabled')
      if(!b) return false
      const r=b.getBoundingClientRect()
      return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
    })
    await tail.locator('.more').click()
    console.log(label,await total(),'from command to search',Math.round(elapsed),'ms')
    await search.fill('ＴＴ ６．２ Astra')
    assert.equal(await total(),counts.length)
    await first.locator('.star').click()
    await loc('.column-head input').check()
    assert.equal(await loc('.model-line.marked').count(),counts.length)
    assert.equal(await activeRows.count(),1)
    assert.equal(await loc('.model-line.marked:not(.in-use) .in-use-badge').count(),0)
    await shot('bulk')
    await loc('.bulk .cancel').click()
    await search.fill('')
    await mode('stars')
    assert.equal(await total(),1)
    await first.locator('.tick input').check()
    await first.locator('.star').click()
    assert.equal(await loc('.bulk').count(),0)
    assert.equal(await items.count(),0)
    await mode('all')
    await search.fill(same)
    await first.locator('.star').click()
    await search.fill('')
    await mode('used')
    assert.equal(await total(),4)
    const coding = loc('.model-line[data-model="Qwen3-Coder"]').first()
    assert.equal(await coding.locator('.usage').textContent(), '可用 · 对话 / 编程 / 翻译')
    assert.match(await coding.locator('.assigned').innerText(),/编程/)
    assert.match(await loc('.model-line[data-model="DeepSeek-R1"] .assigned').first().innerText(),/专家配置/)
    await shot('used')
    await search.fill('编程')
    assert.equal(await total(),1)
    assert.equal(await first.getAttribute('data-model'),'Qwen3-Coder')
    await search.fill('专家')
    assert.equal(await total(),1)
    assert.equal(await first.getAttribute('data-model'),'DeepSeek-R1')
    await search.fill('')
    assert.equal(await loc('.repair').count(),1)
    await loc('.repair').getByText('重新选择翻译模型').click()
    assert.match(await loc('[data-testid=model-role-dangling]').textContent(),/removed-translate-1/)
    assert.equal(writes.length,0)
    await mode('used')
    await choose('筛选分配用途','编程')
    assert.equal(await total(),1)
    assert.equal(await first.getAttribute('data-provider'),'p1')
    await mode('all')
    assert.equal(await total(),counts.reduce((a,b)=>a+b,0))
    await choose('筛选模型用途','编程')
    assert.ok(await total()>counts.length)
    assert.equal(await loc('.assigned svg,.usage svg,.tab-dot:not(.warn)').count(),0)
    await first.locator('.tick input').check()
    await search.fill('Qwen3-Coder')
    assert.equal(await loc('.bulk').count(),0)
    assert.equal(await total(),counts.length)
    await loc('.filters .reset').click()
    assert.equal(await total(),counts.reduce((a,b)=>a+b,0))
    await first.locator('.mtag').click()
    assert.equal(await loc('.detail').count(),1)
    await first.locator('.more').click()
    assert.equal(writes.length,0)
    await mode('all')
    await loc('.pager button[aria-label=下一页]').click()
    await first.locator('.tick input').check()
    await loc('.pager select').selectOption('1')
    await first.locator('.tick input').check()
    await loc('.bulk .selected').click()
    assert.equal(await total(),2)
    await loc('.bulk .cancel').click()
    await mode('providers')
    await shot('providers')
    await mode('all')
    if (label==='desktop' || label==='narrow') {
      await page.keyboard.press(modKey('f'))
      assert(await search.evaluate(el=>el===document.activeElement))
      await search.fill('灵刻 TT Image ２.６ 官转')
      assert.equal(await total(),1)
      assert.equal(await first.getAttribute('data-model'),'tt-image-2.6-guan')
      await search.fill('不存在的型号')
      await loc('.no-results button').click()
      assert.equal(await total(),249)
      await search.fill('kimi')
      await search.press('Escape')
      assert.equal(await search.inputValue(),'')
      const sourceCombo=loc('.filters [aria-label=筛选服务商][role=combobox]')
      await sourceCombo.click()
      await sourceCombo.press('Escape')
      assert.equal(await sourceCombo.getAttribute('aria-expanded'),'false')
      assert(await search.isVisible())
      await choose('筛选服务商','p4')
      assert.equal(await sourceCombo.locator('.value').textContent(),groups[4].name)
      assert(await sourceCombo.evaluate(e=>e.scrollWidth<=e.clientWidth+1 && e.scrollHeight<=e.clientHeight+1))
      await shot('long-source')
      await choose('筛选服务商','p0')
      assert.equal(await total(),99)
      await choose('筛选模型系列','tt')
      assert.equal(await total(),groups[0].models.filter(m=>/^tt[^a-z]/i.test(m)).length)
      await choose('筛选模型系列','')
      await loc('.column-head input').check()
      await loc('.pager select').selectOption('4')
      assert.equal(await loc('.model-line.marked').count(),9)
      await first.locator('.tick input').uncheck()
      assert(await loc('.column-head input').evaluate(el=>el.indeterminate))
      await loc('.bulk .selected').click()
      assert.equal(await total(),98)
      await loc('.bulk').getByText('收藏',{exact:true}).click()
      await mode('stars')
      await choose('筛选服务商','')
      assert.equal(await total(),98)
      await loc('.column-head input').check()
      await loc('.bulk').getByText('取消收藏',{exact:true}).click()
      assert.equal(await items.count(),0)
      await mode('all')
      await search.fill(same)
      await loc('.column-head input').check()
      await loc('.bulk').getByText('复制 ID',{exact:true}).click()
      await loc('.feedback').filter({hasText:'已去重'}).waitFor()
      assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),same)
      await loc('.bulk .remove').click()
      assert.match(await loc('.confirm h3').innerText(),/移除 3 个/)
      assert.match(await loc('.confirm .safe').innerText(),/已跳过 2 个/)
      await shot('confirm')
      await page.keyboard.press('Escape')
      assert.equal(await loc('.bulk').count(),1)
      assert.equal(writes.length,0)
      await loc('.bulk .remove').click()
      failure=true
      const send=loc('[data-testid=confirm-remove]')
      await send.click()
      await loc('.confirm [role=alert]').waitFor()
      assert.equal(groups.filter(g=>g.models.includes(same)).length,5)
      await send.click()
      await loc('.confirm').waitFor({state:'hidden'})
      assert.equal(await total(),2)
      assert.deepEqual(writes.at(-1)[1].groups.map(g=>g.providerId),['p1','p3','p4'])
      assert.deepEqual(groups.filter(g=>g.models.includes(same)).map(g=>g.id),['p0','p2'])
      await search.fill('灵刻 kimi-k3')
      await first.locator('.more').click()
      assert(!await loc('.detail .remove').count())
      await search.fill('项目组 kimi-k3')
      await first.locator('.more').click()
      assert(!await loc('.detail .remove').count())
      assert(!await loc('.detail').getByText('修改 ID').count())
      await search.fill('灵刻 gem-4-carbon')
      await first.locator('.star').click()
      await first.locator('.more').click()
      await loc('.detail').getByText('修改 ID').click()
      const edit=loc('.edit-id')
      await edit.fill('gem-4-sky')
      await edit.evaluate(el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true})))
      assert.equal(writes.length,2)
      await edit.press('Enter')
      await edit.waitFor({state:'hidden'})
      await search.fill('gem-4-sky')
      assert.equal(await total(),1)
      assert.equal(await first.locator('.star').getAttribute('aria-pressed'),'true')
      await first.locator('.tick input').check()
      await loc('.bulk .remove').click()
      conflict=true
      await send.click()
      await loc('.selection-error').waitFor()
      await search.waitFor()
      assert.equal(await total(),246)
      assert.equal(await loc('.bulk').count(),0)
      assert(groups[0].models.includes('gem-4-sky'))
      await loc('.selection-error button').click()
      await mode('providers')
      const source=loc('.providers-page [data-provider=p0]')
      await source.locator('.settings').click()
      await source.locator('.limit input[inputmode]').fill('2.1')
      await source.locator('.limit button').click()
      await source.locator('.warning').waitFor()
      const rename=source.locator('.rename textarea')
      await rename.fill('零词元大模型 · 企业团队的自定义名称 · '+ 'LongAccountName'.repeat(4))
      assert(await rename.evaluate(e=>e.scrollHeight<=e.clientHeight+1 && e.scrollWidth<=e.clientWidth+1))
      await shot('edit-long-name')
      await rename.fill('产品组')
      await source.locator('.limit input[inputmode]').fill('8096')
      await source.locator('.limit button').click()
      await loc('.providers-page .feedback').filter({hasText:'已保存'}).waitFor()
      assert.equal(groups[0].maxOutputTokens,8096)
      assert.equal(groups[0].name,'产品组')
      await shot('settings')
      await source.locator('.compact').click()
      await loc('.append-page textarea').fill('新系列-1，测试-2\n测试-2;新系列-3\n'+same)
      assert.match(await loc('.append-page .counts').innerText(),/可新增 3 个.*跳过 2 个/)
      const extra = [
        ['谷歌-Gemini-旗舰','对话'], ['图像生成-1.0','生图'], ['文生视频-2','视频'], ['语音转文字','语音识别'],
        ['文字转语音','语音合成'], ['三维建模','三维'], ['广告配乐','音乐'], ['bge-m3','向量'], ['bge-reranker-v2-m3','重排'], ['realtime-audio','实时音频'],
      ]
      const raw=await loc('.append-page textarea').inputValue()
      await loc('.append-page textarea').fill(raw+'\n'+extra.map(x=>x[0]).join('\n'))
      for(const [model,kind] of extra) {
        const group=loc('.preview button').filter({hasText:kind})
        await group.click()
        assert((await loc('.preview pre').textContent()).split('\n').includes(model),model+' '+kind)
        await group.click()
      }
      await shot('append')
      await loc('.append-page button[type=submit]').click()
      await search.waitFor()
      assert.equal(await total(),102+extra.length)
      for(const [model,kind] of extra) {
        await search.fill(model)
        const row=loc('.model-line[data-model="'+model+'"]')
        const special = kind === '重排' || kind === '实时音频'
        assert.equal((await row.locator('.usage').textContent()).trim(),special ? '用途 · ' + kind + '暂不可分配' : '可用 · ' + (kind === '对话' ? '对话 / 编程 / 翻译' : kind))
        if (special) {
          await row.locator('.more').click()
          assert.equal(await row.locator('button[data-purpose]').count(), 0)
          await row.locator('.more').click()
        }
      }
      await search.fill('')
      await choose('筛选模型系列','新系列')
      assert.equal(await total(),2)
      await choose('筛选模型系列','')
      await choose('筛选服务商','')
      await search.fill('新系列')
      assert.equal(await total(),2)
      await search.fill('')
      await mode('voice')
      await loc('.sound-sub').nth(1).click()
      await loc('.model-line[data-provider=p0][data-model="whisper-asr"] .mtag').click()
      await loc('.detail').getByText('设为语音识别模型').click()
      await loc('.mtag.on').waitFor()
      assert.equal(roles.asr?.model,'whisper-asr')
      assert.equal(await activeRows.count(),1)
      assert.equal(await first.locator('.in-use-badge').innerText(),'在用模型')
      assert.equal(await first.getAttribute('data-provider'),'p0')
      assert.equal(await first.getAttribute('aria-current'),'true')
      // 保存失败或接口冲突时，列表仍指向上一次实际保存的型号。
      for (const status of [503,409]) {
        failure=status===503
        conflict=status===409
        await loc('.model-line[data-provider=p1][data-model="whisper-asr"] .more').click()
        await loc('.detail [data-purpose=asr]').click()
        await loc('.selection-error').waitFor()
        await first.locator('.more:enabled').waitFor()
        assert.equal(await activeRows.count(),1)
        assert.equal(await first.getAttribute('data-provider'),'p0')
        assert.equal(roles.asr?.providerId,'p0')
        await loc('.selection-error button').click()
        if(await loc('.detail').count()) await loc('.model-line.expanded .more').click()
      }
      await mode('translate')
      await search.fill('tt-6.2-astra')
      await loc('.model-line[data-provider=p0] .mtag').first().click()
      const changeTranslation=loc('.detail [data-purpose=translate]')
      await changeTranslation.click()
      await loc('[data-testid=model-role-dangling]').waitFor({state:'hidden'})
      assert.deepEqual(roles.translate,chat)
      await mode('used')
      const assigned=loc('.model-line[data-provider=p0][data-model="tt-6.2-astra"] .assigned > span')
      assert.equal(await assigned.count(),2)
      assert.equal(await total(),5)
      await choose('筛选分配用途','翻译')
      assert.equal(await total(),1)
      await first.locator('.more').click()
      await changeTranslation.click()
      await loc('.no-results').waitFor()
      assert.equal(roles.translate,undefined)
      assert.deepEqual(chat,key(0))
      await loc('.filters .reset').click()
      await mode('embedding')
      await loc('.sound-sub').nth(1).click()
      assert.equal(await loc('.model-line').count(),0)
      assert.match(await loc('.harness-card').innerText(),/豆包搜索/)
      await mode('all')
      await modal.locator('.head-btn.add').click()
      await loc('.prov').filter({hasText:'OpenAI 兼容'}).click()
      await loc('.form input[type=password]').fill('offline-fixture')
      await loc('.form .actions').getByText('测试连通').click()
      const box=loc('.import-choices')
      await box.locator('.import-row').first().waitFor()
      assert.equal(await box.locator('.import-row').count(),20)
      assert.match(await box.locator('summary').innerText(),/1 \/ 501/)
      await box.locator('input[type=search]').fill('nova vision')
      await box.getByText('只选匹配项').click()
      const expected=remote.filter(m=>m.includes('Vision'))
      assert.match(await box.locator('summary').innerText(),/167 \/ 501/)
      await box.getByText('下一页').click()
      const excluded=await box.locator('.import-row bdi').first().textContent()
      assert.ok(expected.includes(excluded))
      await box.locator('.import-row input').first().uncheck()
      expected.splice(expected.indexOf(excluded),1)
      await box.getByText('查看已选').click()
      await shot('import')
      assert(!await loc('input[type=checkbox]').last().isChecked())
      const previousWrites=writes.length
      await loc('.form .actions button.primary').click()
      await search.waitFor()
      assert.equal(writes.length,previousWrites+1)
      assert.deepEqual(writes.at(-1)[1].models,expected)
      assert.deepEqual(chat,key(0))
      assert.equal(await total(),415+extra.length)
      await modal.locator('[aria-label=专家模式]').click()
      const expertModal=loc('[data-sheet=expert]')
      await expertModal.locator('.sw').first().click()
      await loc('.expert-filter input').fill('团队 QWEN 3 Coder')
      assert.equal(await loc('.participant').count(),1)
      await loc('.participant input').check()
      await loc('.participant .synth').click()
      await page.waitForTimeout(250)
      await loc('.expert-filter input').fill('产品组 tt 6 luna')
      await loc('.participant input').check()
      await loc('.expert-filter button').click()
      assert.equal(await loc('.participant').count(),groups.length+2)
      if(out)await expertModal.screenshot({path:join(out,label+'-expert.png')})
      assert(await expertModal.evaluate(el=>el.scrollWidth<=el.clientWidth+2))
      await expertModal.locator('.ph .x').click()
      await expertModal.waitFor({state:'hidden'})
      assert.equal(expert.moaModels.length,groups.length+2)
      assert.deepEqual(expert.synthModel,key(2,'Qwen3-Coder'))
      assert.equal(writes.filter(w=>w[0].endsWith('/expert')).length,2)
      await search.waitFor()
      // END IMPORT
      await modal.locator('.ph .x').click()
      await loc('[data-testid=model-chip]').click()
      await loc('[data-testid=model-menu]').waitFor()
      await loc('.mb-search').fill('gem-4-sky')
      assert.equal(await loc('.mc-star').getAttribute('aria-pressed'),'true')
      await loc('.mc-star').click()
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      await open()
      await mode('stars')
      assert.equal(await items.count(),0)
      await mode('all')
    }

    assert.deepEqual(errors,[])
  } catch(e) {
    if (out) await page.screenshot({path:join(out,label+'-error.png')})
    console.error(label,errors,writes.map(w=>w[0]))
    throw e
  } finally { await page.close() }
}
const browser=await chromium.launch({executablePath:process.env.OWLAGENT_TEST_CHROME||undefined})
try {
  await scenario(browser,'traditional',1380,880,[99,91,83,72,64,45,31,21,11],{traditional:true})
  await scenario(browser,'desktop',1440,900)
  await scenario(browser,'narrow',390,844,initial,{dark:true,large:true})
  await scenario(browser,'small',320,568,initial,{large:true})
  await scenario(browser,'horizontal',720,330)
  await scenario(browser,'zoom200',640,300)
  await scenario(browser,'phoneWide',568,320)
  await scenario(browser,'large',1380,880,[450,317,202,171,100],{dark:true,large:true})
} finally { await browser.close() }

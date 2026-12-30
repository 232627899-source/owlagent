// Run with node scripts/verify-panel-layouts.mjs [dist] [screenshot-directory] [panel-keys] [widths] [light|dark].
// Chromium receives only the local build and the fixtures below. No live account, data or service.
// With panel key knowledge, add library (admin) or reader after the theme to test populated lists.
import { knowledgeFixture, checkKnowledge } from './knowledge-scenarios.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { chromium } from 'playwright'
import { actAs, modKey } from './client-os.mjs'

const dist = resolve(process.argv[2] || 'apps/frontend/dist')
const out = process.argv[3] || 'qa_artifacts/panel-layouts'
if (out) mkdirSync(out, { recursive: true })

import 'tsx/esm'
import { pathToFileURL } from 'node:url'
const defaults=async name=>import(pathToFileURL(resolve('apps/backend/src/memory/'+name+'.ts')).href)
const {normalizeBrandStyle}=await defaults('brandstyle')
const {PPT_FORMAT_DEFAULTS}=await defaults('pptformat')
const {DOC_FORMAT_DEFAULTS}=await defaults('docformat')
const {VIDEO_FORMAT_DEFAULTS}=await defaults('videoformat')
import {execFileSync} from 'node:child_process'
const clip=(!process.argv[4]||process.argv[4].split(',').includes('studio')) ? execFileSync('ffmpeg',['-loglevel','error','-nostdin','-f','lavfi','-i','testsrc2=size=384x216:rate=12:duration=3','-an','-c:v','libvpx','-threads','2','-f','webm','pipe:1']) : null
import { readFileSync,writeFileSync } from 'node:fs'
const registry = readFileSync('apps/frontend/src/panels/registry.ts','utf8')
const labels = Object.fromEntries([...registry.matchAll(/key: '([^']+)', label: '([^']+)'/g)].map(x=>[x[1],x[2]]))
const at = Date.now()
const names=['研发组 · 每日进度','销售支持与客户需求汇总','企业微信 · 交付验收','钉钉 · 售后反馈','区域机器人调试记录']
const platforms = [['wechat','微信'],['feishu','飞书'],['wecom','企业微信'],['dingtalk','钉钉'],['qq','QQ']].map(([platform,label],i)=>({platform,label,authMethod:[0,2].includes(i)?'scan':'credentials',credentialFields:[0,2].includes(i)?[]:[{key:'appId',label:'应用 ID'},{key:'appSecret',label:'应用密钥',secret:true}],note:'请在应用管理中查看接入信息。'}))
const channels=names.map((name,i)=>({...platforms[i],platformLabel:platforms[i].label,name,id:'test'+i,enabled:i!==3,status:i===1?'error':i===3?'unconfigured':'connected',lastError:i===1?'无法连接服务器，请检查网络。':'',requireMention:true}))
const longBrief=Array.from({length:46},(_,i)=>'第'+(i+1)+'页　核对分组记录及验收状态，保留原始数值。').join('\n')+'\n末页复测时间待确认。'
const messages=['帮我核对这周的交付记录。','一号车已通过试运行，二号车缺少返航记录。','需要提前准备什么？','**验收前**请补充满载测试记录和充电日志。\n\n- 记录返航时间和到站电量\n- 在交接清单中注明负责人',longBrief,process.argv[7]==='long-count'?'核对'.repeat(772):'周五验收前，请现场工程师补齐二号车的满载返航数据，并在交接记录中签字。'].map((text,i)=>({id:'m'+i,ts:at-120000*(6-i),direction:i%2?'out':'in',kind:'text',fromName:i%2?'助手':'测试员',text,...(i===3?{envelope:{codingPlan:{steps:[{text:'核对记录',status:'done'},{text:'复核照片',status:'failed',note:'缺少设备照片'}]},
 statuses:Array.from({length:12},(_,step)=>'记录 '+(step+1)),skills:[{name:'核对记录'}],sources:[{source:'mem',ref:'交接记录',score:.8},{source:'kb-own',ref:'现场手册'}],think:'核对记录与日期。',toolCalls:[{name:'read_file',summary:'阅读记录'},{name:'web_search',summary:'找到 3 条'},{name:'make_image',summary:'生成示意图'},{name:'mcp__report__export',summary:'导出一份'}]}}:{})}))
const users=['本机管理员','EnterpriseAutomationArtificial-A','EnterpriseAutomationArtificial-B','研发组长'].map((username,i)=>({username,role:i?'user':'admin',profileDir:'fixture',disabled:false,builtin:!i,permissions:{chat:true,skills:true,channels:true,profiles:true},modelAccess:{mode:'all'},createdAt:at,lastLoginAt:at}))
const rpaCategories=['操作浏览器','本机文件','命令与桌面','控制流','AI 处理','文档处理','知识库整理','媒体生成','联网与检索','操作电脑与命令']
const personas=['项目助理','产品经理','品牌顾问'].map((name,i)=>({id:'p'+i,name,description:'整理交付记录和项目进度。',systemPrompt:'整理进度',createdAt:at,updatedAt:at}))
const api = {
 '/api/chat/journal':{events:Array.from({length:30},(_,i)=>({ts:at-i*60000,seq:i+1,kind:'plan',source:i%2?'任务计划':'交接记录',data:{steps:i===28?['done','doing','failed','skip','unchecked','pending'].map((status,n)=>({text:'第'+(n+1)+'项交接检查',status})):[{text:'核对第'+i+'组交接记录',status:'done'}]}}))},
 '/api/tools/catalog':{catalog:[]},'/api/tools/settings':{disabled:[]},'/api/tools/overrides':{specs:{},overrides:{}},
 '/api/rpa/modules':{groups:[...rpaCategories,'助手与自动化'].map((category,i)=>({category,modules:[{id:'module'+i,kind:'fixture.'+i,label:category+'示例',desc:'核对这一类模块的图标和说明。',category,risk:i===2?'high':'low',gated:i===7?'image':'',argsSchema:{},paramsTemplate:{}}]})),excluded:[]},
 '/api/plugins/presets':{presets:[]},'/api/plugins/system-modules':{modules:[]},
 '/api/chat/ppt/source':{ok:true,title:'交接检查表',markdown:'# 核对记录',pages:[{title:'核对记录',bullets:[]}],catalog:[{id:'cards',name:'信息卡片',group:'内容',thumb:'cards'}]},
 '/api/chat/ppt/render':{ok:true,layout:{w:12192000,h:6858000,pages:['ffffff','e8f3f4','eef1fa'].map((color,i)=>({
   bg:{kind:'solid',color},shapes:[{kind:'text',x:1080000,y:2300000,w:9900000,h:1400000,oid:2,src:'shape:2',
     paras:[{align:'left',runs:[{t:['试运行交接清单','核对记录','交接要求'][i],sz:40,bold:true,color:'15443F'}]}]}]}))}},

 '/api/version':{version:'1.0.0'},'/api/bootstrap/state':{loginRequired:false},'/api/auth/bootstrap-token':{token:'test',user:users[0]},
 '/api/auth/me':{user:users[0]},'/api/models/state':{hasModel:true},'/api/personas':{personas,defaultRole:{name:'项目助理'}},
 '/api/chat/conversations':{conversations:[{id:'sample',title:'机器人试运行记录',updatedAt:at,messages:[{role:'user',content:messages[0].text},{role:'assistant',content:messages[1].text}]}]},
 '/api/models/chat-picker':{current:{providerId:'test',model:'测试模型'},groups:[{id:'test',name:'本机模型',type:'ollama',models:['测试模型']}],reasoning:{kind:'levels',level:'auto',levels:[]}},
 '/api/memory':{facts:[],preferences:[],profile:''},'/api/memory/brand-style':{customized:false,style:normalizeBrandStyle({})},'/api/memory/doc-format':{format:DOC_FORMAT_DEFAULTS},'/api/memory/ppt-format':{format:PPT_FORMAT_DEFAULTS},'/api/memory/video-format':{format:VIDEO_FORMAT_DEFAULTS},'/api/studio/recordings':{recordings:[{url:'/fixture/rec1.webm',name:'屏幕录制 12-24 0812.webm',bytes:18400000,savedAt:at-3600000},{url:'/fixture/rec2.webm',name:'二号车满载返航与充电记录讲解（给现场工程师看的完整版）.webm',bytes:214000000,savedAt:at-90000000}],folder:'示例文件夹'},'/api/studio/jobs':{jobs:[]},'/api/studio/projects':{projects:[{id:'a',name:'车间巡检演示',updatedAt:at-3600000,bytes:48200},{id:'b',name:'二号车返航记录与验收说明',updatedAt:at-86400000,bytes:131000}]},'/api/mcp/transports':{transports:[
   {transport:'stdio',label:'本地进程（stdio）',note:'填写启动命令和参数。'},
   {transport:'sse',label:'远程（SSE）',note:'填写 SSE 端点。'},
   {transport:'http',label:'远程（Streamable HTTP）',note:'填写 HTTP 端点。'},
 ]},'/api/mcp/allowlist':{allowlist:[]},'/api/mcp/pending-admin':{pending:[]},'/api/gateways':{gateways:[]},'/api/groupchat':{rooms:[{id:'team',name:'交付准备和生产排期讨论',inviteCode:'DEMO',compress:{enabled:true,triggerTokens:5000,maxHistoryTokens:2000,keepRecent:6},aiMembers:[{name:'项目助理',profileId:'p0'}],humanMembers:[{name:'我'}]}]},'/api/groupchat/team/messages':{messages:messages.map(m=>({...m,sender:m.direction==='in'?{name:'我',kind:'human'}:{name:'项目助理',kind:'ai'},...(m.id==='m5'?{attachments:['交接清单.docx','复测数据.xlsx','验收汇报.pptx','现场手册.pdf'].map(name=>({kind:'file',name,mime:'',url:'/fixture/'+name}))}:{})}))},'/api/cleanup/scan':{totalFiles:0,totalBytes:0,olderThanDays:30,byUser:[],expiredCount:0,expiredBytes:0,expired:[],observed:[]},
 '/api/channels/access/wechat':{mode:'allowlist',allowed:['test_contact_1','test_contact_2'],seen:[]},
 '/api/users':{users,permissionKeys:['chat','skills','channels','profiles','memory'],builtinRoles:[]},'/api/channels':{channels},'/api/channels/platforms':{platforms},'/api/jobs':{jobs:[]},'/api/jobs/pending':{total:0,items:[]},
 '/api/models/providers':{providers:[],models:[],roles:{}, inventory:{workspace:'single',revision:'A',expert:[],reserved:[],inUseElsewhere:[],params:[],shared:[]}},'/api/models/roles':{roles:[]},'/api/skills':{skills:[{id:'t1',name:'交付清单核对',category:'项目管理',prompt:'核对交付项、负责人和日期，列出待确认事项。',description:'标记缺失项目',enabled:true,createdAt:at,updatedAt:at,triggers:'交付',usageCount:0}]},
}
const fallback={accounts:[],catalog:[],targets:[{name:"产品经理",workspaceKey:"p1"}],manifest:{identity:{name:"交付清单核对"},enabled:true,generation:"v1",generationLabel:"指令",triggers:{keywords:["交付"],examples:[]},layers:[],version:{current:1,total:1},useCount:0},review:{id:"t1",summary:"暂时没有运行记录。",generation:"v1",stats:{useCount:0,appliedCount:0},enabled:true,findings:[],suggestions:[]},versions:[],ok:true,items:[],list:[],channels:[],providers:[],profiles:[],skills:[],files:[],roles:[],personas:[],models:[],entries:[],records:[],logs:[],groups:[],jobs:[],plugins:[],servers:[],data:[],folders:[],packages:[],policies:[],projects:[],users:[],flows:[],templates:[],rules:[],sources:[],lessons:[],categories:[],sessions:[],tasks:[],results:[],backups:[],stats:{},config:{},settings:{},status:'idle',total:0}
const special={journal:'[data-sheet=journal-view]',canvas:'.cv',pptedit:'.pe',records:'.cr-screen',login:'.login',setup:'.setup',palette:'.cp-panel',projects:'.pp-panel',rpa:'.rpa-page', 'translate-live':'.tl-card',studio:'.overlay .panel',browser:'.bd',account:'.account-page'}
const wait=ms=>new Promise(r=>setTimeout(r,ms))
const report=[]
async function check(key,w,h,dark=false){
 const name=key+'-'+w+(dark?'-dark':'')
 const page=await browser.newPage({viewport:{width:w,height:h},locale:'zh-CN',serviceWorkers:'block',hasTouch:w<800,reducedMotion:'reduce'})
 await actAs(page)
 const loc=s=>page.locator(s).first()
 const savedSlides=[]
 const errors=[], urls=new Set(), dialog=special[key]||'.overlay .panel'
 const fixture = key === 'knowledge' && ['library', 'reader'].includes(process.argv[7]) ? knowledgeFixture(at, users, process.argv[7] === 'reader') : null
 let issue
 page.setDefaultTimeout(3200)
 page.on('pageerror',e=>errors.push(e.message.slice(0,120)))
 await page.addInitScript(theme=>localStorage.setItem('owlagent.theme',theme),dark?'dark':'light')
 await page.routeWebSocket('**/*',ws=>ws.close())
 const origin='http://127.0.0.1:52187'
 await page.route('**/*',async route=>{
  const req=route.request(),url=new URL(req.url()),p=url.pathname
  if(url.origin!==origin)return route.abort()
  if (p.startsWith('/api/')){
   urls.add(p)
   if (key==='pptedit' && p==='/api/chat/ppt/edit') {
     savedSlides.push(req.postDataJSON())
     return route.fulfill({json:{ok:true,url:'/fixture/edited.pptx',name:'新交接记录.pptx',ext:'pptx',mime:'application/vnd.openxmlformats-officedocument.presentationml.presentation'}})
   }
   if(fixture && fixture.accepts(p)) return fixture.handle(route, req, url, p)
   if(p==='/api/chat/conversations'&&['pptedit','canvas'].includes(key)) {
     const copy=structuredClone(api[p])
     const msg=copy.conversations[0].messages[1]
     if(key==='canvas')msg.images=['/owlagent-logo.png']
     else msg.docs=[{name:'交接检查表',ext:'pptx',url:'/fixture/demo.pptx'}]
     return route.fulfill({json:copy})
   }
   if(key==='login'&&p==='/api/bootstrap/state')return route.fulfill({json:{loginRequired:true}})
   if(p.startsWith('/api/channels/')&&p.endsWith('/messages'))return route.fulfill({json:{messages:[...Array.from({length:48},(_,i)=>({...messages[0],text:i?'历史记录'+i:'早期交付说明',id:'old'+i,ts:at-3000000+i*1000})),...messages]}})
   return route.fulfill({json:api[p]||fallback})
  }
  const f=join(dist,p==='/'?'index.html':p)
  return f.startsWith(dist+sep)&&existsSync(f)?route.fulfill({path:f}):route.abort()
 })
 async function snap(tag='',selector=dialog) {
  await loc(selector).waitFor({state:'visible'})
  await page.evaluate(()=>document.fonts.ready)
  assert.ok(await page.evaluate(async()=> (await document.fonts.load('300 14px "Source Han Sans CN"', '会话')).some(f=>f.status==='loaded')), 'local font unavailable')
  if(key==='memory'&&tag==='-2') await loc('.pv-title').waitFor()
  await wait(225)
  const data=await page.evaluate(sel=>{
    const root=document.querySelector(sel)
    const els=[root,...root.querySelectorAll('*')].filter(e=>e.clientWidth&&e.getClientRects().length)
    const over=[],outside=[],small=[],font=[]
    const tag=e=>(e.tagName.toLowerCase()+'.'+String(e.className).trim().replaceAll(' ','.')).slice(0,54)
    for(const el of els) {
      const cs=getComputedStyle(el),r=el.getBoundingClientRect(),isText=Array.from(el.childNodes).some(n=>n.nodeType===3&&n.textContent.trim())
      // 横屏时标题的读屏副本只占 1×1。仅当可见标题逐字相同才将副本与正常文字分开核对。
      const liveCopy=el.matches('.result-status[role="status"][aria-live="polite"]') && cs.clipPath==='inset(50%)' &&
        el.clientWidth===1 && el.clientHeight===1 && root.querySelector('.cp-group')?.innerText.trim()===el.innerText.trim()
      // 剪辑器时间线本来就横着滚，画中画四角的把手本来就挑在框外，这两处不算出界。
      if(!liveCopy&&el.scrollWidth>el.clientWidth+3&&cs.overflowX!=='auto'&&cs.overflowX!=='scroll'&&!el.matches('input,textarea,select,.se-overlay-handle')&&cs.textOverflow!=='ellipsis')over.push([tag(el),el.clientWidth,el.scrollWidth])
      if((r.left < -2 || r.right > innerWidth+2)&&!el.closest('pre,.se-tl-scroll'))outside.push(tag(el))
      if(isText&&parseFloat(cs.fontSize)<12)small.push(tag(el))
      if(isText&&!/Source Han Sans CN|monospace/.test(cs.fontFamily))font.push(tag(el))
    }
    const r=root.getBoundingClientRect()
    return {box:[r.x,r.y,r.width,r.height].map(Math.round),over:over.slice(0,7),outside:[...new Set(outside)].slice(0,6),small:[...new Set(small)].slice(0,6),font:[...new Set(font)].slice(0,6),words:root.innerText?.slice(0,120)}
  },selector)
  await page.screenshot({path:join(out,name+tag+'.png'),animations:'disabled'})
  report.push({name:name+tag,...data,errors:[...errors],urls:[...urls]})
  if(data.over.length||data.outside.length||data.font.length||errors.length)console.log(name+tag,JSON.stringify([data.over.slice(0,2),data.outside.slice(0,2),data.font.slice(0,2),errors.slice(0,1)]))
 }
 try {
  await page.goto(origin+(key==='login'||key==='setup'?'/#/'+key:'/'),{waitUntil:'domcontentloaded'})
  if(!['setup','login'].includes(key)){
   await loc('.composer-input').waitFor()
   if(key==='journal'||key==='browser'){
     await loc('.bubble.ai').waitFor()
     if(w<1280) await loc('.show-workbench').click()
     await loc('.wb-panel').waitFor()
     if(key==='journal'){
       await loc('.wb-panel [aria-label="查看会话日志"]').click()
       await loc('.ev').waitFor()
     }else{
       await loc('.wb-panel .dock-btn.browser').click()
     await loc('.bd').waitFor()
     assert.ok(await loc('.bd').evaluate(el=>!el.getAnimations().length && el.getBoundingClientRect().x>=0), '减少动效下不应滑入或越界')
     }
   } else if(key==='canvas'){
     await loc('.img-card').hover()
     await loc('.img-quick-btn').click()
     await loc('.cv-canvas').waitFor()
   } else if(key==='pptedit'){
     await loc('.doc-card').hover()
     await loc('.doc-edit-btn').click()
     await loc('.pe-mode').waitFor()
   } else if(key==='records'){
     await loc('.cs-handle:visible, .cs-channels:visible').waitFor()
     if(await loc('.cs-handle').isVisible())await loc('.cs-handle').click()
     await loc('.cs-channels').click()
   } else {
     await loc('.composer-input').press(modKey('k'))
     await loc('.cp-input').waitFor()
     if(key==='palette'){
      await loc('.cp-input').fill('模型与助手')
      await loc('.cp-item').first().waitFor()
      const heading=page.getByRole('heading',{name:'模型与助手',exact:true})
      const status=page.getByRole('status').and(page.locator('.result-status[aria-live="polite"]'))
      assert.ok((await status.innerText()).includes('模型与助手'),'missing live search status')
      assert.ok(await heading.evaluate(el=>{
        const r=el.getBoundingClientRect()
        return r.width>0 && r.height>0 && r.left>=0 && r.right<=innerWidth && r.top>=0 && r.bottom<=innerHeight &&
          el.scrollWidth<=el.clientWidth+1 && el.scrollHeight<=el.clientHeight+1
      }),'visible category title clipped')
     } else if(key!=='settings'){
      await loc('.cp-input').fill(labels[key]||key)
      await page.getByText(labels[key]||key,{exact:true}).and(page.locator('.cp-label')).first().click()
     }
   }
  }
  await snap()
  const click=async (selector)=>{await loc(selector).click();await wait(140)}
  const variants=async (selector,indices)=>{for(const i of indices){await page.locator(selector).nth(i).click(); await snap('-'+i)}}
  if(key==='channels'){
   const first=page.locator('.list .item').first()
   assert.equal(await first.locator('.mini.danger').count(),0)
   await first.locator('.extra').click()
   await first.locator('.mini.danger').click()
   await snap('-delete-confirm')
   await first.getByText('取消',{exact:true}).click()
   await first.locator('.extra').click()
   assert.equal(await first.locator('.extra-row').count(),0)
   await click('.iops .mini.ok')
   await snap('-scan','.qr-box')
   await click('.qr-box .x')
   await page.getByText('访问权限',{exact:true}).first().click()
   await snap('-access','[data-sheet="gateway-access"]')
   await click('[data-sheet="gateway-access"] .x')
   await click('.panel button.add')
   await snap('-form')
   await click('.panel .pbtn:nth-child(2)')
   await snap('-credentials')
   await click('.guide-h')
   await snap('-guide')
  }
  if(key==='records'){
   if(process.argv[7]==='long-count'){
     const count=page.locator('.cr-thread .msg-len').last()
     await count.scrollIntoViewIfNeeded()
     assert.equal((await count.innerText()).trim(),'· 1544 字')
     await snap('-count')
     console.log(w,'1544 字')
   }
   const history=page.locator('.cr-thread .cr-history')
   await history.first().locator('.cr-failed').waitFor()
   // 长消息会让历史记录滚出屏幕，content-visibility:auto 在屏外会跳过文字渲染。
   const failure=history.first().locator('.cr-state.failed')
   await failure.scrollIntoViewIfNeeded()
   await failure.evaluate(el=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))))
   assert.equal(await failure.innerText(),'失败')
   await history.first().locator('summary').click()
   await history.last().locator('summary').click()
   assert.equal(await history.last().locator('li').count(),12)
   assert.equal(await history.last().locator('.doing').count(),0)
   await snap('-history')
   await history.last().locator('summary').click()
   const groups=page.locator('.cr-source-groups summary')
   assert.deepEqual(await groups.allTextContents(),['引用来源 · 1','长期记忆 · 1'])
   for(const group of await groups.all()) await group.click()
   assert.equal(await page.locator('.cr-source-groups details[open] .cr-src-item').count(),2)
   await snap('-sources')
   for(const group of await groups.all()) await group.click()
   for(const [head,body] of [['.think-head','.think-body'],['.skills-head','.skills-body'],['.tool-collapsed','.tool-expanded-body']]){
     const row='.cr-thread .run-notes '
     assert.equal(await loc(row+head).getAttribute('aria-expanded'),'false')
     await click(row+head)
     await loc(row+body).waitFor()
     await snap('-'+head.slice(1))
     await click(row+head)
     await loc(row+body).waitFor({state:'hidden'})
   }
   const records=loc('.cr-body')
   const scrollBottom=()=>records.evaluate(el=>el.scrollTo({top:el.scrollHeight,behavior:'instant'}))
   const assertBottom=()=>page.waitForFunction(()=>{
     const el=document.querySelector('.cr-body')
     return el.scrollHeight-el.clientHeight-el.scrollTop<3
   })
   await history.last().locator('summary').click()
   await scrollBottom()
   await assertBottom()
   assert.deepEqual(await history.evaluateAll(rows=>rows.map(el=>el.open)),[false,true])
   await click('.cr-top [title="搜索消息"]')
   await loc('.cr-search-input').fill('交付')
   await snap('-search')
   await loc('.cr-search-input').fill('早期交付说明')
   await page.getByText('早期交付说明',{exact:true}).waitFor()
   await loc('.cr-search-input').press('Escape')
   await loc('.cr-search-input').waitFor({state:'hidden'})
   assert.equal(await page.locator('.cr-thread .msg').count(),20)
   await assertBottom()
   const received=page.locator('.cr-thread .msg.user').filter({hasText:'第30页'}).first()
   assert.deepEqual(await history.evaluateAll(rows=>rows.map(el=>el.open)),[false,true])
   await received.scrollIntoViewIfNeeded()
   const toggle=received.locator('.read-toggle')
   assert.equal(await toggle.getAttribute('aria-expanded'),'false')
   await toggle.click()
   await snap('-read')
   assert.equal(await toggle.getAttribute('aria-expanded'),'true')
   await toggle.click()
   await received.locator('.user-text').click({button:'right',position:{x:25,y:12}})
   await snap('-actions','.cr-menu')
   await page.getByRole('button',{name:'编辑并重发',exact:true}).click()
   const edit=loc('.cr-edit-area')
   assert.equal(await edit.inputValue(),longBrief)
   await snap('-editing')
   await edit.fill('等待交接')
   await edit.press('Shift+Enter')
   assert.equal(await edit.inputValue(),'等待交接\n')
   await edit.press('Escape')
   await edit.waitFor({state:'hidden'})
   assert.equal(await received.locator('.user-text').textContent(),longBrief)
   const marker=page.getByText('历史记录43',{exact:true})
   await marker.evaluate(el=>el.scrollIntoView({block:'start',behavior:'instant'}))
   await wait(160)
   const position=await records.evaluate(el=>el.scrollTop)
   const top=(await marker.boundingBox()).y
   assert.ok(position>350,'必须从历史记录中部搜索，原位置为 '+position)
   await snap('-before-query')
   await click('.cr-top [title="搜索消息"]')
   await loc('.cr-search-input').fill('末页复测时间')
   await page.waitForFunction(()=>[...document.querySelectorAll('.cr-thread .msg')].filter(m=>m.offsetHeight).length===1)
   assert.equal(await toggle.count(),0)
   assert.ok(await received.evaluate(el=>el.clientHeight>900))
   assert.ok(await received.locator('.message-window').evaluate(el=>el.scrollHeight<=el.clientHeight+1 && el.innerText.endsWith('末页复测时间待确认。')))
   await snap('-found')
   await loc('.cr-search-input').press('Escape')
   await marker.waitFor()
   await wait(260)
   const restored=(await marker.boundingBox()).y
   assert.ok(Math.abs(restored-top)<3,JSON.stringify({top,restored,position}))
   await snap('-after-query')
   await received.scrollIntoViewIfNeeded()
   await toggle.waitFor()
   assert.equal(await toggle.getAttribute('aria-expanded'),'false')

   await click('.cr-wb-fab')
   await snap('-workbench','.cr-wb-panel')
   const drawer=loc('.cr-wb-panel')
   const drawerPlan=drawer.locator('.cr-history').first()
   assert.ok(await drawer.evaluate(e=>e.contains(document.activeElement)))
   assert.equal(await drawerPlan.locator('.cr-state.failed').innerText(),'失败')
   assert.match(await drawerPlan.innerText(),/缺少设备照片/)
   assert.equal(await drawer.locator('.cr-wb-step.done').count(),0)
   const taskHead=drawer.locator('.cr-wb-task-head').first()
   assert.equal(await taskHead.getAttribute('aria-expanded'),'true')
   assert.ok(await drawer.locator('.cr-wb-task-title').first().evaluate(el=>el.scrollWidth<=el.clientWidth+1 && el.clientWidth>=200))
   await taskHead.click()
   assert.equal(await taskHead.getAttribute('aria-expanded'),'false')
   await taskHead.press('Enter')
   const recordsSummary=drawer.locator('.cr-history').nth(1)
   await recordsSummary.locator('summary').click()
   assert.equal(await recordsSummary.locator('li').count(),12)
   await snap('-progress','.cr-wb-panel')
   await drawer.locator('.locate').first().click()
   await drawer.waitFor({state:'hidden'})
   await page.waitForFunction(()=>document.activeElement?.dataset.messageId==='m3')
   assert.ok(await page.locator('[data-message-id="m3"]').evaluate(el=>{
     const y=el.getBoundingClientRect().top,body=el.closest('.cr-body').getBoundingClientRect()
     return y>=body.top-2 && y<body.bottom
   }))
   await click('.cr-top [title="搜索消息"]')
   await loc('.cr-search-input').fill('缺少设备照片')
   await page.locator('.cr-thread .cr-history .cr-history-note').first().waitFor()
   await loc('.cr-search-input').press('Escape')
   await loc('.cr-search-input').waitFor({state:'hidden'})
   assert.deepEqual(await history.evaluateAll(rows=>rows.map(el=>el.open)),[false,true])
   await click('.cr-wb-fab')
   await page.keyboard.press('Escape')
   await click('.cr-more summary')
   await click('.cr-options .danger')
   await snap('-clear')
   await click('.cr-options button')
   assert.equal(await page.locator('.cr-more[open]').count(),0)
   await click('.cr-top [title="搜索消息"]')
   await loc('.cr-search-input').fill('早期交付说明')
   await page.getByText('早期交付说明',{exact:true}).waitFor()
   await click('.cr-source-select [role=combobox]')
   const choice=page.getByRole('option',{name:channels[2].name,exact:true})
   await choice.waitFor()
   await choice.click()
   assert.equal(await loc('.cr-source-select .value').innerText(),channels[2].name)
   assert.equal(await page.locator('.cr-source-select [aria-expanded=true]').count(),0)
   await loc('.cr-search-input').waitFor({state:'hidden'})
   await loc('.cr-thread .msg').first().waitFor()
   await assertBottom()
   await loc('.cr-destination').filter({hasText:'企业微信'}).waitFor()
  }
  if(key==='memory'){
    await variants('.panel .tabs .tab',[1,2,3,4,5])
    const animationSwitch=loc('button[role="switch"][aria-label="启用三维动画格式"]')
    await animationSwitch.click({trial:true,timeout:5000})
    assert.ok(await animationSwitch.evaluate(el=>el.offsetWidth>=42 && el.querySelector('.track').offsetWidth>=42),'format toggle shrank under long description')
    await snap('-animation-switch')
  }
  const byLabel=async (sel,label)=>{await page.locator(sel).and(page.getByText(label,{exact:true})).first().click();await wait(180)}
  if(key==='skills') {
    await byLabel('.iops button','更多')
    await snap('-actions')
    for(const [label,suffix] of [['清单','manifest'],['复盘','review'],['复制到角色','copy']]){
     await byLabel('.iops button',label)
     await snap('-'+suffix,'.sub-overlay .sub-card')
     await click('.sub-overlay .sub-card .x')
    }
    await byLabel('.iops button','版本')
    await loc('.backups').waitFor()
    await snap('-versions')
    await variants('.panel .skill-tab',[1,2,3,0]);await click('.panel .add'); await snap('-form','.skill-edit-card') }
  if(fixture) await checkKnowledge({ page, snap, fixture })
  else if(key==='knowledge') { await click('.panel .add');await snap('-new');await click('.kb-editor .x');await variants('.panel .tabbtn',[1,2,3]) }
  if(key==='studio'){
    const option=page.locator('.panel .chk input').last()
    const before=await option.isChecked()
    await option.click()
    assert.equal(await option.isChecked(),!before)
    await option.click()
    assert.equal(await option.isChecked(),before)
    await variants('.panel .tab',[1,2])
  }
  if(key==='memory'){
    const writes=[]
    page.on('request',r=>{if(r.url().includes('/api/memory/') && !['GET','HEAD'].includes(r.method())) writes.push(r.method())})
    await page.locator('.panel .tabs .tab').nth(3).click()
    await loc('.dp-retry').waitFor()
    const groups=page.locator('.df-group')
    assert.equal(await groups.count(),4)
    assert.equal(await page.locator('.df-group[open]').count(),0)
    for(let i=0;i<4;i++){
      const group=groups.nth(i)
      await group.locator('summary').click()
      assert.ok(await group.locator('input,textarea').first().isVisible())
      await snap('-format'+i)
      await group.locator('summary').click()
    }
    const views=page.locator('.dp-views button')
    await loc('.dp-page').scrollIntoViewIfNeeded()
    await snap('-cover-error')
    await page.route('**/api/memory/doc-format/default-*',r=>r.fulfill({path:join(dist,'owlagent-logo.png')}))
    await click('.dp-retry button')
    await page.waitForFunction(()=>document.querySelector('.dp-cover-glyph')?.naturalWidth>0)
    assert.equal(await loc('.dp-retry').count(),0)
    await loc('.dp-page').scrollIntoViewIfNeeded()
    await snap('-cover-background')
    assert.ok(await loc('.dp-bg').evaluate(img=>img.naturalWidth>0))
    await click('.dp-hide')
    assert.equal(await loc('.dp-bg').count(),0)
    await loc('.dp-page').scrollIntoViewIfNeeded()
    await snap('-cover')
    await views.nth(1).click()
    await loc('.dp-content').waitFor()
    assert.equal(await views.nth(1).getAttribute('aria-pressed'),'true')
    assert.equal(await loc('.dp-cover').count(),0)
    assert.ok(await loc('.dp-content div:nth-child(2)').evaluate(el=>parseFloat(getComputedStyle(el).fontSize)>=13))
    await loc('.dp-page').scrollIntoViewIfNeeded()
    await snap('-body')
    await views.first().click()
    await loc('.dp-cover').waitFor()
    await click('.dp-hide')
    await loc('.dp-bg').waitFor()
    assert.equal(await loc('.df-editor input[type=checkbox]').isChecked(),DOC_FORMAT_DEFAULTS.enabled)
    assert.deepEqual(writes,[])
  }
  if(key==='models') {
    const mobile = await loc('.switches select').isVisible()
    const selected = async key => {
      if (mobile) assert.equal(await loc('.switches select').inputValue(),key)
      else {
        assert.equal(await page.locator('.purpose-nav [aria-pressed=true]').count(),1)
        assert.equal(await loc('.purpose-nav [aria-pressed=true]').getAttribute('data-section'),key)
      }
    }
    await selected('all')
    assert.equal(await page.locator('.panel .mtab').count(),7)
    assert.equal(await page.locator('.mtab .tab-dot:not(.warn)').count(),0)
    assert.equal(await loc('.purpose-nav [data-section=used]').innerText().then(t=>t.includes('已分配')),true)
    await click('.panel .add')
    await snap('-add')
    await click('.panel .prov')
    await snap('-key')
    await click('.panel .back-link')
    for (const [i,kind] of ['chat','coding','translate','embedding','image','video','voice'].entries()) {
      if (mobile) {
        await loc('.switches select').selectOption(kind)
        await selected(kind)
      } else {
        await page.locator('.panel .mtab').nth(i).click()
        assert.equal(await page.locator('.mtab[aria-pressed=true]').count(),1)
        assert.equal(await page.locator('.mtab').nth(i).getAttribute('aria-pressed'),'true')
      }
      await snap('-'+i)
    }
    for(const i of [1,2]){await page.locator('.sound-sub').nth(i).click();assert.equal(await page.locator('.sound-sub').nth(i).getAttribute('aria-pressed'),'true');await snap('-sound'+i)}
  }
  if(key==='users'){
   const names=page.locator('.list .who .uname')
   assert.equal(await names.count(),users.length)
   const wholeNames=async selector=>assert.ok(await page.locator(selector).evaluateAll(list=>list.length>0 && list.every(el=>
    el.clientWidth>0 && el.scrollWidth<=el.clientWidth+1 && el.scrollHeight<=el.clientHeight+1 && getComputedStyle(el).textOverflow!=='ellipsis'
   )),'account name truncated')
   await wholeNames('.list .who .uname')
   await byLabel('.ops button','更多')
   await wholeNames('.list .who .uname')
   await snap('-more')
   await byLabel('.ops button','编辑')
   await snap('-edit')
   await click('.editor .cancel')
   await byLabel('.panel .add','＋ 新建用户')
   await snap('-add')
   await click('.addform .cancel')
   await byLabel('.panel .batch-btn','批量授权')
   await loc('.batchform').waitFor()
   const batch=page.locator('.usergrid .userchk')
   assert.deepEqual(await batch.locator('.uname').allTextContents(),users.map(u=>u.username))
   await wholeNames('.usergrid .uname')
   const selected=batch.nth(1).locator('input')
   const before=await selected.isChecked(),other=await batch.nth(2).locator('input').isChecked()
   await batch.nth(1).locator('.uname').click()
   assert.equal(await selected.isChecked(),!before)
   assert.equal(await batch.nth(2).locator('input').isChecked(),other)
   await snap('-batch')
   await batch.nth(1).locator('.uname').click()
   assert.equal(await selected.isChecked(),before)
  }
  if(key==='setup'){
    await click('.prov')
    await snap('-key')
    for(let i=2;i<=5;i++){
      await click('.nav .next')
      await snap('-'+i)
      await click('.cfg-btn')
      await snap('-'+i+'-dialog','.overlay .panel')
      await click('.overlay .panel .ph .x')
    }
  }
  if(key==='rpa'){
   const tour=loc('[data-testid=rpa-tour-card]')
   assert.equal(await tour.isVisible(),w>1160&&h>=560)
   if(await tour.isVisible()) await click('[data-testid=rpa-tour-skip]')
   await click('[data-testid=rpa-tour-btn]')
   for(let step=1;step<=5;step++){
     await tour.waitFor()
     assert.equal(await loc('.tour-nav .dim').innerText(),step+' / 5')
     await click('[data-testid=rpa-tour-next]')
   }
   await tour.waitFor({state:'hidden'})
   await variants('.view-tabs .chip',[1,2,0])
   assert.equal(await loc('.view-tabs .chip.on').innerText(),'流程')
   if(w<=1160){await click('.bar-more-btn');await snap('-menu');await click('.bar-more-btn')}
   await click('[data-testid="rpa-builder-btn"]')
   await loc('.builder').waitFor()
   const drawer=w<=1080 // 窄屏时模块库是抽屉
   if(drawer)await click('[data-testid="rpa-drawer-palette"]')
   // 每个分类都要有图标，登记过的十类不许重样
   const drawn=await page.locator('.palette .pcat-icon').evaluateAll(els=>els.map(el=>el.querySelector('svg')?.outerHTML||''))
   assert.ok(drawn.length===rpaCategories.length+1&&drawn.every(Boolean)&&new Set(drawn).size===drawn.length,'模块分类图标缺失或重复')
   for(const name of ['操作浏览器','控制流','AI 处理'])await page.locator('.palette .pmod',{hasText:name+'示例'}).last().dblclick() // 这三组默认展开；加过的会另列进「常用」
   if(drawer){await snap('-palette');await click('[data-testid="rpa-drawer-palette-close"]')}
   assert.equal(await page.locator('.scard .scat-icon svg').count(),3)
   await snap('-builder')
  }
  if(key==='groupchat'){
   await byLabel('.iops button','进入群聊')
   await snap('-room','.gr-screen')
   assert.deepEqual(await page.locator('.gr-artifact').evaluateAll(els=>els.map(el=>el.querySelector('.gr-artifact-ico svg')&&el.querySelector('.gr-artifact-meta').innerText)),['Word 文档','Excel 表格','演示文稿','PDF 文档'])
   const brief=loc('.gr-bubble.human .read-toggle')
   await brief.waitFor()
   assert.equal(await brief.getAttribute('aria-expanded'),'false')
   await brief.click()
   assert.equal(await brief.getAttribute('aria-expanded'),'true')
   await brief.click()
   await brief.click({button:'right'})
   await snap('-actions','.gr-menu')
   await page.keyboard.press('Escape')
   await loc('.gr-menu').waitFor({state:'hidden'})
   assert.ok(await loc('.gr-screen').isVisible())

   await click('.gr-back')
   await byLabel('.iops button','设置 / 成员')
   await snap('-members')
   await click('.panel .back')
  }
  if(key==='mcp'){
    await click('.panel .add')
    const kinds=page.locator('.seg-b')
    assert.deepEqual(await kinds.allInnerTexts(),api['/api/mcp/transports'].transports.map(t=>t.label))
    for(const i of [1,2,0]){
      await kinds.nth(i).click()
      assert.equal(await kinds.nth(i).getAttribute('aria-pressed'),'true')
      assert.equal(await loc('#mcp-command').isVisible(),i===0)
      assert.equal(await loc('#mcp-url').isVisible(),i!==0)
      await snap('-form-'+i)
    }
  }
  if(['profiles','groupchat','jobs'].includes(key)){await click(key==='jobs'?'.panel .add-job':'.panel .add');await snap('-form')}
  if(key==='studio'){
    await click('.panel .tab')
    await loc('input[accept="video/*"]').setInputFiles({name:'demo.webm',mimeType:'video/webm',buffer:clip})
    await snap('-editor','.studio-editor')
    assert.ok(await loc('.se-stage').evaluate(el=>el.clientWidth>24 && el.clientHeight>24),'video preview collapsed')
    await click('.se-zoom button')
    assert.ok(await loc('.se-tl-scroll').evaluate(el=>el.scrollWidth<=el.clientWidth+1),'fit leaves horizontal scroll')
    if(w<=1080){
      await click('.se-panes button:nth-child(3)')
      await snap('-props','.studio-editor')
      await click('.se-panes button:nth-child(2)')
      await snap('-media','.studio-editor')
    }
    const tools=page.locator('.se-rail-btn')
    for(let i=1;i<await tools.count();i++){
      await tools.nth(i).click()
      await snap('-tool'+i,'.studio-editor')
    }
    await tools.nth(1).click()
    // 小窗口的字幕工具必须在自己的区域内滚动，不能覆盖时间轴或把配音操作藏在面板外。
    const textTool=loc('.se-texttool')
    const fits=await textTool.evaluate(el=>el.getBoundingClientRect().bottom<=document.querySelector('.se-timeline').getBoundingClientRect().top+1)
    assert.ok(fits,'subtitle controls overlap timeline')
    await page.locator('.se-texttool .se-addtext').last().click({trial:true,timeout:5000})
    const snapping=page.locator('.se-tl-btn').filter({hasText:'吸附'})
    const initialSnap=await snapping.evaluate(el=>el.classList.contains('on'))
    for(const state of [!initialSnap,initialSnap]){
      await snapping.click({timeout:5000})
      assert.equal(await snapping.evaluate(el=>el.classList.contains('on')),state,'snap toggle unreachable under subtitle tools')
    }
    await click('.se-texttool .se-addtext')
    const cueText=process.argv[7]==='long-caption' ? '交付核对。请逐项核对机器人试运行记录，记录满载返航时的剩余电量和实际到站时间。'.repeat(3)+'复核结束。' : '交付核对'
    await loc('.se-field-text .se-textarea').fill(cueText)
    await loc('.se-field-text .se-textarea').blur()
    await loc('.se-substyle .se-select').selectOption('yellow')
    await page.locator('.se-substyle .se-select').nth(1).selectOption('top')
    if(w<=1080)await click('.se-panes button:first-child')
    await snap('-subtitle','.studio-editor')
    const checkSubtitle=async mode=>{
      const metrics=await loc('.se-subtitle').evaluate(el=>{
        const r=el.getBoundingClientRect(), stage=el.parentElement.getBoundingClientRect()
        const button=document.querySelector('.se-fs-btn'), b=button.getBoundingClientRect()
        const transport=document.querySelector('.se-transport').getBoundingClientRect()
        const inside=b.left>=0 && b.top>=0 && b.right<=innerWidth && b.bottom<=innerHeight
        const clickable=button.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))
        return {size:parseFloat(getComputedStyle(el).fontSize), inside, clickable,
          gap:transport.top-stage.bottom, bottom:stage.bottom-r.bottom, top:r.top-stage.top,
          fits:r.left>=stage.left-1 && r.right<=stage.right+1 && el.scrollWidth<=el.clientWidth+1,
          width:stage.width,height:stage.height,buttonWidth:b.width,buttonHeight:b.height}
      })
      console.log(w,mode,JSON.stringify(metrics))
      // 预览要和成片一样，手机上竖版画面只有两百多像素高，字幕按比例只能更小。全文另在下面的「字幕」行里显示，不小于 14px，紧接着就核对。
      const readable=metrics.size>=12 || (mode!=='fullscreen' && metrics.height<440 && metrics.size>=metrics.height/22*.6-.1)
      assert.ok(readable && metrics.fits && metrics.top>=-1 && metrics.bottom>=-1,'画内字幕太小或超出画面')
      assert.ok(metrics.gap>=0 && metrics.inside && metrics.clickable && metrics.buttonWidth>=32 && metrics.buttonHeight>=32,'全屏控制必须可点击且不能遮挡预览')
    }
    await checkSubtitle('inline')
    const caption=loc('.se-caption-readout summary')
    assert.match(await caption.innerText(),/交付核对/)
    assert.ok(await caption.evaluate(el=>{
      const r=el.getBoundingClientRect(), controls=document.querySelector('.se-transport').getBoundingClientRect()
      const stage=document.querySelector('.se-stage').getBoundingClientRect()
      const preview=document.querySelector('.se-preview').getBoundingClientRect()
      return parseFloat(getComputedStyle(el.querySelector('.se-cue')).fontSize)>=14 &&
        stage.height>24 && stage.y>=preview.top-1 && r.y>=stage.bottom-1 && r.bottom<=controls.top+1 && controls.bottom<=preview.bottom+1
    }),'字幕不能挤压或遮住预览和操作栏')
    assert.ok(await loc('.se-subtitle').evaluate(el=>{
      const r=el.getBoundingClientRect(), p=el.parentElement.getBoundingClientRect()
      return r.left>=p.left-1 && r.right<=p.right+1 && el.scrollWidth<=el.clientWidth+1
    }), '画面字幕不能被裁掉')
    await caption.click()
    assert.match(await loc('.se-cue-full').innerText(),/交付核对/)
    assert.equal(await caption.innerText(),'收起字幕')
    const full=loc('.se-cue-full')
    assert.equal(await full.innerText(),cueText)
    const measure=await full.evaluate(el=>{
      el.scrollTop=el.scrollHeight
      const r=el.getBoundingClientRect(),stage=document.querySelector('.se-stage').getBoundingClientRect()
      return {visible:el.clientHeight,all:el.scrollHeight,offset:el.scrollTop,y:r.top,stage:stage.top,stageHeight:stage.height,font:getComputedStyle(el).fontSize}
    })
    assert.ok(measure.y>=measure.stage-1 && Math.abs(measure.visible+measure.offset-measure.all)<2)
    console.log(w,'cue',JSON.stringify(measure))
    await snap('-readout','.studio-editor')
    await caption.click()
    await click('.se-transport button[aria-label=跳到片尾]')
    await caption.waitFor({state:'hidden'})
    assert.ok(Math.abs((await loc('.se-stage').boundingBox()).height-measure.stageHeight)<1)
    await click('.se-transport button[aria-label=回到片头]')
    await caption.waitFor()
    await click('.se-fs-btn')
    await loc('.se-preview:fullscreen button[aria-label=退出全屏]').waitFor({timeout:3000})
    await checkSubtitle('fullscreen')
    await page.screenshot({path:join(out,name+'-fullscreen.png')})
    await click('.se-fs-btn')
    await loc('.se-preview:fullscreen').waitFor({state:'detached',timeout:3000})
    await caption.waitFor()
    await checkSubtitle('restored')
    assert.ok(Math.abs((await loc('.se-stage').boundingBox()).height-measure.stageHeight)<1)
    if(process.argv[7]==='long-caption'){
      const vertical=loc('.se-tp-vertical')
      const prior=await vertical.getAttribute('aria-pressed')
      await click('.se-tp-vertical')
      assert.equal(await vertical.getAttribute('aria-pressed'),String(prior!=='true'))
      await checkSubtitle('rotate')
      await page.screenshot({path:join(out,name+'-rotate.png')})
      await click('.se-tp-vertical')
      assert.equal(await vertical.getAttribute('aria-pressed'),prior)
      await checkSubtitle('rotate-back')
    }
    const loop=loc('.se-transport button[aria-label=循环播放]')
    const previous=await loop.getAttribute('aria-pressed')
    await loop.click()
    assert.equal(await loop.getAttribute('aria-pressed'),String(previous!=='true'))
    await loop.click()
    assert.equal(await loop.getAttribute('aria-pressed'),previous)
    assert.equal(await loc('.se-subtitle').evaluate(el=>getComputedStyle(el).color),'rgb(255, 224, 0)')
    assert.equal(await loc('.se-save-chip').innerText(),'未保存')
    await click('.se-proj-btn')
    assert.match(await loc('.se-save-note').innerText(),/请先在录制页保存视频/)
    await click('.se-close')
    await loc('.se-closeask').waitFor()
    assert.equal(await page.getByText(/请先在录制页保存视频/).count(),1)
    await snap('-guard','.studio-editor')
    assert.equal(await page.locator('.se-closeask .cgbar-yes').count(),0)
    await click('.se-closeask .cgbar-no')
    await loc('.se-closeask').waitFor({state:'hidden'})
    assert.match(await loc('.se-subtitle').innerText(),/交付核对/)
    // 在浏览器内拦截导出，模拟任务尚未完成。不会创建真实导出任务。
    let releaseExport
    const pendingExport=new Promise(resolve=>{releaseExport=resolve})
    await page.route('**/api/studio/timeline-export*',async route=>{
      await pendingExport
      await route.abort().catch(()=>{})
    })
    try {
      const started=page.waitForRequest(r=>r.url().includes('/api/studio/timeline-export'))
      await Promise.all([started,click('.se-export')])
      await click('.se-close')
      await loc('.se-closeask').waitFor()
      assert.match(await loc('.se-closeask').innerText(),/后端也会把它跑完.*结果不再回这个窗口/)
      await snap('-busy','.studio-editor')
      await click('.se-closeask .cgbar-no')
      await loc('.se-closeask').waitFor({state:'hidden'})
      assert.equal(await loc('.se-export').isDisabled(),true)
    } finally { releaseExport() }
    // 平时少见的几种状态也留图：右键菜单、工程列表、画中画图片、多选、没选片段。
    if(w>1080){
      await loc('.se-clip').click({button:'right'})
      await snap('-menu','.se-clipmenu')
      await page.keyboard.press('Escape')
      await loc('.se-clipmenu').waitFor({state:'hidden'})
      await page.locator('.se-proj-btn').nth(1).click()
      await loc('.se-openpanel-item').waitFor()
      await click('.se-openpanel-del')
      await snap('-projects','.studio-editor')
      await click('.se-openpanel-x')
      await page.locator('.se-rail-btn').first().click()
      await loc('.se-hidden-file').setInputFiles(join(dist,'owlagent-logo.png'))
      const picture=page.locator('.se-material').last()
      await picture.hover()
      await picture.locator('.se-material-pip').click()
      await page.locator('.se-field-crop').waitFor()
      await snap('-image','.studio-editor')
      await loc('.se-props').evaluate(el=>{el.scrollTop=el.scrollHeight})
      await snap('-image-more','.studio-editor')
      await loc('.se-clip').click({modifiers:[modKey()]})
      await page.locator('.se-batch-btn').first().waitFor()
      await snap('-multi','.studio-editor')
      const lane=await loc('.se-track').boundingBox()
      await loc('.se-track').click({position:{x:lane.width-30,y:20}})
      await loc('.se-canvas-kinds').waitFor()
      await snap('-draft','.studio-editor')
    }
  }
  if(key==='journal'){
    assert.match(await loc('.ev-body').innerText(),/已完成 1\/1 步/)
    const steps=page.locator('.ev').nth(1).locator('.ev-step')
    assert.deepEqual(await steps.evaluateAll(els=>els.map(el=>el.querySelector('.ev-mark svg')&&el.querySelector('.ev-mark').ariaLabel+el.innerText.trim())),
      ['完成','进行中','失败','跳过','待核对','等待执行'].map((label,n)=>label+'第'+(n+1)+'项交接检查'))
    await click('.sources .src')
    assert.equal(await page.locator('.stream .ev').count(),15)
    await snap('-filter')
  }
  if(key==='canvas'){
    const canvas=loc('.cv-canvas')
    await loc('.cv-loading').waitFor({state:'hidden'})
    const box=await canvas.boundingBox()
    assert.ok(box.width>100 && box.height>90)
    await page.mouse.move(box.x+25,box.y+30)
    await page.mouse.down()
    await page.mouse.move(box.x+60,box.y+58,{steps:4})
    await page.mouse.up()
    assert.ok(await loc('.cv-mini').isEnabled())
    await click('.cv-mini')
    assert.ok(await loc('.cv-mini').isDisabled())
    await page.locator('.cv-tool').last().click()
    await canvas.click({position:{x:box.width-6,y:box.height-6}})
    await loc('.cv-textbox').fill('核对')
    await snap('-input')
    const inputBox=await loc('.cv-textbox').boundingBox()
    assert.ok(inputBox.x>=box.x-1 && inputBox.x+inputBox.width<=box.x+box.width+1 && inputBox.y+inputBox.height<=box.y+box.height+1)
    await loc('.cv-textbox').press('Enter')
    await snap('-text')
    await click('.cv-mini')
    await click('.cv-x')
    await loc('.cv').waitFor({state:'hidden'})
  }
  if(key==='browser'){
    await loc('.bd-url').fill('本地测试')
    assert.equal(await loc('.bd-url').inputValue(),'本地测试')
    await page.locator('.bd-x').last().click()
    await loc('.bd').waitFor({state:'hidden'})
  }
  if(key==='pptedit'){
    assert.match(await loc('.pe-stage').innerText(),/试运行交接清单/)
    const checkSave=async()=>{
      const save=loc('.pe-go')
      const cover=await save.evaluate(el=>{
        const r=el.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)
        if(r.bottom<=innerHeight+.5 && r.top>=0 && el.contains(hit)) return ''
        return [r.x,r.y,r.width,r.height].map(Math.round).join()+' 上面是 '+(hit?hit.tagName+'.'+hit.className:'空')
      })
      assert.equal(cover,'','另存为按钮应完整可见并可点击')
      await save.click({trial:true})
    }
    await checkSave()
    assert.ok(await loc('.pe-thumb').evaluate(el=>[...el.querySelectorAll('div')].every(d=>d.scrollHeight<=d.clientHeight+1)), '缩略图中的文字不应被裁切')
    await page.locator('.pe-thumb').nth(1).click()
    assert.match(await loc('.pe-stage').innerText(),/核对记录/)
    if(w<=980){
      await click('.pe-page-tools')
      await snap('-page-menu','.pe-pagemenu')
      await page.keyboard.press('Escape')
      await loc('.pe-pagemenu').waitFor({state:'hidden'})
    }
    await page.locator('.pe-mode').last().click()
    await loc('.pe-md').waitFor()
    await snap('-outline')
    await checkSave()
    await click('.pe-x')
    await loc('.pe').waitFor({state:'hidden'})
    await loc('.doc-card').hover()
    await click('.doc-edit-btn')
    await loc('.pe-stage').waitFor()
    await page.locator('.pe-mode').last().click()
    const draft='# 核对记录，等待复测'
    await loc('.pe-md').fill(draft)
    await loc('.pe').evaluate(el=>{el.scrollTop=el.scrollHeight})
    await checkSave()
    await click('.pe-x')
    await loc('.pe-guard').waitFor()
    assert.ok(await loc('.cgbar-no').evaluate(el=>{
      const r=el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
    }), '从底部关闭编辑器时，确认栏应自动出现在视野内')
    await snap('-guard')
    assert.equal(await loc('.cgbar-actions').evaluate(el=>el.querySelector('button').offsetHeight>=36&&new Set(Array.from(el.children,x=>x.offsetTop)).size===1),true,'关闭操作应在同一行')
    await click('.cgbar-no')
    assert.equal(await loc('.pe-md').inputValue(),draft)
    await page.waitForFunction(()=>!document.querySelector('.pe-undo-btn').disabled)
    await click('.pe-undo-btn')
    assert.equal(await loc('.pe-md').inputValue(),'# 核对记录')
    await page.locator('.pe-undo-btn').nth(1).click()
    assert.equal(await loc('.pe-md').inputValue(),draft)
    await checkSave()
    const apple = await page.evaluate(() => /Mac|iP(hone|ad|od)/.test(navigator.platform || navigator.userAgent))
    assert.match(await loc('.pe-go').getAttribute('title'), apple ? /（⌘S）$/ : /（Ctrl\+S）$/)
    if(w===568 || w===1366) await loc('.pe-md').press(modKey('s'))
    else await click('.pe-go')
    await loc('.pe-ok').waitFor()
    assert.deepEqual(savedSlides.map(s=>s.markdown),[draft])
    await loc('.pe-md').fill(draft+'（临时）')
    await click('.pe-x')
    await click('.cgbar-discard')
    await loc('.pe').waitFor({state:'hidden'})
  }
 } catch(e){
   issue=(e.message||String(e)).slice(0,180);console.log(name,'ERROR',issue,e.stack?.split('\n').find(line=>line.includes('.mjs:'))||'',errors[0]||'')
   report.push({name:name+'-failed',issue,errors,urls:[...urls]})
   await page.screenshot({path:join(out,name+'-failed.png')}).catch(()=>{})
 } finally {await page.close()}
}
const browser=await chromium.launch({ executablePath: process.env.OWLAGENT_TEST_CHROME || undefined })
try{
 const keys=process.argv[4]?process.argv[4].split(','):['records','login','palette','journal','browser','canvas','pptedit',...Object.keys(labels)]
 const widths=(process.argv[5]||'1440,390').split(',').map(Number)
 const all=keys.flatMap(key=>widths.map(w=>[key,w,w>=1000?900:w===320?640:w===568?320:844,process.argv[6]==='dark']))
 console.log('Chromium',browser.version(),all.length)
 const lanes=Number(process.env.OWLAGENT_TEST_LANES)||3
 for(let i=0;i<all.length;i+=lanes)await Promise.all(all.slice(i,i+lanes).map(args=>check(...args)))
}finally{
 await browser.close()
 writeFileSync(join(out,'results.json'),JSON.stringify(report,null,2))
 console.log('screens',report.length,'exceptions',report.filter(x=>x.issue||x.errors.length).length)
 if(report.some(x=>x.issue||x.errors.length||x.over?.length||x.outside?.length||x.font?.length))process.exitCode=1
}

// node scripts/verify-owl-density.mjs apps/frontend/dist chromium|webkit [output directory] [1,1.5,2,3]
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import express from 'express'
import { chromium, webkit } from 'playwright'
import { actAs, modKey } from './client-os.mjs'

const root = path.resolve(process.argv[2] || 'apps/frontend/dist')
const engine = process.argv[3] || 'chromium'
const destination = process.argv[4] && path.resolve(process.argv[4])
const scales = (process.argv[5] || '1,1.5,2,3').split(',').map(Number)
const adaptive = process.argv[6] !== 'svg-only'
assert.ok(scales.length && scales.every(x=>Number.isFinite(x)&&x>0))
assert.ok(['chromium','webkit'].includes(engine))
const platform = engine === 'webkit' ? 'macapp' : 'windows'
const desktop = { width: 1366, height: 840 }
const logo = /\/owlagent-logo\.(png|svg)(?:\?|$)/
const source = path.join(root,'index.html')
const results = { entry:createHash('sha256').update(fs.readFileSync(source)).digest('hex'), engine, cases:[] }
if (destination) fs.mkdirSync(destination,{recursive:true})
const send = (file,data) => { if(destination)fs.writeFileSync(path.join(destination,file),data) }
function gate() {
  let open
  const wait = new Promise(r=>{open=r})
  return {wait,open}
}
const listen = async server => {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  assert.notEqual(server.address().port,8787)
  return 'http://127.0.0.1:' + server.address().port
}
const close = async server => {
  const closing = once(server,'close')
  server.close()
  server.closeAllConnections()
  await closing
}
const paint = page=>page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))))
const user = { username:'sample', role:'admin', permissions:{} }
const history = {id:'long',title:'静态图标对照',revision:1,updatedAt:Date.now(),messages:
  Array.from({length:300},(_,i)=>({id:'m'+i,role:i%2?'assistant':'user',content:'验证静态图标第'+i+'条记录'}))}
const {messages,...entry}=history
const api = {
  '/api/bootstrap/state':{loginRequired:true}, '/api/auth/login':{token:'sample-only',user},
  '/api/models/state':{hasModel:true}, '/api/personas':{personas:[]},'/api/auth/me':{user},
  '/api/prefs/panels':{disabled:[],at:0},'/api/chat/jobs':{jobs:[]},'/api/chat/outputs':{outputs:[]},
  '/api/health':{product:'OwlAgent',alive:true,ready:true},
  '/api/chat/conversations':{conversations:[{...entry,messagesCount:300}]},
  '/api/chat/conversations/long':{conversation:history,revision:1}
}
async function run(browser,dpr) {
  const report={dpr,network:[],errors:[],steps:[]}
  results.cases.push(report)
  const boot=gate(),directory=gate(),app=express()
  let stage='boot'
  app.use(async(req,res,next)=>{
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; worker-src 'self' blob:")
    if (logo.test(req.path)) {
      const item={stage,resource:req.originalUrl,conditional:!!req.headers['if-none-match']}
      report.network.push(item)
      res.on('finish',()=>{item.status=res.statusCode;item.bytes=Number(res.getHeader('content-length')||0)})
    }
    if(req.path==='/api/bootstrap/state') await boot.wait
    if(req.path==='/api/chat/conversations') await directory.wait
    if(req.path.startsWith('/api/'))return res.json(api[req.path]||{ok:true,items:[],profiles:[],skills:[],models:[],jobs:[],personas:[]})
    next()
  })
  app.use(express.static(root,{setHeaders:(res,file)=>{if(file.endsWith('index.html'))res.setHeader('Cache-Control','no-store')}}))
  const srv=http.createServer(app)
  const origin=await listen(srv)
  const page=await browser.newPage({viewport:desktop,locale:'zh-CN',colorScheme:'light',deviceScaleFactor:dpr,serviceWorkers:'block',reducedMotion:'reduce'})
  page.setDefaultTimeout(12000)
  await actAs(page,platform)
  await page.addInitScript(()=>localStorage.setItem('owlagent.theme','auto'))
  page.on('request',r=>{if(/^https?:/.test(r.url())&&new URL(r.url()).origin!==origin)report.errors.push('foreign request')})
  page.on('pageerror',e=>report.errors.push(stage+' '+e.message))
  const read=async (name,selector,theme,side=null,shot=true)=>{
    stage=name
    await page.emulateMedia({colorScheme:theme})
    await page.locator('html[data-theme="'+theme+'"]').waitFor()
    const loc=page.locator(selector)
    await loc.waitFor()
    await loc.evaluate(el=>el.decode())
    await paint(page)
    const m=await loc.evaluate(el=>{
      const box=el.getBoundingClientRect()
      const cs=getComputedStyle(el)
      const imgs=[...document.querySelectorAll('.owl-sign,.robot-owl>img')]
      const size=img=>[img.naturalWidth,img.naturalHeight].join('x')
      return {dpr:devicePixelRatio,src:el.currentSrc.replace(location.origin,''),density:el.srcset,
        natural:size(el),size:[box.width,box.height],opacity:Number(cs.opacity),filter:cs.filter.replace(location.origin,''),
        filterPresent:!!document.querySelector('#owl-ice-edge feMerge'),images:imgs.length,
        allLoaded:imgs.every(img=>img.complete&&img.naturalWidth>0&&img.naturalHeight>0),
        sameSources:imgs.every(img=>img.currentSrc===el.currentSrc&&size(img)===size(el)),width:innerWidth,height:innerHeight}
    })
    const record={name,theme,...m}
    report.steps.push(record)
    assert.ok(logo.test(m.src)&&m.allLoaded&&m.sameSources&&m.filterPresent&&m.opacity>0,'unexpected logo '+name)
    assert.equal(m.filter.includes('owl-ice-edge'),theme==='dark','outline '+name)
    assert.ok(m.size[0]>0&&Math.abs(m.size[0]-m.size[1])<.3,'logo shape '+name)
    if(side)assert.ok(Math.abs(m.size[0]-side)<.3,'logo CSS size '+name)
    if(!name.startsWith('cross')) {
      assert.ok(Math.abs(m.dpr-dpr)<.001)
      assert.equal(!!m.density,adaptive,'all static logos must use the same candidates')
      assert.equal(m.src.includes('.svg'),!adaptive||dpr>2.4,'source for '+name+' '+dpr+' '+m.src)
    }
    if(destination&&shot){
      const b=await loc.boundingBox()
      const clip={x:Math.floor(b.x)-5,y:Math.floor(b.y)-5,width:Math.ceil(b.width)+10,height:Math.ceil(b.height)+10}
      assert.ok(clip.x>=0&&clip.y>=0&&clip.x+clip.width<=m.width&&clip.y+clip.height<=m.height,'outside '+name)
      record.image=dpr+'-'+name+'-'+theme+'.png'
      send(record.image,await page.screenshot({clip,scale:'device',animations:'disabled'}))
    }
  }
  const themes=async(name,selector,side=null)=>{
    for(const theme of ['light','dark'])await read(name,selector,theme,side)
  }
  try{
    await page.goto(origin,{waitUntil:'domcontentloaded'})
    await themes('boot','.boot-gate img',68)
    stage='login'
    boot.open()
    await themes('login','.login .brand img',76)
    await page.setViewportSize({width:844,height:390})
    await read('login-short','.login .brand img','dark',48,false)
    await page.setViewportSize(desktop)
    stage='welcome'
    await page.locator('input[autocomplete=username]').fill('sample')
    await page.locator('#login-password').fill('offline-only')
    await page.locator('.login .submit').click()
    const field=page.locator('.composer-input')
    await field.fill('保留这份草稿')
    directory.open()
    await page.evaluate(()=>document.fonts.ready)
    const hero='.stage .robot-owl>img'
    await themes('welcome',hero,120)
    await read('brand','.topbar .brand .owl-sign','dark',null,false)
    await page.setViewportSize({width:390,height:844})
    await read('narrow',hero,'dark',92)
    await page.setViewportSize({width:844,height:390})
    await read('short',hero,'light',62,false)
    await page.setViewportSize(desktop)
    await read('restore',hero,'light',120,false)
    assert.equal(await field.inputValue(),'保留这份草稿')
    stage='thread'
    await field.press(modKey('Shift+o',platform))
    await page.locator('.cs-item[data-id=long]').click()
    const avatar='.thread-inner .msg[data-turn="299"] .assistant-line img'
    await themes('thread',avatar)
    assert.equal(await page.locator('.thread-inner .msg').count(),60)
    assert.equal(await page.locator('.thread-inner .assistant-line .owl-sign').count(),30)
    if(platform==='macapp') {
      assert.equal(await page.locator('.cs-brand-name img').count(),1)
      assert.equal(await page.locator('.cs-brand-name img').isVisible(),false)
      await read('workspace','.workspace-trigger img','dark',null,false)
    } else await read('sidebar','.cs-brand-name img','dark',null,false)
    assert.equal(report.network.length,1,'exactly one logo request across boot, login, welcome and history')
    assert.equal(report.network[0].status,200)
    assert.equal(report.network[0].resource, report.steps[0].src)
    if(engine==='chromium'&&dpr===1) {
      const cdp=await page.context().newCDPSession(page)
      const steps=[1.5,2,2.4,2.5,3,2,1]
      for(const [index,scale] of steps.entries()){
        stage='cross'+index
        await cdp.send('Emulation.setDeviceMetricsOverride',{...desktop,width:desktop.width+index+1,deviceScaleFactor:scale,mobile:false})
        await page.waitForFunction(d=>Math.abs(devicePixelRatio-d)<.001,scale)
        await paint(page)
        if (scale>2.4) await page.waitForFunction(()=>[...document.querySelectorAll('.owl-sign')].every(el=>
          el.complete && el.naturalWidth>0 && el.currentSrc.includes('/owlagent-logo.svg')))
        await read(stage,avatar,'dark')
      }
      await cdp.detach()
      if(report.steps[0].density){
        const high=report.steps.filter(s=>s.dpr>=2.5)
        assert.ok(high.length && high.every(s=>s.src.includes('.svg')),'high density uses a vector image')
      }
      assert.equal(report.network.length,new Set(report.network.map(s=>s.resource)).size,'no duplicate fetches after resize')
    }
    assert.deepEqual(report.errors,[])
    report.complete=true
    console.log('PASS',engine,dpr,report.steps.map(s=>s.src.includes('png')?'P':'S').join(''),report.network.map(x=>x.resource+'('+x.status+')'))
  }catch(e){
    report.failure=stage+' '+e.message.split('\n')[0].slice(0,200)
    console.log('FAIL',engine,dpr,report.failure)
    process.exitCode=1
  }finally{
    boot.open()
    directory.open()
    await page.close()
    await close(srv)
    send('report.json',JSON.stringify(results,null,2))
  }
}
const sink=http.createServer((_request,response)=>{response.writeHead(403);response.end()})
sink.on('connect',(_request,socket)=>socket.destroy())
const sinkUrl=await listen(sink)
let browser
try{
  browser=await ({chromium,webkit})[engine].launch({headless:true,executablePath:engine==='chromium'?process.env.OWLAGENT_TEST_CHROME||undefined:undefined,proxy:{server:sinkUrl,bypass:'127.0.0.1'},args:engine==='chromium'?['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']:[]})
  results.browser=browser.version()
  for(const scale of scales)await run(browser,scale)
}finally{
  await browser?.close()
  await close(sink)
}

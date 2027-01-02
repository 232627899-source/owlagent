// Run after building the frontend. Browser traffic and WebSockets stay inside this synthetic fixture.
// node scripts/verify-chat-handoff.mjs [apps/frontend/dist] [chromium|webkit] [case,case]
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve, join, sep } from 'node:path'
import { chromium, webkit } from 'playwright'
import { actAs, modKey } from './client-os.mjs'

const dist = resolve(process.argv[2] || 'apps/frontend/dist')
const engine = process.argv[3] || 'chromium'
assert.ok(engine==='chromium'||engine==='webkit','browser must be chromium or webkit')
assert.ok(existsSync(join(dist,'index.html')),'build the frontend first')
const platform = process.env.OWLAGENT_TEST_OS || (engine==='webkit'?'macapp':'windows')
const origin = 'http://127.0.0.1:52187'
const mark = '请接着核对这份合成记录'
const answer = '已核对测试数据'
const draft = '暂不发送的草稿'
const leave = ['switch','back','new','clear','role','user']
function history(id, n) {
  const updatedAt = Date.now() - (id === 'first' ? 500 : 10000)
  const messages = Array.from({length:n}, (_, i) => ({
    id: id + '-turn-' + i, role: i%2 ? 'assistant' : 'user', at: updatedAt - (n-i)*1000,
    content: '合成记录' + id + '第' + i + '项'
  }))
  return { id, title: '会话' + id, renamed: true, pinned: false, updatedAt, revision: 1, messages }
}
const barrier = () => {
  let release
  const wait = new Promise(resolve => { release = resolve })
  return { wait, release }
}
const paint = page => page.evaluate(() => new Promise(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
async function reached(signal, name) {
  let timer
  try {
    await Promise.race([signal.wait, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(name + ' did not arrive')), 9000)
    })])
  } finally { clearTimeout(timer) }
}
// Only split the fixture's synthetic SSE response. The application consumes it through its normal reader.
function splitReply() {
  const fetch = window.fetch.bind(window)
  window.fetch = async (...args)=>{
    const response = await fetch(...args)
    if (new URL(response.url).pathname !== '/api/chat') return response
    const data = await response.text()
    const boundary = data.indexOf('\n\n') + 2
    const encode = part => new TextEncoder().encode(part)
    return new Response(new ReadableStream({
      start(controller) {
        addEventListener('finish-fixture',()=>{
          controller.enqueue(encode(data.slice(boundary)))
          controller.close()
        },{once:true})
        controller.enqueue(encode(data.slice(0,boundary)))
      }
    }), {headers:{'Content-Type':'text/event-stream'}})
  }
}
async function leaveConversation(page,mode) {
  if (mode==='role'||mode==='user') {
    await page.locator('.workspace-trigger').click()
    await page.locator(mode==='role'?'.role-chip':'.account-trigger').click()
    await page.locator(mode==='role'?'[data-sheet="profiles"] .list .mini.ok':'.account-page .person').click()
    await page.getByText('合成记录separate第1项',{exact:true}).first().waitFor()
  } else if (mode==='new') {
    await page.locator('.cs-new').click()
  } else if (mode==='clear') {
    await page.locator('.composer-input').press(modKey('k',platform))
    await page.locator('.cp-input').fill('对话')
    await page.locator('.cp-item[data-command="conversation"]').click()
    await page.getByText('清空全部对话记录',{exact:true}).click()
    await page.getByRole('button',{name:'清空',exact:true}).click()
    await page.locator('.cs-item[data-id="long"]').waitFor({state:'hidden'})
  } else {
    await page.locator('.cs-item[data-id="first"]').click()
    await page.getByText('合成记录first第1项',{exact:true}).first().waitFor()
    if (mode==='back') await page.locator('.cs-item[data-id="long"]').click()
  }
}

async function test(browser, mode, n) {
  const page = await browser.newPage({ viewport: {width: 1440, height: 860}, locale: 'zh-CN', serviceWorkers:'block', reducedMotion:'reduce' })
  page.setDefaultTimeout(9000)
  await actAs(page,platform)
  if (mode==='reading'||mode==='active') await page.addInitScript(splitReply)
  if (mode==='user') await page.addInitScript(()=>localStorage.setItem('owlagent.token','test'))
  const input = page.locator('.composer-input')
  const send = page.locator('.send.active')
  const delayed = mode !== 'normal'
  const switching = leave.includes(mode)||mode==='during'||mode==='edit'||mode==='active'
  const bodySeen = barrier(), allowBody = barrier(), allowReply = barrier(), allowSave = barrier()
  const opened = barrier(), sent = barrier(), saved = barrier(), answered = barrier(), cleared = barrier()
  const data = history('long', n)
  const secondary = history('first', 2)
  const { messages, ...row } = data
  const user = { username:'sample',role:'admin',permissions:{},disabled:false }
  const target = { username:'other',role:'user',permissions:{chat:true},disabled:false }
  const faults = [], requests = [], writes = [], deleted = []
  let reads=0, firstTurn=null, stage='start'
  const api = {
    '/api/bootstrap/state':{loginRequired:mode==='user'},'/api/auth/bootstrap-token':{user,token:'test',hasModel:true},
    '/api/users':{users:[user,target]}, '/api/admin/impersonate':{ok:true,token:'as-user',target},
    '/api/auth/me':{user},'/api/models/state':{hasModel:true},'/api/personas':{personas:[]},
    '/api/prefs/panels':{disabled:[],at:0},'/api/chat/jobs':{jobs:[]},'/api/chat/outputs':{outputs:[]},
    '/api/health':{product:'OwlAgent',alive:true,ready:true},
    '/api/models/chat-picker':{
      current:{providerId:'test',model:'demo'},groups:[{id:'test',name:'离线测试',type:'ollama',models:['demo']}],
      reasoning:{kind:'levels',level:'auto',levels:[{key:'auto',label:'自动',hint:'自动选择'}]},
    },
    '/api/chat/conversations':{conversations:[...(switching?[secondary]:[]),{...row,messagesCount:n}]}
  }
  if (mode==='role') api['/api/personas'].personas.push({id:'demo',name:'测试角色',prompt:'合成数据',createdAt:1,updatedAt:1})
  page.on('pageerror', e=>faults.push(stage+' '+e.message))
  await page.routeWebSocket('**/*', ws=>ws.close())
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url())
    if (url.origin!==origin) { faults.push('external request'); return route.abort() }
    const p=url.pathname
    if (p==='/api/personas/demo/activate') {
      api['/api/personas'].activeId='demo'
      return route.fulfill({json:{ok:true,...api['/api/personas']}})
    }
    if (p==='/api/chat/conversations'&&(req.headers().authorization==='Bearer as-user'||api['/api/personas'].activeId))
      return route.fulfill({json:{conversations:[history('separate',2)]}})
    if (p==='/api/chat/conversations/delete') {
      deleted.push(...req.postDataJSON().ids)
      cleared.release()
      return route.fulfill({json:{ok:true}})
    }
    if (p.startsWith('/api/chat/conversations/') && req.method()==='PUT' && p!=='/api/chat/conversations/long') {
      faults.push('unexpected write to another conversation')
      return route.abort()
    }
    if (p==='/api/chat/conversations/long') {
      if (req.method()==='PUT') {
        const payload=req.postDataJSON()
        if (payload.messages) writes.push(payload.messages)
        if (delayed) await allowSave.wait
        await route.fulfill({json:{revision:1+writes.length}})
        if (payload.messages?.at(-1)?.content===answer) saved.release()
        return
      }
      assert.equal(req.method(),'GET')
      reads++
      bodySeen.release()
      if (delayed) await allowBody.wait
      try {
        if (mode==='offline') return await route.fulfill({status:503,json:{error:'正文暂不可用'}})
        return await route.fulfill({json:{conversation:data,revision:1}})
      } finally { answered.release() }
    }
    if (p==='/api/chat/jobs') opened.release()
    if (p==='/api/chat') {
      requests.push(req.postDataJSON())
      sent.release()
      if (delayed) await allowReply.wait
      const events=[{type:'delta',text:answer.slice(0,3)},{type:'delta',text:answer.slice(3)},{type:'end'}]
      return route.fulfill({contentType:'text/event-stream',body:events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')})
    }
    if (p.startsWith('/api/')) return route.fulfill({json:api[p]||{ok:true,items:[],profiles:[],skills:[],models:[],jobs:[],personas:[]}})
    const file=join(dist,p==='/'?'index.html':p)
    return file.startsWith(dist+sep) && existsSync(file) ? route.fulfill({path:file}) : route.abort()
  })
  try {
    await page.goto(origin,{waitUntil:'domcontentloaded'})
    await input.waitFor()
    if (switching) {
      stage='switch'
      await page.locator('.cs-item[data-id="long"]').click()
      await page.locator('.thread-loading').waitFor()
    }
    await reached(bodySeen,'body')
    if (mode==='normal') await page.locator('.msg[data-turn="'+(n-1)+'"]').waitFor()
    stage='type'
    await input.fill(mark)
    await send.waitFor()
    if (leave.includes(mode)) {
      stage='leave'
      await send.click()
      await leaveConversation(page,mode)
      if (mode==='clear') {
        await reached(cleared,'deletion')
        assert.deepEqual(deleted.sort(),['first','long'])
      }
      await input.fill(draft)
      allowBody.release()
      await reached(answered,'late body')
      await page.locator('.thread-loading').waitFor({state:'hidden'})
      await paint(page)
      const expected=mode==='back'?messages.at(-1).content:mode==='switch'?secondary.messages.at(-1).content:
        mode==='new'||mode==='clear'?null:'合成记录separate第1项'
      const list=page.locator('.thread-inner .msg')
      if (expected) assert.ok((await list.last().textContent()).includes(expected))
      else assert.equal(await list.count(),0)
      if (mode!=='back') assert.doesNotMatch(await page.locator('.thread').innerText(),/合成记录long/)
      assert.equal(await input.inputValue(),draft)
      assert.deepEqual([requests,writes,faults],[[],[],[]])
      console.log('OK',mode,n,'late response left the active conversation and draft intact')
      return
    }
    if (mode==='during'||mode==='edit') {
      // Click on the first DOM update containing the end of the requested history. No private Vue state or timers.
      await page.evaluate(({lastText,edit})=>{
        const observer=new MutationObserver(()=>{
          const last=[...document.querySelectorAll('.thread-inner .msg')].at(-1)
          if (!last?.textContent.includes(lastText)) return
          observer.disconnect()
          window.turnAtSend=Number(last.dataset.turn)
          if (edit) last.previousElementSibling.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))
          else document.querySelector('button.send.active').click()
        })
        observer.observe(document,{childList:true,subtree:true})
      }, {lastText:messages.at(-1).content,edit:mode==='edit'})
      allowBody.release()
      if (mode==='edit') {
        stage='edit'
        await page.locator('.msg-menu-item').filter({hasText:'编辑并重新发送'}).click()
        assert.equal(await page.evaluate(()=>window.turnAtSend),n-1,'first menu must target a full history index')
        const field=page.locator('.user-edit-input')
        assert.equal(await field.inputValue(),messages.at(-2).content)
        await field.fill(draft)
        await paint(page)
        assert.equal(await field.inputValue(),draft)
        await page.locator('.user-edit-cancel').click()
        assert.ok((await page.locator('.msg[data-turn="'+(n-2)+'"]').textContent()).includes(messages.at(-2).content))
        assert.equal(await input.inputValue(),mark)
        assert.deepEqual([requests,writes,faults],[[],[],[]])
        console.log('OK',mode,n,'full index, edit and cancel')
        return
      }
    } else {
      await send.click()
      if (delayed) assert.equal(requests.length,0,'must wait for the complete history before sending')
      if (mode==='draft'||mode==='erase') await input.fill(mode==='draft'?draft:'')
      allowBody.release()
      if (mode==='draft'||mode==='erase') {
        // 正文尚未提交时用户修改或撤回，保留当下输入，等待明确重发。
        stage='verify draft before explicit send'
        await page.getByText('草稿或设置已更改，请确认后再发送。',{exact:true}).waitFor()
        assert.equal(await input.inputValue(),mode==='draft'?draft:'')
        assert.deepEqual([requests,writes,faults],[[],[],[]])
        await input.fill(mark)
        await send.click()
      }
      if (mode==='offline') {
        await page.locator('.thread-empty').waitFor()
        assert.equal(await input.inputValue(),mark)
        assert.deepEqual([requests,writes],[[],[]])
        await send.click()
        await page.getByText(/为免把原有记录冲掉先没发/).waitFor()
        assert.equal(reads,2)
        assert.equal(await input.inputValue(),mark)
        assert.deepEqual([requests,writes,faults],[[],[],[]])
        console.log('OK',mode,n,'missing body prevented send and write')
        return
      }
    }
    stage='wait for chat'
    await reached(sent,'chat')
    await reached(opened,'conversation ready')
    await paint(page)
    firstTurn=await page.evaluate(()=>window.turnAtSend??null)
    const timeline=async()=>page.evaluate(({mark,answer})=>{
      const all=[...document.querySelectorAll('.thread-inner .msg')]
      return {count:all.length, first:all[0]?.dataset.turn, last:all.at(-1)?.dataset.turn,
        user:all.some(row=>row.textContent.includes(mark)), reply:all.some(row=>row.textContent.includes(answer))}
    },{mark,answer})
    const streaming=await timeline()
    stage='reply'
    allowReply.release()
    if (mode==='reading'||mode==='active') {
      const thread=page.locator('.thread')
      const partial=page.locator('.msg.assistant').last().filter({hasText:answer.slice(0,3)})
      await partial.waitFor()
      await page.locator('.send.stop').waitFor()
      await paint(page)
      await input.fill(draft)
      if (mode==='active') {
        await leaveConversation(page,'switch')
        assert.doesNotMatch(await thread.innerText(),/合成记录long/)
        await page.locator('.cs-item[data-id="long"]').click()
        await partial.waitFor()
        await page.locator('.send.stop').waitFor()
        assert.equal(await input.inputValue(),draft)
      } else {
        await thread.evaluate(el=>{el.scrollTop-=760})
        await page.locator('[aria-label="回到最新"]:enabled').waitFor()
      }
      await page.evaluate(()=>window.dispatchEvent(new Event('finish-fixture')))
    }
    await page.locator('.send.stop').waitFor({state:'hidden'})
    await paint(page)
    const done=await timeline()
    allowSave.release()
    console.log(JSON.stringify({mode,n,firstTurn,reads,request:requests[0]?.messages?.length,streaming,done,writes:writes.map(w=>w.length)}))
    stage='check'
    assert.equal(reads,1)
    assert.equal(requests.length,1)
    assert.equal(requests[0].convId,'long')
    assert.equal(requests[0].messages.length,n+1,'the outgoing model request must contain the complete history')
    if (mode==='during') assert.equal(firstTurn,n-1)
    assert.deepEqual(requests[0].messages.map(x=>x.content),[...messages.map(m=>m.content),mark])
    if (delayed) assert.equal(streaming.user,true,'loading history must not hide the sent message')
    assert.equal(done.user,true)
    assert.equal(done.reply,true,'the response must appear without reopening this conversation')
    assert.equal(done.count,60)
    assert.equal(done.last,String(n+1))
    assert.equal(done.first,String(n-58))
    if (mode==='reading') {
      assert.ok(await page.locator('.thread').evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop>200))
      assert.equal(await input.inputValue(),draft)
    }
    if (mode==='draft'||mode==='erase') assert.equal(await input.inputValue(),'')
    if (mode==='during'||(mode==='normal'&&n>120)) {
      stage='top'
      await page.locator('[aria-label="回到顶部"]').click()
      await paint(page)
      assert.ok(await page.locator('.thread').evaluate(el=>el.scrollTop<3))
      stage='expand'
      await page.locator('.fold-more').click()
      await paint(page)
      const unfolded=await timeline()
      assert.equal(unfolded.count,120)
      assert.equal(unfolded.first,String(n-118))
      await page.locator('[aria-label="回到最新"]').click()
      await paint(page)
      assert.ok(await page.locator('.thread').evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop<4))
    }
    stage='save'
    await reached(saved,'complete PUT')
    await paint(page)
    assert.equal((await timeline()).reply,true,'the saved reply remains visible')
    const historyText=messages.map(m=>m.content)
    for (const write of writes) assert.deepEqual(write.slice(0,n).map(m=>m.content),historyText)
    assert.deepEqual(writes.at(-1).map(m=>m.content),[...historyText,mark,answer])
    assert.deepEqual(faults,[])
    console.log('OK',mode,n,'saved',writes.map(w=>w.length).join(','))
  } catch(e) {
    console.error('FAIL',mode,n,stage,e.message.slice(0,300))
    process.exitCode=1
  } finally {
    allowBody.release();allowReply.release();allowSave.release()
    await page.close()
  }
}
const browser=await ({chromium,webkit})[engine].launch({headless:true,executablePath:engine==='chromium'?process.env.OWLAGENT_TEST_CHROME||undefined:undefined})
try {
  console.log(engine,browser.version())
  const defaults='normal-60,normal-300,normal-2000,slow-60,slow-61,slow-300,slow-2000,during-300,during-2000,draft-300,erase-300,edit-300,reading-300,active-300,switch-300,back-300,new-300,clear-300,role-300,user-300,offline-300'
  for (const name of (process.argv[4]||defaults).split(',')) {
    assert.ok(defaults.split(',').includes(name),'unknown scenario: '+name)
    const [mode,n]=name.split('-')
    await test(browser,mode,Number(n))
  }
} finally { await browser.close() }

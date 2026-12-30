import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function knowledgeFixture(at, users, reader) {
 const records=Array.from({length:16},(_,i)=>({
   id:'entry'+i, title:['试运行交接手册 · 返航与充电','售后巡检记录','现场验收说明','设备接入指南'][i%4]+'（第'+(i+1)+'部分）',
   content:'## 交付前核对\n\n核对机器人的设备编号、返航时间和电池余量。\n现场人员记录充电状态，并在交接清单上签字。\n'.repeat(i===15?32:3)+'\n最后一行，确认已交接。',
   source:i<2?'产品资料与售后服务培训手册_机器人现场交付说明_20261213.docx':'资料'+i+'.docx',
   tags:['交付','设备维护'],enabled:i!==1,createdAt:at,updatedAt:at,
   ...(i===1?{supersededBy:'entry14'}:{}),
   ...(i===2?{risk:{level:'high-risk',flags:['hidden-text'],hitCount:2,hits:[{flag:'hidden-text',chunkIndex:1,snippet:'测试用示例，等待复核'}]}}:{})
 }))
 const copies={private:structuredClone(records),shared:structuredClone(records)}
 const writes=[], queries=[]
 const { promise: delay, resolve: release } = Promise.withResolvers()
 return {
   reader, copies, writes, queries, release, failSave: false,
   accepts: p => p.startsWith('/api/knowledge') || (reader && ['/api/auth/bootstrap-token','/api/auth/me'].includes(p)),
   async handle(route, req, url, p) {
     if(p.startsWith('/api/auth/'))return route.fulfill({json:{token:'test',user:{...users[1],permissions:{...users[1].permissions,memory:true}}}})
     const scope=p.includes('/shared')?'shared':'private'
     const entries=copies[scope]
     if(p.endsWith('/vector/status'))return route.fulfill({json:{available:true,enabled:true,chunks:42,building:false,model:{status:'ready',error:''}}})
     if(p.endsWith('/search')){
       const term=url.searchParams.get('q')
       queries.push(term)
       if(term==='旧词'){await delay}
       return route.fulfill({json:{results:term==='没有记录'?[]:[{...entries[15],snippet:term+'对应的交接资料',score:9.7}]}})
     }
     if(req.method()!=='GET'){
       const id=p.split('/').at(-1),data=req.postDataJSON()
       writes.push({scope,id,method:req.method(),data})
       if(this.failSave)return route.fulfill({status:500,json:{error:'保存失败，请重试'}})
       const entry=entries.find(e=>e.id===id)
       if(req.method()==='PUT' && entry) Object.assign(entry,data)
       return route.fulfill({json:{ok:true,entries,entry}})
     }
     return route.fulfill({json:{entries,subscribed:true}})
   }
 }
}

export async function checkKnowledge({ page, snap, fixture }) {
  const { reader, copies, writes, queries } = fixture
  const dlg = page.locator('.kb-editor')
  const input = page.locator('.kb-bar input')
  const bar = page.locator('.kb-bar')
  for (const scope of reader ? ['shared'] : ['private', 'shared']) {
    const prefix = scope === 'private' ? '#kb-entry-entry' : '#skb-entry-entry'
    if (scope === 'shared') await page.locator('.panel .tabbtn').nth(1).click()
    const last = page.locator(prefix + '15')
    await last.waitFor()
    const summary = last.locator('summary')
    const first = page.locator(prefix + '0')
    const risk = page.locator(prefix + '2 .kb-risk')
    await snap('-' + scope)
    assert.equal(await page.locator('.kb-entry').count(), reader ? 15 : 16)
    assert.equal(await risk.locator('input').count(), !reader && scope === 'shared' ? 1 : 0)
    if (reader) {
      assert.equal(await page.locator('.kb-body .add,.kb-actions,.kb-count button,.batch-remove,.folder-pick,[webkitdirectory],' + prefix + '1').count(), 0)
      await risk.locator('summary').click()
      await snap('-risk')
      assert.ok(await risk.evaluate(el => {
        const panel = el.closest('.panel').getBoundingClientRect()
        const rect = el.getBoundingClientRect()
        return rect.top >= document.querySelector('.kb-bar').getBoundingClientRect().bottom - 1 && rect.bottom <= panel.bottom + 1
      }), '风险说明应完整可见')
    } else {
      const batch = page.locator('.kb-batch')
      await page.locator('.batch-remove').click()
      await batch.locator('.filter').fill('产品资料与售后服务')
      await batch.locator('.tools input').check()
      await batch.getByRole('button',{name:'删除 2 条'}).click()
      assert.equal(await batch.locator('.batch-row').count(),2)
      assert.ok(await batch.getByRole('button',{name:'返回'}).evaluate(b=>b===document.activeElement))
      await page.keyboard.press('Escape')
      await batch.locator('.filter').waitFor()
      await page.keyboard.press('Escape')
      await batch.waitFor({state:'hidden'})
      await first.locator('.remove').click()
      await first.getByText('查看同来源删除选项（2 条）').click()
      await first.getByText('确认全部删除').waitFor()
      await snap('-' + scope + '-confirm')
      await first.getByText('取消', { exact: true }).click()
      assert.equal(await first.locator('.kb-delete').count(), 0)
      const edit = last.getByRole('button', { name: '编辑' })
      await edit.click()
      const title = dlg.locator('#kb-title')
      await title.waitFor()
      const submit = dlg.getByText('保存修改')
      assert.ok(await submit.isDisabled())
      assert.ok(await title.evaluate(el => el === document.activeElement))
      assert.ok(await dlg.evaluate(el => {
        const box = el.getBoundingClientRect()
        return box.top >= 0 && box.bottom <= innerHeight + 1 && el.matches(':modal')
      }))
      await snap('-' + scope + '-edit', '.kb-editor')
      await title.fill('核对资料')
      await page.keyboard.press('Escape')
      await dlg.getByText('继续编辑').waitFor()
      await snap('-' + scope + '-keep', '.kb-editor')
      await dlg.getByText('继续编辑').click()
      assert.equal(await title.inputValue(), '核对资料')
      fixture.failSave = true
      await submit.click()
      await dlg.locator('[role=alert]').waitFor()
      assert.equal(await title.inputValue(), '核对资料')
      await snap('-' + scope + '-retry', '.kb-editor')
      fixture.failSave = false
      await submit.click()
      await dlg.waitFor({ state: 'hidden' })
      assert.deepEqual(writes.at(-1), { scope, id: 'entry15', method: 'PUT', data: { title: '核对资料' } })
      assert.deepEqual(copies[scope][15].tags, ['交付', '设备维护'])
      assert.ok(await edit.evaluate(el => el === document.activeElement))
      assert.match(await summary.innerText(), /核对资料/)
    }
    await summary.click()
    const full = last.locator('.kb-full')
    await full.waitFor()
    assert.match(await full.innerText(), /最后一行，确认已交接。$/)
    await snap('-' + scope + '-read')
    const inView = () => page.waitForFunction(() => {
      const text = document.querySelector('.kb-full')
      const rect = text.closest('details').getBoundingClientRect()
      return rect.top >= document.querySelector('.kb-bar').getBoundingClientRect().bottom - 1
        && rect.bottom <= text.closest('.panel').getBoundingClientRect().bottom + 1
    })
    await inView()
    const visible = await last.evaluate(el => {
      const panel = el.closest('.panel').getBoundingClientRect()
      const top = document.querySelector('.kb-bar').getBoundingClientRect().bottom
      const row = el.getBoundingClientRect()
      const foot = el.querySelector('.foot').getBoundingClientRect()
      return { fits: row.height <= panel.bottom - top - 12, clipped: Math.ceil(foot.bottom - panel.bottom) }
    })
    if (visible.fits) assert.ok(visible.clipped <= 0, '操作区超出底边 ' + visible.clipped + 'px')
    await summary.click()
    await full.waitFor({ state: 'hidden' })
    await page.locator('.back-top').click()
    assert.ok(await page.locator('.tabbtn.on').evaluate(el => el === document.activeElement && el.closest('.panel').scrollTop === 0))
    if (scope === 'shared') continue
    await input.fill('旧词')
    const pending = page.waitForRequest(r => new URL(r.url()).searchParams.get('q') === '旧词')
    await input.press('Enter')
    await pending
    await input.fill('新词')
    await input.press('Enter')
    const snippet = page.locator('.results .snippet')
    await snippet.waitFor()
    const old = page.waitForResponse(r => new URL(r.url()).searchParams.get('q') === '旧词')
    fixture.release()
    await (await old).finished()
    await snap('-race')
    assert.deepEqual(queries, ['旧词', '新词'])
    assert.match(await snippet.innerText(), /新词对应/)
    await page.getByText('查看原文', { exact: true }).click()
    await full.waitFor()
    assert.equal(await input.inputValue(), '')
    await page.waitForFunction(() => {
      const el = document.activeElement
      const r = el.getBoundingClientRect()
      return el.matches('.kb-entry summary') && r.top >= document.querySelector('.kb-bar').getBoundingClientRect().bottom - 1
        && r.bottom <= document.querySelector('.kb-body').closest('.panel').getBoundingClientRect().bottom + 1
    })
    await snap('-located')
    await inView()
    assert.ok(await summary.evaluate(e => e.getBoundingClientRect().top >= document.querySelector('.kb-bar').getBoundingClientRect().bottom - 1))
    await input.fill('没有记录')
    await input.press('Enter')
    await page.locator('.results .kb-empty').waitFor()
    await input.press('Escape')
    assert.equal(await input.inputValue(), '')
    assert.ok(await bar.isVisible())
    await page.locator('.kb-count button').click()
    await page.locator('.io-panel').waitFor()
    await snap('-transfer')
    await page.locator('.kb-count button').click()
    const folder = await mkdtemp(join(tmpdir(),'owl-kb-batch-'))
    try {
      await mkdir(join(folder,'培训'))
      await writeFile(join(folder,'示例.md'),'第一稿')
      await writeFile(join(folder,'培训','示例.txt'),'第二稿')
      await writeFile(join(folder,'培训','空白.txt'),'')
      const choosing = page.waitForEvent('filechooser')
      await page.locator('.folder-pick').click()
      await (await choosing).setFiles(folder)
      const batch = page.locator('.kb-batch')
      await batch.getByRole('button',{name:'导入 2 条'}).waitFor()
      assert.equal(await batch.locator('.skipped').count(),1)
      await batch.locator('.filter').fill('培训/')
      await batch.getByText('仅选搜索结果').click()
      assert.ok(await batch.getByRole('button',{name:'导入 1 条'}).isEnabled())
      await batch.getByRole('button',{name:'取消'}).click()
      await batch.waitFor({state:'hidden'})
    } finally {
      await rm(folder, {recursive:true,force:true})
    }
    await bar.locator('.add').click()
    await dlg.locator('input[type=file]').setInputFiles({name:'示例说明.txt',mimeType:'text/plain',buffer:Buffer.from('仅作测试，不写入。')})
    await page.waitForFunction(() => document.querySelector('#kb-content').value === '仅作测试，不写入。')
    assert.equal(await dlg.locator('#kb-title').inputValue(), '示例说明')
    await snap('-file', '.kb-editor')
    await dlg.locator('.x').click()
    await dlg.getByText('放弃修改', { exact: true }).click()
    await dlg.waitFor({ state: 'hidden' })
  }
  assert.equal(writes.length, reader ? 0 : 4)
}

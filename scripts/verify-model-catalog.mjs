// 模型菜单实测。请求仅在 Playwright 内部响应，不读取开发机账号和模型配置。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { chromium } from 'playwright'
import { actAs } from './client-os.mjs'

const dist = resolve(process.argv[2] || 'apps/frontend/dist')
const out = process.argv[3]
if (out) mkdirSync(out, { recursive: true })
const origin = 'http://127.0.0.1:52188'
import { names, same, getGroups } from './model-catalog-fixture.mjs'
async function scenario(browser, label, width, height, counts, opts = {}) {
  const groups = getGroups(counts)
  if (opts.labels) groups.forEach((g,i)=>{g.name=opts.labels[i]})
  const user = { username: 'tester', role: 'admin', permissions: {} }
  const page = await browser.newPage({
    viewport: { width, height }, deviceScaleFactor: opts.ratio ?? 1, hasTouch: !!opts.touch, reducedMotion: 'reduce',
    locale: 'zh-CN', serviceWorkers: 'block',
  })
  await actAs(page)
  const current = { providerId: 'p0', providerName: groups[0]?.name, model: same }
  let picks = [], errors = [], failures = 0, offline = false, role = ''
  const chats = []
  let selectionGate, staleProvider = false
  const workspace = () => role ? 'r:' + role : user.username
  const expectSelection = () => ({ workspace: workspace(), providerId: current.providerId, model: current.model })
  const picker = { current: counts.length ? current : null, groups, reasoning: {
    level: opts.chips ? 'high' : 'auto', kind: 'levels', levels: [{ key: 'auto', label: '自动', hint: '自动选择' }, { key: 'high', label: '高', hint: '更多推理' }]
  }}
  const api = {
    '/api/bootstrap/state': { loginRequired: false },
    '/api/auth/bootstrap-token': { hasModel: true, token: 'test', user },
    '/api/auth/me': { user },
    '/api/models/state': { hasModel: true },
    '/api/chat/conversations': { conversations: [] },
  }
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(process.env.OWLAGENT_TEST_SLOW === '1' ? 90_000 : 7000)
  await page.addInitScript(({ dark, large }) => {
    localStorage.setItem('owlagent.theme', dark ? 'dark' : 'light')
    if (large) localStorage.setItem('owlagent.largeText', '1')
    // ChatHome 的定期探测缩短到 0.3 秒，其他计时器原样保留。
    const interval = window.setInterval
    window.setInterval = (f, ms, ...args) => interval(f, ms === 15000 ? 300 : ms, ...args)
  }, opts)
  await page.routeWebSocket('**/*', ws => ws.close())
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const p = url.pathname
    if (p === '/api/models/default') {
      const {expected, ...q} = route.request().postDataJSON()
      assert.deepEqual(expected, expectSelection())
      picks.push(q)
      if (selectionGate) await selectionGate
      if (failures) {
        failures--
        return route.fulfill({ status: 409, json: { error: '该对话模型已不可用' } })
      }
      const g = groups.find(group => group.id === q.providerId && group.models.includes(q.model))
      assert.ok(g, '没有把同名模型发给别的服务商')
      // 保存响应成功，但另一个标签页已选中另一家服务商的同名模型。
      if (staleProvider) Object.assign(current, { model: q.model })
      else Object.assign(current, q, { providerName: g.name })
      return route.fulfill({ json: { ok: true } })
    }
    if (p === '/api/chat' && route.request().method() === 'POST') {
      chats.push([current.providerId, current.model])
      return route.fulfill({ contentType:'text/event-stream', body:
        'data: {"type":"delta","text":"切换测试"}\n\ndata: {"type":"done"}\n\ndata: {"type":"end"}\n\n' })
    }
    if (p === '/api/models/reasoning') {
      const { level, expected } = route.request().postDataJSON()
      assert.deepEqual(expected, expectSelection())
      picker.reasoning.level = level
      return route.fulfill({ json: { ok: true, level } })
    }
    if (p === '/api/health') return route.fulfill({ json: { ok: true, ready: true, mediaAvailable: !offline } })
    if (p === '/api/models/chat-picker') return route.fulfill({ json: { ...picker, workspace: workspace(), activeRoleId: role } })
    if (p === '/api/personas') return route.fulfill({ json: { activeId: role, personas: [{ id: 'qa-role', name: '业务助手' }] } })
    if (p.startsWith('/api/')) return route.fulfill({ json: api[p] || { ok: true, items: [], models: [], profiles: [], list: [], skills: [], personas: [] } })
    const file = join(dist, p === '/' ? 'index.html' : p)
    return file.startsWith(dist + sep) && existsSync(file) ? route.fulfill({ path: file }) : route.abort()
  })
  const loc = s => page.locator(s)
  const menu = loc('[data-testid="model-menu"]')
  const chip = loc('[data-testid="model-chip"]')
  const search = loc('.mb-search')
  const shot = async suffix => {
    if (out) {
      await page.evaluate(() => document.fonts.ready)
      await page.mouse.move(0,0)
      await page.waitForTimeout(90)
      await menu.screenshot({ path: join(out, label + suffix + '.png') })
      if (!suffix) await page.screenshot({ path: join(out, label + '-full.png') })
    }
  }
  const layout = async () => {
    const box = await menu.boundingBox()
    assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width + .5 && box.y + box.height <= height + .5, JSON.stringify(box))
    const overflow = await menu.evaluate(el => [...el.querySelectorAll('.mc,.mc-body,.mc-nav,.mb-list,.mc-row,.mb-item,.mc-main,.mc-foot,.mc-search')]
      .filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.className))
    assert.deepEqual(overflow, [])
    if (counts.length) assert.ok(await loc('.mb-list').evaluate(el => el.clientHeight >= 64), '可用高度不足')
  }
  const open = async () => {
    await chip.click()
    await search.waitFor()
  }
  const checkChips = async () => {
    const bar = loc('.mb-bar')
    const values = bar.locator('.mb-v')
    await values.last().filter({ hasText: '高' }).waitFor()
    assert.deepEqual(await values.allTextContents(), [same, '高'])
    for (const zoom of [1, 1.1, 1.25, 1.33, 1.5, 1.75, 2]) {
      await page.evaluate(k => { document.documentElement.style.zoom = String(k) }, zoom)
      // 字体的分数像素会使两个高度相差 1px，也可能出现真实的滚动条。检查滚动槽及原来的点击死区。
      await bar.scrollIntoViewIfNeeded()
      const gutters = await values.evaluateAll(nodes => nodes.map(el => [
        el.offsetWidth - el.clientWidth, el.offsetHeight - el.clientHeight,
      ]))
      assert.deepEqual(gutters, [[0, 0], [0, 0]], label + ' zoom ' + zoom)
      if (out && zoom === 1.5) await bar.screenshot({ path: join(out, label + '.png') })
      for (const [index, name] of ['model', 'reasoning'].entries()) {
        const value = values.nth(index)
        await value.scrollIntoViewIfNeeded()
        const box = await value.boundingBox()
        await page.mouse.click(box.x + box.width + 1, box.y + box.height / 2)
        const popup = loc('[data-testid="' + name + '-menu"]')
        await popup.waitFor()
        await page.keyboard.press('Escape')
        await popup.waitFor({ state: 'hidden' })
      }
    }
    assert.equal(picks.length, 0)
    assert.equal(picker.reasoning.level, 'high')
    console.log(label, '7 zoom levels, both labels open menus without scrollbars')
  }
  const checkNames = async () => {
    const handle = loc('.mc-divider')
    const px = async () => Number(await handle.getAttribute('aria-valuenow'))
    const max = async () => Number(await handle.getAttribute('aria-valuemax'))
    const body = loc('.mc-body')
    const count = async () => Number(await loc('.mb-list').getAttribute('aria-rowcount'))
    const verifyNames = async () => {
      const issues = await page.evaluate(() => {
        const labels = document.querySelectorAll('.mc-nav-name,.mc-source,.mb-item-name,.model-option > span,.mc-narrow-select .value')
        const errors = []
        for (const el of labels) {
          if (!el.getClientRects().length) continue
          const num = el.nextElementSibling
          const range = document.createRange()
          range.selectNodeContents(el)
          const rect = range.getBoundingClientRect()
          const limit = num?.getBoundingClientRect()
          if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1 ||
            getComputedStyle(el).textOverflow === 'ellipsis' || (limit?.width && rect.right > limit.left + 1)) {
            errors.push(el.textContent)
          }
        }
        return errors
      })
      assert.deepEqual(issues,[])
      await layout()
    }
    if (width <= 569) {
      assert.equal(await handle.isVisible(),false)
      const toggle = loc('.mc-narrow-select .model-trigger')
      await toggle.click()
      const options = loc('.mc-narrow-select .model-option')
      assert.deepEqual((await options.locator(':scope > span').allTextContents()).slice(1),groups.map(g=>g.name))
      await verifyNames()
      await shot('-options')
      const find = loc('.mc-narrow-select .option-search input')
      await find.fill('无匹配的服务商')
      await find.press('Enter')
      assert.equal(await options.count(),0)
      assert(await find.isVisible())
      await find.press('Escape')
      assert.equal(await options.count(),groups.length+1)
      await find.fill('备用')
      assert.equal(await options.count(),1)
      await find.fill('零词元')
      await find.press('Enter')
      assert.equal(await toggle.locator('.value').textContent(),groups[4].name)
      await toggle.click()
      await page.keyboard.press('Escape')
      assert.equal(await options.count(),0)
      assert(await search.isVisible())
      await toggle.click()
      await loc('.mc-narrow-select [data-value="p:p5"]').click()
      assert.equal(await count(),groups[5].models.length)
      assert.equal(await toggle.locator('.value').textContent(),groups[5].name)
      await verifyNames()
      await shot('-selected')
      await toggle.click()
      await toggle.press('Home')
      await toggle.press('Enter')
      assert.equal(await count(),249)
      return
    }
    assert.deepEqual(await loc('.mc-providers .mc-nav-name').allTextContents(),groups.map(g=>g.name))
    const widthNow = () => loc('.mc-nav').evaluate(el => el.offsetWidth)
    const nav = loc('.mc-nav')
    const target = loc('[data-scope="p:p5"]')
    await target.click()
    assert.equal(await count(),48)
    await verifyNames()
    await shot('-wrapped')
    const initial = await px()
    const drag = async (delta,end='up') => {
      const b = await handle.boundingBox()
      const x = b.x + b.width / 2, y = b.y + b.height / 2
      await page.mouse.move(x,y)
      await page.mouse.down()
      await page.mouse.move(x + delta,y + 50,{steps:8})
      if (end === 'cancel') await page.keyboard.press('Escape')
      if (end === 'lost') await handle.evaluate(el=>el.releasePointerCapture(1))
      if (end === 'lost') await page.mouse.move(x + delta,y)
      await page.mouse.up()
      await page.waitForFunction(()=>!document.querySelector('.mc-body.resizing'))
      assert.equal(await widthNow(),await px())
      await verifyNames()
    }
    await drag(85,'cancel')
    assert.equal(await px(),initial)
    await drag(110)
    const wide = initial+110
    assert.equal(await px(),wide)
    assert.equal(await count(),48)
    assert.equal(await target.getAttribute('aria-pressed'),'true')
    await shot('-wider')
    await drag(420)
    assert.equal(await px(),await max())
    assert.equal(await loc('.mb-list').evaluate(el=>getComputedStyle(el).getPropertyValue('--model-columns').trim()),'1')
    await shot('-max')
    await handle.press('Home')
    assert.equal(await px(),Number(await handle.getAttribute('aria-valuemin')))
    await verifyNames()
    await shot('-min')
    await handle.press('ArrowLeft')
    const min = await px()
    await handle.press('ArrowRight')
    assert.equal(await px(),min+12)
    await handle.press('End')
    assert.equal(await px(),await max())
    await handle.press('Enter')
    assert.equal(await px(),initial)
    await drag(110)
    await page.keyboard.press('Escape')
    await open()
    assert.equal(await px(),wide)
    await page.setViewportSize({width:610,height:height})
    await page.waitForFunction(v=>Number(document.querySelector('.mc-divider').getAttribute('aria-valuenow')) < v,wide)
    assert.equal(await px(),await max())
    await page.setViewportSize({width:390,height:height})
    await handle.waitFor({state:'hidden'})
    await page.setViewportSize({width,height})
    await page.waitForFunction(v=>Number(document.querySelector('.mc-divider').getAttribute('aria-valuenow'))===v,wide)
    await page.reload({waitUntil:'domcontentloaded'})
    await open()
    assert.equal(await px(),wide)
    await handle.dblclick()
    assert.equal(await px(),initial)
    await page.keyboard.press('Escape')
    await open()
    assert.equal(await px(),initial)
    await search.fill('零词元大模型')
    assert.equal(await count(),83)
    await verifyNames()
    await shot('-sources')
    await search.fill('long model 512k')
    await loc('.mb-item').first().click()
    await menu.waitFor({state:'hidden'})
    await chip.locator('.mb-v').filter({hasText:'512K'}).waitFor()
    assert(await chip.locator('.mb-v').evaluate(e=>e.scrollHeight<=e.clientHeight+1 && e.scrollWidth<=e.clientWidth+1))
    assert.equal(picks.length,1)
    assert.equal(await body.count(),0)
    assert.equal(await nav.count(),0)
  }
  const checkMaxId = async () => {
    const maxId = '型'.repeat(511) + '尾'
    groups[0].models[0] = maxId
    Object.assign(current, { providerId: groups[0].id, providerName: groups[0].name, model: maxId })
    await page.reload({ waitUntil: 'domcontentloaded' })
    const title = chip.locator('.mb-v').filter({ hasText: maxId })
    await title.waitFor()
    await page.evaluate(() => document.fonts.ready)
    assert.ok(await title.evaluate(el => {
      el.scrollTop = el.scrollHeight
      return el.scrollHeight > el.clientHeight && el.scrollTop + el.clientHeight >= el.scrollHeight - 1 &&
        el.offsetWidth === el.clientWidth && el.scrollWidth <= el.clientWidth + 1
    }), '超长 ID 可读到末尾且没有滚动条占位')
    const send = await loc('.composer-row .send').boundingBox()
    assert.ok(send && send.y >= 0 && send.y + send.height <= height, '超长 ID 不应挤出发送按钮')
    await title.click()
    await menu.waitFor()
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
  }
  try {
    await page.goto(origin, { waitUntil: 'domcontentloaded' })
    await loc('.composer-input').waitFor()
    await loc('[data-testid="model-chip"]:enabled').waitFor()
    await page.evaluate(() => document.fonts.ready)
    if (opts.chips) {
      await checkChips()
      assert.deepEqual(errors, [])
      return
    }
    const start = await page.evaluate(() => performance.now())
    await open()
    const end = await page.evaluate(() => performance.now())
    await shot('')
    await layout()
    const count = counts.reduce((a,b) => a+b,0)
    assert.equal(Number(await loc('.mb-list').getAttribute('aria-rowcount')), count)
    assert.ok(await loc('.mb-item').count() <= 64)
    if (count) {
      assert.equal(await loc('.mc-row.on').count(), 1)
      assert.equal(await loc('.mc-row').first().locator('.in-use-badge').innerText(), '在用模型')
      assert.equal(await loc('.mc-row.on .mb-item-name').textContent(), current.model)
      assert.equal(await loc('.mc-row.on .mb-item').getAttribute('aria-pressed'), 'true')
      assert.equal(await loc('.mc-row:not(.on) .in-use-badge').count(), 0)
    } else assert.equal(await loc('.mc-row.on').count(), 0)
    console.log(label, count, 'models', Math.round(end - start), 'ms incl Playwright')
    if (opts.labels) {
      await checkNames()
      await checkMaxId()
      assert.deepEqual(errors,[])
      return
    }
    if (count > 8) {
      await search.fill('在用模型')
      assert.equal(Number(await loc('.mb-list').getAttribute('aria-rowcount')),1)
      assert.equal(await loc('.mc-row.on .mb-item-name').textContent(),current.model)
      await search.fill('tt 6.2')
      assert.equal(Number(await loc('.mb-list').getAttribute('aria-rowcount')),
        groups.flatMap(g => g.models).filter(m => /tt-6\.2/i.test(m)).length)
      await shot('-query')
      await search.fill('不存在的型号')
      await loc('.mc-empty').waitFor()
      await search.press('Enter')
      assert.equal(picks.length, 0)
      await loc('.mc-current').click()
      assert.equal(await search.inputValue(),'')
      assert.equal(await loc('.mc-row').first().locator('.mb-item-name').textContent(),current.model)
      await loc('.mc-current').waitFor({state:'hidden'})
      await loc('.mb-list').evaluate(el=>{el.scrollTop=el.scrollHeight})
      await loc('.mc-current').click()
      await loc('.mc-current').waitFor({state:'hidden'})
      assert.equal(await loc('.mc-row.on.kb').count(),1)
      assert.equal(picks.length,0)
      await search.fill('long model 512k')
      assert.equal(await loc('.mb-item').count(), counts.length)
      await layout()
      await shot('-long')
      await loc('.mb-clear').click()
    }
    if (count > 8) {
      const nav = s => loc('.mc-nav [data-scope="' + s + '"]')
      const rowCount = async () => Number(await loc('.mb-list').getAttribute('aria-rowcount'))
      const provider = async i => {
        if (width <= 569) {
          await loc('.mc-narrow-select .model-trigger').click()
          await loc('.mc-narrow-select [data-value="p:p' + i + '"]').click()
        }
        else await nav('p:p' + i).click()
      }
      await provider(1)
      assert.equal(await rowCount(), counts[1])
      await shot('-provider')
      await loc('.mc-families button').filter({ hasText: /^tt$/i }).click()
      assert.equal(await rowCount(), groups[1].models.filter(m => m.toLowerCase().startsWith('tt')).length)
      await search.fill('kimi')
      assert.equal(await rowCount(), 0)
      await loc('.mc-empty button').click()
      assert.equal(await rowCount(), groups.flatMap(g => g.models).filter(m => m.toLowerCase().includes('kimi')).length)
      await search.fill('团队 6.2 astra')
      assert.equal(await rowCount(), 1)
      const star = loc('.mc-star')
      await star.click()
      assert.equal(await star.getAttribute('aria-pressed'), 'true')
      assert.equal(picks.length, 0)
      await loc('.mb-clear').click()
      await nav('stars').click()
      assert.equal(await rowCount(), 1)
      assert.equal(await loc('.mc-source').textContent(), names[2])
      await star.click()
      await loc('.mc-empty').waitFor()
      await nav('all').click()
      await search.fill('团队 6.2 astra')
      await star.click()
      await search.press('Enter')
      await menu.waitFor({ state: 'hidden' })
      assert.deepEqual(picks, [{ providerId:'p2', model: same }])
      await open()
      await nav('recent').click()
      assert.equal(await rowCount(), 1)
      assert.equal(await loc('.mc-source').textContent(), names[2])
      await nav('all').click()
      await search.fill('tt-6.2-astra')
      assert.equal(await loc('.mc-source').first().textContent(), names[2])
      assert.equal(await loc('.mc-star[aria-pressed=true]').count(), 1)
      await search.dispatchEvent('keydown', { key:'Enter', isComposing:true })
      await search.dispatchEvent('keydown', { key:'Escape', isComposing:true })
      assert.equal(picks.length, 1)
      assert.equal(await menu.isVisible(), true)
      await loc('.mb-clear').click()
      await search.press('ArrowUp')
      assert.equal(await loc('.mc-row.kb').getAttribute('aria-rowindex'), String(count))
      await page.waitForFunction(() => document.querySelector('.mb-list').scrollTop > 10)
      assert.ok(await loc('.mc-row').count() <= 128, '跳至末尾时不应加载整个模型目录')
      const grid = loc('.mb-list')
      const columns = await grid.evaluate(el => Number(getComputedStyle(el).getPropertyValue('--model-columns')))
      const cursorIndex = async () => Number(await loc('.mc-row.kb').getAttribute('aria-rowindex'))
      await loc('.mc-row.kb .mb-item').focus()
      await page.keyboard.press('Home')
      assert.equal(await cursorIndex(), 1)
      await page.keyboard.press('ArrowDown')
      assert.equal(await cursorIndex(), columns + 1)
      await page.keyboard.press('ArrowRight')
      assert.equal(await cursorIndex(), columns + 2)
      await page.keyboard.press('Tab')
      assert.equal(await page.evaluate(() => document.activeElement.classList.contains('mc-star')), true)
      await page.keyboard.press('End')
      assert.equal(await cursorIndex(), count)
      assert.equal(await page.evaluate(() => document.activeElement.classList.contains('mc-star')), true)
      await search.focus()
      await search.press('ArrowDown')
      assert.equal(await cursorIndex(), 1)
      if (label === 'large' || label === 'mobile' || label === 'desktop') {
        // 拖动滚动条穿越整个目录，停留的地方有可点的型号，并且相邻段没有丢行。
        for (const fraction of [.73, .14, 1, .5, 0]) {
          await grid.evaluate((el, f) => { el.scrollTop = (el.scrollHeight - el.clientHeight) * f }, fraction)
          await page.waitForFunction(() => {
            const r = document.querySelector('.mb-list').getBoundingClientRect()
            const mid = (r.top + r.bottom) / 2
            return [...document.querySelectorAll('.mc-row')].some(row => {
              const box = row.getBoundingClientRect()
              return box.top <= mid + 5 && box.bottom >= mid - 5
            })
          })
          assert.ok(await loc('.mc-row').count() <= 160)
        }
      }
      await search.fill('gEm carBON')
      assert.equal(await rowCount(), counts.length)
      assert.equal(await loc('.mb-list').evaluate(el => el.scrollTop), 0)
      await search.press('ArrowDown')
      assert.equal(await loc('.mc-row.kb').getAttribute('aria-rowindex'), '2')
      await search.press('ArrowUp')
      await layout()
      await search.press('Escape')
      assert.equal(await chip.evaluate(el => el === document.activeElement), true)
      if (label === 'desktop' || label === 'mobile') {
        await open()
        failures = 1
        await search.fill('云端 Qwen 397')
        await search.press('Enter')
        await menu.locator('.mb-err').waitFor()
        assert.match(await menu.locator('.mb-err').textContent(), /不可用/)
        assert.equal(current.providerId, 'p2')
        await loc('.mb-clear').click()
        await nav('recent').click()
        assert.equal(await rowCount(), 1)
        await nav('all').click()
        await search.fill('云端 Qwen 397')
        await search.press('Enter')
        await menu.waitFor({ state: 'hidden' })
        assert.equal(current.providerId, 'p1')
        assert.equal(current.model, 'Qwen3.5-397B-A17B')
        await loc('[data-testid="reasoning-chip"]').click()
        await loc('[data-testid="reasoning-menu"] .mb-item').last().click()
        assert.equal(picker.reasoning.level, 'high')
        const reload = async (n, h) => {
          await page.reload({ waitUntil:'domcontentloaded' })
          await loc('.composer-input').waitFor()
          await open()
          await nav('stars').click()
          assert.equal(await rowCount(), n, '收藏按账号和角色隔离')
          await nav('recent').click()
          assert.equal(await rowCount(), h, '最近列表只记录成功选择')
          await search.press('Escape')
        }
        await reload(1, 2)
        user.username = 'tester2'
        await reload(0, 0)
        user.username = 'tester'
        role = 'qa-role'
        await reload(0, 0)
        role = ''
        await reload(1, 2)
        await open()
        if (opts.touch) await loc('.mc-close').click()
        else await page.mouse.click(width - 5, 5)
        await menu.waitFor({ state: 'hidden' })
        const banner = loc('[data-testid=media-offline-banner]')
        offline = true
        await banner.waitFor()
        await banner.locator('button').click()
        await banner.waitFor({ state:'hidden' })
        offline = false
        await page.waitForTimeout(800)
        offline = true
        await banner.waitFor()
        offline = false
        await banner.waitFor({ state:'hidden' })
        if (label === 'desktop') {
          const input = loc('.composer-input')
          for (const outcome of ['conflict', 'stale', 'ok']) {
            const fail = outcome !== 'ok'
            staleProvider = outcome === 'stale'
            const draft = fail ? '未能确认新模型请保留草稿' : '模型保存后再发一次'
            await input.fill(draft)
            await open()
            await search.fill('团队 6.2 astra')
            let release
            failures = Number(outcome === 'conflict')
            selectionGate = new Promise(resolve => { release = resolve })
            const request = page.waitForRequest('**/api/models/default')
            const response = page.waitForResponse('**/api/models/default')
            try {
              await search.press('Enter')
              await request
              await page.keyboard.press('Escape')
              await input.press('Enter')
              await input.press('Enter')
              await page.waitForTimeout(80)
              assert.equal(await input.inputValue(), draft)
              assert.deepEqual(chats, [], '保存中不能沿用上个服务商发送')
            } finally {
              release()
              selectionGate = undefined
            }
            assert.equal((await response).status(), outcome === 'conflict' ? 409 : 200)
            if (!fail) await page.waitForFunction(() => !document.querySelector('.composer-input').value)
            await page.waitForTimeout(200)
            assert.deepEqual(chats, fail ? [] : [['p2', same]], '连按回车只能发送一次')
            if (fail) assert.equal(await input.inputValue(), draft)
          }
        }
      }
    }
    assert.deepEqual(errors, [])
  } catch(e) {
    if(out) await page.screenshot({ path: join(out, label + '-error.png') })
    console.error(label, errors, 'picks', picks.length)
    throw e
  } finally { await page.close() }
}
const browser = await chromium.launch({
  timeout: process.env.OWLAGENT_TEST_SLOW === '1' ? 90_000 : 30_000,
  executablePath: process.env.OWLAGENT_TEST_CHROME || undefined, ignoreDefaultArgs: ['--hide-scrollbars'],
})
try {
  const counts = [99,63,42,31,14]
  const labels = ['火山方舟','智谱 GLM Coding Plan · 企业团队版','DeepSeek','Kimi · 月之暗面',
    '零词元大模型 · 华东制造事业部 · 主账号','零词元大模型 · 华东制造事业部 · 备用账号',
    '零词元大模型 · 华东制造事业部 · 设计专用','灵刻大模型','MiniMax · 企业工作空间 / '+ 'BusinessWorkspace'.repeat(5)]
  const splitCounts = [37,11,3,6,21,48,14,99,10]
  await scenario(browser, 'buttons', 1690, 920, splitCounts, { chips: true })
  await scenario(browser, 'buttons-night', 1690, 920, splitCounts, { chips: true, dark: true, ratio: 1.5 })
  await scenario(browser, 'names', 1600, 935, splitCounts, { labels })
  await scenario(browser, 'names-night', 1290, 768, splitCounts, { labels, dark:true, large:true })
  await scenario(browser, 'names-phone', 320, 530, splitCounts, { labels, touch:true, large:true })
  await scenario(browser, 'desktop', 1650, 903, counts)
  await scenario(browser, 'night', 1366, 768, counts, { dark: true, large: true })
  await scenario(browser, 'mobile', 390, 844, counts, { touch:true })
  await scenario(browser, 'narrow', 320, 600, counts, { touch:true, large: true })
  await scenario(browser, 'landscape', 720, 330, counts, { touch:true })
  await scenario(browser, 'large', 1290, 763, Array.from({ length: 10 }, () => 120))
  await scenario(browser, 'small', 1024, 620, [5])
  await scenario(browser, 'none', 360, 540, [])
} finally { await browser.close() }

// Run after the frontend build. Every request, including WebSockets, stays in this isolated fixture.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { chromium } from 'playwright'
import { actAs, modKey } from './client-os.mjs'

const dist = resolve(process.argv[2] || 'apps/frontend/dist')
const out = process.argv[3]
if (out) mkdirSync(out, { recursive: true })
const origin = 'http://127.0.0.1:52187'
const draft = '请保留我输入的文字'
const models = ['DeepSeek V3.2', 'Qwen3.5-397B-A17B-long-model-name-for-testing']
const conversation = {
  id: 'sample', title: '机器人试运行', updatedAt: Date.now(),
  messages: [
    { role: 'user', content: '请检查这张表' },
    { role: 'assistant', content: '试运行记录\n\n|设备|日期|批次|负责人|电量|状态|复核人|备注|工位|结果|\n|---|---|---|---|---|---|---|---|---|---|\n|A1|周一|1|甲|80%|空闲|乙|无|B|完成|\n|A2|周二|2|乙|96%|运行|丙|待复核|C|进行中|\n\n下一步请核对工位。' },
  ],
}

function fixtures(mode) {
  const user = { username: 'demo', role: 'admin', permissions: {} }
  return {
    '/api/bootstrap/state': { loginRequired: false },
    '/api/auth/bootstrap-token': { ...(mode === 'home' ? { hasModel: true } : {}), token: 'test', user },
    '/api/auth/me': { user },
    '/api/models/state': { hasModel: true },
    '/api/chat/conversations': { conversations: ['chat', 'stored', 'delayed', 'list-ime'].includes(mode) || mode.startsWith('draft-') ? [conversation] : [] },
    '/api/models/chat-picker': {
      current: { providerId: 'test', providerName: '离线测试', model: models[Number(mode === 'large')] },
      groups: [{ id: 'test', name: '离线测试', type: 'ollama', models }],
      reasoning: { kind: 'levels', level: 'auto', levels: [{ key: 'auto', label: '自动', hint: '自动选择' }] },
    },
  }
}

async function inside(page, selector) {
  const box = await page.locator(selector).first().boundingBox()
  const { width, height } = page.viewportSize()
  assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width + .5 &&
    box.y + box.height <= height + .5, selector + ' 超出视口 ' + JSON.stringify(box))
  return box
}

async function layout(page) {
  const overflow = await page.evaluate(() =>
    Array.from(document.querySelectorAll('html,.topbar,.stage,.thread,.composer,.composer-row,.starter,.cp-panel,.mb-pop,.bubble'))
      .filter(el => el.scrollWidth > el.clientWidth + 1)
      .map(el => [el.className, el.scrollWidth, el.clientWidth]))
  assert.deepEqual(overflow, [], '页面或控件横向溢出 ' + JSON.stringify(overflow))
}

async function moving(page) {
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.backdrop canvas')
    if (!canvas || canvas.width === 300) return false
    const blank = document.createElement('canvas')
    blank.width = canvas.width
    blank.height = canvas.height
    return canvas.toDataURL() !== blank.toDataURL()
  })
  const snapshot = () => page.evaluate(() => [
    document.querySelector('.backdrop canvas').toDataURL(),
    getComputedStyle(document.querySelector('.owl-orbit .arcs')).transform,
  ])
  const [initial, a] = await snapshot()
  await page.waitForTimeout(180)
  const [next, b] = await snapshot()
  assert.ok(initial !== next, 'Three.js 曲线未动')
  assert.notEqual(a, b, '光环未动')
}

async function exercise(page) {
  const input = page.locator('.composer-input')
  await page.locator('.mb-chip').first().click()
  await page.locator('.mb-search').waitFor()
  await inside(page, '.mb-pop')
  const filters = page.locator('.mb-search')
  await filters.fill('qwen')
  assert.equal(await page.locator('.mb-item').count(), 1)
  await page.locator('.mb-clear').click()
  assert.equal(await filters.inputValue(), '')
  assert.equal(await page.locator('.mb-item').count(), models.length)
  await layout(page)
  await page.keyboard.press('Escape')
  await page.locator('.mb-pop').waitFor({ state: 'detached' })
  await page.locator('.commands').click()
  const search = page.locator('.cp-input')
  await search.waitFor()
  await inside(page, '.cp-panel')
  await page.locator('.backdrop canvas').waitFor({ state: 'detached' })
  assert.equal(await page.locator('.robot-owl.awake').count(), 0)
  const active = () => search.getAttribute('aria-activedescendant')
  const first = await active()
  await search.press('ArrowDown')
  assert.notEqual(await active(), first)
  await search.fill('模型')
  await page.locator('.cp-clear').click()
  assert.equal(await search.inputValue(), '')
  await search.press('Escape')
  await page.locator('.cp-panel').waitFor({ state: 'detached' })
  await moving(page)
  await input.fill(draft)
  await page.locator('.starter.organize').click()
  const content = await input.inputValue()
  assert.ok(content.startsWith(draft + '\n') && content.includes('会议'), content)
  assert.ok(await input.evaluate(el => el === document.activeElement))
  await page.waitForFunction(() => Number(document.querySelector('.robot-owl.ready canvas')?.pose?.[1]) > .08)
  await page.locator('.starter.organize').click()
  assert.equal(await input.inputValue(), content)
  await page.locator('.workspace-trigger').click()
  await inside(page, '.workspace-actions')
  await page.locator('.theme-btn').click()
  await inside(page, '.workspace-actions')
  await page.keyboard.press('Escape')
  await page.locator('.workspace-actions').waitFor({ state: 'hidden' })
  await page.waitForSelector('html[data-theme=dark]')
  assert.ok(await page.locator('.starter').last().evaluate(el => !el.getAnimations()
    .some(a => a.transitionProperty === 'background-color')), '切换主题时浅色卡片会暂时显示白字')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('.backdrop canvas').waitFor({ state: 'detached' })
  assert.equal(await page.locator('.owl-orbit,.robot-owl.awake').count(), 0)
  assert.equal(await input.inputValue(), content)
}

async function language(page, selector, code) {
  await page.locator(selector).selectOption(code)
  await page.waitForFunction(lang => document.documentElement.lang === lang, code)
}

async function readTable(page, width, shot) {
  const opener = page.locator('.table-reader-open:visible')
  const table = page.locator('.table-scroll')
  await opener.waitFor()
  assert.equal(await table.getAttribute('tabindex'), '0')
  await table.evaluate(el => { el.scrollLeft = 64 })
  const left = await table.evaluate(el => el.scrollLeft)
  assert.ok(left > 0)
  const initialHeight = await page.locator('.thread').evaluate(el => el.clientHeight)
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.tableCopy = text } } })
  })
  await opener.focus()
  await page.keyboard.press('Enter')
  const reader = page.getByRole('dialog', { name: '查看表格' })
  await reader.waitFor()
  const button = name => reader.getByRole('button', { name, exact: true })
  const mode = width < 720 ? '逐行' : '整表'
  assert.equal(await button(mode).getAttribute('aria-pressed'), 'true')
  await inside(page, '.table-reader .reader-tools')
  await shot('table-' + width)
  await button('逐行').click()
  assert.ok(await button('上一行').isDisabled())
  await reader.locator('.reader-body').dispatchEvent('keydown', { key: 'ArrowRight', isComposing: true })
  assert.equal(await reader.locator('dd').first().textContent(), 'A1', '输入法选词期间不切换表格行')
  await button('下一行').focus()
  await page.keyboard.press('Enter')
  assert.equal(await reader.locator('dd').first().textContent(), 'A2')
  assert.equal(await reader.locator('dd').last().textContent(), '进行中')
  assert.ok(await button('下一行').isDisabled())
  assert.ok(await reader.evaluate(el => el.contains(document.activeElement)), '末行禁用按钮后保留键盘焦点')
  await page.keyboard.press('ArrowLeft')
  assert.equal(await reader.locator('dd').first().textContent(), 'A1')
  await page.keyboard.press('ArrowRight')
  await button('上一行').focus()
  await page.keyboard.press('Enter')
  assert.ok(await reader.evaluate(el => el.contains(document.activeElement)), '首行也能继续用键盘阅读')
  await page.keyboard.press('ArrowRight')
  assert.equal(await reader.locator('dd').first().textContent(), 'A2')
  await button('复制此行').click()
  assert.match(await page.evaluate(() => window.tableCopy), /^设备　A2\n.*结果　进行中$/s)
  await page.keyboard.press('ArrowLeft')
  assert.equal(await reader.locator('dd').first().textContent(), 'A1')
  await button('整表').click()
  await button('复制表格').click()
  assert.match(await page.evaluate(() => window.tableCopy), /^设备\t日期.*\nA1\t.*\nA2\t.*进行中$/s)
  assert.ok(await reader.evaluate(el => el.scrollWidth <= el.clientWidth + 1), '弹窗不能撑宽页面')
  await page.keyboard.press('Escape')
  await reader.waitFor({ state: 'detached' })
  assert.ok(await opener.evaluate(el => document.activeElement === el), '焦点回到原表格')
  assert.equal(await table.evaluate(el => el.scrollLeft), left, '关闭阅读器保留原表格的位置')
  assert.equal(await page.locator('.thread').evaluate(el => el.clientHeight), initialHeight, '查看表格不能挤压原消息区')
  await inside(page, '.msg-foot')
  const chooseLanguage = async code => {
    await page.keyboard.press(modKey('k'))
    await language(page, '.settings-dialog .language-switch select', code)
    await page.locator('.settings-dialog .x').click()
    await page.locator('.settings-dialog').waitFor({ state: 'detached' })
  }
  await chooseLanguage('en')
  const columns = await table.locator('thead th').count()
  assert.equal(await opener.locator('span').first().textContent(), columns + ' columns · Scroll horizontally')
  assert.equal(await opener.locator('span').last().textContent(), 'Expand table')
  assert.equal(await table.getAttribute('aria-label'), 'Horizontally scrollable table')
  assert.equal(await table.evaluate(el => el.scrollLeft), left)
  await opener.press('Enter')
  const english = page.getByRole('dialog', { name: 'View table' })
  await english.getByRole('button', { name: 'By row' }).click()
  assert.equal(await english.locator('footer span').innerText(), 'Row 1 of 2')
  await page.keyboard.press('ArrowRight')
  assert.equal(await english.locator('dd').last().textContent(), '进行中')
  assert.equal(await english.locator('footer span').innerText(), 'Row 2 of 2')
  await page.keyboard.press('Escape')
  await english.waitFor({ state: 'detached' })
  assert.equal(await page.locator('[data-testid=reasoning-chip] .mb-v').innerText(), 'Auto')
  await page.locator('.bubble.user').first().click({ button: 'right' })
  const actions = page.locator('.msg-menu')
  await actions.waitFor()
  assert.deepEqual(await actions.locator('button').allTextContents(), ['Edit and resend', 'Copy', 'Branch into new chat', 'Delete message'])
  await page.keyboard.press('Escape')
  await actions.waitFor({ state: 'detached' })
  const row = page.locator('.cs-item[data-id=sample]')
  if (width < 700) await page.locator('.cs-handle').click()
  assert.equal(await row.locator('.cs-name').innerText(), conversation.title)
  const check = row.locator('.cs-check'), selection = page.locator('.cs-selbar')
  if (width < 700) await check.tap()
  else await row.press('Space')
  assert.equal(await check.getAttribute('aria-checked'), 'true')
  assert.equal(await selection.getByRole('status').innerText(), '1 selected')
  await selection.locator('.cs-del').press('Enter')
  await selection.locator('.cs-del.sure').waitFor()
  assert.ok(await selection.locator('.cs-selbar-ops').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  await selection.locator('.cs-cancel').press('Enter')
  await selection.locator('.cs-cancel').press('Enter')
  assert.equal(await check.getAttribute('aria-checked'), 'false')
  if (width < 700) await page.locator('.cs-collapse').click()
  await chooseLanguage('zh-CN')
  assert.equal(await page.locator('[data-testid=reasoning-chip] .mb-v').innerText(), '自动')
  assert.equal(await opener.locator('span').last().textContent(), '展开表格')
  assert.equal(await table.evaluate(el => el.scrollLeft), left, '切换语言只更新界面，原表格仍在同一列')
}

async function check(browser, width, height, mode) {
  const name = mode + '-' + width
  const page = await browser.newPage({
    viewport: { width, height }, hasTouch: width < 700, locale: 'zh-CN', serviceWorkers: 'block',
    reducedMotion: mode === 'os' ? 'reduce' : 'no-preference',
  })
  await actAs(page)
  // Capture the transforms actually submitted to the GPU, not intended animation values.
  await page.addInitScript(() => {
    const gl = window.WebGL2RenderingContext?.prototype
    if (!gl) return
    const upload = gl.uniformMatrix4fv
    gl.uniformMatrix4fv = function (...args) {
      const m = args[2]
      if (m?.length === 96) this.canvas.pose = [m[66], m[70], -m[33]]
      return upload.apply(this,args)
    }
  })
  page.setDefaultTimeout(5000)
  const errors = []
  const assets = new Set()
  let requestedMesh = false, meshCount = 0, modelChecks = 0
  const api = fixtures(mode)
  const upload = mode === 'upload'
  const uploaded = []
  const sent = []
  let releaseStalled
  const stalled = new Promise(done => { releaseStalled = done })
  if (upload || mode === 'draft-files') api['/api/media/capabilities'] = { pipeline: true, sourceUploads: true }
  const lazy = mode.startsWith('body-')
  const single = '/api/chat/conversations/' + conversation.id
  if (lazy) {
    const { id, title, updatedAt } = conversation
    api['/api/chat/conversations'] = { conversations: [{ id, title, updatedAt }] }
    api[single] = { conversation }
  }
  const orderCase = mode.startsWith('order-')
  const latestHasModel = mode === 'order-added'
  if (orderCase) {
    api['/api/auth/bootstrap-token'].hasModel = false
    api['/api/models/providers'] = { providers: [], sharedWithMe: [], roles: {} }
  }
  if (orderCase) {
    // 模拟底层传输已经发出、即使客户端取消仍会回来。既检查旧响应，又检查是否实际取消。
    await page.addInitScript(() => {
      const send = window.fetch.bind(window)
      let first = true
      window.fetch = (path, init) => {
        if (first && path === '/api/models/state') {
          first = false
          init?.signal?.addEventListener('abort', () => { window.cancelledFirstModel = true }, { once: true })
          return send(path, { ...init, signal: undefined })
        }
        return send(path, init)
      }
    })
  }
  const passwordCase = mode.startsWith('password-')
  let submissions = 0, passwordUpdates = 0, logouts = 0
  if (passwordCase) {
    api['/api/bootstrap/state'].loginRequired = true
    const user = api['/api/auth/me'].user
    if (mode === 'password-limited') {
      user.role = 'user'
      user.permissions.models = false
    }
    api['/api/auth/login'] = { user, token: 'signed-in' }
  }
  const modelCase = mode.startsWith('models-')
  const slowModel = ['models-late', 'models-timeout', 'models-retry', 'models-local-retry', 'models-denied'].includes(mode)
  if (mode === 'models-denied') api['/api/auth/me'].user.role = 'user'
  if (mode === 'models-cloud') api['/api/bootstrap/state'].loginRequired = true
  const login = mode.startsWith('login-')
  const slowCheck = mode.startsWith('state-') || mode === 'identity-retry'
  const stagePath = login ? '/api/auth/bootstrap-token' : mode === 'identity-retry' ? '/api/auth/me' : '/api/bootstrap/state'
  if (login || slowCheck || slowModel || upload) await page.clock.install()
  let release, starts = 0, localRequests = 0, attempts = 0
  const hold = new Promise(done => { release = done })
  const shot = async label => {
    if (out) await page.screenshot({ path: join(out, (label || name) + '.png') })
  }
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => { if (m.text().startsWith('THREE.')) errors.push(m.text()) })
  await page.addInitScript(mode => {
    localStorage.setItem('owlagent.theme', ['large', 'app'].includes(mode) ? 'dark' : 'light')
    if (mode === 'identity-retry' || (mode.startsWith('models-') && !['models-local-retry', 'models-cloud'].includes(mode))) {
      localStorage.setItem('owlagent.token', 'stored')
    }
    if (mode === 'stored' || mode === 'draft-delete') localStorage.setItem('owlagent-newdraft:demo', JSON.stringify({ input: '未发送的备忘' }))
    if (mode === 'draft-quota') {
      const set = Storage.prototype.setItem
      Storage.prototype.setItem = function (key, value) {
        if (key === 'owlagent-draft:demo') throw new DOMException('测试存储空间已满', 'QuotaExceededError')
        return set.call(this, key, value)
      }
    }
    if (mode === 'legacy') delete HTMLCanvasElement.prototype.transferControlToOffscreen
    if (mode === 'no-gpu') {
      const get = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        if (type === 'webgl2' && this.closest('.robot-owl')) {
          this.dataset.unavailable = 'true'
          return null
        }
        return get.call(this, type, ...args)
      }
    }
    if (mode === 'app') localStorage.setItem('owlagent.reduceMotion', '1')
    if (mode === 'large') {
      localStorage.setItem('owlagent.largeText', '1')
      localStorage.setItem('owlagent.voiceInput', '1')
    }
  }, mode)
  await page.routeWebSocket('**/*', ws => ws.close())
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const p = url.pathname
    if (mode.startsWith('draft-') && p === '/api/chat') {
      sent.push(route.request().postDataJSON())
      await hold
      const events = [{ type: 'delta', text: '已收到模拟内容' }, { type: 'end' }]
      const body = events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('')
      return route.fulfill({ contentType: 'text/event-stream', body }).catch(() => {})
    }
    if (mode === 'draft-files' && p === '/api/media/upload-stream') {
      uploaded.push(route.request().postDataBuffer()?.toString())
      if (uploaded.length === 1) await hold
      return route.fulfill({ json: { ok: true, url: '/api/media/demo/3d/cached.glb' } }).catch(() => {})
    }
    if (upload && p === '/api/media/upload-stream') {
      uploaded.push(route.request().postDataBuffer()?.toString())
      if (uploaded.length === 1) return route.fulfill({ contentType: 'application/json', body: 'null' })
      if (uploaded.length === 2) {
        await hold
        return route.fulfill({ json: { ok: true, url: '/api/media/demo/3d/upload.glb' } })
      }
      if (uploaded.length === 3) return route.abort('internetdisconnected')
      if (uploaded.length === 4) return route.fulfill({ status: 413, json: { ok: false, error: '文件超过上限' } })
      if (uploaded.length === 5 || uploaded.length === 6) {
        await stalled
        return route.fulfill({ json: { ok: true, url: '/api/media/demo/3d/late.glb' } }).catch(() => {})
      }
      return route.abort()
    }
    if (p === '/') starts++
    if (p === '/api/auth/bootstrap-token') localRequests++
    if (p === '/api/auth/login' && route.request().method() === 'POST') submissions++
    if (p === '/api/users/admin' && route.request().method() === 'PATCH') passwordUpdates++
    if (p === '/api/auth/logout' && route.request().method() === 'POST') logouts++
    if ((login || slowCheck) && p === stagePath && ++attempts === 1) {
      await hold
      // 手动重连后，先前的请求即使晚到也不能覆盖新会话。
      const body = login ? { ...api[p], token: 'first', hasModel: true } : api[p]
      return route.fulfill({ json: body }).catch(() => {})
    }
    if (p === '/api/models/state') {
      modelChecks++
      if (passwordCase) {
        if (mode === 'password-limited') return route.fulfill({ status: 403, json: { error: '无此操作权限' } })
        if (mode === 'password-expired') return route.fulfill({ status: 401, json: {} })
        if (modelChecks === 1 && ['password-retry', 'password-return'].includes(mode)) {
          return route.fulfill({ status: 500, json: { error: '服务暂时不可用' } })
        }
        if (modelChecks === 1 && mode === 'password-invalid') return route.fulfill({ json: {} })
        const needsOnboarding = mode === 'password-new'
        const mustChangePassword = mode === 'password-retry' || needsOnboarding
        return route.fulfill({ json: { hasModel: !needsOnboarding, needsOnboarding, mustChangePassword } })
      }
      if (orderCase) {
        const first = modelChecks === 1
        if (first) await hold
        return route.fulfill({
          status: first && mode === 'order-expired' ? 401 : first && mode === 'order-failed' ? 500 : 200,
          json: { hasModel: first ? !latestHasModel : latestHasModel },
        }).catch(() => {})
      }
      if (slowModel && modelChecks === 1) {
        await hold
        return route.fulfill({ json: { hasModel: false, needsOnboarding: true } }).catch(() => {})
      }
      if (mode === 'identity-retry' && modelChecks === 1) return route.fulfill({ json: { hasModel: false } })
      if (mode === 'models-500') return route.fulfill({ status: 500, json: { error: 'unavailable' } })
      if (mode === 'models-invalid') return route.fulfill({ status: 200, contentType: 'application/json', body: '{' })
      if (mode === 'models-late') return route.fulfill({ json: { hasModel: false, needsOnboarding: true } })
    }
    if (/\/owl-[^/]+\.bin$/.test(p)) {
      requestedMesh = true
      meshCount++
      if (mode === 'retry-mesh' && meshCount === 1) return route.fulfill({body: Buffer.alloc(4)})
    }
    if ((mode === 'delayed' || mode === 'list-ime') && p === '/api/chat/conversations') await hold
    if (lazy && p === single) await hold
    if (p.startsWith('/api/')) {
      return route.fulfill({ json: api[p] || { ok: true, items: [], models: [], profiles: [], list: [], skills: [], personas: [] } })
    }
    if (p === '/owl-circuit.webp' || /\/flow-[^/]+\.js$/.test(p)) {
      assets.add(p)
      if (mode === 'slow' || mode === 'missing') {
        await hold
        if (mode === 'missing') return route.abort()
      }
    }
    const path = join(dist, p === '/' ? 'index.html' : p)
    return path.startsWith(dist + sep) && existsSync(path) ? route.fulfill({ path }) : route.abort()
  })
  try {
    const started = (login || slowCheck) && page.waitForRequest(origin + stagePath)
    const modelStarted = slowModel && page.waitForRequest(origin + '/api/models/state')
    const requested = lazy && page.waitForRequest(origin + single)
    await page.goto(origin, { waitUntil: 'domcontentloaded' })
    const input = page.locator('.composer-input')
    if (passwordCase) {
      const user = page.locator('.login input[autocomplete=username]')
      const password = page.locator('#login-password')
      const submit = page.locator('.login .submit')
      const choose = code => language(page, '.login-language select', code)
      const alert = page.locator('.login [role=alert]')
      if (mode === 'password-new') {
        await submit.press('Enter')
        assert.ok(await user.evaluate(el => document.activeElement === el))
        await choose('en')
        assert.equal(await alert.innerText(), 'Enter your username and password')
        await choose('zh-CN')
        assert.equal(submissions, 0)
      }
      await user.fill('demo')
      await password.fill('synthetic-sign-in')
      if (mode === 'password-expired') {
        // 提交前的登录页也有密码框且没有令牌，必须先确认本次登录后的状态查询已经过期。
        const [response] = await Promise.all([
          page.waitForResponse(origin + '/api/models/state'),
          submit.click(),
        ])
        assert.equal(response.status(), 401)
      } else await submit.click()
      const retry = ['password-invalid', 'password-retry', 'password-return'].includes(mode)
      if (retry) {
        await alert.waitFor()
        await choose('en')
        assert.equal(await alert.innerText(), mode === 'password-invalid'
          ? 'Couldn’t confirm workspace status. Please check again.' : '服务暂时不可用')
        await choose('zh-CN')
        assert.equal(await password.count(), 0)
        assert.equal(modelChecks, 1)
        assert.equal(passwordUpdates, 0)
        await inside(page, '.login .submit')
        if (mode === 'password-return') await page.getByRole('button', { name: '换个账号登录' }).click()
        else await page.getByRole('button', { name: '重新检查' }).click()
      }
      const firstAdmin = ['password-new', 'password-retry'].includes(mode)
      if (firstAdmin) {
        const updates = page.locator('.login input[autocomplete=new-password]')
        if (mode === 'password-new') {
          await updates.first().waitFor()
          await submit.press('Enter')
          assert.ok(await updates.first().evaluate(el => el === document.activeElement))
          await choose('en')
          assert.match(await alert.innerText(), /at least 8 characters/)
          assert.equal(passwordUpdates, 0)
          await choose('zh-CN')
          await page.reload({ waitUntil: 'domcontentloaded' })
          await updates.first().waitFor()
          assert.equal(await page.locator('.setup button.skip').count(), 0)
        }
        await updates.first().fill('synthetic-update')
        await updates.last().fill('synthetic-update')
        assert.equal(await input.count(), 0)
        await submit.click()
      }
      const back = mode === 'password-return' || mode === 'password-expired'
      if (back) {
        await password.waitFor()
        await page.waitForFunction(() => !localStorage.getItem('owlagent.token'))
        assert.equal(await password.inputValue(), '')
        assert.equal(logouts, Number(mode === 'password-return'))
      } else {
        if (mode === 'password-new') await page.locator('.setup button.skip').waitFor()
        else await input.waitFor()
        assert.equal(await page.evaluate(() => localStorage.getItem('owlagent.token')), 'signed-in')
      }
      assert.equal(submissions, 1, '模型查询重试不应再次提交用户名及密码')
      assert.equal(localRequests, 0)
      assert.equal(passwordUpdates, Number(firstAdmin))
      const secondCheck = (retry && !back) || mode === 'password-new'
      assert.equal(modelChecks, mode === 'password-limited' ? 0 : secondCheck ? 2 : 1)
      assert.deepEqual(errors, [])
      console.log(JSON.stringify({ name, modelChecks, submissions, passwordUpdates, ok: true }))
      return
    }
    if (orderCase) {
      // 空工作区跳过向导后，首次状态查询仍未完成，此时打开再关闭模型配置。
      const first = page.waitForRequest(origin + '/api/models/state')
      await page.locator('.setup button.skip').click()
      await first
      await input.press(modKey('k'))
      await page.locator('.cp-input').fill('模型配置')
      await page.locator('.cp-input').press('Enter')
      const fresh = page.waitForResponse(origin + '/api/models/state')
      await page.locator('[data-sheet=model-manager] .ph .x').click()
      await (await fresh).finished()
      const card = page.locator('.welcome-setup')
      if (!latestHasModel) await card.waitFor()
      assert.equal(await card.isVisible(), !latestHasModel)
      const stale = page.waitForResponse(origin + '/api/models/state')
      release()
      await (await stale).finished()
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
      assert.equal(await card.isVisible(), !latestHasModel, '首页引导卡不能被较早的响应覆盖')
      assert.equal(modelChecks, 2)
      assert.equal(await page.evaluate(() => window.cancelledFirstModel), true)
      assert.equal(await page.evaluate(() => localStorage.getItem('owlagent.token')), 'test')
      assert.ok(await input.isVisible())
      assert.deepEqual(errors, [])
      console.log(JSON.stringify({ name, modelChecks, ok: true }))
      return
    }
    if (modelCase) {
      const setup = page.locator('.setup button.skip')
      const reconnect = page.getByRole('button', { name: '重新连接', exact: true })
      if (slowModel) await modelStarted
      if (slowModel && mode !== 'models-denied') {
        await page.clock.fastForward(12_000)
        await reconnect.waitFor()
        assert.equal(await input.isVisible(), false)
        assert.equal(modelChecks, 1)
        if (mode === 'models-timeout') {
          await page.clock.fastForward(18_000)
        } else if (mode.endsWith('-retry')) {
          const repeated = page.waitForRequest(origin + '/api/models/state')
          await reconnect.click()
          await repeated
          release()
        } else {
          release()
        }
      }
      if (mode === 'models-late') {
        await setup.waitFor()
        assert.equal(await input.isVisible(), false)
        assert.equal(modelChecks, 1)
        const acknowledgement = page.waitForResponse(origin + '/api/auth/onboarded')
        await setup.click()
        assert.equal((await acknowledgement).status(), 200)
        await input.waitFor()
        assert.ok(await input.isEditable())
        await page.reload({ waitUntil: 'domcontentloaded' })
        await setup.waitFor()
        assert.equal(await input.isVisible(), false, '跳过后空工作区刷新仍按当前模型状态进入向导')
      } else if (mode === 'models-cloud') {
        await page.locator('.login input').first().waitFor()
        assert.equal(await input.isVisible(), false)
        assert.equal(modelChecks, 0)
      } else {
        await input.waitFor()
        assert.ok(await input.isEditable())
        assert.equal(await setup.isVisible(), false)
        if (mode.endsWith('-retry')) assert.equal(modelChecks, 2)
      }
      assert.equal(localRequests, mode === 'models-local-retry' ? 1 : 0, '模型查询不能重复签发登录令牌')
      assert.deepEqual(errors, [])
      console.log(JSON.stringify({ name, modelChecks, localRequests, ok: true }))
      return
    }
    if (login || slowCheck) {
      await started
      const reconnect = page.getByRole('button', { name: '重新连接', exact: true })
      await page.clock.fastForward(12_000)
      await reconnect.waitFor()
      assert.equal(await page.locator('.boot-gate[role="alert"]').count(), 0)
      assert.equal(localRequests, login ? 1 : 0)
      if (mode.endsWith('-timeout')) {
        await page.clock.fastForward(18_000)
        await page.locator('.boot-gate[role="alert"]').waitFor()
        assert.equal(attempts, 1, '到期后等待用户选择，不自动再发一次')
        assert.equal(localRequests, login ? 1 : 0)
      }
      if (!mode.endsWith('-late')) {
        const second = page.waitForRequest(origin + stagePath)
        await reconnect.click()
        await second
      }
      release()
      await input.waitFor()
      const expectedToken = mode === 'login-late' ? 'first' : mode === 'identity-retry' ? 'stored' : 'test'
      assert.equal(await page.evaluate(() => localStorage.getItem('owlagent.token')), expectedToken)
      assert.equal(attempts, mode.endsWith('-late') ? 1 : 2)
      assert.equal(localRequests, mode === 'identity-retry' ? 0 : login ? attempts : 1)
      if (mode === 'identity-retry') assert.equal(modelChecks, 2, '重连不能复用前一轮模型状态')
      assert.equal(starts, 1)
      assert.deepEqual(errors, [])
      console.log(JSON.stringify({ name, attempts, localRequests, ok: true }))
      return
    }
    await input.waitFor()
    const inputMs = Math.round(await page.evaluate(() => performance.now()))
    if (mode === 'home') assert.equal(modelChecks, 0, '新版本机启动不重复查询模型状态')
    if (mode === 'large') assert.equal(await input.evaluate(el => getComputedStyle(el).fontSize), '18px')
    if (lazy || mode === 'list-ime') {
      await requested
      if (mode.endsWith('-ime')) {
        await input.focus()
        const cdp = await page.context().newCDPSession(page)
        await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 })
        assert.equal(await input.inputValue(), 'zhong')
        const received = page.waitForResponse(lazy ? origin + single : '**/api/chat/jobs?**')
        release()
        await (await received).finished()
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
        assert.equal(await input.evaluate(el => el === document.activeElement), true, '不能打断中文输入法')
        await cdp.send('Input.insertText', { text: '中' })
        if (lazy) await page.locator('.bubble.ai').waitFor()
        else assert.equal(await page.locator('.bubble').count(), 0, '目录返回时输入法正在组词，应保留新对话')
        assert.equal(await input.inputValue(), '中')
        if (width >= 700) {
          await page.keyboard.insertText('文')
          assert.equal(await input.inputValue(), '中文', '确认候选词后应能连续输入')
        }
      } else if (mode === 'body-menu') {
        await page.locator('.workspace-trigger').click()
        release()
        await page.locator('.bubble.ai').waitFor()
        await page.locator('.workspace-actions :focus').waitFor()
        await page.keyboard.press('Escape')
        await page.locator('.workspace-actions').waitFor({ state: 'hidden' })
      } else {
        await input.fill(draft)
        await input.evaluate(el => el.setSelectionRange(2, 5, 'backward'))
        release()
        await page.locator('.bubble.ai').waitFor()
        assert.equal(await input.inputValue(), draft)
        assert.equal(await input.evaluate(el => document.activeElement === el), width >= 700, '桌面接续原焦点，移动端不自动唤起键盘')
        if (width >= 700) {
          assert.equal(await input.evaluate(el => el.selectionDirection), 'backward')
          await page.keyboard.type('X')
          assert.equal(await input.inputValue(), draft.slice(0, 2) + 'X' + draft.slice(5))
        }
      }
    } else if (mode === 'delayed') {
      await input.fill(draft)
      release()
      await page.locator('.backdrop,.thread').first().waitFor()
      assert.equal(await input.inputValue(), draft, '会话列表迟到时不能覆盖输入')
      assert.equal(await page.locator('.bubble').count(), 0)
    } else if (upload) {
      const picker = page.locator('input[type="file"][multiple]').first()
      const file = { name: '甲号模型.glb', mimeType: 'model/gltf-binary', buffer: Buffer.from('fixture-bytes') }
      const retry = page.getByRole('button', { name: '重新上传 甲号模型.glb' })
      const remove = page.getByRole('button', { name: '移除附件 甲号模型.glb' })
      await input.fill(draft)
      await picker.setInputFiles(file)
      await retry.waitFor()
      await inside(page, '.attach-retry')
      await shot('upload-retry-' + width)
      await retry.evaluate(el => { el.click(); el.click() })
      await page.getByRole('progressbar', { name: '上传 甲号模型.glb' }).waitFor()
      assert.equal(await retry.count(), 0)
      assert.equal(await input.inputValue(), draft)
      release()
      await page.locator('.attach-status.ready').waitFor()
      assert.deepEqual(uploaded, ['fixture-bytes', 'fixture-bytes'], '连点重试只能再次提交一份原始文件')
      await remove.click()
      await picker.setInputFiles(file)
      await retry.waitFor()
      await retry.click()
      await page.locator('.attach-status.err').waitFor()
      assert.equal(await retry.count(), 0, '明确拒绝时不原样重传')
      await remove.click()
      assert.equal(await page.locator('.attach-thumb').count(), 0)
      assert.equal(uploaded.length, 4)
      const pending = page.getByRole('progressbar', { name: '上传 甲号模型.glb' })
      const request = () => page.waitForRequest(r => new URL(r.url()).pathname === '/api/media/upload-stream')
      await Promise.all([request(), picker.setInputFiles(file)])
      await pending.waitFor()
      await page.clock.fastForward(91_000)
      await retry.waitFor()
      assert.match(await page.locator('.attach-status.err').innerText(), /没有进展/)
      await Promise.all([request(), retry.click()])
      await pending.waitFor()
      await remove.click()
      releaseStalled()
      await page.clock.fastForward(92_000)
      assert.equal(await page.locator('.attach-thumb').count(), 0, '移除后迟到响应不得恢复附件')
      assert.equal(uploaded.length, 6)
      assert.equal(await input.inputValue(), draft)
    } else if (mode === 'draft-paused') {
      await page.locator('.bubble.ai').waitFor()
      await page.evaluate(() => {
        const original = FileReader.prototype.readAsDataURL
        FileReader.prototype.readAsDataURL = function (file) {
          if (file.name !== '扫描件.pdf') return original.call(this, file)
          FileReader.prototype.readAsDataURL = original
          window.finishOldRead = () => original.call(this, file)
        }
      })
      const picker = page.locator('input[type="file"][multiple]').first()
      const send = page.locator('button.send:not(.stop)')
      await picker.setInputFiles({ name: '扫描件.pdf', mimeType: 'application/pdf', buffer: Buffer.from('draft-pdf') })
      await page.waitForFunction(() => !!window.finishOldRead)
      await page.locator('.cs-new').click()
      await page.locator('.cs-item').first().click()
      const retry = page.getByRole('button', { name: '重新读取 扫描件.pdf' })
      await retry.waitFor()
      await page.evaluate(() => window.finishOldRead())
      await send.click()
      await page.getByText(/有附件尚未就绪/).first().waitFor()
      assert.equal(sent.length, 0, '暂停的原件不能发送空消息')
      await input.fill(draft)
      await input.press('Enter')
      assert.equal(await input.inputValue(), draft)
      await retry.click()
      await page.locator('.attach-status').waitFor({ state: 'detached' })
      const request = page.waitForRequest(r => new URL(r.url()).pathname === '/api/chat')
      await send.click()
      await request
      release()
      await page.getByText('已收到模拟内容', { exact: true }).first().waitFor()
      assert.equal(sent.length, 1)
      const message = sent[0].messages.at(-1)
      assert.equal(message.content, draft)
      assert.equal(message.files.length, 1)
      assert.equal(message.files[0].dataUrl, 'data:application/pdf;base64,' + Buffer.from('draft-pdf').toString('base64'))
    } else if (mode === 'draft-double' || mode === 'draft-other-tab') {
      await page.locator('.bubble.ai').waitFor()
      const send = page.locator('button.send:not(.stop)')
      const request = page.waitForRequest(r => new URL(r.url()).pathname === '/api/chat')
      const otherDraft = () => page.evaluate(() => JSON.parse(localStorage.getItem('owlagent-draft:demo') || '{}').sample?.input)
      if (mode === 'draft-other-tab') {
        await page.evaluate(() => localStorage.setItem('owlagent-draft:demo', JSON.stringify({ sample: { input: '另一页的草稿' } })))
        const picker = page.locator('input[type="file"][multiple]').first()
        await picker.setInputFiles({ name: '本页.pdf', mimeType: 'application/pdf', buffer: Buffer.from('this-page-pdf') })
        await page.locator('.attach-thumb').waitFor()
        await page.locator('.attach-status').waitFor({ state: 'detached' })
        await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
        assert.equal(await otherDraft(), '另一页的草稿', '本页原件不覆盖另一标签页的草稿')
        await send.click()
      } else {
        await input.fill(draft)
        const box = await send.boundingBox()
        const x = box.x + box.width / 2, y = box.y + box.height / 2
        if (width < 700) {
          await page.touchscreen.tap(x, y)
          await page.touchscreen.tap(x, y)
        } else await page.mouse.dblclick(x, y, { delay: 35 })
      }
      await request
      release()
      await page.getByText('已收到模拟内容', { exact: true }).first().waitFor()
      assert.equal(sent.length, 1, '连点只发一次')
      assert.equal(sent[0].convId, conversation.id)
      assert.equal(await page.evaluate(() => localStorage.getItem('owlagent.stoppedConvs')), null, '发送后第二下不能误停')
      if (mode === 'draft-other-tab') {
        assert.equal(sent[0].messages.at(-1).files[0].name, '本页.pdf')
        assert.equal(await otherDraft(), '另一页的草稿', '发出本页原件时仍保留另一页的草稿')
      }
    } else if (mode.startsWith('draft-')) {
      await page.locator('.bubble.ai').waitFor()
      await input.fill(draft)
      if (mode === 'draft-delete') {
        const row = page.locator('.cs-item').first()
        await row.hover()
        await row.locator('.cs-op.del').click()
        await row.locator('.cs-confirm-yes').click()
        await row.waitFor({ state: 'detached' })
        assert.equal(await input.inputValue(), '未发送的备忘', '删掉当前对话不能覆盖原来的新对话草稿')
        assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('owlagent-draft:demo') || '{}').sample), undefined)
      } else if (mode === 'draft-files') {
        const picker = page.locator('input[type="file"][multiple]').first()
        const bytes = 'local-pdf-fixture'
        const request = page.waitForRequest(r => new URL(r.url()).pathname === '/api/media/upload-stream')
        await picker.setInputFiles([
          { name: '说明.pdf', mimeType: 'application/pdf', buffer: Buffer.from(bytes) },
          { name: '草图.glb', mimeType: 'model/gltf-binary', buffer: Buffer.from('model-fixture') },
        ])
        await request
        await page.getByRole('progressbar').waitFor()
        await page.locator('.attach-thumb .attach-status:not(.err)').first().waitFor()
        await page.locator('.cs-new').click()
        assert.equal(await page.locator('.attach-thumb').count(), 0, '新会话不带上次的附件')
        release()
        await page.locator('.cs-item').first().click()
        assert.equal(await input.inputValue(), draft)
        assert.equal(await page.locator('.attach-thumb').count(), 2, '回到原会话后仍有 PDF 和暂停的模型')
        assert.equal(uploaded.length, 1, '恢复时不自动上传')
        await page.getByRole('button', { name: '重新上传 草图.glb' }).click()
        await page.locator('.attach-status.ready').waitFor()
        assert.deepEqual(uploaded, ['model-fixture', 'model-fixture'])
        await page.locator('.cs-new').click()
        const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('owlagent-draft:demo') || '{}').sample)
        assert.equal(saved.atts.length, 1, '浏览器存储只保留已上传的同源引用')
        assert.ok(saved.atts[0].mediaUrl.endsWith('cached.glb'))
        assert.ok(!JSON.stringify(saved).includes(Buffer.from(bytes).toString('base64')))
        await page.evaluate(() => localStorage.setItem('owlagent-draft:demo', JSON.stringify({ sample: { input: '另一个标签页已修改' } })))
        await page.locator('.cs-item').first().click()
        assert.equal(await input.inputValue(), '另一个标签页已修改')
        assert.equal(await page.locator('.attach-thumb').count(), 0, '不把旧附件混入其他标签页的新草稿')
      } else if (mode === 'draft-quota') {
        await page.locator('.cs-new').click()
        assert.equal(await input.inputValue(), '', '切走时清空旧输入')
        await page.locator('.cs-item').first().click()
        assert.equal(await input.inputValue(), draft, '存储满时切回原会话仍能继续写')
      } else {
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')))
        assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('owlagent-draft:demo') || '{}').sample?.input), draft, '立即离开也要保存最后一次输入')
        await page.reload({ waitUntil: 'domcontentloaded' })
        await page.locator('.bubble.ai').waitFor()
        assert.equal(await input.inputValue(), draft, '刷新后继续编辑')
      }
    } else if (mode === 'stored') {
      await page.locator('.bubble.ai').waitFor()
      assert.equal(await input.inputValue(), '')
      await page.locator('.cs-new').click()
      assert.equal(await input.inputValue(), '未发送的备忘', '首次打开历史对话不能清空新对话草稿')
    } else if (mode === 'no-gpu' || mode === 'retry-mesh') {
      const owl = page.locator('.welcome-logo.robot-owl')
      const icon = page.locator('link[rel~=icon]')
      assert.equal(await icon.count(), 1, '录屏指示需要唯一的图标')
      assert.match(await icon.getAttribute('href'), /^\/favicon\.svg/)
      await input.fill(draft)
      if (mode === 'no-gpu') {
        await owl.locator('canvas[data-unavailable]').waitFor()
        assert.equal(meshCount, 0, '无 WebGL2 时仍请求模型')
      } else {
        await page.waitForFunction(() => document.querySelector('.welcome-logo canvas')?.getContext('webgl2')?.isContextLost())
      }
      await owl.locator('img').evaluate(el => el.decode())
      assert.equal(await owl.locator('img').evaluate(el => getComputedStyle(el).opacity), '1')
      if (mode === 'retry-mesh') {
        const resume = async () => {
          await page.emulateMedia({ reducedMotion: 'reduce' })
          await owl.locator('canvas').waitFor({ state: 'detached' })
          await page.emulateMedia({ reducedMotion: 'no-preference' })
          await page.locator('.welcome-logo.ready').waitFor()
        }
        await resume()
        await owl.locator('canvas').evaluate(el => el.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext())
        await page.locator('.welcome-logo.ready').waitFor({ state: 'detached' })
        await resume()
        assert.equal(meshCount, 2, '失败后应重试，成功后应复用模型')
      }
      assert.equal(await input.inputValue(), draft)
    } else if (mode === 'legacy') {
      await page.locator('.robot-owl.awake').waitFor()
      await input.fill(draft)
      assert.equal(await input.inputValue(), draft)
      assert.deepEqual([...assets], ['/owl-circuit.webp'])
    } else if (mode === 'chat') {
      const table = page.locator('.table-scroll')
      await table.waitFor()
      assert.equal(await page.locator('.backdrop,.owl-orbit').count(), 0)
      assert.equal(assets.size, 0, '恢复历史对话时不应下载首页装饰')
      assert.equal(requestedMesh,false,'恢复历史对话时不加载三维模型')
      await readTable(page, width, shot)
      const bubble = await inside(page, '.bubble.ai')
      if (width >= 1320) {
        const sidebar = await inside(page, '.cs-panel')
        assert.ok(sidebar.x + sidebar.width <= bubble.x, '侧栏遮挡消息')
      } else {
        const button = await inside(page, '.cs-handle')
        const first = await inside(page, '.bubble')
        assert.ok(button.y + button.height <= first.y, '历史按钮遮挡消息')
        assert.ok(await table.evaluate(el => { el.scrollLeft = 40; return el.scrollLeft > 0 }), '宽表不能独立滚动')
        await page.locator('.cs-handle').click()
        await page.locator('.cs-collapse').click()
      }
    } else {
      await page.locator('.backdrop').waitFor()
      await page.locator('.mb-chip').first().waitFor()
      await layout(page)
      if (mode === 'slow' || mode === 'missing') {
        await input.fill(draft)
        assert.equal(await input.inputValue(), draft)
        await page.waitForTimeout(400)
        assert.equal(assets.size, 2, '必须同时拦住背景图和动效脚本')
        await shot(name + '-blocked')
        release()
        if (mode === 'slow') await moving(page)
        else {
          await page.waitForTimeout(1400)
          assert.equal(starts, 1, '装饰加载失败导致页面刷新')
          assert.equal(await page.locator('#owl-chunk-recovery').count(), 0)
        }
        assert.equal(await input.inputValue(), draft)
      } else if (mode === 'app' || mode === 'os') {
        await page.waitForTimeout(350)
        assert.equal(requestedMesh,false,'减少动态效果不请求三维模型')
        assert.deepEqual([...assets], ['/owl-circuit.webp'])
        assert.equal(await page.locator('.backdrop canvas,.owl-orbit,.robot-owl.awake').count(), 0)
      } else {
        await moving(page)
        await page.locator('.send').scrollIntoViewIfNeeded()
        await inside(page, '.send')
        if (mode === 'landscape') {
          await page.keyboard.press(modKey('k'))
          const settings = page.locator('.settings-dialog')
          for (const code of ['en', 'zh-CN']) {
            await language(page, '.settings-dialog .language-switch select', code)
            const title = await settings.locator('.ph').boundingBox()
            const nav = await settings.locator('.settings-nav').boundingBox()
            assert.ok(title.x + title.width <= nav.x, '横屏时语言切换器不能挡住设置搜索或分类')
            await settings.locator('.category-select').selectOption('display')
            await settings.locator('.settings-search input').click()
          }
          await settings.locator('.x').click()
          await settings.waitFor({ state: 'detached' })
        }
        if (mode === 'home') {
          await page.waitForFunction(() => {
            const pose = document.querySelector('.robot-owl.ready canvas')?.pose
            return Number(pose?.[2]) > .87
          })
          await shot(name + '-wave')
          await exercise(page)
          await page.locator('.workspace-trigger').click()
          await page.locator('.gear-btn').click()
          await page.locator('.settings-dialog[open]').waitFor()
          await inside(page, '.settings-search')
          assert.equal(await page.locator('.settings-body').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true)
          const panel = page.locator('.settings-dialog .panel')
          assert.equal(await panel.evaluate(el => getComputedStyle(el).backgroundImage), 'none')
          const mark = panel.locator('.theme-choice[aria-pressed=true] .chosen path')
          assert.notEqual(await mark.evaluate(el => getComputedStyle(el).stroke), 'none')
          await shot(name + '-settings')
          const sizes = page.locator('.size-options .seg-b')
          assert.equal(await sizes.count(), 4)
          for (const size of [12, 14, 18, 16]) {
            const choice = sizes.filter({ hasText: String(size) })
            await choice.click()
            assert.equal(await choice.getAttribute('aria-pressed'), 'true')
            assert.equal(await sizes.evaluateAll(nodes => nodes.every(el => el.scrollWidth <= el.clientWidth + 1)), true)
            assert.equal(await input.evaluate(el => getComputedStyle(el).fontSize), size + 'px')
            assert.equal(await page.locator('.size-preview').evaluate(el => getComputedStyle(el).fontSize), size + 'px')
            assert.equal(await page.evaluate(() => localStorage.getItem('owlagent.readingSize')), String(size))
            await layout(page)
          }
          await page.keyboard.press('Escape')
          await page.locator('.settings-dialog').waitFor({ state: 'detached' })
          await inside(page, '.workspace-trigger')
        }
      }
    }
    await layout(page)
    await shot()
    if (mode === 'chat') {
      if (width < 1320) await page.locator('.cs-handle').click()
      await page.locator('.cs-new').click()
      await page.locator('.thread-empty .robot-owl.awake').waitFor()
      await page.locator('.starter.analyze').click()
      assert.match(await input.inputValue(), /表格/)
      await layout(page)
      if (width >= 1320) {
        const sidebar = await inside(page, '.cs-panel')
        const tile = await inside(page, '.starter')
        assert.ok(tile.x - sidebar.x - sidebar.width >= 16, '空会话快捷操作紧贴侧栏')
      }
      await page.waitForTimeout(450)
      await shot('new-' + width)
    }
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ name, inputMs, ok: true }))
  } catch (error) {
    console.error(name, error)
    await shot(name + '-failure')
    process.exitCode = 1
  } finally {
    release()
    releaseStalled()
    await page.close()
  }
}

const browser = await chromium.launch({ executablePath: process.env.OWLAGENT_TEST_CHROME || undefined })
try {
  console.log('Chromium', browser.version())
  for (const [width, height, mode] of [
    [390, 844, 'password-limited'], [320, 640, 'password-retry'], [390, 844, 'password-new'],
    [1366, 840, 'password-invalid'], [390, 844, 'password-expired'], [390, 844, 'password-return'],
    [1366, 840, 'order-expired'], [1366, 840, 'order-added'], [1366, 840, 'order-removed'], [1366, 840, 'order-failed'],
    [1366, 840, 'models-late'], [390, 844, 'models-retry'], [390, 844, 'models-local-retry'],
    [320, 640, 'models-timeout'], [1366, 840, 'models-500'], [1366, 840, 'models-invalid'],
    [1366, 840, 'models-denied'], [390, 844, 'models-cloud'],
    [1366, 840, 'state-late'], [390, 844, 'identity-retry'], [320, 640, 'state-timeout'],
    [1366, 840, 'login-late'], [390, 844, 'login-retry'], [320, 640, 'login-timeout'],
    [1366, 840, 'no-gpu'], [1366, 840, 'retry-mesh'],
    [1366, 840, 'delayed'], [1366, 840, 'stored'], [390, 844, 'legacy'],
    [1366, 840, 'draft-files'], [1366, 840, 'draft-delete'], [1366, 840, 'draft-quota'], [390, 844, 'draft-close'],
    [1366, 840, 'draft-double'], [390, 844, 'draft-double'], [1366, 840, 'draft-other-tab'], [1366, 840, 'draft-paused'],
    [1366, 840, 'upload'], [320, 640, 'upload'],
    [1366, 840, 'body-focus'], [390, 844, 'body-focus'], [1366, 840, 'body-menu'],
    [1366, 840, 'body-ime'], [390, 844, 'body-ime'], [1366, 840, 'list-ime'],
    [1366, 840, 'home'], [390, 844, 'home'], [320, 640, 'home'], [320, 640, 'large'],
    [568, 320, 'landscape'], [1320, 820, 'chat'], [390, 844, 'chat'], [320, 640, 'chat'],
    [1280, 768, 'app'], [390, 844, 'os'], [1366, 840, 'slow'], [390, 844, 'missing'],
  ]) await check(browser, width, height, mode)
} finally {
  await browser.close()
}

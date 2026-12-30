// 构建前端后运行 node scripts/verify-onboarding.mjs [dist] [截图目录]。请求与密钥均为离线测试数据。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { chromium } from 'playwright'
import { actAs, modKey } from './client-os.mjs'

const dist = resolve(process.argv[2] || 'apps/frontend/dist')
const out = process.argv[3]
if (out) mkdirSync(out, { recursive: true })
const origin = 'http://127.0.0.1:52195'
const providers = '/api/models/providers'
const browser = await chromium.launch({ executablePath: process.env.OWLAGENT_TEST_CHROME || undefined })
const protectsUnload = page => page.evaluate(() => typeof window.onbeforeunload === 'function')

async function check(name, width, height, options, run) {
  const page = await browser.newPage({
    viewport: { width, height }, locale: 'zh-CN', serviceWorkers: 'block',
    hasTouch: width < 700, reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(7500)
  const user = { username: 'demo', role: options.permissions ? 'user' : 'admin', permissions: options.permissions || {} }
  const api = {
    '/api/bootstrap/state': { loginRequired: false },
    '/api/auth/bootstrap-token': { token: 'offline', user, hasModel: !!options.fromHome },
    '/api/auth/me': { user },
    '/api/models/state': { hasModel: !!options.fromHome },
    '/api/chat/conversations': { conversations: [] },
    '/api/models/chat-picker': { groups: [], current: null },
    '/api/channels': { channels: [] }, '/api/channels/platforms': { platforms: [] },
  }
  const info = { workspace: 'demo', revision: 'A' }
  const reads = [], writes = [], errors = []
  const gates = []
  function hold() {
    let release
    const promise = new Promise(resolve => { release = resolve })
    gates.push(release)
    return { promise, release }
  }
  const responses = {
    read: () => ({ json: { providers: [], inventory: info } }),
    post: (_path, body) => ({ json: { provider: { id: 'p', models: body.models }, assignments: body.assignments } }),
  }
  const button = label => page.getByRole('button', { name: label, exact: true })
  const choose = key => page.locator('.prov[data-provider="' + key + '"]')
  const next = page.locator('.setup .nav .next')
  const skip = page.locator('.setup .skip')
  const key = page.locator('.key-wrap input')
  const focused = async el => assert.ok(await el.evaluate(node => node === document.activeElement), '焦点没有跟随操作')
  const language = async code => {
    await page.locator('.setup-language select').selectOption(code)
    await page.waitForFunction(lang => document.documentElement.lang === lang, code)
  }
  async function layout(label) {
    const overflow = await page.evaluate(() =>
      [...document.querySelectorAll('html,.setup,.topbar,.stage,.providers,.form,.actions,.nav,.assignment-preview,.step-card')]
        .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className))
    assert.deepEqual(overflow, [], '页面或控件横向溢出')
    if (await page.evaluate(() => document.documentElement.dataset.shell === 'mac')) {
      assert.ok((await page.locator('.brand').boundingBox()).x >= 82, 'Mac 标题遮挡窗口按钮')
      assert.ok((await page.locator('.setup-language').boundingBox()).x >= 82, 'Mac 语言入口遮挡窗口按钮')
    }
    if (out) await page.screenshot({ path: join(out, name + '-' + label + '.png') })
  }
  try {
    await actAs(page)
    await page.addInitScript(({ large, legacy }) => {
      if (large) {
        localStorage.setItem('owlagent.largeText', '1')
        localStorage.setItem('owlagent.theme', 'dark')
      }
      // 模拟不能中止底层传输的浏览器，确保旧结果不会覆盖新测试或重新进入的步骤。
      if (legacy) Object.defineProperty(AbortSignal, 'any', { value: undefined })
    }, options)
    page.on('pageerror', e => errors.push(e.message))
    await page.routeWebSocket('**/*', ws => ws.close())
    await page.route('**/*', async route => {
      const req = route.request()
      const url = new URL(req.url()), path = url.pathname
      if (url.origin !== origin) return route.abort()
      if (!path.startsWith('/api/')) {
        const file = join(dist, path === '/' ? 'index.html' : path)
        return file.startsWith(dist + sep) && existsSync(file) ? route.fulfill({ path: file }) : route.abort()
      }
      const post = req.method() === 'POST'
      let reply = { json: api[path] || { ok: true, items: [], list: [], skills: [], personas: [], profiles: [] } }
      if (post) {
        const body = req.postDataJSON()
        writes.push({ path, body })
        if (path.startsWith('/api/models/')) reply = await responses.post(path, body)
      } else if (path === providers) {
        reads.push(path)
        reply = await responses.read(reads.length)
      }
      await route.fulfill(reply).catch(e => { if (!page.isClosed() && !req.failure()) errors.push(e.message) })
    })
    const open = async () => {
      await page.goto(origin + (options.fromHome ? '/#/' : '/#/setup'), { waitUntil: 'domcontentloaded' })
      if (options.fromHome) {
        await page.locator('.composer-input').waitFor()
        await page.keyboard.press(modKey('k'))
        await page.locator('.settings-search input').fill('新手引导')
        await page.getByText('新手引导', { exact: true }).click()
      }
      await page.locator('.setup h1').waitFor()
    }
    await run({ page, open, next, skip, button, choose, key, focused, language, layout, hold, info, responses, reads, writes })
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ name, width, height, reads: reads.length, writes: writes.length, ok: true }))
  } catch (e) {
    if (out) await page.screenshot({ path: join(out, name + '-error.png') })
    console.error(name, errors)
    throw e
  } finally {
    for (const release of gates) release()
    await page.close()
  }
}

try {
  await check('language-link', 390, 844, {}, async ({ page, open, choose, layout, key, writes }) => {
    await open()
    const locale = page.locator('.setup-language select')
    await locale.selectOption('en')
    await page.waitForFunction(() => document.documentElement.lang === 'en')
    const providerSearch = page.locator('.provider-search input')
    for (const query of ['qWEN', '通义千问']) {
      await providerSearch.fill(query)
      assert.equal(await choose('qwen').locator('.prov-name').innerText(), 'Qwen')
    }
    await providerSearch.fill('ZeroToken')
    await choose('zerotoken').waitFor()
    await locale.selectOption('zh-CN')
    await page.waitForFunction(() => document.documentElement.lang === 'zh-CN')
    assert.equal(await providerSearch.inputValue(), 'ZeroToken')
    await choose('zerotoken').click()
    const link = page.locator('.form a.key-link')
    const verifyLink = async () => {
      assert.equal(await link.getAttribute('href'), 'https://zzq.si/register?aff=A9JTN6229HCG')
      assert.equal(await link.getAttribute('target'), '_blank')
      assert.deepEqual((await link.getAttribute('rel')).split(/\s+/).sort(), ['noopener', 'noreferrer'])
    }
    await verifyLink()
    await key.fill('offline-test-value')
    for (const lang of ['en', 'zh-CN']) {
      await locale.selectOption(lang)
      await page.waitForFunction(value => document.documentElement.lang === value, lang)
      assert.equal(await page.evaluate(() => localStorage.getItem('owlagent.locale')), lang)
      assert.equal(await key.inputValue(), 'offline-test-value', '切换语言应保留未提交的设置')
      await verifyLink()
      await layout(lang)
    }
    assert.equal(writes.length, 0, '切换语言不会向服务商提交任何内容')
  })

  await check('zero-combined', 320, 640, { large: true }, async ({ page, open, choose, layout, key, button, responses, writes }) => {
    const ids = ['claude-sonnet-5-6', 'gpt-6.3-astra', 'gpt-image-2.6-flare', 'qwen-plus',
      'hy-asr-3.0-preview', 'wand-asr-v1', 'google/gemini-2.5-flash', 'grok-4', 'auto-quality', 'unknown/model',
      'kinfra-text-embedding-0.6b']
    const post = responses.post
    responses.post = (path, body) => path === '/api/models/test'
      ? { json: { ok: true, models: [...ids, ' qwen-plus ', ''] } } : post(path, body)
    await open()
    await choose('zerotoken').click()
    const docs = page.locator('.form .docs-link')
    assert.equal(await docs.getAttribute('href'), 'https://zzq.si/docs')
    assert.equal(await docs.getAttribute('target'), '_blank')
    assert.deepEqual((await docs.getAttribute('rel')).split(/\s+/).sort(), ['noopener', 'noreferrer'])
    await key.fill('offline-combined')
    assert.equal(await page.locator('.import-choices').count(), 0)
    await button('测试连通').click()
    const group = id => page.getByTestId('zero-group-' + id)
    await group('all').waitFor()
    assert.equal(await group('all').getAttribute('aria-pressed'), 'true')
    assert.equal(writes[0].body.baseURL, 'https://zzq.si/v1')
    assert.equal(writes[0].body.probeEmbedding, false)
    assert.ok(!writes[0].body.model, '首次测试不提交未经密钥确认的预设')
    const notes = page.locator('.zero-notices')
    assert.match(await notes.textContent(), /OpenAI.*Grok.*向量.*专用接口/)
    await layout('groups')
    const rows = page.locator('.import-row')
    for (const [category, example] of [['claude', ids[0]], ['cn', ids[3]], ['grok', ids[7]], ['auto', ids[8]], ['other', ids[9]]]) {
      await group(category).click()
      await rows.filter({ hasText: example }).waitFor()
    }
    await group('openai').click()
    assert.equal(await rows.count(), 2)
    await rows.filter({ hasText: ids[1] }).locator('input').uncheck()
    await group('google').click()
    await rows.filter({ hasText: ids[6] }).waitFor()
    assert.equal(await notes.count(), 0, '仅选择对话型号时隐藏媒体说明')
    await group('all').click()
    assert.ok(!await rows.filter({ hasText: ids[1] }).locator('input').isChecked())
    await rows.filter({ hasText: ids[6] }).locator('button').click()
    const locale = page.locator('.setup-language select')
    await locale.selectOption('en')
    await page.waitForFunction(() => document.documentElement.lang === 'en')
    assert.doesNotMatch(await page.locator('.assignment-preview').innerText(), /[\u3400-\u9fff]/)
    assert.ok(!await rows.filter({ hasText: ids[1] }).locator('input').isChecked())
    assert.equal(await rows.filter({ hasText: ids[6] }).locator('button').getAttribute('aria-pressed'), 'true')
    const modelSearch = page.locator('.import-choices input[type=search]')
    for (const query of ['对话', 'Chat', 'coding']) {
      await modelSearch.fill(query)
      await rows.filter({ hasText: ids[6] }).waitFor()
    }
    await modelSearch.clear()
    await layout('english')
    await page.locator('.btn.primary').click()
    await page.locator('.form').waitFor({ state: 'hidden' })
    await locale.selectOption('zh-CN')
    await page.getByRole('heading', { name: '接入外部通道' }).waitFor()
    assert.equal(writes.length, 2, '切换分组和选择型号无需再次发送密钥')
    const { path, body } = writes[1]
    assert.equal(path, providers)
    assert.equal(body.name, '零词元大模型-组合分组', '英文界面的展示名称不能替换原服务商标识')
    assert.equal(body.zeroTokenCombined, true)
    assert.deepEqual(body.models, ids.filter(id => id !== ids[1]))
    assert.equal(body.assignments.chat, ids[6])
    assert.ok([ids[0], ids[3], ids[6], ids[7], ids[8]].includes(body.assignments.coding))
    assert.equal(body.assignments.image, ids[2])
    assert.equal(body.assignments.asr, 'wand-asr-v1')
    assert.equal(body.assignments.embedding, undefined, '未单独选择向量用途时不自动开启云端向量')
    assert.ok(Object.values(body.assignments).every(id => body.models.includes(id)))
  })

  await check('zero-permissions', 1366, 840, {}, async ({ page, open, choose, key, button, info, responses, writes }) => {
    responses.read = () => ({ json: { providers: [{ id: 'existing' }], inventory: info } })
    const post = responses.post
    let reply = { ok: true, models: ['google/gemini-2.5-pro'] }
    responses.post = (path, body) => path === '/api/models/test' ? { json: reply } : post(path, body)
    await open()
    await choose('zerotoken').click()
    await key.fill('offline-first')
    const test = button('测试连通')
    const submit = page.locator('.btn.primary')
    await test.click()
    await page.getByTestId('zero-group-google').waitFor()
    assert.equal(await page.locator('.zero-group-option').count(), 1)
    reply = { ok: false, error: '403' }
    await test.click()
    await page.getByRole('alert').filter({ hasText: '403' }).waitFor()
    assert.equal(await page.locator('.import-choices').count(), 0)
    await submit.click()
    await page.getByRole('alert').filter({ hasText: '先测试连通' }).waitFor()
    reply = { ok: true, models: ['gpt-6.2-sol'] }
    await test.click()
    await page.getByTestId('zero-group-openai').waitFor()
    await key.fill('offline-second')
    assert.equal(await page.locator('.import-choices').count(), 0)
    await submit.click()
    assert.ok(writes.every(w => w.path === '/api/models/test'), '换密钥或撤权后不允许保存旧清单')
    reply = { ok: true, models: [] }
    await test.click()
    await page.getByRole('alert').filter({ hasText: '未返回可用型号' }).waitFor()
    reply = { ok: true, models: ['AUTO-REASONING'] }
    await test.click()
    await page.getByTestId('zero-group-auto').waitFor()
    assert.ok(!await page.locator('.assign-defaults input').isChecked())
    await submit.click()
    await page.getByRole('heading', { name: '接入外部通道' }).waitFor()
    const saved = writes.filter(w => w.path === providers)
    assert.equal(saved.length, 1)
    assert.equal(saved[0].body.apiKey, 'offline-second')
    assert.deepEqual(saved[0].body.models, ['AUTO-REASONING'])
    assert.equal(saved[0].body.assignments, undefined, '不改已有默认用途')
  })

  for (const [width, height] of [[320, 640], [568, 320], [1366, 840]]) {
    await check('keyboard-' + width, width, height, { large: width === 320 }, async ({ page, open, button, choose, layout, focused, next }) => {
      await open()
      const search = page.getByRole('searchbox', { name: '查找服务商或用途' })
      await search.waitFor()
      await layout('list')
      if (height >= 560) {
        const box = await next.boundingBox()
        assert.ok(box.y + box.height <= height, '跳过当前步骤的入口应保持可见')
      }
      await search.fill('不存在的服务商')
      await page.getByRole('status').filter({ hasText: '没有匹配' }).waitFor()
      await search.dispatchEvent('keydown', { key: 'Escape', isComposing: true })
      assert.equal(await search.inputValue(), '不存在的服务商')
      await search.press('Escape')
      assert.equal(await search.inputValue(), '')
      await search.fill('  OlLaMa ')
      assert.equal(await page.locator('.prov').count(), 1)
      await button('清空').click()
      await focused(search)
      await choose('ollama').press('Enter')
      const heading = page.locator('.form-head h2')
      await focused(heading)
      await layout('local')
      const top = await page.locator('.topbar').boundingBox()
      assert.ok((await heading.boundingBox()).y >= top.y + top.height - 1)
      await button('换服务商').press('Enter')
      await focused(choose('ollama'))
      const card = await choose('ollama').boundingBox()
      assert.ok(card.y + card.height <= Math.min((await next.boundingBox()).y, height) + 1)
      await next.press('Enter')
      await page.getByRole('heading', { name: '接入外部通道' }).waitFor()
      await focused(page.locator('.setup h1'))
      assert.equal(await page.locator('.setup').evaluate(el => el.scrollTop), 0)
      await layout('step')
      const box = await next.boundingBox()
      assert.ok(box.y + box.height <= height, '窄屏应可直接进入下一步')
      await page.locator('.cfg-btn').press('Enter')
      await page.locator('[data-sheet=channels]').waitFor()
      await page.keyboard.press('Escape')
      await page.locator('[data-sheet=channels]').waitFor({ state: 'detached' })
      await focused(page.locator('.cfg-btn'))
    })
  }
  await check('write-retry', 390, 844, {}, async ({ page, open, choose, key, info, layout, hold, responses, next, skip, writes }) => {
    const saving = hold()
    responses.post = async (_path, body) => {
      if (writes.length === 1) {
        await saving.promise
        return { status: 503, json: { error: '暂时无法写入' } }
      }
      return { json: { provider: { id: 'p', models: body.models }, assignments: body.assignments } }
    }
    await open()
    await choose('deepseek').click()
    await key.fill('  offline-value  ')
    const submit = page.locator('.btn.primary')
    const started = page.waitForRequest(r => r.method() === 'POST' && r.url() === origin + providers)
    await submit.click()
    await started
    for (const el of [next, skip, submit, key]) assert.ok(await el.isDisabled())
    await layout('busy')
    saving.release()
    await page.getByRole('alert').filter({ hasText: '暂时无法写入' }).waitFor()
    assert.equal(await key.inputValue(), '  offline-value  ')
    assert.ok(await protectsUnload(page), '写入失败时仍需保护草稿')
    for (const el of [next, skip, submit, key]) assert.ok(await el.isEnabled())
    await submit.click()
    await page.getByRole('heading', { name: '接入外部通道' }).waitFor()
    assert.ok(!await protectsUnload(page), '保存成功后解除关闭提示')
    assert.equal(writes.length, 2)
    assert.deepEqual(writes[0], writes[1])
    assert.deepEqual(writes[1].body.inventory, info)
    assert.equal(writes[1].body.workspace, info.workspace)
    assert.equal(writes[1].body.apiKey, 'offline-value')
    assert.ok(writes[1].body.assignments.chat && writes[1].body.assignments.coding)
  })
  await check('stale-role', 320, 568, {}, async ({ page, open, choose, key, button, language, responses, writes, info, layout }) => {
    responses.read = n => n === 1 ? { status: 503, json: { error: '请稍后再试' } }
      : { json: { providers: [], inventory: info, sharedWithMe: [{ providers: [{ id: 'shared' }] }] } }
    responses.post = () => ({ status: 409, json: { code: 'MODEL_SCOPE_CHANGED', error: '当前角色已切换' } })
    await open()
    await language('en')
    assert.equal(await page.locator('.load-error [role=alert]').innerText(), '请稍后再试')
    await language('zh-CN')
    await button('重新读取配置').click()
    await choose('deepseek').click()
    assert.ok(!await page.locator('.assign-defaults input').isChecked())
    await key.fill('offline-value')
    await page.locator('.btn.primary').click()
    await page.getByRole('alert').filter({ hasText: '未保存' }).waitFor()
    await language('en')
    assert.match(await page.locator('.load-error [role=alert]').innerText(), /Nothing was saved/)
    await language('zh-CN')
    await layout('conflict')
    assert.equal(writes[0].body.assignments, undefined)
    info.workspace = 'another'
    await button('重新读取配置').click()
    await choose('deepseek').click()
    assert.equal(await key.inputValue(), '')
    assert.equal(writes.length, 1)
  })
  await check('cancel', 390, 844, { legacy: true }, async ({ page, open, choose, key, button, responses, hold, writes, skip }) => {
    const slow = hold()
    responses.post = async () => {
      if (writes.length === 1) {
        await slow.promise
        return { json: { ok: true, models: ['stale-model'] } }
      }
      return { json: { ok: true, models: ['fresh-model'] } }
    }
    await open()
    await choose('openai').click()
    await key.fill('offline-value')
    const test = button('测试连通')
    const first = page.waitForRequest(origin + '/api/models/test')
    await test.click()
    await first
    await button('停止测试').click()
    assert.ok(await skip.isEnabled())
    await test.click()
    await page.getByText('fresh-model', { exact: true }).first().waitFor()
    const old = page.waitForResponse(origin + '/api/models/test')
    slow.release()
    await (await old).finished()
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
    assert.equal(await page.locator('textarea').inputValue(), 'fresh-model')
    assert.equal(writes.length, 2)
  })
  await check('ark', 390, 844, {}, async ({ page, open, choose, key, button, responses, hold, info, next, reads, writes }) => {
    const slow = hold()
    responses.post = async path => {
      if (path.endsWith('ark-test')) await slow.promise
      return { json: { ok: true, modelCount: 4, chatCount: 2, addedCount: 4 } }
    }
    await open()
    await choose('arksetup').click()
    await key.fill('offline-value')
    const started = page.waitForRequest(origin + providers + '/ark-test')
    await button('测试连通').click()
    await started
    assert.ok(await next.isDisabled())
    await button('停止测试').click()
    slow.release()
    await button('一键配置').click()
    await page.locator('.ark-ok').waitFor()
    assert.deepEqual(writes[1].body.inventory, info)
    info.revision = 'B'
    await button('继续添加').click()
    await choose('deepseek').waitFor()
    assert.equal(reads.length, 2)
  })
  await check('limited', 1366, 768, { permissions: { models: true, memory: true } },
    async ({ page, open, next, skip, writes }) => {
      await open()
      assert.equal(await page.locator('.steps-bar .dot').count(), 3)
      await next.click()
      assert.equal(await page.locator('h1').textContent(), '配置记忆偏好')
      await next.click()
      assert.equal(await page.locator('h1').textContent(), '上传知识库')
      await skip.evaluate(el => { el.click(); el.click() })
      await page.locator('.composer-input').waitFor()
      assert.equal(writes.filter(w => w.path === '/api/auth/onboarded').length, 1)
    })
  await check('stale-list', 390, 844, { legacy: true }, async ({ page, open, next, skip, choose, key, hold, reads, responses, writes }) => {
    const old = hold()
    responses.read = async n => {
      if (n === 1) await old.promise
      return { json: { providers: n === 1 ? [] : [{ id: 'existing' }], inventory: { workspace: 'demo', revision: String(n) } } }
    }
    const first = page.waitForRequest(origin + providers)
    await open()
    await first
    await next.click()
    await page.locator('.step-card .ghost').click()
    await choose('deepseek').click()
    await key.fill('offline-value')
    const stale = page.waitForResponse(origin + providers)
    old.release()
    await (await stale).finished()
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
    assert.equal(await key.inputValue(), 'offline-value')
    assert.ok(!await page.locator('.assign-defaults input').isChecked())
    for (const el of [skip, next, page.locator('.btn.ghost')]) {
      page.once('dialog', dialog => dialog.dismiss())
      await el.click()
      assert.equal(await key.inputValue(), 'offline-value')
    }
    await page.locator('.btn.primary').click()
    await page.getByRole('heading', { name: '接入外部通道' }).waitFor()
    assert.equal(reads.length, 2)
    assert.equal(writes.length, 1)
    assert.equal(writes[0].body.inventory.revision, '2')
    assert.equal(writes[0].body.assignments, undefined)
  })
  await check('model-only', 320, 640, { permissions: { models: true } }, async ({ page, open, choose, key, button, focused, language, responses, layout, writes }) => {
    responses.read = n => ({ json: n === 1 ? { providers: [], inventory: { revision: 'invalid' } } : { providers: [] } })
    responses.post = (_path, body) => ({ json: { provider: { id: 'p', models: body.models } } })
    await open()
    const error = page.locator('.load-error [role=alert]')
    assert.equal(await error.innerText(), '模型列表格式异常。')
    await language('en')
    assert.equal(await error.innerText(), 'Invalid model list format.')
    await language('zh-CN')
    await button('重新读取配置').press('Enter')
    await choose('minimax').waitFor()
    await focused(page.locator('.setup h1'))
    await choose('minimax').click()
    await page.getByRole('status').filter({ hasText: '不支持对话' }).waitFor()
    await button('换服务商').click()
    await choose('deepseek').click()
    await button('测试连通').click()
    await page.getByRole('alert').filter({ hasText: '请先填写' }).waitFor()
    assert.equal(writes.length, 0)
    await key.fill('offline-value')
    await page.locator('.btn.primary').click()
    await page.getByRole('heading', { name: '服务商已保存' }).waitFor()
    await page.getByRole('alert').filter({ hasText: '部分用途' }).waitFor()
    assert.equal(writes[0].body.inventory, undefined)
    await layout('partial')
    await button('进入对话 →').click()
    await page.locator('.composer-input').waitFor()
  })
  await check('draft-back', 1100, 720, { fromHome: true }, async ({ page, open, choose, key, skip, writes }) => {
    const dialogs = []
    let discard = false
    page.on('dialog', dialog => {
      dialogs.push(dialog.type())
      return discard ? dialog.accept() : dialog.dismiss()
    })
    await open()
    await choose('deepseek').click()
    await key.fill('offline-value')
    await page.goBack({ waitUntil: 'commit' })
    await page.waitForURL('**/#/setup')
    assert.deepEqual(dialogs, ['confirm'])
    assert.equal(await key.inputValue(), 'offline-value')
    assert.ok(await protectsUnload(page))
    discard = true
    await skip.evaluate(el => { el.click(); el.click() })
    await page.locator('.composer-input').waitFor()
    assert.deepEqual(dialogs, ['confirm', 'confirm'], '主动完成时只确认一次')
    assert.equal(writes.filter(w => w.path === '/api/auth/onboarded').length, 1)
    assert.ok(!await protectsUnload(page))
  })
  await check('draft-local', 390, 844, {}, async ({ page, open, choose, button, next, skip, info, responses, writes }) => {
    const dialogs = []
    page.on('dialog', dialog => { dialogs.push(dialog.type()); return dialog.dismiss() })
    responses.read = () => ({ json: { providers: [{ id: 'p' }], inventory: info } })
    responses.post = () => ({ json: { ok: true, models: ['llama3', 'qwen2.5:7b'] } })
    await open()
    await choose('ollama').click()
    await button('测试连通').click()
    const choices = page.locator('.import-row input')
    await choices.first().waitFor()
    assert.equal(await choices.count(), 2)
    assert.equal(await page.locator('.import-row input:checked').count(), 1)
    assert.ok(!await protectsUnload(page), '自动推荐不属于手动修改')
    const extra = choices.nth(await choices.evaluateAll(rows => rows.findIndex(row => !row.checked)))
    await extra.check()
    await skip.click()
    await button('换服务商').click()
    assert.equal(await page.locator('.import-row input:checked').count(), 2)
    assert.deepEqual(dialogs, ['confirm', 'confirm'])
    await extra.uncheck()
    assert.ok(!await protectsUnload(page), '还原初始选择后不再拦截')
    const defaults = page.locator('.assign-defaults input')
    await defaults.check()
    await next.click()
    assert.ok(await defaults.isChecked())
    await defaults.uncheck()
    await button('换服务商').click()
    await choose('ollama').waitFor()
    assert.deepEqual(dialogs, ['confirm', 'confirm', 'confirm'])
    assert.deepEqual(writes.map(w => w.path), ['/api/models/test'])
  })
  for (const reason of ['unauthorized', 'permission']) {
    await check('draft-' + reason, 1100, 720, { fromHome: true, permissions: { chat: true, models: true, settings: true } },
      async ({ page, open, choose, key, responses }) => {
        const dialogs = []
        page.on('dialog', dialog => { dialogs.push(dialog.type()); return dialog.dismiss() })
        await open()
        await choose('deepseek').click()
        await key.fill('offline-value')
        assert.ok(await protectsUnload(page))
        if (reason === 'unauthorized') {
          responses.post = () => ({ status: 401, json: { error: '登录失效' } })
          await page.locator('.btn.primary').click()
          await page.waitForURL('**/#/login')
        } else {
          // 在页面仍打开时撤回权限，模拟当前账号授权信息刷新。
          await page.evaluate(() => {
            const auth = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia.state.value.auth
            auth.user.permissions.models = false
          })
          assert.ok(!await protectsUnload(page))
          await page.goBack({ waitUntil: 'commit' })
          await page.locator('.composer-input').waitFor()
        }
        assert.deepEqual(dialogs, [])
        assert.ok(!await protectsUnload(page))
      })
  }
  await check('no-access', 320, 640, { permissions: {} }, async ({ page, open, reads }) => {
    await open()
    await page.getByText('当前账号没有可设置的项目').waitFor()
    assert.equal(reads.length, 0)
    assert.equal(await page.locator('.prov,.cfg-btn').count(), 0)
  })
} finally {
  await browser.close()
}

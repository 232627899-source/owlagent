// 前端构建后执行 node scripts/verify-translate-live.mjs [dist目录] [chromium|webkit]
// 页面只读本地构建。接口、麦克风、音频处理和授权结果均为隔离测试数据。
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { chromium, webkit } from 'playwright'
import { actAs, modKey } from './client-os.mjs'

const root = resolve(process.argv[2] || 'apps/frontend/dist')
const engine = process.argv[3] || 'chromium'
const origin = 'http://127.0.0.1:52187'
assert.ok(existsSync(join(root, 'index.html')), '请先构建前端')
assert.ok(['chromium', 'webkit'].includes(engine))

function devices() {
  const state = window.translateQA = {
    pending: [], started: [], stopped: [], closed: [], callbacks: [], signals: [], timers: new Set(),
    grant(index) {
      this.pending[index].resolve({ index, getTracks: () => [{ stop: () => this.stopped.push(index) }] })
    },
    feed(index, levels) {
      // 第一帧建立环境底噪。每帧256ms，可单独检验关窗收尾或静音自动切句。
      for (const level of levels) {
        this.callbacks[index]({ inputBuffer: { getChannelData: () => new Float32Array(4096).fill(level) } })
      }
    },
  }
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia: () => new Promise((resolve, reject) => state.pending.push({ resolve, reject })) },
  })
  window.AudioContext = class {
    sampleRate = 16000
    destination = {}
    createMediaStreamSource(stream) {
      this.index = stream.index
      state.started.push(this.index)
      return { connect() {}, disconnect() {} }
    }
    createScriptProcessor() {
      const processor = { connect: () => { state.callbacks[this.index] = processor.onaudioprocess }, disconnect() {} }
      return processor
    }
    async close() { state.closed.push(this.index) }
  }
  const fetch = window.fetch.bind(window)
  window.fetch = (url, init) => {
    if (url === '/api/chat/asr') state.signals.push(init?.signal)
    return fetch(url, init)
  }
  const schedule = window.setTimeout.bind(window), cancel = window.clearTimeout.bind(window)
  window.setTimeout = (fn, delay, ...args) => {
    const id = schedule(fn, delay, ...args)
    if (state.trackSave && [2500, 3000].includes(delay)) state.timers.add(id)
    return id
  }
  window.clearTimeout = id => { state.timers.delete(id); cancel(id) }
}

function gate() {
  let release
  const done = new Promise(resolve => { release = resolve })
  return { done, release }
}

async function check(browser, name, history, test) {
  const os = process.env.OWLAGENT_TEST_OS || (history ? 'macapp' : 'windows')
  const page = await browser.newPage({
    viewport: { width: history ? 1280 : 390, height: 850 },
    locale: 'zh-CN', serviceWorkers: 'block', reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(7500)
  const errors = [], counts = { scripts: 0, styles: 0, pages: 0, deletes: 0, downloads: 0, asr: 0, targets: [] }
  const user = { username: 'fixture', role: 'admin', permissions: {} }
  const api = {
    '/api/bootstrap/state': { loginRequired: false },
    '/api/auth/bootstrap-token': { token: 'fixture', user, hasModel: true },
    '/api/auth/me': { user }, '/api/models/state': { hasModel: true }, '/api/models/chat-picker': { groups: [] },
    '/api/chat/conversations': { conversations: history ? [
      { id: 'one', title: '历史', updatedAt: Date.now(), messages: [{ role: 'assistant', content: '历史对话' }] },
    ] : [] },
    '/api/prefs/panels': { disabled: [], at: 0 }, '/api/personas': { personas: [] }, '/api/chat/jobs': { jobs: [] },
  }
  const script = gate(), asr = gate(), translation = gate()
  let holdRecognition = false
  const input = page.locator('.composer-input').first(), card = page.locator('.tl-card')
  const mic = card.locator('.tl-mic'), close = card.locator('.tl-x')
  async function open() {
    await input.press(modKey('k', os))
    await page.locator('.cp-input').fill('实时翻译')
    await page.getByText('实时翻译', { exact: true }).and(page.locator('.cp-label')).first().click()
  }
  async function ask() {
    const index = await page.evaluate(() => window.translateQA.pending.length)
    await mic.click()
    await page.waitForFunction(i => window.translateQA.pending.length === i + 1, index)
    return index
  }
  async function grant(index) { await page.evaluate(i => window.translateQA.grant(i), index) }
  async function exit() {
    await close.click()
    await card.waitFor({ state: 'hidden' })
  }
  async function leave() {
    await page.evaluate(() => { location.hash = '#/login' })
    await input.waitFor({ state: 'detached' })
    await card.waitFor({ state: 'detached' })
  }
  try {
    page.on('pageerror', e => errors.push(e.message))
    await actAs(page, os)
    await page.addInitScript(devices)
    await page.routeWebSocket('**/*', ws => ws.close())
    await page.route('**/*', async route => {
      const url = new URL(route.request().url())
      if (url.origin !== origin) return route.abort()
      const p = url.pathname, method = route.request().method()
      if (p === '/') counts.pages++
      if (/\/TranslateLive-.*\.css$/.test(p)) counts.styles++
      if (/\/TranslateLive-.*\.js$/.test(p)) {
        counts.scripts++
        if (name === 'unavailable') return route.abort('failed')
        if (name === 'delayed' || name === 'cancel') await script.done
      }
      if (p === '/api/chat/asr') {
        counts.asr++
        if (holdRecognition) await asr.done
        return route.fulfill({ json: { text: '测试原文' } }).catch(() => {})
      }
      if (p === '/api/chat/translate') {
        counts.targets.push(route.request().postDataJSON().target)
        if (name === 'captions') await translation.done
        return route.fulfill({ contentType: 'application/x-ndjson', body: '{"delta":"测试"}\n{"result":"测试译文"}\n' })
      }
      if (p === '/api/chat/translate/docs' && method === 'GET') {
        return route.fulfill({ json: { items: [{ id: 'doc', title: '测试记录', count: 1, at: Date.now() }] } })
      }
      if (p === '/api/chat/translate/docs/doc/download') {
        counts.downloads++
        return route.fulfill({ status: 503, json: { error: '暂不可用' } })
      }
      if (p === '/api/chat/translate/docs/doc' && method === 'DELETE') {
        return route.fulfill({ status: ++counts.deletes === 1 ? 503 : 200, json: { ok: counts.deletes > 1 } })
      }
      if (p.startsWith('/api/')) return route.fulfill({ json: api[p] || { ok: true, items: [], models: [], profiles: [], list: [], skills: [], personas: [] } })
      const file = join(root, p === '/' ? 'index.html' : p)
      return file.startsWith(root + sep) && existsSync(file) ? route.fulfill({ path: file }) : route.abort()
    })
    await page.goto(origin, { waitUntil: 'domcontentloaded' })
    await input.waitFor()
    if (history) await page.locator('.thread .msg').first().waitFor()
    if (name === 'delayed' || name === 'unavailable') {
      // 面板载入超过140ms才会显示遮罩，检查它没有拦住未点翻译的用户。
      await page.waitForTimeout(320)
      assert.equal(await page.getByText('正在打开面板…', { exact: true }).count(), 0)
      assert.ok(await input.evaluate(el => {
        const r = el.getBoundingClientRect()
        return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el
      }))
    }
    assert.equal(counts.scripts + counts.styles, 0, '没有打开翻译时，首页不应加载翻译面板')
    await input.fill('保留未发草稿')
    await test({ page, counts, input, card, open, mic, ask, grant, exit, leave, script, translation, asr, hold: () => { holdRecognition = true } })
    assert.equal(counts.pages, 1)
    assert.deepEqual(errors, [])
    console.log('PASS', name, os, history ? '历史' : '欢迎')
  } finally {
    script.release(); asr.release(); translation.release()
    await page.close()
  }
}

async function cancelLoad({ page, input, open, script, card }) {
  await open()
  const loader = page.getByText('正在打开面板…', { exact: true })
  await loader.waitFor()
  await page.mouse.click(12, 12)
  await loader.waitFor({ state: 'hidden' })
  const delivered = page.waitForResponse(r => /\/TranslateLive-.*\.js$/.test(r.url()))
  script.release()
  await (await delivered).finished()
  await input.click()
  assert.equal(await card.count(), 0)
  await open()
  await card.waitFor()
  await page.keyboard.press('Escape')
  await card.waitFor({ state: 'detached' })
}

async function permissions({ page, open, mic, ask, grant, exit, leave, card }) {
  await open()
  const older = await ask()
  assert.ok(await mic.isDisabled())
  await exit()
  await open()
  const current = await ask()
  await grant(current)
  await card.locator('.tl-mic.rec').waitFor()
  await grant(older)
  await page.waitForFunction(() => window.translateQA.stopped.length === 1)
  assert.deepEqual(await page.evaluate(() => window.translateQA.stopped), [older])
  assert.deepEqual(await page.evaluate(() => window.translateQA.started), [current])
  await exit()
  await open()
  const handoff = await ask()
  // 同一任务内刚获准又关闭，覆盖 Promise 把流交到调用者之前的间隙。
  await page.evaluate(i => {
    window.translateQA.grant(i)
    document.querySelector('.tl-x').click()
  }, handoff)
  await card.waitFor({ state: 'detached' })
  await open()
  const denied = await ask()
  await exit()
  await open()
  const last = await ask()
  await grant(last)
  await card.locator('.tl-mic.rec').waitFor()
  await page.evaluate(([i, old]) => {
    window.translateQA.pending[i].reject(new DOMException('拒绝', 'NotAllowedError'))
    window.translateQA.feed(old, [.001, .05, .001, .001])
  }, [denied, current])
  await page.evaluate(() => new Promise(r => requestAnimationFrame(r)))
  assert.equal(await card.locator('.tl-err').count(), 0)
  assert.equal(await page.evaluate(() => window.translateQA.signals.length), 0, '已关闭录音的回调不应再处理声音')
  await leave()
  const device = await page.evaluate(() => {
    const { started, stopped, closed } = window.translateQA
    return { started, stopped, closed }
  })
  assert.deepEqual(device, { started: [current, last], stopped: [older, current, handoff, last], closed: [current, last] })
}

async function pendingLeave({ page, open, ask, leave, grant }) {
  await open()
  const pending = await ask()
  await leave()
  await grant(pending)
  await page.waitForFunction(() => window.translateQA.stopped.length === 1)
  assert.deepEqual(await page.evaluate(() => window.translateQA.started), [])
}

async function captions({ page, counts, open, mic, ask, grant, card, input, hold, asr, translation, exit }) {
  await open()
  const select = card.locator('.tl-select')
  await select.selectOption('日本語')
  const i = await ask()
  await grant(i)
  await card.locator('.tl-mic.rec').waitFor()
  hold()
  const started = page.waitForRequest(origin + '/api/chat/asr')
  await page.evaluate(n => window.translateQA.feed(n, [.001, .05, .001, .001]), i)
  await started
  await select.selectOption('English')
  asr.release()
  await card.getByText('测试原文', { exact: true }).waitFor()
  translation.release()
  await card.getByText('测试译文', { exact: true }).waitFor()
  assert.deepEqual(counts.targets, ['日本語'])
  await page.evaluate(() => { window.translateQA.trackSave = true })
  await card.getByRole('button', { name: '保存', exact: true }).click()
  await card.locator('.tl-savemsg').waitFor()
  assert.equal(await page.evaluate(() => { window.translateQA.trackSave = false; return window.translateQA.timers.size }), 1)
  // 关闭时还有一段未达到静音切句条件，允许它识别完成。
  await page.evaluate(n => window.translateQA.feed(n, [.001, .05]), i)
  const last = page.waitForResponse(origin + '/api/chat/translate')
  await exit()
  await (await last).finished()
  assert.equal(await page.evaluate(() => window.translateQA.timers.size), 0)
  assert.equal(await input.inputValue(), '保留未发草稿')
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('owlagent:menu', { detail: 'translate-live' })))
  await card.waitFor()
  assert.equal(await select.inputValue(), 'English')
  assert.equal(await mic.evaluate(el => el.classList.contains('rec')), false)
  await page.waitForFunction(() => document.querySelector('.tl-flow-dst')?.textContent.match(/测试译文/g)?.length === 2)
  assert.equal((await card.locator('.tl-flow-src').innerText()).match(/测试原文/g)?.length, 2)
  assert.deepEqual(counts.targets, ['日本語', 'English'])
  assert.equal(counts.scripts, 1)
  await exit()
}

async function clearOrLeave({ page, open, ask, grant, card, hold, asr, counts, leave }, clear) {
  await open()
  const index = await ask()
  await grant(index)
  await card.locator('.tl-mic.rec').waitFor()
  const say = () => page.evaluate(i => window.translateQA.feed(i, [.001, .05, .001, .001]), index)
  if (clear) {
    await say()
    await card.getByText('测试译文', { exact: true }).waitFor()
  }
  hold()
  const next = page.waitForRequest(origin + '/api/chat/asr')
  await say()
  await next
  if (clear) {
    await card.locator('[title="清空字幕"]').click()
    await card.getByRole('button', { name: '确认清空' }).click()
  } else await leave()
  assert.ok(await page.evaluate(() => window.translateQA.signals.at(-1)?.aborted))
  asr.release()
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
  assert.equal(counts.targets.length, clear ? 1 : 0)
  assert.equal(await card.locator('.tl-flow-src').count(), 0)
}

async function documents({ open, card, counts }) {
  await open()
  await card.locator('[title="已保存的翻译记录文档"]').click()
  const download = card.getByRole('button', { name: '下载', exact: true })
  for (let i = 0; i < 2; i++) {
    await download.click()
    await card.getByText(/生成 Word 没成功（503）/).waitFor()
    await download.waitFor()
    assert.ok(await download.isEnabled())
  }
  assert.equal(counts.downloads, 2)
  await card.getByRole('button', { name: '删除', exact: true }).click()
  const confirm = card.getByRole('button', { name: '确认删除', exact: true })
  await confirm.click()
  await card.getByText(/删除没成功（503）/).waitFor()
  assert.ok(await confirm.isEnabled())
  assert.ok(await card.getByRole('button', { name: '取消', exact: true }).isEnabled())
  await confirm.click()
  await card.locator('.tl-docrow').waitFor({ state: 'detached' })
  assert.equal(counts.deletes, 2)
}

const browser = await ({ chromium, webkit })[engine].launch({
  headless: true,
  executablePath: engine === 'chromium' ? process.env.OWLAGENT_TEST_CHROME || undefined : undefined,
})
try {
  console.log(engine, browser.version())
  for (const history of [false, true]) {
    for (const name of ['delayed', 'unavailable']) await check(browser, name, history, async () => {})
  }
  await check(browser, 'cancel', true, cancelLoad)
  await check(browser, 'permissions', false, permissions)
  await check(browser, 'pending-leave', true, pendingLeave)
  await check(browser, 'captions', true, captions)
  await check(browser, 'clear', false, ctx => clearOrLeave(ctx, true))
  await check(browser, 'leave', true, ctx => clearOrLeave(ctx, false))
  await check(browser, 'documents', false, documents)
} finally {
  await browser.close()
}

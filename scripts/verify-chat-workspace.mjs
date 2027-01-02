// Run with node scripts/verify-chat-workspace.mjs [dist] [screenshot-directory] [scenes].
// scenes: 只跑其中几个场景，如 dense,task-390；不写就全跑。
// OWLAGENT_TEST_THEME=dark|light 只用来看图：强制某一种外观。切换外观的几条断言按默认外观写，这时会不过。
// Chromium receives only the local build and the fixtures below. No live account, data or service.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { chromium } from 'playwright'
import { actAs, modKey } from './client-os.mjs'

const dist = resolve(process.argv[2] || 'apps/frontend/dist')
const out = process.argv[3]
const only = (process.argv[4] || '').split(',').filter(Boolean)
if (out) mkdirSync(out, { recursive: true })
const sources = [
  { source: 'kb-own', ref: '现场试运行记录' },
  { source: 'kb-shared', ref: '设备交接规范' },
  ...Array.from({ length: 18 }, (_, i) => ({ source: 'mem', ref: '测试备忘 ' + (i + 1) })),
]
const memo = '先核对设备编号，再按班次整理。'
const at = Date.parse('2026-12-12T09:41:00+08:00')
const task = {
  role: 'assistant', at, firstDeltaMs: 1400, sources,
  content: '<think>' + memo + '</think>已把两台机器人的试运行记录整理成一份交接清单。\n\n**一号车**已通过充电和避障测试。**二号车**还缺一次满载返航记录，暂时不能签字验收。\n\n下一班请补测二号车，记下返航用时和到站电量。',
  tools: [{ name: 'read_file', done: true, summary: '检查记录' }],
  codingPlan: ['核对设备编号', '整理测试结果', '生成交接清单'].map(text => ({ text, status: 'done' })),
  shellRuns: [{ cmd: 'test-report', code: 0, cwd: '现场记录/复测', out: '两台设备，三项检查。' }],
  docs: [
    { name: '试运行交接清单', ext: 'docx', url: '/fixture/old.docx' },
    { name: '试运行交接清单.docx', ext: 'docx', url: '/fixture/handover.docx' },
  ],
}
const request = { role: 'user', content: '整理机器人试运行记录。哪些设备还不能签字验收？' }
function history(mode) {
  if (mode === 'reading') {
    const notes = ['请按下面的试运行记录逐页整理汇报材料，保留现场数据。', ...Array.from({length: 30}, (_, i) => [
      '第' + (i+1) + '页　' + ['搬运机器人','库区调度','自动充电'][i % 3] + '试运行',
      '现场记录　由值班员确认工位、货架和通道，记录设备编号。',
      '验收内容　核对交接表、异常处理记录与充电日志。',
      '待补材料　现场照片、复测时间及交接人签字。'
    ].join('\n')), '最后一页只列待核对项目，不要补写未提供的数据。'].join('\n')
    return [{role:'user',content:notes},{role:'assistant',content:'收到记录。复测时间仍需确认。'}]
  }
  if (mode === 'dense') {
    const plan = ['核对各车间试运行表和原始记录', '按班次汇总异常和未签字的设备', '生成交接清单并标记需要复测的设备', '核对导出文件的设备数量和页码']
    const partial = {
      ...task, codingPlanKind: 'office', codingPlanStartedAt: Math.floor(at / 1000) - 86400 * 90,
      codingPlan: plan.map((text, i) => ({ text, status: ['done', 'done', 'doing', 'pending'][i],
        note: ['已经对照两份班组记录', '已整理两项异常，保留原始数据', '正在生成包含设备明细和现场照片的文档'][i] })),
      shellRuns: [], tools: Array.from({ length: 8 }, () => task.tools[0]),
      docs: [{ name: '机器人试运行交接清单与设备复测记录（附车间反馈及复测时间）', ext: 'docx', url: '/fixture/check.docx' }],
      skills: [{ name: '核对资料', confidence: 'high' }, { name: '生成文档' }],
    }
    return [...Array.from({ length: 7 }, (_, i) => [
      { ...request, content: '核对第' + (i + 1) + '天的试运行记录。' },
      { role: 'assistant', content: '记录已整理，仍有两项需要复测。' },
    ]).flat(), request, { ...partial, docs: [], minimal: true, stoppedByUser: true, skills: [], content: '整理到第三步时中断，复测结果待核对。' }, { role: 'user', content: '继续' }, partial]
  }
  if (mode === 'archive') return Array.from({ length: 33 }, (_, i) => [
    { role: 'user', content: '核对第' + (i + 1) + '批次。' },
    { role: 'assistant', content: '已核对。' + (i ? '' : '待验收编号 QA-27。'), docs: [
      { name: '验收记录-' + (i + 1) + '.docx', ext: 'docx', url: '/fixture/' + (i + 1) + '.docx' },
    ] },
  ]).flat()
  if (mode === 'short') return [
    { role: 'user', content: '你是什么大模型' },
    { role: 'assistant', at, firstDeltaMs: 5500, sources, content: '<think>已核对当前模型设置。</think>我是 OwlAgent，底层用的对话模型是 MiniMax-M4。' },
  ]
  if (mode === 'codeReply' || mode === 'imageReply') {
    const skills = [{ name: '核对资料', confidence: 'high' }]
    const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    return [request, { role: 'assistant', content: '已核对。', ...(mode === 'codeReply' ? { sources } : { skills }) },
      { role: 'user', content: '只给我结果。' },
      mode === 'codeReply' ? { role: 'assistant', content: '~~~js\nconst checked = true;\n~~~', skills }
        : { role: 'assistant', content: '', images: [image], sources }]
  }
  if (mode === 'failure') return [request, { ...task, shellRuns: [{ cmd: 'test-report', code: 1, err: '缺少设备编号' }] }]
  if (mode === 'changes') return [request, {
    role: 'assistant', content: '已核对记录。',
    filesChanged: [{ path: '现场记录/核对清单.md', op: 'edit', backup: 'fixture-backup' }],
  }]
  if (mode === 'parts') {
    // 消息里能出现的各种卡片放在一起，改样式时一次看全。
    const picture = color => 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="' + color + '"/><circle cx="320" cy="200" r="90" fill="#fff"/></svg>')
    return [
      { ...request, images: [picture('#8aa4c8')], files: [{ name: '试运行原始记录.xlsx', mime: '' }, { name: '交接会录音.m4a', mime: 'audio/mp4' }] },
      { ...task, codingPlanKind: 'office', workbenchOpen: true, toolsOpen: true, skillsOpen: true, sourcesOpen: true, coding: { signal: '' },
        skills: [{ name: '核对资料', confidence: 'high' }, { name: '生成文档', confidence: 'medium' }, { name: '翻译', confidence: 'low', nameOnly: true }],
        tools: [task.tools[0], { name: 'web_search', done: true, summary: '找到 3 条' }, { name: 'write_file', done: true, args: { path: '现场记录/核对清单.md' } }],
        codingSummary: { total: 3, done: 3, failed: 0, files: [] },
        delegateKind: 'research', delegateProgress: [{ title: '查一号车记录', status: 'done', elapsed: 12 }, { title: '查二号车记录', status: 'failed', note: '缺少返航记录', elapsed: 9 }],
        filesChanged: [{ path: '现场记录/核对清单.md', op: 'edit', backup: 'fixture-backup' }, { path: '网页/index.html', op: 'write', backup: 'fixture-backup' }, { path: '旧表.csv', op: 'delete' }],
        shellRuns: [{ cmd: 'test-report --all', code: 0, out: '两台设备，三项检查。' }, { cmd: 'npm run check', code: 1, err: '缺少设备编号', hint: '有一条记录没有设备编号' }],
        images: [picture('#5b7f9d'), picture('#c78f5a')],
        docs: [...task.docs, { name: '验收汇报.pptx', ext: 'pptx', url: '/fixture/a.pptx' }, { name: '现场广播.mp3', ext: 'mp3', url: '/fixture/a.mp3', savedPath: '桌面/现场广播.mp3' }],
      },
      { role: 'user', content: '下一步怎么做' },
      { role: 'assistant', at, content: '先定一下复测的做法。\n\n```bash\nnpm run check -- --device 2\n```\n\n> 复测前确认电量。\n\n| 设备 | 结果 |\n|---|---|\n| 一号车 | 通过 |\n| 二号车 | 待复测 |',
        plans: { current: 0, done: '', deadline: Date.now() + 86400000, startedAt: Date.now(), steps: [
          { question: '二号车什么时候复测？', recommended: 0, answer: '', items: [{ title: '下一班', detail: '记下返航用时和到站电量' }, { title: '明天上午', detail: '等备用电池到位' }] },
          { question: '谁来签字？', recommended: 0, answer: '', items: [{ title: '值班员', detail: '' }, { title: '车间主任', detail: '' }] },
        ] } },
    ]
  }
  if (mode === 'downloads') return [request, { ...task, docs: [
    { name: '本机交接表.pdf', ext: 'pdf', url: 'data:application/pdf;base64,TE9DQUw=' },
    { name: '异站交接表.pdf', ext: 'pdf', url: 'https://files.example.invalid/report.pdf' },
    { name: '到期附件.pdf', ext: 'pdf', url: 'https://files.example.invalid/expired.pdf' },
  ] }]
  if (mode === 'long') return [request, { role: 'assistant', content: ('## 设备交接\n\n' + memo + '\n\n').repeat(18) + '最后一项' }]
  return [request, task]
}

async function inside(page, selector) {
  const rect = await page.locator(selector).first().boundingBox()
  const { width, height } = page.viewportSize()
  assert.ok(rect && rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= width + .5 && rect.y + rect.height <= height + .5,
    selector + ' 超出视口 ' + JSON.stringify(rect))
  return rect
}
async function checkScrollNav(page) {
  const { width } = page.viewportSize()
  const composer = await inside(page, '.composer')
  const thread = await inside(page, '.thread')
  const body = await inside(page, '.composer-dock')
  const controls = await page.locator('.scroll-nav button').evaluateAll(buttons => buttons.map(button => {
    const b = button.getBoundingClientRect()
    const p = button.querySelector('path').getBoundingClientRect()
    return { x: b.x, y: b.y, size: b.width, h: b.height,
      dx: p.x + p.width / 2 - (b.x + b.width / 2), dy: p.y + p.height / 2 - (b.y + b.height / 2),
      glyph: p.width, label: button.getAttribute('aria-label') }
  }))
  assert.deepEqual(controls.map(i => i.label), ['回到顶部', '回到最新'])
  const [up, down] = controls
  for (const {x, y, size, h, dx, dy, glyph} of controls) {
    assert.ok(size === h && size >= 34 && glyph > 0 && Math.abs(dx) <= .25 && Math.abs(dy) <= .25,
      '箭头应当在圆心 ' + JSON.stringify(controls))
    assert.ok(x >= body.x && x + size <= body.x + body.width - 6 && y >= thread.y && y + h <= composer.y - 3,
      '按钮不能盖住输入区或侧栏')
  }
  if (width >= 720) {
    const right = await page.locator('.thread-inner').evaluate(el =>
      el.getBoundingClientRect().right - parseFloat(getComputedStyle(el).paddingRight))
    assert.ok(Math.abs(right - (composer.x + composer.width)) <= 1 && up.x - right >= 6 && up.x - right <= 12,
      '按钮应紧贴正文右侧的留白')
    assert.ok(up.x === down.x && up.y + up.h < down.y && body.y - down.y - down.h < 12)
  } else {
    assert.ok(up.y === down.y && up.x + up.size < down.x && up.y >= thread.y + thread.height - .5)
    assert.ok(Math.abs(down.x + down.size - composer.x - composer.width) <= 1)
  }
  console.log('nav', width, JSON.stringify(controls))
}


async function check(browser, width, height, mode) {
  const name = mode + '-' + width
  const account = mode.startsWith('account')
  const remote = ['cloud', 'cloudModels', 'limited', 'accountUser', 'toolsCloud', 'toolsPlugins'].includes(mode)
  const permissions = mode === 'toolsPlugins' ? { plugins: true, jobs: true, chat: true }
    : mode === 'toolsCloud' ? { chat: true, jobs: true }
    : mode === 'limited' ? { settings: true }
    : mode === 'cloudModels' ? { chat: true, models: true, operate_computer: true } : {}
  const origin = remote || (mode === 'backupFlow' && width < 800) ? 'https://workspace.example.test' : 'http://127.0.0.1:52187'
  const messages = history(mode)
  const roleName = '华东大区 · 智能制造与物流机器人项目交付工程组（上海）'
  const longId = 'EnterpriseAutomationArtificialIntelligenceLab-OperatingDepartment2026Q4'
  const title = mode === 'longNames' ? roleName + ' | ' + longId : mode === 'dense' ? '请把两份试运行记录整理成一份设备交接清单，标明异常情况' : mode === 'short' ? '你是什么大模型' : '机器人试运行记录'
  const healthyBackup = { enabled: false, single: false, targetDir: 'fixture', targetDirIsDefault: true, keyProtection: 'plain', hour: 3, minute: 17, keep: 4, overdueDays: 7, lastPackedAt: 0 }
  const healthyUpdate = { ok: true, channel: 'public', repo: 'offline/project', automatic: false, hasToken: false, deployment: 'desktop', last: null, download: { state: 'idle', received: 0, total: 0 } }
  const updateHost = { ...healthyUpdate, platform: 'linux', deployment: 'cloud' }
  let downloadStarts = 0
  const system = {
    '/api/chat/system/autostart': { ok: true, on: false, supported: true, task: false },
    '/api/chat/system/proxy': { ok: true, ui: null, effective: null, source: 'none' },
    '/api/chat/system/vpn': { ok: true, connected: false },
  }
  let jobsRead = 0, jobsCreated = 0, restoreTools = 0
  const panelWrites = []
  const adminReads = []
  const api = {
    ...(mode === 'incomplete' ? {} : system),
    '/api/version': { product: 'OwlAgent', version: '1.0.0' },
    '/api/health': { product: 'OwlAgent', ok: true, alive: true, healthy: true, ready: true },
    '/api/admin/backup/status': mode === 'incomplete' ? {} : healthyBackup,
    '/api/admin/backup/files': mode === 'incomplete' ? {} : { dir: healthyBackup.targetDir, files: [] },
    '/api/system/update/status': mode === 'incomplete' ? {} : healthyUpdate,
    '/api/bootstrap/state': { loginRequired: false },
    '/api/auth/bootstrap-token': { token: 'test', user: { username: 'demo', role: remote ? 'user' : 'admin', permissions } },
    '/api/models/state': { hasModel: true },
    '/api/models/providers': { providers: [], models: [], roles: [] },
    '/api/models/roles': { roles: [] },
    '/api/memory': { facts: [], preferences: [], profile: '' },
    '/api/knowledge': { entries: [] },
    '/api/knowledge/shared': { entries: [], subscribed: true },
    '/api/personas': { personas: [], defaultRole: { name: '首席品牌官' } },
    '/api/plugins': { plugins: [] },
    '/api/plugins/system-modules': { modules: [] },
    '/api/plugins/presets': { presets: [] },
    '/api/tools/catalog': { catalog: [] },
    '/api/tools/settings': { disabled: [] },
    '/api/prefs/panels': { disabled: [], at: 0 },
    '/api/skills/backups': { backups: [] },
    '/api/skills/backups/retention': { policy: { enabled: false, keepN: 5 } },
    '/api/chat/conversations': { conversations: [{ id: 'sample', title, updatedAt: Date.now(), messages }] },
    '/api/models/chat-picker': {
      current: { providerId: 'test', model: 'MiniMax-M4' },
      groups: [{ id: 'test', name: '离线测试', type: 'ollama', models: ['MiniMax-M4'] }],
      reasoning: { kind: 'levels', level: 'auto', levels: [{ key: 'auto', label: '自动', hint: '自动选择' }] },
    },
  }
  let meReads = 0, bootTokens = 0, pickerReads = 0, configReads = 0, defaults = 0, roleWrites = 0
  if (mode === 'toolsCloud') api['/api/bootstrap/state'].loginRequired = true
  if (mode === 'toolsCloud' || mode === 'startRetry') api['/api/auth/me'] = { user: api['/api/auth/bootstrap-token'].user }
  if (mode === 'homeMenu') api['/api/chat/conversations'] = { conversations: [] }
  if (mode === 'references') {
    api['/api/chat/conversations'].conversations.push({
      id: 'second', title: '乙项目', updatedAt: Date.now() - 86400000,
      messages: [{ role: 'user', content: '发送' }, { role: 'assistant', content: '**设置**\n\n`删除`' }],
    })
  }
  if (mode === 'longNames' || mode === 'homeMenu') {
    api['/api/personas'].defaultRole.name = roleName
    api['/api/auth/bootstrap-token'].user.username = '上海售后支持与交付工程师_Alpha-01'
  }
  if (mode === 'longNames') {
    api['/api/chat/conversations'].conversations[0].messages = [
      request, { role: 'assistant', content: '见附件。', docs: [{name: roleName + '-' + longId, ext: 'docx', url: '/fixture/test.docx'}] },
    ]
  }
  if (mode === 'saveModel') {
    const picker = api['/api/models/chat-picker']
    picker.groups[0].models.push('chat-next')
    // 服务端两处都带工作区标识，页面靠它把「默认模型改了」通知给输入框。
    picker.workspace = 'fixture'
    api['/api/models/providers'] = {
      providers: [{ ...picker.groups[0], baseURL: 'http://127.0.0.1:11434' }],
      roles: {}, defaultProvider: 'test', defaultModel: picker.current.model,
      inventory: { workspace: 'fixture', revision: '1', expert: [], reserved: [], inUseElsewhere: [], params: [], shared: [] },
    }
  }
  const identities = []
  const person = username => ({ username, role: 'user', profileDir: 'private-fixture', disabled: false, permissions: { chat: true, skills: true, memory: true, files: true, settings: true, profiles: true, models: false } })
  const target = person('林知远')
  const current = remote ? person(width === 320 ? '项目交付组_' + '试运行'.repeat(12) : '陈好') : { ...person('林安'), role: 'admin' }
  const accounts = [
    current, target, person('徐清'), person('顾言'), person('周桐'),
    { ...person('其他管理员'), role: 'admin' },
    { ...person('已停用'), disabled: true }, { ...person('已过期'), expiresAt: 1 },
  ]
  if (account) {
    api['/api/auth/me'] = { user: current }
    api['/api/bootstrap/state'] = { loginRequired: true }
  }
  if (mode === 'dense') {
    const list = api['/api/chat/conversations'].conversations
    const topics = ['汇总机器人工作站调试记录并列出复测时间', '整理设备交接会的纪要和分工', '根据现场记录制作产品培训演示文稿', '翻译设备安装说明书并检查术语', '编写现场验收流程与安全检查清单']
    for (let i = 1; i <= 28; i++) list.push({ id: 'history' + i, title: topics[i % topics.length], updatedAt: Date.now() - i * 86400000, messages: [] })
  }
  const writes = []
  let reads = 0, finishOldStatus
  const oldStatus = new Promise(resolve => { finishOldStatus = resolve })
  let reply = 'ok'
  const listing = api['/api/admin/backup/files']
  if (mode === 'backupFlow') {
    listing.files.push({ name: '自动备份-' + '20261212'.repeat(6) + '.zip', size: 4096 })
  }
  const page = await browser.newPage({
    viewport: { width, height }, hasTouch: width < 800, locale: 'zh-CN', serviceWorkers: 'block',
    reducedMotion: mode === 'reduced' ? 'reduce' : 'no-preference',
  })
  await actAs(page)
  if (['task', 'short', 'codeReply', 'imageReply'].includes(mode)) await page.addInitScript(() => {
    // 复制操作只写入当前场景的内存，绝不读取或改写系统剪贴板。
    const copies = window.__workspaceCopies = []
    Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(text) { copies.push(text) },
      async write([item]) {
        if (item.types.includes('image/png')) copies.push({ pngSize: (await item.getType('image/png')).size })
        else copies.push(await (await item.getType('text/plain')).text())
      },
    } })
  })
  if (mode === 'references') await page.addInitScript(() => {
    localStorage.setItem('owlagent-draft:demo', JSON.stringify({ second: { input: '@计划' } }))
  })
  page.setDefaultTimeout(4500)
  const errors = [], assets = [], grants = []
  const diffs = [], reverts = []
  let release, requests = 0, starts = 0
  let mediaProbes = 0
  const held = new Promise(resolve => { release = resolve })
  const shot = async (suffix = '') => {
    if (out) await page.screenshot({ path: join(out, name + suffix + '.png') })
  }
  const loc = selector => page.locator(selector)
  const click = selector => loc(selector).click()
  const visible = selector => loc(selector).waitFor()
  const hidden = selector => loc(selector).waitFor({ state: 'hidden' })
  const panel = loc('.wb-panel')
  const openPanel = async () => {
    if (!await panel.isVisible()) await loc('.composer-input').press(modKey('j'))
    await panel.waitFor()
  }
  const checkDock = async () => {
    await openPanel()
    assert.deepEqual(await panel.locator('.dock-toggle > span:first-child').allInnerTexts(), ['环境', '输出内容', '服务器', '后台任务'])
    const footer = panel.locator('footer')
    assert.equal(await footer.locator('details,summary,.owl-control,.quick,.account-trigger').count(), 0)
    if (remote) {
      assert.equal(await footer.locator('button').count(), 0)
      assert.equal(await footer.isVisible(), false)
      return
    }
    assert.deepEqual(await footer.locator('button').allInnerTexts(), ['操作电脑', '操作浏览器'])
    await footer.scrollIntoViewIfNeeded()
    const left = await inside(page, '.wb-panel .operate')
    const right = await inside(page, '.wb-panel .browser')
    assert.ok(left.y === right.y && left.x + left.width < right.x && left.height >= 44 && right.height >= 44)
    assert.ok(await footer.locator('.dock-btn').evaluateAll(items => items.every(el => el.scrollWidth <= el.clientWidth + 1)))
  }
  const journal = '.wb-panel [aria-label="查看会话日志"]'
  const environment = panel.getByRole('region', { name: '环境', exact: true })
  const output = panel.locator('.dock-outputs')
  const fileSearch = output.locator('input[type=search]')
  const findFiles = output.getByRole('button', { name: '搜索文件名' })
  const directory = panel.locator('.dock-directory')
  const dirSearch = directory.locator('input[type=search]')
  const tasks = panel.getByRole('region', { name: '后台任务', exact: true })
  const taskDetail = tasks.locator('.task-detail')
  const review = taskDetail.getByRole('button', { name: '起草核对请求' })
  const dockRow = (section, name) => section.locator('.dock-row').filter({ has: loc('.dock-name').filter({ hasText: name }) })
  const openDirectory = async () => {
    if (await directory.isVisible()) return
    await panel.getByRole('button', { name: '对话目录', exact: true }).click()
    await directory.locator('input:focus').waitFor()
    assert.equal(await dirSearch.inputValue(), '', '重新打开目录应清空上次搜索')
    assert.equal(await panel.locator('.panel-content').isVisible(), false)
  }
  const backToDock = async () => {
    if (await directory.isVisible()) {
      await directory.getByRole('button', { name: '返回工作台' }).click()
      await panel.locator('.wb-directory:focus').waitFor()
    }
    await environment.waitFor()
  }
  const searchFiles = async () => {
    await findFiles.click()
    await output.locator('input:focus').waitFor()
    assert.equal(await findFiles.getAttribute('aria-pressed'), 'true')
    assert.equal(await fileSearch.inputValue(), '')
  }
  const openFile = async (name, href) => {
    const row = output.locator('.wb-file')
    assert.deepEqual(await row.locator('.filename').allInnerTexts(), [name])
    assert.equal(await row.getAttribute('aria-expanded'), 'false')
    await row.press('Enter')
    const detail = output.locator('.output-detail')
    await detail.waitFor()
    assert.equal(await row.getAttribute('aria-expanded'), 'true')
    assert.equal(await row.getAttribute('aria-controls'), await detail.getAttribute('id'))
    assert.equal(await detail.locator('.file-download').getAttribute('href'), href)
    assert.equal(await detail.locator('.file-download').getAttribute('download'), name)
    assert.equal(await detail.locator('.file-download').getAttribute('target'), null)
  }
  const selectHistory = async (state = '已结束', index = 0, count = 1) => {
    const group = dockRow(tasks, state === '含失败项' ? '含失败项' : '已结束')
    assert.equal(await group.locator('.dock-meta').innerText(), String(count))
    if (await group.getAttribute('aria-expanded') === 'false') await group.click()
    const rows = tasks.locator('.past-task')
    assert.equal(await rows.count(), count)
    const row = rows.nth(index)
    // 已结束行展示有依据的时长或首响，未记录时留空。停止、待核对和失败单独标明。
    const meta = state === '已结束' ? (mode === 'changes' ? [] : ['首响 1.4 秒']) : [state]
    assert.deepEqual(await row.locator('.dock-meta').allInnerTexts(), meta)
    assert.equal(await row.locator('.dock-name').innerText(), request.content)
    if (await row.getAttribute('aria-expanded') === 'false') await row.press('Enter')
    assert.equal(await tasks.locator('.past-task[aria-expanded=true]').count(), 1)
    assert.equal(await row.getAttribute('aria-controls'), await taskDetail.getAttribute('id'))
    assert.equal(await row.locator('.task-title').innerText(), request.content)
    await taskDetail.waitFor()
  }
  const checkServer = async () => {
    const server = panel.getByTestId('dock-server')
    const details = panel.locator('.server-detail')
    assert.equal(await server.getAttribute('aria-expanded'), 'false')
    assert.equal(await server.locator('.server-state').innerText(), new URL(origin).host)
    await server.click()
    await server.locator('[data-state=connected]').waitFor()
    assert.equal(await server.locator('.server-state').innerText(), '已连接')
    assert.equal(await server.getAttribute('aria-expanded'), 'true')
    assert.equal(await details.getByText(origin, { exact: true }).count(), 1)
    assert.match(await details.innerText(), /v1\.0\.0/)
    assert.deepEqual(await details.locator('.server-links button').allInnerTexts(), remote ? [] : ['设置', '运行日志'])
    api['/api/version'].version = '1.0.1'
    await panel.getByRole('button', { name: '刷新服务器状态' }).click()
    await details.getByText('v1.0.1', { exact: true }).waitFor()
    await server.click()
    await details.waitFor({ state: 'hidden' })
  }
  const locate = async (selector, turn) => {
    await panel.locator(selector).click()
    await visible('.thread [data-turn="' + turn + '"]:focus')
    assert.equal(await panel.isVisible(), width >= 1280)
    if (width < 1280) await openPanel()
  }
  const bottom = () => page.waitForFunction(() => {
    const el = document.querySelector('.thread')
    return el.scrollHeight > el.clientHeight && Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 2
  })
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', entry => {
    if (entry.type() === 'error' && !entry.text().startsWith('Failed to load resource:')) errors.push(entry.text())
  })
  await page.addInitScript(theme => localStorage.setItem('owlagent.theme', theme), process.env.OWLAGENT_TEST_THEME || (width === 320 || (mode === 'tools' && width === 1366) ? 'dark' : 'light'))
  if (account || mode === 'toolsCloud' || mode === 'startRetry') await page.addInitScript(() => localStorage.setItem('owlagent.token', 'test'))
  await page.routeWebSocket('**/*', ws => ws.close())
  const stoppedJobs = []
  if (mode === 'delegates') await page.addInitScript(() => {
    const original = window.fetch.bind(window)
    window.testPosts = 0
    window.fetch = (resource, init) => {
      if (new URL(resource.url || resource, location.href).pathname !== '/api/chat') return original(resource, init)
      window.testPosts++
      const stream = new ReadableStream({
        start(controller) {
          window.taskEvent = event => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'))
          window.taskEvent({ type: 'job', jobId: 'qa-dock-job' })
          init.signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true })
        },
      })
      return Promise.resolve(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }))
    }
  })
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const p = url.pathname
    if (mode === 'delegates' && /^\/api\/chat\/jobs\/[^/]+\/cancel$/.test(p)) {
      stoppedJobs.push([route.request().method(), p])
      return route.fulfill({ json: { ok: true } })
    }
    if (mode === 'longNames' && p === '/api/media/capabilities') {
      mediaProbes++
      return route.fulfill({ json: { pipeline: false } })
    }
    if (mode === 'toolsJobs' && p === '/api/jobs') {
      if (route.request().method() === 'POST') {
        jobsCreated++
        await new Promise(resolve => setTimeout(resolve, 260))
        return route.fulfill({ json: { ok: true, existing: true, message: '已存在相同的定时任务' } })
      }
      if (++jobsRead === 1) return route.fulfill({ status: 503, json: {} })
      return route.fulfill({ json: { jobs: [] } })
    }
    if (mode === 'toolsJobs' && p === '/api/jobs/pending') {
      await held
      return route.fulfill({ json: { total: 0, archivedCount: 0 } })
    }
    if (mode === 'references' && p === '/api/chat/workspace-files') {
      const second = url.searchParams.get('convId') === 'second'
      if (second) await held
      return route.fulfill({ json: { files: [second ? '乙项目/计划表.xlsx' : '甲项目/计划表.xlsx', '文档/资料.txt'] } })
    }
    if (p === '/api/chat/workspace-files') return route.fulfill({ json: { files: ['现场记录/核对清单.md', '网页/index.html'] } })
    if (p === '/api/chat/file-diff') {
      diffs.push(Object.fromEntries(url.searchParams))
      return route.fulfill({ json: { hunks: [
        { type: 'same', lines: ['# 核对清单', '一号车 已通过'] }, { type: 'del', lines: ['二号车 已通过'] }, { type: 'add', lines: ['二号车 还缺一次满载返航记录', '暂时不能签字验收'] },
      ] } })
    }
    if (p === '/api/chat/revert-file') {
      reverts.push([route.request().method(), route.request().postDataJSON()])
      return route.fulfill({ json: { ok: true } })
    }
    if (p === '/api/prefs/panels' && route.request().method() === 'PUT') panelWrites.push(route.request().postDataJSON().disabled)
    if (p === '/api/tools/restore-factory') restoreTools++
    if (p === '/') starts++
    if (p === '/api/auth/bootstrap-token') bootTokens++
    if (mode === 'startRetry' && p === '/api/auth/me' && ++meReads === 1) {
      return route.fulfill({ status: 503, json: { error: '暂时无法确认身份' } })
    }
    if (mode === 'saveModel') {
      if (p === '/api/models/chat-picker' && ++pickerReads === 1) return route.fulfill({ status: 503, json: {} })
      if (p === '/api/models/providers' && ++configReads === 1) return route.fulfill({ status: 503, json: {} })
      if (p === '/api/models/default') {
        if (++defaults === 1) return route.fulfill({ status: 503, json: { error: '写入失败' } })
        await held
        const { model } = route.request().postDataJSON()
        api['/api/models/chat-picker'].current.model = model
        api['/api/models/providers'].defaultModel = model
        return route.fulfill({ json: { ok: true } })
      }
      if (p === '/api/models/roles') {
        roleWrites++
        return route.fulfill({ status: 503, json: { error: '用途保存失败' } })
      }
    }
    if (account && (p.startsWith('/api/users') || p.startsWith('/api/admin/impersonate'))) {
      const token = route.request().headers().authorization
      identities.push([p, token])
      if (p === '/api/users') {
        if (mode === 'accountRetry' && identities.length === 1) return route.fulfill({ status: 503, json: { error: '暂时无法读取账号。' } })
        return route.fulfill({ json: { users: accounts } })
      }
      if (p.endsWith('/exit')) return route.fulfill({ json: { ok: true } })
      if (mode === 'accountRetry') return route.fulfill({ status: 400, json: { error: '目标账号已停用。' } })
      if (route.request().postDataJSON().username !== target.username) return route.abort()
      await held
      return route.fulfill({ json: { ok: true, token: 'as-user', target } })
    }
    if (account && p === '/api/chat/conversations' && route.request().headers().authorization === 'Bearer as-user') {
      return route.fulfill({ json: { conversations: [{ id: 'isolated', title: '用户工作记录', updatedAt: Date.now(), messages: [
        { role: 'user', content: '查看今日进度' }, { role: 'assistant', content: '已核对今日进度。' },
      ] }] } })
    }
    if (p in system || p.startsWith('/api/admin/backup/') || p === '/api/system/update/status') adminReads.push(p)
    if (mode === 'settingsUpdate' && p === '/api/system/update/status') {
      await held
      return route.fulfill({ json: updateHost })
    }
    if (mode === 'settingsUpdate' && p === '/api/system/update/check') {
      const pick = 'OwlAgent-public-linux-arm64.tar.gz'
      updateHost.last = { ok: true, latestTag: 'pkg-2026.12.12', newer: true, pick, assets: [{ name: pick, size: 4194304 }] }
      return route.fulfill({ json: { ok: true, result: updateHost.last } })
    }
    if (mode === 'settingsUpdate' && p === '/api/system/update/download') {
      downloadStarts++
      updateHost.download = { state: 'downloading', tag: updateHost.last.latestTag, asset: updateHost.last.pick, received: 1048576, total: 4194304 }
      // 服务已接受下载，但用户没收到确认。前端只能重新读取进度。
      return route.abort('failed')
    }
    if (mode === 'settingsUpdate' && p === '/api/system/update/token') {
      writes.push('unexpected-token-request')
      return route.fulfill({ status: 400, json: {} })
    }
    if (mode === 'settingsUpdate' && p === '/api/system/update/automatic') {
      const body = route.request().postDataJSON()
      writes.push(body)
      await new Promise(done => setTimeout(done, 120))
      updateHost.automatic = body.enabled
      return route.fulfill({ json: { ok: true, automatic: body.enabled } })
    }
    if (mode === 'settingsNetwork') {
      if (p === '/api/chat/system/vpn') {
        if (++reads === 1) {
          await held
          await route.fulfill({ json: { ok: true, connected: false } })
          finishOldStatus()
          return
        }
        return route.fulfill({ json: { ok: true, connected: true, name: '当前连接', traffic: { up: 30, down: 100 } } })
      }
      if (p === '/api/chat/system/vpn/disconnect') return route.fulfill({ status: 503, json: { error: '服务暂时不可用' } })
      if (p === '/api/chat/system/proxy' && route.request().method() === 'PUT') {
        const { proxy } = route.request().postDataJSON()
        writes.push(proxy)
        api[p] = { ok: true, ui: proxy, effective: proxy, source: 'ui' }
        return route.fulfill({ json: { ok: true, proxy, effective: proxy } })
      }
    }
    if (mode === 'backupFlow' && p === '/api/admin/backup/status') await held
    if (mode === 'backupFlow' && p.startsWith('/api/admin/backup/') && route.request().method() !== 'GET') {
      const body = route.request().postDataJSON()
      const op = p.split('/').pop()
      writes.push([op, body])
      if (op === 'settings') {
        if (reply === 'conflict') {
          listing.dir = healthyBackup.targetDir = 'changed-on-server'
          healthyBackup.targetDirIsDefault = false
          return route.fulfill({ status: 409, json: { code: 'BACKUP_DIR_CHANGED', error: '目录已更改，请重新核对。' } })
        }
        const { expectedDir, ...patch } = body
        const settings = reply === 'ignored' ? healthyBackup : { ...healthyBackup, ...patch }
        if (reply !== 'reverted') Object.assign(healthyBackup, settings)
        listing.dir = healthyBackup.targetDir
        return route.fulfill({ json: { ok: true, settings } })
      }
      if (op === 'keep-newest') return route.fulfill({ json: { ok: true, deleted: [], freedBytes: 0 } })
      if (op === 'run-now') return route.fulfill({ json: { ok: true, file: 'fixture.zip', bytes: 4096, fileCount: 2 } })
      return route.abort()
    }
    if (p === '/api/chat') {
      requests++
      const { allowOperate, allowOperateAct } = route.request().postDataJSON()
      grants.push({ allowOperate, allowOperateAct })
      await held
      const events = mode === 'queue' || mode === 'reading'
        ? [{ type: 'delta', text: '完成' }, { type: 'end' }]
        : [
        { type: 'delta', text: '请确认是否继续。' },
        { type: 'confirm', title: '确认测试操作', command: 'fixture-only', risk: '隔离测试，无操作' },
        { type: 'end' },
      ]
      return route.fulfill({ contentType: 'text/event-stream', body: events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('') })
    }
    if (p.startsWith('/api/')) return route.fulfill({ json: api[p] || { ok: true, items: [], models: [], profiles: [], list: [], skills: [], personas: [] } })
    if (p.startsWith('/owl-') || p.includes('/compass-') || /\/owl-[^/]+\.bin$/.test(p)) {
      assets.push(p)
      if (mode === 'blocked') { await held; return route.abort() }
    }
    const path = join(dist, p === '/' ? 'index.html' : p)
    return path.startsWith(dist + sep) && existsSync(path) ? route.fulfill({ path }) : route.abort()
  })
  try {
    await page.goto(origin, { waitUntil: 'domcontentloaded' })
    // 字体由 CSS 选用。系统字库已覆盖文字的客户端，不应在启动时强制预载整份中文字库。
    assert.equal(await page.evaluate(() =>
      performance.getEntriesByType('resource').some(e => e.initiatorType === 'link' && e.name.includes('/fonts/SourceHanSansCN-VF.woff2'))
    ), false, '系统字体可用时不必预载整个中文字库')
    assert.equal(await page.locator('link[rel="preload"][as="font"][href*="SourceHanSansCN-VF.woff2"]').count(), 0)
    const input = loc('.composer-input')
    if (mode === 'startRetry') {
      await visible('.boot-retry')
      assert.equal(bootTokens, 0)
      assert.equal(await page.evaluate(() => localStorage.getItem('owlagent.token')), 'test')
      await click('.boot-retry')
      await visible('.bubble.ai')
      assert.equal(bootTokens, 0)
      assert.equal(meReads, 2)
      assert.deepEqual(errors, [])
      console.log(JSON.stringify({ name, ok: true }))
      return
    }
    if (mode === 'homeMenu') {
      await visible('.workspace-menu.welcome')
      await inside(page, '.workspace-menu.welcome .identity')
      await input.fill(memo)
      await click('.workspace-trigger')
      await click('.theme-btn')
      await visible('.workspace-actions')
      await click('.details-toggle')
      await visible('.wb-panel')
      await visible('.workspace-actions .details-toggle[aria-expanded=true]')
      await click('.details-toggle')
      await hidden('.wb-panel')
      await visible('.workspace-actions')
      await click('.workspace-trigger')
      await hidden('.workspace-actions')
      assert.equal(await input.inputValue(), memo)
      assert.deepEqual(errors, [])
      console.log(JSON.stringify({ name, ok: true }))
      return
    }
    await loc('.bubble.ai').first().waitFor()
    await page.evaluate(() => document.fonts.ready)
    assert.equal(await loc('.chat-title').innerText(), title)
    assert.equal(await loc('.wb-panel').isVisible(), width >= 1280)
    if (mode === 'downloads') {
      const before = page.url()
      const tabs = page.context().pages().length
      const remote = []
      await page.route('https://files.example.invalid/**', async route => {
        const request = route.request()
        remote.push(await request.allHeaders())
        await route.fulfill({ status: request.url().endsWith('/expired.pdf') ? 403 : 200,
          body: 'REMOTE', contentType: 'application/pdf', headers: { 'access-control-allow-origin': '*' } })
      })
      if (width < 1280) await click('.show-workbench')
      await openPanel()
      const row = output.locator('.wb-file')
      const save = output.locator('.file-download')
      for (const [index, name, bytes] of [[0, '本机交接表.pdf', 'LOCAL'], [1, '异站交接表.pdf', 'REMOTE']]) {
        await row.nth(index).click()
        assert.equal(await save.getAttribute('target'), null)
        const [file] = await Promise.all([page.waitForEvent('download', { timeout: 8000 }), save.click()])
        assert.equal(file.suggestedFilename(), name)
        assert.equal(await file.failure(), null)
        const stream = await file.createReadStream()
        let data = ''
        for await (const chunk of stream) data += chunk.toString()
        assert.equal(data, bytes)
        await file.delete()
        assert.equal(remote.length, index)
      }
      await row.nth(2).click()
      await save.click()
      await output.locator('.download-error button').waitFor()
      assert.equal(remote.length, 2)
      for (const headers of remote) {
        assert.equal(headers.cookie, undefined)
        assert.equal(headers.referer, undefined)
      }
      assert.equal(page.context().pages().length, tabs)
      assert.equal(page.url(), before)
      // 窄屏从顶部按钮打开，定位后即使抽屉已收起也不能把焦点抢回顶部。
      await locate('.file-locate', 1)
      assert.deepEqual(errors, [])
      console.log(JSON.stringify({ name, ok: true }))
      return
    }
    if (mode === 'longNames') {
      const readable = async selector => {
        const item = loc(selector).first()
        await item.waitFor()
        const size = await item.evaluate(el => [el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight])
        assert.ok(size[0] <= 1 && size[1] <= 1, selector + ' 内容被截断 ' + size)
      }
      await inside(page, '.chat-title')
      if (width >= 560) await readable('.chat-title')
      if (width >= 1280) {
        await readable('.wb-panel .filename')
        const bar = await inside(page, '.topbar')
        assert.ok(Math.abs((await inside(page, '.wb-panel')).y - bar.y - bar.height) <= 1)
      }
      await shot()
      const names = [roleName + '-' + longId + '.txt', '复核报告-第二版.txt']
      await loc('input[type=file][multiple]').first().setInputFiles(names.map(name => ({ name, mimeType: 'text/plain', buffer: Buffer.from('待复核') })))
      await visible('.attach-thumb:nth-child(2)')
      await readable('.attach-file-name')
      assert.deepEqual(await loc('.attach-file-name').allTextContents(), names)
      assert.ok(await loc('.attach-strip').evaluate(el => el.scrollWidth <= el.clientWidth))
      await inside(page, '.composer-input')
      await shot('-attachments')
      await loc('.attach-x').first().click()
      assert.deepEqual(await loc('.attach-file-name').allTextContents(), [names[1]])
      await click('.attach-x')
      await hidden('.attach-strip')
      assert.equal(mediaProbes, 0, '打开会话、选择文本附件时不应探测音视频能力')
      await loc('input[type=file][multiple]').first().setInputFiles({ name: '录音.wav', mimeType: 'audio/wav', buffer: Buffer.from('RIFF') })
      await visible('.attach-thumb')
      await hidden('.attach-status')
      assert.equal(mediaProbes, 1, '首次选择音频时探测一次')
      assert.equal(await loc('.attach-file-name').innerText(), '录音.wav')
      await click('.attach-x')
      await hidden('.attach-strip')
      if (!await loc('.cs-panel').isVisible()) await click('.cs-handle')
      await readable('.cs-item .cs-name')
      if (height < 400) assert.ok(await loc('.cs-list').evaluate(el => el.clientHeight >= 96))
      const row = loc('.cs-item').first()
      await row.evaluate(el => {
        const r = el.getBoundingClientRect()
        el.dispatchEvent(new MouseEvent('contextmenu', {bubbles:true, cancelable:true, clientX: Math.round(r.right - 8), clientY: innerHeight - 8}))
      })
      await visible('.cs-ctx')
      await inside(page, '.cs-ctx')
      await readable('.cs-ctx-title')
      await click('.cs-ctx-item.del')
      await click('.cs-confirm-no')
      assert.equal(await row.locator('.cs-name').innerText(), title)
      await readable('.workspace-trigger .identity')
      await click('.workspace-trigger')
      await inside(page, '.workspace-actions')
      await readable('.account-trigger bdi')
      await loc('.account-trigger').click({trial:true})
      await click('.theme-btn')
      await visible('.workspace-actions')
      await click('.workspace-trigger')
      await hidden('.workspace-actions')
      assert.deepEqual(errors, [])
      console.log(JSON.stringify({name, ok:true}))
      return
    }
    if (mode === 'reading') {
      const user = loc('.bubble.user').first()
      const toggle = user.locator('.read-toggle')
      const read = user.locator('.user-text')
      const text = messages[0].content
      await visible('.read-toggle')
      const clickToggle = () => width < 800 ? toggle.tap() : toggle.click()
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
      assert.equal(await read.textContent(), text)
      assert.ok((await user.boundingBox()).height < 225)
      await shot('-summary')
      await clickToggle()
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
      assert.ok((await user.boundingBox()).height > 1800)
      assert.equal(await user.locator('.message-window').evaluate(el => el.scrollHeight <= el.clientHeight + 1), true)
      await page.waitForFunction(() => document.querySelector('.thread').scrollTop < 4)
      await shot('-opened')
      await loc('.thread').evaluate(e => { e.scrollTop = e.scrollHeight / 2 })
      await page.waitForFunction(() => document.querySelectorAll('.scroll-nav button:enabled').length === 2)
      const thread = await inside(page, '.thread')
      const head = await inside(page, '.read-toggle')
      assert.ok(head.y >= thread.y - 1 && head.y <= thread.y + 2, '阅读中应随时可以收起全文')
      await shot('-middle')
      await toggle.press('Space')
      await page.waitForFunction(() => document.querySelector('.read-toggle')?.getAttribute('aria-expanded') === 'false')
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
      await page.waitForFunction(() => document.querySelector('.thread').scrollTop <= 3)
      await toggle.press('Enter')
      await visible('.scroll-nav')
      const rect = await user.boundingBox()
      await page.mouse.click(rect.x+rect.width-25,thread.y+thread.height-6,{button:'right'})
      await visible('.msg-menu')
      const menu = await inside(page, '.msg-menu')
      assert.ok(menu.y + menu.height <= height - 7 && menu.x + menu.width <= width - 7)
      await inside(page, '.msg-menu-item.danger')
      await shot('-menu')
      await page.keyboard.press('ArrowDown')
      assert.equal(await loc('.msg-menu-item').first().evaluate(el=>el===document.activeElement),true)
      await page.keyboard.press('Enter')
      const edit = loc('.user-edit-input')
      await edit.waitFor()
      assert.equal(await edit.inputValue(), text)
      await page.waitForFunction(() => document.activeElement.matches('.user-edit-input'))
      await shot('-edit')
      const editor = await inside(page,'.user-edit')
      await inside(page,'.user-edit-send')
      const view = await inside(page,'.thread')
      assert.ok(editor.y >= view.y - 1 && editor.y+editor.height <= view.y+view.height+1, JSON.stringify({editor,view}))
      assert.equal(await edit.evaluate(el=>getComputedStyle(el).color === getComputedStyle(document.querySelector('.bubble.user')).color),true)
      assert.equal(await loc('.user-edit-hint').isVisible(), width >= 800)
      await edit.fill('临时调整')
      await edit.press('Shift+Enter')
      await edit.press('End')
      assert.equal(await edit.inputValue(),'临时调整\n')
      await edit.evaluate(el => {
        for (const init of [{isComposing:true},{keyCode:229}]) {
          el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true,...init}))
        }
      })
      await edit.press('Escape')
      await hidden('.user-edit-input')
      assert.equal(await read.textContent(),text)
      assert.equal(await toggle.getAttribute('aria-expanded'),'true')
      await clickToggle()
      assert.equal(await toggle.getAttribute('aria-expanded'),'false')
      await shot('-cancel')
      for (const phrase of ['第16页','不要补写未提供的数据']) {
        assert.equal(await page.evaluate(text => window.find(text),phrase), true)
        await page.waitForFunction(() => {
          const range = getSelection()?.rangeCount && getSelection().getRangeAt(0)
          if (!range || document.querySelector('.read-toggle').ariaExpanded !== 'true') return false
          const match = range.getBoundingClientRect()
          return match.top >= document.querySelector('.read-toggle').getBoundingClientRect().bottom - 1 &&
            match.bottom <= document.querySelector('.thread').getBoundingClientRect().bottom + 1
        })
        await page.waitForTimeout(150)
        const result = await page.evaluate(() => {
          const range = getSelection().getRangeAt(0).getBoundingClientRect()
          return [range.top,range.bottom,document.querySelector('.read-toggle').getBoundingClientRect().bottom,document.querySelector('.thread').getBoundingClientRect().bottom]
        })
        assert.ok(result[0] >= result[2]-1 && result[1] <= result[3]+1,JSON.stringify(result))
        await shot(phrase==='第16页'?'-find-middle':'-find-end')
        await page.evaluate(() => getSelection().removeAllRanges())
        await clickToggle()
        assert.equal(await toggle.getAttribute('aria-expanded'),'false')
      }
      assert.equal(requests,0)
      await toggle.click({button:'right'})
      await page.getByRole('button',{name:'编辑并重新发送',exact:true}).click()
      await edit.fill('   ')
      await edit.press('Enter')
      assert.equal(await edit.isVisible(),true)
      assert.equal(requests,0)
      const revised='整理试运行记录，只列待核对项目。'
      await edit.fill(revised)
      release()
      if(width<800) await loc('.user-edit-send').tap()
      else await edit.press('Enter')
      await hidden('.user-edit-input')
      await page.getByText('完成',{exact:true}).first().waitFor()
      assert.equal(await read.textContent(),revised)
      await toggle.waitFor({state:'detached'})
      assert.equal(await toggle.count(),0)
      assert.equal(await loc('.thread').getByText('收到记录。复测时间仍需确认。').count(),0)
      assert.equal(requests,1)
      await shot('-resend')
      assert.deepEqual(errors,[])
      console.log(JSON.stringify({name, ok:true}))
      return
    }

    if (mode === 'parts') {
      const show = async (selector, name) => {
        await loc(selector).last().evaluate(el => el.scrollIntoView({ block: 'start' }))
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
        await shot(name)
      }
      const fits = async selector => assert.deepEqual(await loc(selector).first().evaluate(box => {
        const { left, right } = box.getBoundingClientRect()
        return [...box.querySelectorAll('*')].filter(el => {
          const r = el.getBoundingClientRect()
          return r.width && (r.left < left - 1 || r.right > right + 1) && !el.closest('pre,.table-scroll')
        }).map(el => [el.className, el.textContent.slice(0, 20)])
      }), [], selector + ' 有内容伸到外面')
      await visible('.plans-card')
      await fits('.thread')
      await show('.thread-inner', '-top')
      for (const head of ['.skills-head', '.tool-collapsed', '.src-head']) await loc(head).click()
      for (const [selector, name] of [['.plan-badge:has(.glyph)', '-files'], ['.command-log', '-shell'], ['.tool-list', '-tools'], ['.thread .img-grid', '-media'], ['.src-panel', '-sources'], ['.plans-card', '-choices']]) await show(selector, name)
      await loc('.plan-diff').first().click()
      await loc('.diff-line').first().waitFor()
      await fits('.diff-modal')
      await shot('-diff')
      await page.locator('.diff-mode-switch button').last().click()
      await loc('.diff-side-row').first().waitFor()
      await shot('-side')
      await page.keyboard.press('Escape')
      await hidden('.diff-modal')
      await loc('.wb-act').last().click()
      await loc('.ov-row').first().waitFor()
      await inside(page, '.ov-revert-all')
      await fits('.ov-modal')
      await shot('-overview')
      await page.keyboard.press('Escape')
      await hidden('.ov-modal')
      await loc('.bubble.ai .img-card').first().click({ button: 'right' })
      await inside(page, '.img-menu')
      assert.deepEqual(await page.locator('.img-menu-item:has(svg)').allInnerTexts(), ['画布标注改图', '抠图（透明背景）'])
      await loc('.img-menu-item').first().hover()
      await shot('-picture-menu')
      await loc('.img-menu-backdrop').click({ position: { x: 5, y: 5 } })
      await hidden('.img-menu')
      await loc('.bubble.ai .img-card').first().click()
      await inside(page, '.lightbox-close')
      await page.waitForTimeout(250) // 等淡入放完再截
      await shot('-picture')
      await click('.lightbox-all')
      await inside(page, '.gallery-panel')
      await page.waitForTimeout(250)
      await shot('-pictures')
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      await hidden('.lightbox')
      await loc('.msg-fb.down').first().click()
      await loc('.msg-fb-input').fill('表格要带合计行')
      await visible('.msg-fb-learn')
      await show('.msg-fb-reason', '-reason')
      await input.fill('/')
      await loc('.assist-item').first().waitFor()
      await inside(page, '.assist-pop')
      await shot('-commands')
      await input.fill('@核')
      await loc('.assist-path').first().waitFor()
      await shot('-mention')
      await input.fill('第一条')
      await click('.send')
      await visible('.typing')
      await input.fill('排在后面的一条')
      await shot('-waiting')
      await click('.send.queue')
      await visible('.queue-chip')
      await shot('-queue')
      release()
      assert.deepEqual(errors, [])
      console.log(JSON.stringify({ name, ok: true }))
      return
    }
    if (mode === 'dense') {
      await bottom()
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      await bottom()
      const sizes = await page.evaluate(() => {
        const last = [...document.querySelectorAll('.bubble.ai')].at(-1)
        const top = sel => Math.round(last.querySelector(sel).getBoundingClientRect().top)
        return { beforeText: top('.md') - top('.assistant-line'), row: document.querySelector('.cs-item')?.clientHeight,
          plans: document.querySelectorAll('.plan-body').length, side: document.querySelectorAll('.wb-panel .task-detail .steps li').length }
      })
      await inside(page, '.msg.assistant:last-child .msg-foot')
      await checkScrollNav(page)
      await shot()
      console.log(name, sizes)
      assert.equal(await loc('.stopped-badge').innerText(), '已停止')
      assert.equal(sizes.plans, 0)
      assert.equal(sizes.side, 0, '历史任务默认收起，展开后再核对步骤')
      assert.ok(sizes.beforeText <= (width >= 1280 ? 80 : 155))
      if (width >= 1280) {
        assert.ok(sizes.row > 42)
        const firstTitle = loc('.cs-item .cs-name').first()
        assert.ok(await firstTitle.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientHeight > 30))
        assert.deepEqual(await loc('.cs-period').allTextContents(), ['近 7 天', '近 30 天'])
        assert.equal(await loc('.cs-item').count(), 29)
        assert.ok(await loc('.cs-item .cs-name').first().getAttribute('title'))
        await click('.cs-bar-title')
        assert.ok(await loc('.cs-item').first().evaluate(el => el.clientHeight <= 42))
        await click('.cs-bar-title')
        assert.ok(await firstTitle.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientHeight > 30))
      }
      assert.equal(await loc('.workbench-head').count(), 2)
      const last = loc('.bubble.ai').last()
      const part = sel => last.locator(sel)
      assert.match(await part('.workbench-head').innerText(), /2 步需核对/)
      await part('.workbench-head').press('Enter')
      assert.equal(await part('.plan-step').count(), 4)
      assert.equal(await part('.plan-ended').count(), 0)
      assert.equal(await part('.plan-step.unchecked').count(), 2)
      assert.ok(await part('.plan-body').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      await shot('-plan')
      await part('.workbench-head').press('Space')
      await part('.skills-head').click()
      assert.equal(await part('.skills-chip').count(), 2)
      await part('.skills-head').click()
      await part('.tool-collapsed').click()
      await part('.tool-expanded-body').waitFor()
      await part('.tool-collapsed').click()
      assert.match(await part('.doc-card').getAttribute('download'), /复测时间）\.docx$/)
      assert.equal(await part('.doc-card').getAttribute('href'), '/fixture/check.docx')
      assert.equal(await loc('.thread').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true)
      await openPanel()
      await selectHistory('待核对', 0, 2)
      assert.equal(await taskDetail.locator('.steps li').count(), 4)
      assert.equal(await taskDetail.locator('.steps li').filter({ hasText: /^待核对/ }).count(), 2)
      assert.equal(await taskDetail.locator('.steps li').filter({ hasText: /^完成/ }).count(), 2)
      assert.match(await taskDetail.innerText(), /计划 2\/4 步/)
      await selectHistory('已停止', 1, 2)
      assert.equal(await taskDetail.locator('.steps li').count(), 4)
      await shot('-history')
      await selectHistory('待核对', 0, 2)
      await openDirectory()
      const topics = await directory.locator('.topic-label').allInnerTexts()
      assert.equal(topics.length, 9)
      assert.deepEqual(topics.slice(0, 3), ['继续', request.content, '核对第7天的试运行记录。'])
      await dirSearch.fill('第1天')
      await locate('.topic', 0)
      await openDirectory()
      await dirSearch.fill('第三步时中断')
      await locate('.topic', 14)
      await backToDock()
      await selectHistory('待核对', 0, 2)
      await review.click()
      await visible('.composer-input:focus')
      assert.match(await input.inputValue(), /请核对「整理机器人试运行记录。哪些设备还不能签字验收？」.*生成交接清单.*先不要修改文件/)
      assert.equal(requests, 0, '核对请求只生成草稿')
      await shot('-draft')
      assert.deepEqual(errors, [])
      console.log(JSON.stringify({ name, ok: true }))
      return
    }
    const focusIs = selector => loc(selector).evaluate(el => document.activeElement === el)
    const menu = async () => {
      if (!await loc('.workspace-trigger').isVisible()) await click('.cs-handle')
      const trigger = await inside(page, '.workspace-trigger')
      assert.ok(trigger.x < 32 && trigger.y > height - 92, '工作区菜单应在左下角')
      await click('.workspace-trigger')
      await visible('.workspace-actions')
      const pop = await inside(page, '.workspace-actions')
      assert.ok(pop.y + pop.height <= trigger.y, '菜单应向上展开')
      const role = loc('.role-chip')
      if (!remote && !await loc('.imp-exit-btn').count()) {
        await role.waitFor()
        assert.ok(await role.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1), '角色按钮溢出')
      }
      const sizes = await loc('.workspace-actions button').evaluateAll(items => items.map(el => el.getBoundingClientRect().height))
      assert.ok(sizes.every(h => h >= (width < 800 ? 44 : 28))) // 桌面菜单行高按界面约定 28～32，手指点的仍是 44
      assert.ok(await loc('.workspace-actions').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      if (height >= 640) await inside(page, '.details-toggle')
      if (remote) assert.equal(await loc('.workspace-actions [data-panel=models]').count(), permissions.models ? 1 : 0)
    }
    const choose = async selector => {
      await menu()
      await click(selector)
      if (selector === '.details-toggle' || selector === '.theme-btn') {
        await visible('.workspace-actions')
        assert.equal(await focusIs(selector), true)
        await page.keyboard.press('Escape')
      }
      await hidden('.workspace-actions')
      if (width < 1100) {
        if (selector === '.theme-btn') await page.keyboard.press('Escape')
        await hidden('.cs-panel')
      }
    }
    assert.equal(await loc('.topbar button').count(), 1)
    assert.equal(await loc('.topbar .show-workbench').getAttribute('aria-controls'), 'session-details')
    assert.equal(await loc('.show-workbench').isVisible(), width < 1280)
    if (width >= 1280) assert.equal(await panel.getAttribute('aria-label'), '对话工作台')
    const category = async id => {
      await visible('.settings-nav')
      const select = loc('.category-select')
      if (await select.isVisible()) await select.selectOption(id)
      else await click('.category[data-page="' + id + '"]')
      assert.equal(await loc('.category[aria-current]').getAttribute('data-page'), id)
      if (await select.isVisible()) assert.equal(await select.inputValue(), id)
    }
    const checkPage = async id => {
      await category(id)
      await inside(page, '.panel .ph .x')
      await inside(page, '.settings-search')
      if (id === 'backup') {
        const lines = await loc('.dir-line button').evaluateAll(buttons => buttons.map(button => {
          const range = document.createRange()
          range.selectNodeContents(button)
          return range.getClientRects().length
        }))
        assert.deepEqual(lines, [1, 1], '保存目录与立即备份按钮必须单行显示')
      }
      await shot('-' + id)
      const overflow = await page.evaluate(() => [...document.querySelectorAll('.settings-dialog, .settings-dialog .panel, .settings-body, .settings-nav, .settings-body .sec, .settings-body .row, .settings-body .seg, .settings-body button')]
        .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1).map(el => [el.className, el.clientWidth, el.scrollWidth]))
      assert.deepEqual(overflow, [], id + ' 页面横向溢出 ' + JSON.stringify(overflow))
    }
    if (mode === 'references') {
      const selectChat = async id => {
        if (!await loc('.cs-panel').isVisible()) await click('.cs-handle')
        await click('.cs-item[data-id="' + id + '"]')
        await page.waitForFunction(title => document.querySelector('.chat-title')?.innerText === title, id === 'second' ? '乙项目' : title)
      }
      const paths = loc('.assist-path')
      await input.fill('@计划')
      await paths.first().waitFor()
      assert.deepEqual(await paths.allTextContents(), ['甲项目/计划表.xlsx'])
      await Promise.all([
        page.waitForRequest(request => {
          const url = new URL(request.url())
          return url.pathname === '/api/chat/workspace-files' && url.searchParams.get('convId') === 'second' && url.searchParams.get('q') === '计划'
        }),
        selectChat('second'),
      ])
      assert.equal(await paths.count(), 0, '新结果到达前不能引用其他对话的文件')
      release()
      await paths.first().waitFor()
      assert.deepEqual(await paths.allTextContents(), ['乙项目/计划表.xlsx'])
      await input.press('Tab')
      assert.equal(await input.inputValue(), '@乙项目/计划表.xlsx ')
      await input.fill('/new')
      await visible('.assist-item')
      await loc('.assist-item').first().click({ button: 'right' })
      assert.equal(await input.inputValue(), '/new')
      await input.press('Shift+Tab')
      assert.equal(await input.inputValue(), '/new', '反向移动焦点不能执行快捷指令')
      assert.equal(await input.evaluate(el => document.activeElement === el), false)
      await input.fill('@资料')
      await paths.first().waitFor()
      if (width < 800) await paths.first().tap()
      else await loc('.assist-item').first().evaluate(el => el.click())
      assert.equal(await input.inputValue(), '@文档/资料.txt ')
      const image = await page.evaluate(() => {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 2
        return canvas.toDataURL().split(',')[1]
      })
      await loc('input[type=file][multiple]').first().setInputFiles({ name: '草图.png', mimeType: 'image/png', buffer: Buffer.from(image, 'base64') })
      await visible('.attach-thumb img')
      await input.fill('   \n　')
      await selectChat('sample')
      assert.equal(await loc('.attach-thumb').count(), 0)
      await selectChat('second')
      await visible('.attach-thumb img')
      assert.equal(await loc('.attach-thumb').count(), 1, '图片加空格或换行，回到原对话仍应保留图片')
      // 用与界面词条完全相同的文本模拟消息、代码和用户输入。只允许界面切换语言。
      await input.fill('设置\n删除')
      await input.press(modKey('k'))
      const locale = loc('.settings-dialog .language-switch select')
      for (const lang of ['en', 'zh-TW', 'zh-CN']) {
        await locale.selectOption(lang)
        await page.waitForFunction(value => document.documentElement.lang === value, lang)
        assert.equal(await page.evaluate(() => localStorage.getItem('owlagent.locale')), lang)
        assert.equal(await loc('.thread .user-text').first().innerText(), '发送')
        assert.equal(await loc('.bubble.ai strong').first().textContent(), '设置')
        assert.equal(await loc('.bubble.ai code').first().textContent(), '删除')
        assert.equal(await input.inputValue(), '设置\n删除')
        assert.equal(await loc('.attach-thumb img').count(), 1)
        assert.equal(await input.evaluate(el => /[\u3400-\u9fff]/.test(el.placeholder)), lang !== 'en')
        if (lang === 'en') {
          const search = loc('.settings-search input')
          assert.equal(await loc('.settings-body').getAttribute('aria-label'), 'Appearance and reading')
          assert.equal(await loc('.theme-name').first().innerText().then(s => s.trim()), 'Light')
          for (const [text, entry] of [['waiguan', 'theme'], ['夜间模式', 'theme'], ['font 大小', 'size'], ['language', 'language']]) {
            await search.fill(text)
            await visible('[data-match][data-entry="' + entry + '"]')
          }
          await search.press('Enter')
          assert.ok(await focusIs('[data-entry=language] select'))
          await inside(page, '[data-entry=language] select')
        } else {
          assert.equal(await loc('.settings-search input').inputValue(), 'language')
          assert.equal(await loc('.theme-name').first().innerText().then(s => s.trim()), lang === 'zh-TW' ? '淺色' : '浅色')
          if (lang === 'zh-TW') {
            assert.equal(await loc('.settings-body').getAttribute('aria-label'), '外觀與閱讀')
            const search = loc('.settings-search input')
            for (const [text, entry] of [['夜間模式', 'theme'], ['閱讀字級', 'size'], ['訊息間距', 'density'], ['語言', 'language']]) {
              await search.fill(text)
              await visible('[data-match][data-entry="' + entry + '"]')
            }
            await search.fill('language')
            await visible('[data-match][data-entry="language"]')
          }
        }
      }
      await click('.settings-dialog .x')
      await hidden('.settings-dialog')
    } else if (mode === 'settingsUpdate') {
      await choose('.gear-btn')
      const box = loc('.cp-input')
      const automatic = page.getByTestId('update-automatic')
      const updates = page.getByTestId('about-update')
      // 旧的检索词仍指向更新偏好，但界面不能索要 GitHub 令牌。
      await box.fill('更新源令牌')
      await box.press('Enter')
      assert.ok(await focusIs('.cp-input'))
      release()
      await visible('[data-testid=update-automatic]:focus')
      assert.match(await loc('[data-entry=access]').innerText(), /云端部署/)
      assert.equal(await updates.locator('input[type=password]').count(), 0)
      assert.equal(await automatic.getAttribute('aria-checked'), 'false')
      const releases = page.getByTestId('update-releases')
      assert.equal(await releases.getAttribute('href'), 'https://github.com/offline/project/releases')
      assert.match(await releases.getAttribute('rel'), /noreferrer/)
      assert.deepEqual(writes, [])
      for (const accepted of [false, true]) {
        const confirm = page.waitForEvent('dialog').then(async d => {
          assert.match(d.message(), /每天匿名访问一次 GitHub/)
          if (accepted) await d.accept()
          else await d.dismiss()
        })
        if (accepted) await automatic.evaluate(button => { for (let i = 0; i < 3; i++) button.click() })
        else await automatic.press('Enter')
        await confirm
        if (!accepted) assert.deepEqual(writes, [])
      }
      await page.getByText('已开启每日自动检查。', { exact: true }).waitFor()
      assert.deepEqual(writes, [{ enabled: true }])
      assert.equal(await automatic.getAttribute('aria-checked'), 'true')
      await updates.getByRole('button', { name: '检查更新', exact: true }).click()
      await updates.getByText(/升级包 4\.0 MB/).waitFor()
      await updates.getByRole('button', { name: '下载升级包', exact: true }).click()
      const progress = updates.getByRole('progressbar', { name: '升级包下载进度' })
      await progress.waitFor()
      assert.equal(await progress.evaluate(e => e.value), 25)
      assert.match(await updates.innerText(), /25%/)
      assert.doesNotMatch(await updates.innerText(), /下载未开始/)
      updateHost.download = { ...updateHost.download, state: 'done', received: 4194304, file: '/test/a.tar.gz', command: 'owlagentctl upgrade /test/a.tar.gz' }
      const copyCommand = updates.getByRole('button', { name: '复制命令', exact: true })
      await copyCommand.waitFor()
      assert.equal(await progress.count(), 0)
      assert.ok((await updates.innerText()).includes(updateHost.download.command))
      await box.fill('主题')
      await hidden('[data-entry=update]')
      updateHost.last = { ...updateHost.last, latestTag: 'pkg-2026.12.13' }
      await box.fill('更新源令牌')
      await updates.getByText(/pkg-2026\.12\.13/).waitFor()
      assert.equal(await copyCommand.count(), 0)
      assert.ok(!(await updates.innerText()).includes(updateHost.download.command))
      assert.equal(downloadStarts, 1)
      await automatic.click()
      await page.getByText('已关闭每日自动检查。', { exact: true }).waitFor()
      assert.equal(await automatic.getAttribute('aria-checked'), 'false')
      assert.deepEqual(writes, [{ enabled: true }, { enabled: false }])
      // 旧服务返回的安装指令和旧列表不应混入 macOS 便携包的手动升级入口。
      await box.fill('主题')
      await hidden('[data-entry=update]')
      updateHost.platform = 'darwin'
      await box.fill('检查更新')
      await updates.getByText(/芯片.*macOS.*便携包.*手动升级/).waitFor()
      assert.equal(await updates.getByRole('button', { name: '下载升级包', exact: true }).count(), 0)
      assert.doesNotMatch(await updates.innerText(), /将保存到|owlagentctl|已是最新/)
      await box.fill('主题')
      await hidden('[data-entry=update]')
      delete updateHost.channel
      updateHost.hasToken = true
      await box.fill('检查更新')
      await visible('[data-testid=update-legacy]')
      assert.equal(await updates.locator('input, button, a').count(), 0)
      assert.equal(downloadStarts, 1)
      assert.equal(writes.length, 2)
      await box.fill('一键恢复')
      await box.press('Enter')
      await visible('[data-entry=restore]:focus')
      await box.fill('工作台')
      assert.equal(await loc('.cp-item').first().getAttribute('data-command'), 'act:workbench')
      await box.fill('账号与权限')
      await box.press('Enter')
      await visible('[data-command="act:account"]:focus')
      await visible('.settings-dialog[open]')
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      await hidden('.settings-dialog')
    } else if (mode === 'settingsNetwork') {
      await choose('.gear-btn')
      await category('network')
      await visible('[aria-label=代理地址]')
      for (let i = 0; !reads && i < 50; i++) await page.waitForTimeout(40)
      assert.equal(reads, 1)
      await category('display')
      await category('network')
      await visible('.vpn-card')
      release()
      await Promise.race([oldStatus, page.waitForTimeout(2200)])
      await page.waitForTimeout(50)
      assert.match(await loc('.vpn-title').innerText(), /当前连接/)
      const proxy = loc('[aria-label=代理地址]')
      assert.ok(await loc('[data-entry=proxy] .seg-b.on').isDisabled())
      await proxy.fill('http://example.invalid:8888')
      await page.getByRole('button', { name: '断开', exact: true }).click()
      await visible('[data-entry=vpn] [role=alert]')
      assert.match(await loc('[data-entry=vpn] [role=alert]').innerText(), /断开失败/)
      assert.equal(await proxy.inputValue(), 'http://example.invalid:8888')
      await proxy.press('Enter')
      await visible('[data-entry=proxy] .backup-msg.ok')
      await proxy.press('Enter')
      await category('display')
      const count = reads
      await page.waitForTimeout(1700)
      assert.equal(reads, count)
      assert.deepEqual(writes, ['http://example.invalid:8888'])
      await page.keyboard.press('Escape')
      await hidden('.settings-dialog')
    } else if (mode === 'toolsJobs') {
      await choose('.gear-btn')
      await category('automation')
      await click('[data-command=jobs]')
      await visible('.job-retry')
      await hidden('.job-start')
      await click('.job-retry')
      await visible('.job-start.vacant')
      assert.equal(jobsRead, 2, '补发记录未到，任务已可操作')
      release()
      await click('.add-job')
      await loc('#job-prompt').fill('整理昨天的记录')
      await loc('#job-name').fill('测试定时任务')
      await loc('#job-name').press('Enter')
      await loc('#job-name').press('Enter')
      await visible('.dup-note')
      assert.equal(jobsCreated, 1)
      await click('[data-sheet=jobs] .x')
    } else if (mode === 'toolsPlugins') {
      await choose('.gear-btn')
      await category('extensions')
      await click('[data-command=plugins]')
      const plugins = loc('[data-sheet=plugins]')
      await visible('.panels .tgrid')
      assert.equal(await plugins.getByText('用户管理', { exact: true }).count(), 0)
      await plugins.getByRole('switch', { name: '收起定时任务' }).click()
      for (let i = 0; i < 40 && !panelWrites.length; i++) await page.waitForTimeout(50)
      assert.deepEqual(panelWrites, [['jobs']])
      await click('[data-sheet=plugins] .x')
      await input.press(modKey('k'))
      await visible('.cp-panel')
      await hidden('[data-command=jobs]')
      await loc('.cp-input').fill('定时任务')
      await hidden('[data-command=jobs]')
      await click('.cp-clear')
      await category('extensions')
      await click('[data-command=plugins]')
      await plugins.getByRole('button', { name: '全部恢复' }).click()
      await click('.ptools .danger')
      for (let i = 0; i < 40 && panelWrites.length < 2; i++) await page.waitForTimeout(50)
      assert.equal(restoreTools, 0)
      assert.deepEqual(panelWrites, [['jobs'], []])
      await click('[data-sheet=plugins] .x')
      await input.press(modKey('k'))
      await category('automation')
      await visible('[data-command=jobs]')
      await page.keyboard.press('Escape')
    } else if (mode === 'tools' || mode === 'toolsCloud') {
      await input.fill(memo)
      await choose('.gear-btn')
      await visible('.cp-panel')
      const box = loc('.cp-input')
      const entries = loc('.cp-item')
      const names = () => entries.evaluateAll(els => els.map(el => el.dataset.command))
      assert.equal(await loc('dialog[open]').count(), 1)
      const shown = []
      const categoryNames = await loc('.category-select option').evaluateAll(options => options.map(option => option.value))
      assert.ok(categoryNames.includes('automation') && categoryNames.includes('accounts'))
      assert.equal(categoryNames.includes('display'), !remote)
      for (const id of categoryNames) {
        await category(id)
        const currentNames = await names()
        shown.push(...currentNames.filter(k => !k.startsWith('act:')))
        assert.ok(await entries.evaluateAll(els => els.every(el => el.clientHeight >= 44 && el.scrollWidth <= el.clientWidth + 1)))
      }
      await category(remote ? 'accounts' : 'assistant')
      const initial = await names()
      const shell = await loc('.cp-panel').evaluate(el => {
        const parts = ['.ph', '.settings-nav', '.settings-body'].map(k => el.querySelector(k).getBoundingClientRect())
        return {
          fits: el.scrollWidth <= el.clientWidth + 1, head: parts[0].height, nav: parts[1].width,
          width: el.offsetWidth, height: el.offsetHeight, blur: getComputedStyle(el.closest('dialog')).backdropFilter,
        }
      })
      assert.ok(shell.fits)
      assert.equal(shell.blur, 'none')
      if (width <= 730) {
        assert.equal(shell.width, width - 16)
        assert.equal(shell.height, height - 16)
      }
      if (width > 730) {
        assert.equal(shell.head, 56)
        assert.ok(shell.nav >= 200 && shell.nav <= 216)
        assert.equal(await loc('.category[aria-current]').getAttribute('data-page'), remote ? 'accounts' : 'assistant')
      }
      assert.equal(new Set(shown).size, shown.length)
      await inside(page, '.cp-panel')
      assert.ok(await entries.evaluateAll(els => els.every(el => el.clientHeight >= 44 && el.scrollWidth <= el.clientWidth + 1)))
      await loc('.cp-panel').screenshot({ path: out && join(out, name + '-tools.png'), animations: 'disabled' })
      assert.equal(await loc('.cp-logout').count(), remote ? 1 : 0)
      if (remote) {
        assert.deepEqual(shown, ['conversation', 'translate-live', 'projects', 'jobs'])
        for (const term of ['用户管理', '模型配置', '垃圾清理']) {
          await box.fill(term)
          assert.equal(await entries.count(), 0)
        }
        await click('.cp-clear')
        await category('accounts')
        const ask = page.waitForEvent('dialog').then(async d => {
          assert.equal(d.type(), 'confirm')
          await d.dismiss()
        })
        await click('.cp-logout')
        await ask
        await visible('.cp-panel')
      } else {
        assert.equal(shown.length, 27)
        assert.ok(!shown.includes('settings'))
        assert.deepEqual(initial, ['models', 'expert', 'profiles', 'skills', 'setup'])
        await page.locator('.cp-group').first().click()
        await visible('.cp-panel')
        await page.keyboard.press(modKey('f'))
        assert.ok(await focusIs('.cp-input'))
        await box.fill('模型')
        const first = await box.getAttribute('aria-activedescendant')
        await box.press('ArrowDown')
        assert.notEqual(await box.getAttribute('aria-activedescendant'), first)
        await box.press(modKey('j'))
        assert.equal(await panel.isVisible(), width >= 1280)
        await box.fill('moxing')
        assert.equal((await names())[0], 'models')
        await box.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
        await visible('.cp-panel')
        await box.fill('不存在的工具ABC')
        await box.press('Enter')
        await visible('.cp-empty')
        await click('.cp-clear')
        assert.deepEqual(await names(), initial)
        await box.fill('对话')
        assert.equal((await names())[0], 'conversation')
        await box.press('Enter')
        await hidden('.cp-panel')
        await visible('.overlay')
        await page.keyboard.press('Escape')
        await hidden('.overlay')
        await input.press(modKey('k'))
        await visible('.cp-panel')
        await category('recent')
        assert.equal(await loc('.cp-group').first().innerText(), '最近使用')
        assert.equal((await names()).filter(k => k === 'conversation').length, 1)
        await box.fill('模型配置')
        assert.equal((await names())[0], 'models')
        await click('.cp-clear')
        await page.mouse.click(2, 2)
        await hidden('.cp-panel')
        await input.press(modKey('k'))
        await visible('.cp-panel')
      }
      await page.keyboard.press('Escape')
      await hidden('.cp-panel')
      assert.equal(await input.inputValue(), memo)
    } else if (mode === 'saveModel') {
      const chip = '[data-testid=model-chip]'
      await visible(chip + '[aria-label="模型 重新加载"]')
      await click(chip)
      await visible(chip + '[aria-label="模型 MiniMax-M4"]')
      assert.equal(pickerReads, 2, '首次加载与一次手动重试，恢复历史对话不能重复取列表')
      await choose('[data-panel=models]')
      await click('.model-retry')
      const next = loc('.mtag').filter({ hasText: 'chat-next' })
      await next.click()
      assert.equal(defaults, 0)
      const assign = loc('.detail [data-purpose=chat]')
      await assign.click()
      await visible('.selection-error')
      assert.match(await loc('.selection-error').innerText(), /写入失败/)
      assert.match(await loc('.mtag.on').innerText(), /MiniMax-M4/)
      await assign.click()
      assert.equal(await loc('.mtag:disabled').count(), 2)
      await assign.evaluate(el => el.click())
      release()
      await visible('.mtag:not(:disabled).on')
      assert.equal(defaults, 2)
      assert.match(await loc('.mtag.on').innerText(), /chat-next/)
      if (await loc('.switches select').isVisible()) {
        await loc('.switches select').selectOption('coding')
        assert.equal(await loc('.switches select').inputValue(), 'coding')
      } else {
        await loc('.mtab').filter({ hasText: '编程' }).click()
        assert.match(await loc('.mtab.on').innerText(),/编程/)
      }
      await next.click()
      assert.equal(roleWrites, 0)
      await click('.detail [data-purpose=coding]')
      await visible('.selection-error')
      assert.equal(await loc('.mtag.on').count(), 0)
      assert.equal(roleWrites, 1)
      await page.keyboard.press('Escape')
      await hidden('.detail')
      await page.keyboard.press('Escape')
      await hidden('[data-sheet=model-manager]')
      await visible(chip + '[aria-label="模型 chat-next"]')
    } else if (account) {
      const trigger = '.account-trigger'
      const showAccount = async username => {
        await menu()
        assert.equal(await loc(trigger + ' bdi').textContent(), username)
        assert.equal(await loc(trigger + ' .account-label').innerText(), remote || username === target.username ? '我的账号' : '切换用户')
        await click(trigger)
        await hidden('.workspace-actions')
        if (width < 1100) await hidden('.cs-panel')
        await visible('.account-page[open]')
        assert.equal(await loc('.account-page .current bdi').textContent(), username)
        await inside(page, '.account-page')
        await inside(page, '.account-page .close')
      }
      await showAccount(current.username)
      const guard = () => page.evaluate(() => [...document.querySelectorAll('.account-page,.account-page *,.wb-panel,.account-trigger')]
        .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1).map(el => el.className))
      if (remote) {
        await visible('.account-page .profile')
        assert.deepEqual(await guard(), [])
        assert.match(await loc('.account-page').innerText(), /普通用户/)
        assert.deepEqual(await loc('.profile li').allInnerTexts(), ['对话','角色管理','技能','记忆','设置','文件'])
        assert.doesNotMatch(await loc('.account-page').innerText(), /private-fixture|切换用户|管理员|林知远|模型/)
        assert.equal(await loc('.account-page .picker, .account-page .return-admin').count(), 0)
        await shot('-profile')
        await page.keyboard.press('Escape')
        await hidden('.account-page')
        assert.ok(await focusIs(width < 1100 ? '.cs-handle' : '.workspace-trigger'))
        assert.deepEqual(identities, [])
        if (width >= 1280) await visible(journal)
        else await hidden('.wb-panel')
      } else {
        if (mode === 'accountRetry') {
          await visible('.account-page .error button')
          await click('.account-page .error button')
        }
        await visible('.account-page .people')
        assert.deepEqual(await guard(), [])
        assert.deepEqual((await loc('.person bdi').allInnerTexts()).sort(), ['林知远','徐清','顾言','周桐'].sort())
        await shot('-switch')
        const search = loc('.account-page .search input')
        await search.fill('不存在的用户名')
        assert.equal(await loc('.person').count(), 0)
        await search.fill('林')
        assert.deepEqual(await loc('.person bdi').allInnerTexts(), [target.username])
        assert.ok(identities.every(([p]) => p === '/api/users'))
        if (width === 1440) await search.clear()
        const row = loc('.person').filter({ hasText: target.username })
        if (mode === 'accountRetry') await row.press('Enter')
        else await row.click()
        assert.equal(await loc('.account-page .confirm').count(), 0, '选择用户后不应再弹出确认页')
        if (mode === 'accountRetry') {
          await visible('.person .error')
          assert.match(await row.innerText(), /目标账号已停用/)
          assert.ok(await row.isEnabled())
          assert.ok(await focusIs('.person'))
          assert.equal(await search.inputValue(), '林')
          assert.equal(await loc('.account-page .current bdi').textContent(), current.username)
          await shot('-error')
          await search.clear()
          assert.equal(await loc('.person:enabled').count(), 4)
          assert.equal(await loc('.person .error').count(), 0)
          await click('.account-page .close')
          await menu()
          assert.equal(await loc(trigger + ' bdi').textContent(), current.username)
          assert.deepEqual(identities.map(([p]) => p), ['/api/users','/api/users','/api/admin/impersonate'])
        } else {
          await visible('.person [role="status"]')
          assert.match(await row.innerText(), /切换中/)
          assert.equal(await loc('.person:enabled').count(), 0)
          assert.ok(await search.isDisabled())
          assert.ok(await loc('.account-page').evaluate(el => el.contains(document.activeElement)))
          await row.evaluate(button => button.click())
          await page.keyboard.press('Escape')
          assert.ok(await loc('.account-page').isVisible())
          assert.deepEqual(await guard(), [])
          await shot('-pending')
          release()
          await hidden('.account-page')
          await page.getByText('用户工作记录', { exact: true }).first().waitFor()
          await visible('.bubble.ai')
          assert.doesNotMatch(await loc('.thread').innerText(), /机器人试运行记录/)
          await showAccount(target.username)
          await visible('.return-admin')
          assert.equal(await loc('.account-page .person').count(), 0)
          await shot('-acting')
          await click('.return-admin')
          await hidden('.account-page')
          await page.waitForFunction(t => document.querySelector('.chat-title')?.innerText === t, title)
          await menu()
          assert.equal(await loc(trigger + ' bdi').textContent(), current.username)
          assert.deepEqual(identities, [['/api/users','Bearer test'], ['/api/admin/impersonate','Bearer test'], ['/api/admin/impersonate/exit','Bearer as-user']])
          assert.equal(await page.evaluate(() => localStorage.getItem('owlagent.priorToken')), null)
        }
      }
      await hidden('.account-page')
      if (await loc('.workspace-actions').isVisible()) await page.keyboard.press('Escape')
    } else if (mode === 'menu') {
      if (width >= 1280) {
        await openDirectory()
        assert.equal(await directory.locator('.topic-label').innerText(), request.content)
        await backToDock()
        await selectHistory()
        await hidden('.cp-input')
        await shot('-details')
        await click(journal)
        await visible('.overlay')
        await page.keyboard.press('Escape')
        await hidden('.overlay')
        await visible(journal)
        await visible('.wb-panel .task-title')
        assert.equal(await tasks.locator('.past-task[aria-expanded=true] .task-title').innerText(), request.content)
        await taskDetail.waitFor()
      }
      await input.fill(memo)
      await menu()
      assert.equal(await focusIs('.gear-btn'), true)
      assert.equal(await loc('.details-toggle').getAttribute('aria-expanded'), String(width >= 1280))
      assert.deepEqual(await loc('.workspace-actions [data-panel]').allInnerTexts(), ['模型配置', '记忆', '知识库', '技能'])
      assert.equal(await loc('.workspace-actions .account-label').innerText(), '切换用户')
      assert.deepEqual(await loc('.workspace-actions button').evaluateAll(buttons =>
        buttons.map(el => el.innerText.trim().split(/\s/)[0])),
        ['设置','模型配置','记忆','知识库','技能','深色外观','对话工作台','切换角色','切换用户'])
      await shot('-open')
      for (const [selector, attr] of [['.theme-btn','aria-pressed'], ['.details-toggle','aria-expanded']]) {
        const old = await loc(selector).getAttribute(attr)
        await click(selector)
        await visible('.workspace-actions')
        assert.notEqual(await loc(selector).getAttribute(attr), old)
        assert.ok(await focusIs(selector))
        await page.keyboard.press('Space')
        await visible('.workspace-actions')
        assert.equal(await loc(selector).getAttribute(attr), old)
        assert.ok(await focusIs(selector))
      }
      await page.keyboard.press('End')
      assert.equal(await focusIs('.account-trigger'), true)
      await page.keyboard.press('ArrowDown')
      assert.equal(await focusIs('.gear-btn'), true)
      await page.keyboard.press('Escape')
      await hidden('.workspace-actions')
      assert.equal(await focusIs('.workspace-trigger'), true)
      assert.equal(await loc('.wb-panel').isVisible(), width >= 1280)
      await choose('.gear-btn')
      await visible('.settings-dialog .settings-search')
      const settings = page.getByRole('dialog', { name: '设置', exact: true })
      await settings.waitFor()
      assert.equal(await settings.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, '设置面板横向溢出')
      await shot('-settings')
      await category('backup')
      await visible('[data-testid=backup-auto-toggle]')
      await loc('.settings-body').evaluate(el => { el.scrollTop = el.scrollHeight })
      await inside(page, '.panel .ph .x')
      await page.keyboard.press('Escape')
      await hidden('.overlay')
      for (const key of ['models', 'memory', 'knowledge', 'skills']) {
        await choose('.workspace-actions [data-panel=' + key + ']')
        const panel = '[data-sheet=' + (key === 'models' ? 'model-manager' : key) + ']'
        await visible(panel)
        await hidden('.settings-dialog')
        if (key === 'skills') {
          const skills = loc(panel)
          await skills.getByRole('tab', { name: '导入导出与备份' }).click()
          await skills.getByRole('button', { name: '批量导入', exact: true }).waitFor()
          assert.equal(await skills.getByRole('button', { name: '全部导出', exact: true }).isDisabled(), true)
        }
        await page.keyboard.press('Escape')
        await hidden(panel)
        assert.equal(await input.inputValue(), memo)
      }
      await choose('.role-chip')
      await page.getByText('角色 / 人设', { exact: true }).first().waitFor()
      await page.keyboard.press('Escape')
      await hidden('.overlay')
      await choose('.theme-btn')
      await visible(width === 320 ? 'html[data-theme=light]' : 'html[data-theme=dark]')
      assert.equal(await input.inputValue(), memo)
      if (width >= 1100) {
        await click('.cs-collapse')
        await hidden('.cs-panel')
        await menu()
        await shot('-compact')
        await click('.chat-title')
        await hidden('.workspace-actions')
        await click('.cs-handle')
      }
    } else if (mode === 'delegates') {
      await input.fill('核对设备交接资料')
      await click('.send')
      await visible('.send.stop')
      await page.waitForFunction(() => !!window.taskEvent)
      await openPanel()
      const update = seconds => page.evaluate(elapsed => {
        const titles = ['核对技术资料', '检查多车调度表', '整理中英文规格书', '核对图纸尺寸', '检查验收记录']
        window.taskEvent({ type: 'delegate_progress', tasks: titles.map((title, i) => ({
          title, status: i === 1 ? 'done' : 'doing', elapsed: elapsed + i, note: '已核对 ' + (elapsed + i) + ' 条记录',
        })) })
      }, seconds)
      await update(10)
      const children = tasks.locator('.active-child')
      await children.nth(3).waitFor()
      assert.equal(await children.count(), 4)
      await tasks.getByRole('button', { name: '显示更多', exact: true }).click()
      await children.nth(4).waitFor()
      await children.first().locator('summary').press('Enter')
      await children.first().getByText('已核对 10 条记录', { exact: true }).waitFor()
      await update(15)
      await children.first().getByText('已核对 15 条记录', { exact: true }).waitFor()
      assert.equal(await children.first().locator('button').count(), 1)
      assert.deepEqual(stoppedJobs, [])
      await shot('-live')
      await dockRow(tasks, '核对设备交接资料').click()
      await taskDetail.getByRole('button', { name: '停止生成' }).click()
      await hidden('.send.stop')
      await children.first().waitFor({ state: 'hidden' })
      assert.equal(await page.evaluate(() => window.testPosts), 1)
      assert.deepEqual(stoppedJobs, [['POST', '/api/chat/jobs/qa-dock-job/cancel']])
    } else if (mode === 'queue') {
      await input.fill('第一条')
      await click('.send')
      await visible('.send.stop')
      await input.fill('只发这条待办')
      await visible('.send.queue')
      await click('.send.queue')
      await visible('.queue-chip')
      const queuedText = '请保留型号、检验项目和验收人员。'.repeat(18) + '此项撤回后不应发送。'
      await input.fill(queuedText)
      await click('.send.queue')
      await openPanel()
      await dockRow(tasks, '排队中').click()
      const items = tasks.locator('.queue-item')
      assert.equal(await items.count(), 2)
      const second = items.nth(1)
      await second.locator('.dock-row').click()
      assert.equal(await second.locator('.task-title').innerText(), queuedText)
      await second.getByRole('button', { name: '取消这条排队' }).click()
      await second.getByRole('button', { name: '取消', exact: true }).click()
      assert.equal(await items.count(), 2)
      await second.getByRole('button', { name: '取消这条排队' }).click()
      await second.getByRole('button', { name: '确认移出队列' }).click()
      await second.waitFor({ state: 'detached' })
      assert.equal(await items.locator('.task-title').innerText(), '只发这条待办')
      assert.equal(requests, 1)
      await panel.locator('.wb-close').click()
      await input.fill('还没写完的新草稿')
      release()
      await hidden('.queue-chip')
      await page.getByText('只发这条待办', { exact: true }).first().waitFor()
      await hidden('.send.stop')
      assert.equal(await input.inputValue(), '还没写完的新草稿')
    } else if (mode === 'resize') {
      const preference = () => page.evaluate(() => localStorage.getItem('owlagent.convPanel'))
      await click('.cs-collapse')
      assert.equal(await preference(), 'closed')
      await click('.cs-handle')
      assert.equal(await preference(), 'open')
      // 有些浏览器只向窗口发出尺寸通知循环错误，不触发 Playwright 的 pageerror。
      await page.evaluate(() => {
        window.resizeErrors = []
        window.addEventListener('error', e => {
          if (e.message?.includes('ResizeObserver')) window.resizeErrors.push(e.message)
        })
      })
      const draft = '请确认报告里的工艺、尺寸和材料。'.repeat(4)
      await input.fill(draft)
      const draftHeight = async () => {
        // 等待宽度通知与下一帧的折行测量，不能只检查输入框的值。
        const [height, needed] = await input.evaluate(async el => {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
          return [el.clientHeight, Math.min(el.scrollHeight, parseFloat(getComputedStyle(el).maxHeight))]
        })
        assert.equal(await input.inputValue(), draft)
        assert.ok(Math.abs(height - needed) <= 1, '草稿换行后输入框高度不正确')
        return height
      }
      const wideHeight = await draftHeight()
      await page.setViewportSize({ width: 390, height: 844 })
      await hidden('.cs-panel')
      assert.ok(await draftHeight() > wideHeight, '窄屏下应自动展开换行的草稿')
      await click('.cs-handle')
      await visible('.cs-panel.drawer')
      await click('.cs-collapse')
      await hidden('.cs-panel')
      assert.equal(await preference(), 'open')
      await page.setViewportSize({ width, height })
      await visible('.cs-panel:not(.drawer)')
      assert.equal(await draftHeight(), wideHeight)
      await click('.cs-collapse')
      await page.setViewportSize({ width: 390, height: 844 })
      await click('.cs-handle')
      await visible('.cs-panel.drawer')
      assert.equal(await preference(), 'closed')
      await page.setViewportSize({ width, height })
      await hidden('.cs-panel')
      await visible('.cs-handle')
      assert.deepEqual(await page.evaluate(() => window.resizeErrors), [])
    } else if (mode === 'prefs' || mode === 'limited') {
      const search = loc('.settings-search input')
      const draft = '保留这个草稿'
      await input.fill(draft)
      await choose('.gear-btn')
      await visible('.settings-dialog[open]')
      const within = () => loc('.settings-dialog').evaluate(el => el.contains(document.activeElement))
      assert.ok(await within())
      await page.keyboard.press('Tab')
      assert.ok(await within())
      for (const chord of [modKey('j'), 'Alt+n', modKey('b'), modKey('Shift+o'), modKey('k')]) await page.keyboard.press(chord)
      assert.ok(await focusIs('.settings-search input'))
      assert.equal(await loc('.chat-title').innerText(), title)
      assert.equal(await loc('.wb-panel').isVisible(), width >= 1280)
      assert.equal(await input.inputValue(), draft)
      assert.deepEqual(adminReads, [])
      await checkPage('display')
      const lowerButton = await inside(page, height >= 640 ? '[data-entry=density] button:last-child' : '[data-entry=motion] button:last-child')
      const area = await inside(page, '.settings-body')
      assert.ok(lowerButton.y + lowerButton.height <= area.y + area.height, '首屏设置按钮被截断')
      const bar = await inside(page, '.settings-search')
      const close = await inside(page, '.settings-dialog .x')
      if (height < 450) assert.ok(Math.abs(bar.y - close.y) < 4, '横屏导航应当同排')
      await page.locator('.theme-choice[aria-pressed=false]').first().click()
      assert.equal(await loc('html').getAttribute('data-theme'), width === 320 ? 'light' : 'dark')
      await shot('-alternate')
      await page.locator('.theme-choice[aria-pressed=false]').first().click()
      await search.fill('字号')
      await visible('[data-entry=size][data-match]')
      await shot('-search')
      await page.keyboard.press('Escape')
      assert.equal(await search.inputValue(), '')
      await visible('.settings-dialog[open]')
      await search.fill('<没有匹配项>')
      await visible('.search-empty')
      await click('.search-empty button')
      await checkPage('keys')
      if (mode === 'limited') {
        assert.deepEqual(await loc('.category').evaluateAll(items => items.map(el => el.dataset.page)),
          ['display','voice','keys','chat','accounts','system'])
        await checkPage('system')
        await visible('[data-testid=access-info]')
        assert.equal(await loc('[data-testid=about-update], [data-entry=startup], [data-testid=backup-auto-toggle]').count(), 0)
        for (const word of ['代理', '口令', '启动项', '检查更新', 'network proxy', 'backup passphrase', 'startup', 'update token']) {
          await search.fill(word)
          await visible('.search-empty')
        }
        await click('.search-empty button')
        assert.deepEqual(adminReads, [])
      } else {
        await checkPage('voice')
        await visible('.voice-embed')
        const engines = loc('.seg2-b')
        assert.equal(await engines.count(), 4)
        for (const idx of [3, 1, 0, 2]) {
          await engines.nth(idx).click()
          assert.equal(await engines.nth(idx).getAttribute('aria-pressed'), 'true')
          assert.equal(await loc('.settings-body').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true)
        }
        await category('network')
        assert.equal(await loc('.voice-embed').count(), 0)
        const proxy = loc('[aria-label="代理地址"]')
        await proxy.waitFor()
        await checkPage('network')
        const contrast = await proxy.evaluate(el => {
          const lum = color => color.match(/\d+/g).slice(0, 3).reduce((sum, ch, i) => {
            const v = Number(ch) / 255
            return sum + [0.2126, 0.7152, 0.0722][i] * (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
          }, .05)
          const bg = lum(getComputedStyle(el).backgroundColor)
          return [getComputedStyle(el), getComputedStyle(el, '::placeholder')].map(style => {
            const fg = lum(style.color)
            return Math.max(fg, bg) / Math.min(fg, bg)
          })
        })
        assert.ok(contrast.every(ratio => ratio >= 4.5), '代理地址对比度 ' + contrast.join(', '))
        await proxy.fill('http://example.invalid:8900')
        await search.fill('备份目录')
        await visible('[data-entry=directory][data-match]')
        await inside(page, '[data-testid=backup-dir]')
        await click('.settings-search button')
        await category('backup')
        await visible('[data-testid=backup-auto-toggle]')
        await checkPage('backup')
        await click('.migration summary')
        await visible('.migration[open]')
        await search.fill('备份口令')
        await visible('[data-entry=password][data-match]')
        await inside(page, '[data-testid=backup-pass-1]')
        await shot('-password')
        await click('.settings-search button')
        await category('system')
        await visible('[data-entry=startup] .seg')
        await checkPage('system')
        await click('.update-preferences summary')
        await visible('[data-testid=update-automatic]')
        await click('.update-preferences summary')
        await hidden('[data-testid=update-automatic]')
        await search.fill('VPN')
        await visible('[data-entry=vpn][data-match]')
        assert.equal(await proxy.inputValue(), 'http://example.invalid:8900')
        const cancel = page.waitForEvent('dialog').then(async d => {
          assert.match(d.message(), /代理地址.*未保存/)
          await d.dismiss()
        })
        await click('.settings-dialog .x')
        await cancel
        await visible('.settings-dialog[open]')
        assert.equal(await proxy.inputValue(), 'http://example.invalid:8900')
        await click('.proxy-draft button')
        assert.equal(await proxy.inputValue(), '')
        await click('.settings-search button')
        await checkPage('display')
      }
      await page.keyboard.press('Escape')
      await hidden('.settings-dialog')
      assert.ok(await focusIs(width < 1100 ? '.cs-handle' : '.workspace-trigger'), '关闭设置后焦点应回到入口')
      assert.equal(await input.inputValue(), draft)
      if (width >= 1280) {
        await choose('.gear-btn')
        await visible('.settings-dialog[open]')
        await page.mouse.click(30, 50)
        await hidden('.settings-dialog')
        assert.ok(await focusIs('.workspace-trigger'))
        await page.keyboard.press(modKey('k'))
        await loc('.cp-input').fill('使用体验')
        await visible('[data-entry=theme][data-match]')
        assert.equal(await loc('dialog[open]').count(), 1)
        await visible('.settings-dialog[open]')
        await click('.settings-dialog .x')
        await hidden('.settings-dialog')
        await page.waitForFunction(() => document.activeElement.matches('.workspace-trigger, .composer-input'))
        assert.equal(await input.inputValue(), draft)
      }
    } else if (mode === 'backupFlow') {
      const confirmations = []
      let accept = true
      page.on('dialog', dialog => {
        confirmations.push(dialog.message())
        return accept ? dialog.accept() : dialog.dismiss()
      })
      await choose('.gear-btn')
      const ready = () => visible('.bk-fields:enabled')
      const search = loc('.settings-search input')
      await search.fill('备份目录')
      await visible('[data-entry=backup] .bk-block')
      await search.press('Enter')
      assert.ok(await focusIs('.settings-search input'))
      release()
      await ready()
      await page.waitForFunction(() => document.activeElement.matches('[data-testid=backup-dir]'))
      await click('.settings-search button')
      assert.equal(await loc('.settings-dialog').evaluate(e => getComputedStyle(e).backdropFilter), 'none')
      const byId = id => '[data-testid=backup-' + id + ']'
      const dir = loc(byId('dir'))
      const single = loc(byId('single'))
      for (const [word, id] of [
        ['仅留最新一份', 'single'], ['每天备份', 'auto-toggle'], ['备份时间', 'hour'], ['备份分钟', 'minute'],
        ['备份提醒', 'overdue'], ['备份目录', 'dir'], ['立即备份', 'run-now'], ['备份口令', 'pass-1'],
      ]) {
        await search.fill(word)
        await search.press('Enter')
        await page.waitForFunction(selector => document.activeElement.matches(selector), byId(id))
        await inside(page, byId(id))
      }
      await search.fill('备份文件')
      await search.press('Enter')
      await visible('[data-entry=files][open]')
      assert.ok(await focusIs('[data-entry=files] summary'))
      await inside(page, byId('delete'))
      assert.match(await loc(byId('total')).innerText(), /4 KB/)
      assert.equal(await loc('.bk-fmeta').innerText(), '4 KB')
      if (width < 570) {
        const nameBox = await loc('.bk-fname').boundingBox()
        const delBox = await loc(byId('delete')).boundingBox()
        assert.ok(nameBox.y + nameBox.height <= delBox.y, '文件名与删除按钮各占一行')
      }
      await shot('-files')
      await click('.settings-search button')
      assert.equal(writes.length, 0, '搜索定位不得提交设置或触发操作')
      const hour = loc(byId('hour'))
      await hour.fill('24')
      await hour.press('Tab')
      assert.equal(await hour.inputValue(), '3')
      assert.ok(await loc('.bk-fields .err').isVisible())
      assert.equal(writes.length, 0)
      await dir.fill('fixture-edited')
      await hidden(byId('run-now'))
      assert.ok(await single.isDisabled() && await loc(byId('delete')).isDisabled())
      await click(byId('auto-toggle'))
      await ready()
      assert.equal(await dir.inputValue(), 'fixture-edited')
      assert.equal(await loc('.bk-fields .ok').innerText(), '已开启每天备份。')
      assert.equal(await loc('.dir-status').innerText(), '未保存')
      assert.ok(await loc(byId('auto-toggle')).isChecked())
      assert.deepEqual(writes, [['settings', { enabled: true, expectedDir: 'fixture' }]])
      await dir.scrollIntoViewIfNeeded()
      await shot('-draft')
      await click(byId('dir-reset'))
      assert.equal(await dir.inputValue(), 'fixture')
      for (reply of ['ignored', 'reverted']) {
        await single.click()
        await ready()
        assert.ok(!await single.isChecked())
        assert.match(await loc('.bk-fields .err').innerText(), /未发起清理/)
        assert.ok(writes.every(([op]) => op === 'settings'))
      }
      await shot('-reverted')
      reply = 'ok'
      await single.click()
      await ready()
      assert.ok(await single.isChecked())
      assert.deepEqual(writes.slice(-2), [['settings', { single: true, expectedDir: 'fixture' }], ['keep-newest', { expectedDir: 'fixture' }]])
      assert.equal(confirmations.length, 3)
      assert.ok(confirmations.every(msg => msg.includes('fixture') && msg.includes(width < 800 ? '服务器' : '本机') && msg.includes('删除后无法恢复')))
      reply = 'conflict'
      await dir.fill('new-fixture')
      await dir.press('Enter')
      await ready()
      assert.equal(await dir.inputValue(), 'new-fixture')
      assert.deepEqual(writes.at(-1), ['settings', { expectedDir: 'fixture', targetDir: 'new-fixture' }])
      assert.match(await loc('.dir-group').innerText(), /changed-on-server/)
      await hidden(byId('run-now'))
      await shot('-conflict')
      reply = 'ok'
      await click(byId('dir-save'))
      await ready()
      assert.deepEqual(writes.at(-1), ['settings', { expectedDir: 'changed-on-server', targetDir: 'new-fixture' }])
      assert.equal(await dir.inputValue(), 'new-fixture')
      await click(byId('run-now'))
      await ready()
      assert.deepEqual(writes.at(-1), ['run-now', { expectedDir: 'new-fixture' }])
      assert.match(await loc('.dir-group').innerText(), /fixture\.zip/)
      assert.equal(writes.length, 8)
      await checkPage('backup')
      await dir.fill('not-saved')
      accept = false
      await category('automation')
      const confirmSwitch = page.waitForEvent('dialog')
      await click('[data-command=jobs]')
      await confirmSwitch
      await visible('.settings-dialog[open]')
      await category('backup')
      assert.equal(await dir.inputValue(), 'not-saved')
      const confirmClose = page.waitForEvent('dialog')
      await page.keyboard.press('Escape')
      await confirmClose
      await visible('.settings-dialog[open]')
      assert.match(confirmations.at(-1), /备份目录.*未保存/)
      assert.equal(await dir.inputValue(), 'not-saved')
      accept = true
      if (width >= 1280) await page.mouse.click(36, 90)
      else await click('.settings-dialog .x')
      assert.equal(confirmations.length, 6)
      assert.equal(writes.length, 8)
      await hidden('.settings-dialog')
    } else if (mode === 'incomplete') {
      await choose('.gear-btn')
      const backup = '[data-testid=backup-unavailable]'
      const update = '[data-testid=update-unavailable]'
      await category('system')
      await visible(update)
      await visible('[data-testid=startup-status] button')
      await hidden('[data-entry=startup] .seg')
      await category('network')
      await visible('[data-testid=proxy-status] button')
      await visible('[data-testid=vpn-status] button')
      await hidden('.proxy-input')
      await shot('-network-error')
      Object.assign(api, system)
      await click('[data-testid=proxy-status] button')
      await click('[data-testid=vpn-status] button')
      await visible('[aria-label="代理地址"]')
      await visible('[aria-label="VPN 节点配置"]')
      await category('backup')
      await visible(backup)
      await hidden('[data-testid=backup-auto-toggle]')
      assert.match(await loc(backup).innerText(), /备份设置/)
      api['/api/admin/backup/status'] = healthyBackup
      await click(backup + ' button')
      await visible('[data-testid=backup-auto-toggle]')
      // The settings and the file list arrive in separate responses.
      await loc(backup).filter({hasText:/文件列表/}).waitFor()
      assert.match(await loc(backup).innerText(), /文件列表/)
      await shot('-unavailable')
      api['/api/admin/backup/files'] = { dir: 'another-path', files: [{ name: 'another.zip', size: 4096 }] }
      await click(backup + ' button')
      await page.getByText('备份目录已更改', { exact: false }).waitFor()
      await hidden('[data-entry=files]')
      assert.ok(await loc('[data-testid=backup-single]').isDisabled())
      api['/api/admin/backup/files'] = { dir: healthyBackup.targetDir, files: [] }
      await click(backup + ' button')
      await hidden(backup)
      // 切回系统页会自动同步。先确认重读失败后仍有重试入口，再让手动重试拿到完整数据。
      const reread = page.waitForResponse(r => r.url().endsWith('/api/system/update/status'))
      await category('system')
      await reread
      await visible(update)
      await click('[data-testid=startup-status] button')
      await visible('[data-entry=startup] .seg')
      api['/api/system/update/status'] = healthyUpdate
      await click(update + ' button')
      await hidden(update)
      await page.getByText('检查更新', { exact: true }).first().waitFor()
      await page.keyboard.press('Escape')
      await hidden('.overlay')
    } else if (mode === 'switch') {
      await checkDock()
      await click('.operate')
      await choose('.details-toggle')
      await hidden('.wb-panel')
      assert.match(await loc('.device-notice').innerText(), /允许查看本机屏幕/)
      await shot('-enabled')
      await click('.cs-new')
      await hidden('.device-notice')
      await choose('.details-toggle')
      await visible('.wb-panel .dock-outputs .empty')
      await loc('.thread-empty .starter').first().waitFor()
      await checkDock()
      assert.equal(await panel.locator('.quick,.instrument').count(), 0)
      await shot('-new')
      assert.equal(await loc('.chat-title').innerText(), '新对话')
      assert.equal(await output.locator('.empty').innerText(), '暂无输出文件')
      assert.equal(await tasks.locator('.dock-empty').innerText(), '暂无后台任务')
      assert.equal(await dockRow(environment, '所在目录').locator('.dock-meta').innerText(), '未记录')
      await hidden(journal)
      assert.equal(await panel.locator('.wb-file,.task-title,.task-detail').count(), 0)
      await openDirectory()
      assert.equal(await directory.locator('.topic,.records,.answer').count(), 0)
      assert.equal(await directory.locator('.dock-empty').innerText(), '发送问题后，可从这里跳回原文。')
      await backToDock()
      await choose('.details-toggle')
      await input.fill('这是隔离环境的普通提问')
      release()
      await click('.send')
      await visible('.confirm-card')
      await choose('.details-toggle')
      await checkDock()
      await visible('.operate')
      assert.equal(await loc('.operate').getAttribute('aria-pressed'), 'false')
      assert.deepEqual(grants, [{ allowOperate: false, allowOperateAct: false }])
    } else if (mode === 'drawer') {
      await input.fill(memo)
      await input.press(modKey('j'))
      await visible('.wb-panel')
      assert.equal(await focusIs('.wb-close'), true)
      await page.keyboard.press('Shift+Tab')
      assert.ok(await focusIs(journal))
      await page.keyboard.press('Shift+Tab')
      assert.ok(await focusIs('.wb-directory'))
      await page.keyboard.press('Shift+Tab')
      assert.ok(await focusIs('.wb-panel .dock-section:first-child .dock-toggle'))
      await page.keyboard.press('Shift+Tab')
      assert.equal(await tasks.locator('.dock-row:focus .dock-name').innerText(), '已结束', '反向越过首项后焦点须留在抽屉内')
      await page.keyboard.press('Tab')
      assert.ok(await focusIs('.wb-panel .dock-section:first-child .dock-toggle'))
      await page.keyboard.press('Tab')
      assert.ok(await focusIs('.wb-directory'))
      await page.keyboard.press('Enter')
      await directory.locator('input:focus').waitFor()
      await page.keyboard.press('Escape')
      await visible('.wb-directory:focus')
      await page.keyboard.press('Tab')
      assert.ok(await focusIs(journal))
      await page.keyboard.press('Tab')
      assert.ok(await focusIs('.wb-close'))
      for (const label of ['当前角色', '知识库', '所在目录', '指令', '记忆']) {
        await page.keyboard.press('Tab')
        assert.equal(await environment.locator('.dock-row:focus .dock-name').innerText(), label)
      }
      await page.keyboard.press('Tab')
      assert.ok(await focusIs('.wb-panel .operate'))
      await page.keyboard.press('Tab')
      assert.ok(await focusIs('.wb-panel .browser'))
      await page.keyboard.press('Shift+Tab')
      assert.ok(await focusIs('.wb-panel .operate'))
      await page.keyboard.press('Enter')
      assert.equal(await loc('.wb-panel .operate').getAttribute('aria-pressed'), 'true')
      await page.keyboard.press('Enter')
      assert.equal(await loc('.wb-panel .operate').getAttribute('aria-pressed'), 'false')
      await page.keyboard.press('Tab')
      assert.ok(await focusIs('.wb-panel .browser'))
      await page.keyboard.press('Tab')
      assert.ok(await focusIs('.wb-panel .dock-outputs .dock-toggle'))
      await page.keyboard.press('Escape')
      await hidden('.wb-panel')
      assert.equal(await focusIs('.composer-input'), true)
      await choose('.details-toggle')
      await checkDock()
      await click('.operate')
      await click('.wb-close')
      await hidden('.wb-panel')
      await inside(page, '.device-notice')
      await inside(page, '.send')
      assert.ok((await inside(page, '.thread')).height >= 90)
      await shot('-enabled')
      await click('.device-notice button')
      await hidden('.device-notice')
      if (width < 1100) await click('.cs-handle')
      await visible('.cs-panel')
      await page.keyboard.press(modKey('j'))
      if (width < 1100) await hidden('.cs-panel')
      else await visible('.cs-panel')
      await visible('.wb-panel')
      assert.equal(await focusIs('.wb-close'), true)
      await page.keyboard.press('Escape')
      await hidden('.wb-panel')
      assert.equal(await input.inputValue(), memo)
      await click('.show-workbench')
      await visible('.wb-close:focus')
      await hidden('.show-workbench')
      await page.keyboard.press('Escape')
      await visible('.show-workbench:focus')
      assert.equal(await input.inputValue(), memo)
    } else if (mode === 'archive') {
      await input.fill(memo)
      await openPanel()
      await output.locator('.dock-count').filter({ hasText: /^33$/ }).waitFor()
      assert.deepEqual(await output.locator('.filename').allInnerTexts(), [33, 32, 31, 30].map(n => '验收记录-' + n + '.docx'))
      assert.equal(await loc('.thread [data-turn="0"]').count(), 0, '旧消息应先折叠')
      await searchFiles()
      assert.equal(await output.locator('.wb-file').count(), 24)
      await output.locator('.more').click()
      assert.equal(await output.locator('.wb-file').count(), 33)
      await fileSearch.fill('验收记录-1.docx')
      await openFile('验收记录-1.docx', '/fixture/1.docx')
      await locate('.file-locate', 1)
      if (width >= 1280) {
        await fileSearch.press('Escape')
        await output.locator('button[aria-pressed=false]:focus').waitFor()
        assert.equal(await output.locator('.output-detail').count(), 0)
      }
      assert.equal(await output.locator('.wb-file').count(), 4)
      await openDirectory()
      assert.equal(await directory.locator('.topic').count(), 24)
      assert.deepEqual((await directory.locator('.topic-label').allInnerTexts()).slice(0, 3), ['核对第33批次。', '核对第32批次。', '核对第31批次。'])
      await directory.locator('.more').click()
      assert.equal(await directory.locator('.topic').count(), 33)
      await dirSearch.fill('QA-27')
      assert.match(await directory.locator('.topic-text small').innerText(), /待验收编号 QA-27/)
      await shot('-search')
      await locate('.topic', 0)
      await openDirectory()
      await dirSearch.clear()
      assert.equal(await directory.locator('.topic').count(), 24)
      await backToDock()
      assert.equal(await input.inputValue(), memo)
      assert.deepEqual(assets, [])
      await click('.wb-close')
    } else if (mode === 'long') {
      await bottom()
      await checkScrollNav(page)
      await page.evaluate(() => {
        const t = document.querySelector('.thread')
        t.scrollTop = (t.scrollHeight - t.clientHeight) / 2
      })
      await page.waitForFunction(() => document.querySelectorAll('.scroll-nav button:enabled').length === 2)
      await checkScrollNav(page)
      await shot('-middle')
      if (width >= 1280) {
        await click('.cs-collapse')
        await visible('.cs-handle')
        await checkScrollNav(page)
        await shot('-no-history')
        await click('.cs-handle')
        await visible('.cs-collapse')
        await choose('.details-toggle')
        await hidden('.wb-panel')
        await checkScrollNav(page)
        await shot('-no-details')
        await choose('.details-toggle')
        await visible('.wb-panel')
        await checkScrollNav(page)
      }

      await click('[aria-label="回到顶部"]')
      await page.waitForFunction(() => document.querySelector('.thread').scrollTop <= 2)
      const draft = (memo + '\n').repeat(10)
      await input.fill(draft)
      await page.waitForTimeout(250)
      assert.ok(await loc('.thread').evaluate(el => el.scrollTop <= 2), '手动向上阅读时被拉到底部')
      await click('[aria-label="回到最新"]')
      await bottom()
      const thread = await inside(page, '.thread')
      assert.ok(thread.height >= 90, '输入遮住消息区')
      await inside(page, '.send')
      await checkScrollNav(page)
      await shot('-typing')
      await choose('.gear-btn')
      await category('chat')
      const targets = await loc('.cp-item').evaluateAll(items => items.map(el => [
        el.getBoundingClientRect().height, parseFloat(getComputedStyle(el.querySelector('.cp-label')).fontSize),
      ]))
      assert.ok(targets.length && targets.every(([h, size]) => h >= 44 && size >= 14))
      await shot('-menu')
      await visible('.cp-input')
      await page.keyboard.press('Escape')
      await hidden('.cp-input')
      assert.equal(await input.inputValue(), draft)
    } else if (mode === 'blocked' || mode === 'reduced') {
      await checkDock()
      await input.fill(memo)
      release()
      assert.deepEqual(assets, [], '无需下载旧工具区的动画资源')
      assert.equal(await loc('.instrument,.owl-control').count(), 0)
      await input.press(modKey('k'))
      await visible('.cp-input')
      await page.keyboard.press('Escape')
      await hidden('.cp-input')
      assert.equal(await input.inputValue(), memo)
    } else if (mode === 'cloudModels') {
      assert.deepEqual(await panel.locator('footer button').allInnerTexts(), ['操作服务器'])
      assert.match(await panel.locator('.operate').getAttribute('title'), /OwlAgent 服务器/)
      assert.deepEqual(await environment.locator('.dock-name').allInnerTexts(), ['当前角色'])
      assert.equal(await panel.locator('.browser').count(), 0)
      await visible(journal)
      await click('.wb-close')
      await menu()
      assert.deepEqual(await loc('.workspace-actions [data-panel]').allInnerTexts(), ['模型配置'])
      assert.equal(await loc('.account-label').innerText(), '我的账号')
      assert.ok(await focusIs('.gear-btn'))
      await page.keyboard.press('ArrowDown')
      assert.ok(await focusIs('[data-panel=models]'))
      await page.keyboard.press('Enter')
      await visible('[data-sheet=model-manager]')
      await hidden('.workspace-actions')
      await page.keyboard.press('Escape')
      await hidden('[data-sheet=model-manager]')
      await hidden('.wb-panel')
    } else if (mode === 'cloud') {
      await menu()
      assert.equal(await loc('.role-chip,.notice-btn,.imp-exit-btn').count(), 0)
      await page.keyboard.press('Escape')
      await hidden(journal)
      await checkDock()
      assert.equal(await panel.locator('.host,.account-trigger,.workspace-shortcut').count(), 0)
      assert.equal(await panel.locator('.dock-btn.operate, .account-page .picker').count(), 0)
      assert.deepEqual(await environment.locator('.dock-name').allInnerTexts(), ['当前角色'])
      await dockRow(environment, '当前角色').click()
      await visible('.account-page')
      assert.equal(await loc('.account-page .picker').count(), 0)
      await page.keyboard.press('Escape')
      await hidden('.account-page')
      await checkServer()
      await hidden(journal)
    } else if (mode === 'changes') {
      await selectHistory()
      const files = taskDetail.locator('details').filter({ has: loc('summary').filter({ hasText: '文件改动' }) })
      const row = files.locator('.record')
      const summary = files.locator('summary')
      assert.equal(await row.isVisible(), false)
      await summary.press('Enter')
      await row.waitFor()
      assert.deepEqual(await row.locator('button').allInnerTexts(), ['对比', '还原'])
      const change = { target: '现场记录/核对清单.md', backup: 'fixture-backup' }
      assert.equal(await row.locator('p').innerText(), '编辑 · ' + change.target)
      await summary.press('Space')
      await row.waitFor({ state: 'hidden' })
      await summary.press('Enter')
      assert.match(await row.innerText(), /核对清单/)
      const action = name => row.getByRole('button', { name, exact: true })
      await action('对比').click()
      await loc('.diff-line').first().waitFor()
      assert.deepEqual(diffs, [change])
      assert.match(await loc('.diff-modal').innerText(), /二号车 还缺一次满载返航记录/)
      await page.keyboard.press('Escape')
      await hidden('.diff-modal')
      assert.deepEqual(reverts, [], '看差异不能还原文件')
      await action('还原').click()
      assert.deepEqual(await row.locator('button').allInnerTexts(), ['对比', '确认还原', '取消'])
      await action('取消').click()
      assert.deepEqual(await row.locator('button').allInnerTexts(), ['对比', '还原'])
      await action('还原').click()
      assert.deepEqual(reverts, [], '确认前不得发送还原请求')
      await action('确认还原').click()
      await action('已还原').waitFor()
      assert.equal(await action('已还原').isDisabled(), true)
      assert.deepEqual(reverts, [['POST', change]])
    } else if (mode === 'failure') {
      await visible('.workbench-head .review-flag')
      await visible('.shell-out.err')
      await selectHistory('含失败项')
      assert.match(await taskDetail.locator('p.issue').innerText(), /失败/)
      const runs = taskDetail.locator('details').filter({ has: loc('summary').filter({ hasText: '执行记录' }) })
      await runs.locator('summary').click()
      assert.match(await runs.locator('.record').innerText(), /退出码 1.*test-report/)
      assert.equal(await runs.locator('pre').innerText(), '缺少设备编号')
      await input.fill(memo)
      await review.click()
      assert.equal(await input.inputValue(), memo, '起草请求不能覆盖已有草稿')
      await input.clear()
      await review.click()
      await visible('.composer-input:focus')
      assert.match(await input.inputValue(), /整理机器人.*失败.*先不要修改文件/)
      await shot('-draft')
      await click('.workbench-head')
      await hidden('.workbench-body')
      assert.match(await loc('.workbench-head').innerText(), /失败/)
    } else if (mode === 'codeReply' || mode === 'imageReply') {
      await openPanel()
      await openDirectory()
      assert.equal(await directory.locator('.snippet').innerText(), '查看完整回复')
      await directory.getByRole('button', { name: '复制全文' }).click()
      await page.waitForFunction(() => window.__workspaceCopies.length === 1)
      const copy = await page.evaluate(() => window.__workspaceCopies[0])
      if (mode === 'codeReply') assert.equal(copy, 'const checked = true;')
      else assert.deepEqual(copy, { pngSize: Buffer.from(messages[3].images[0].split(',')[1], 'base64').length })
      await locate('.dock-directory .snippet', 3)
      const records = directory.locator('details.records')
      // 窄屏定位后抽屉会关闭，再次打开时要重新展开引用。
      const openRecords = async () => {
        await openDirectory()
        if (!await records.evaluate(el => el.open)) await records.locator('summary').click()
      }
      await openRecords()
      assert.deepEqual(await records.locator('p').allInnerTexts(), [...sources.map(s => s.ref), '技能 · 核对资料'])
      await locate('.records button:has-text("查看最近引用的回复")', mode === 'codeReply' ? 1 : 3)
      await openRecords()
      await locate('.records button:has-text("查看最近使用技能的回复")', mode === 'codeReply' ? 3 : 1)
    } else if (mode === 'confirm') {
      await checkDock()
      await input.fill('整理设备记录')
      await click('.send')
      const live = dockRow(tasks, '整理设备记录')
      await live.locator('.dock-meta').filter({ hasText: /^执行中$/ }).waitFor()
      await live.click()
      await taskDetail.getByRole('button', { name: '定位原文' }).click()
      await visible('.thread [data-turn="3"]:focus')
      assert.equal(await taskDetail.getByRole('button', { name: '去确认' }).count(), 0)
      release()
      await visible('.confirm-card')
      await live.locator('.dock-meta').filter({ hasText: /^待确认$/ }).waitFor()
      assert.equal(await live.getAttribute('aria-expanded'), 'true')
      const confirm = taskDetail.getByRole('button', { name: '去确认' })
      await confirm.click()
      await visible('.confirm-card:focus')
      await confirm.click()
      await visible('.confirm-card:focus')
      await inside(page, '.confirm-card')
      assert.equal(requests, 1, '定位不能授权或再次发送')
    } else {
      if (width >= 1280) {
        const aside = await inside(page, '.wb-panel')
        const side = await inside(page, '.cs-panel')
        const composer = await inside(page, '.composer')
        assert.ok(aside.width <= width * .24 && composer.x + composer.width <= aside.x && composer.x >= side.x + side.width)
        await shot()
        await choose('.gear-btn')
        await visible('.settings-dialog')
        await page.keyboard.press('Escape')
        await hidden('.settings-dialog')
        assert.equal(await loc('.wb-panel').isVisible(), true, 'Esc 不应同时关闭详情')
      } else {
        assert.deepEqual(assets, [])
        await shot()
        await choose('.details-toggle')
      }
      const toggle = async (head, body) => {
        const before = await loc(body).isVisible()
        await click(head)
        await (before ? hidden(body) : visible(body))
        await click(head)
        await (before ? visible(body) : hidden(body))
      }
      await inside(page, '.wb-panel')
      assert.deepEqual(assets, [], '仅打开工作台不应下载动效')
      await checkDock()
      assert.equal(await panel.locator('.dock-toggle[aria-expanded=true]').count(), 4)
      await environment.locator('.dock-toggle').press('Space')
      await hidden('.wb-panel .operate')
      await visible(journal)
      await visible('.wb-directory')
      await environment.locator('.dock-toggle').press('Enter')
      await visible('.wb-panel .operate')
      await dockRow(environment, '当前角色').getByText('首席品牌官', { exact: true }).waitFor()
      assert.equal(await dockRow(environment, '知识库').locator('.dock-meta').innerText(), '本次对话引用 · 2')
      assert.equal(await dockRow(environment, '记忆').locator('.dock-meta').innerText(), '本次对话引用 · 18')
      const checkEvidence = async () => {
        await openDirectory()
        const evidence = directory.locator('details.records')
        assert.equal(await evidence.locator('summary').innerText(), '引用与记忆')
        await evidence.locator('summary').press('Enter')
        await evidence.locator('p').first().waitFor()
        assert.deepEqual(await evidence.locator('p').allInnerTexts(), sources.map(s => s.ref))
        assert.deepEqual(await evidence.locator('h4').allInnerTexts(), ['引用来源', '长期记忆'])
      }
      await checkEvidence()
      await directory.getByRole('button', { name: '复制全文' }).click()
      await page.waitForFunction(() => window.__workspaceCopies.length === 1)
      const copy = await page.evaluate(() => window.__workspaceCopies[0])
      const answer = messages[1].content.replace(/<think>.*?<\/think>/s, '').replaceAll('**', '')
      assert.equal(copy.replace(/\n+/g, '\n'), answer.replace(/\n+/g, '\n'), '只复制完整可见回复，不含折叠思考和 Markdown 标记')
      if (mode === 'task') {
        await locate('.dock-directory .records .dock-action', 1)
        await backToDock()
        for (const [label, key] of [['当前角色', 'profiles'], ['知识库', 'knowledge'], ['指令', 'skills'], ['记忆', 'memory']]) {
          await dockRow(environment, label).click()
          if (key === 'knowledge' || key === 'memory') {
            const refs = environment.locator('.references')
            await refs.waitFor()
            assert.equal(await refs.locator('.reference').count(), key === 'knowledge' ? 2 : 4)
            if (key === 'memory') {
              await refs.getByRole('button', { name: '显示更多' }).click()
              assert.equal(await refs.locator('.reference').count(), 14)
            }
            assert.equal(await refs.locator('.ref-content').first().innerText(), sources[key === 'knowledge' ? 0 : 2].ref)
            await refs.getByRole('button', { name: key === 'knowledge' ? '管理资料与检索内容' : '查看和编辑长期记忆' }).click()
          }
          const sheet = '[data-sheet=' + key + ']'
          await visible(sheet)
          assert.equal(await panel.isVisible(), width >= 1280)
          await page.keyboard.press('Escape')
          await hidden(sheet)
          await openPanel()
        }
        const folder = dockRow(environment, '所在目录')
        assert.equal(await folder.locator('.dock-meta').innerText(), '复测')
        await folder.click()
        assert.equal(await environment.locator('code').innerText(), '现场记录/复测')
        await environment.getByRole('button', { name: '复制目录路径' }).click()
        await environment.getByText('已复制', { exact: true }).waitFor()
        assert.deepEqual(await page.evaluate(() => window.__workspaceCopies), [copy, '现场记录/复测'])
        await folder.click()
        await checkServer()
        await selectHistory()
        assert.equal(await tasks.locator('select').count(), 0)
        assert.deepEqual(await taskDetail.locator('.steps li').allInnerTexts(), task.codingPlan.map(step => '完成 · ' + step.text))
        assert.match(await taskDetail.innerText(), /计划 3\/3 步/)
        const commands = taskDetail.locator('details').filter({ has: loc('summary').filter({ hasText: '执行记录' }) })
        await commands.locator('summary').click()
        assert.match(await commands.locator('.record').innerText(), /成功.*test-report/)
        assert.equal(await commands.locator('pre').innerText(), task.shellRuns[0].out)
        await commands.locator('summary').click()
        assert.ok(await taskDetail.locator('.steps li').first().isVisible(), '折叠执行记录不能收起计划')
        await shot('-details')
        await checkEvidence()
        await backToDock()
        await searchFiles()
        await fileSearch.fill('没有这个文件')
        assert.equal(await output.locator('.wb-file').count(), 0)
        assert.match(await output.locator('.empty').innerText(), /没有匹配/)
        await fileSearch.fill('交接清单.DOCX')
        await openFile('试运行交接清单.docx', '/fixture/handover.docx')
        for (const selector of ['.file-download', '.doc-card']) {
          assert.equal(await loc(selector).count(), 1)
          assert.equal(await loc(selector).getAttribute('href'), '/fixture/handover.docx')
        }
        await shot('-files')
        await locate('.file-locate', 1)
      } else {
        const snippet = await directory.locator('.snippet').innerText()
        assert.match(snippet, /MiniMax-M4/)
        assert.doesNotMatch(snippet, /think|已核对当前模型设置/)
        await locate('.snippet', 1)
      }
      await openDirectory()
      await dirSearch.fill('没有这个问题')
      assert.equal(await directory.locator('.topic').count(), 0)
      assert.equal(await directory.locator('.dock-empty').innerText(), '没有匹配的提问或回答')
      await dirSearch.fill(mode === 'task' ? memo : '已核对当前模型设置')
      assert.equal(await directory.locator('.topic').count(), 0, '不应索引隐藏思考')
      await dirSearch.fill(mode === 'task' ? '满载返航' : 'minimax')
      assert.match(await directory.locator('.topic-text small').innerText(), mode === 'task' ? /满载返航/ : /MiniMax-M4/)
      assert.equal(await directory.locator('.topic-label').innerText(), messages[0].content)
      await locate('.topic', 0)
      await backToDock()
      if (width >= 1280) {
        await page.keyboard.press(modKey('j'))
        await hidden('.wb-panel')
        await choose('.details-toggle')
        await checkDock()
        await menu()
        assert.equal(await loc('.workspace-actions [data-panel]').count(), 4)
        await page.keyboard.press('Escape')
        await hidden('.workspace-actions')
        assert.equal(assets.filter(url => url.includes('/compass-')).length, 0)
      } else {
        await click('.wb-close')
        await hidden('.wb-panel')
      }
      if (mode === 'task') {
        assert.equal(await loc('.workbench-body').isVisible(), false)
        await click('.workbench-head')
        await toggle('.command-log summary', '.shell-card')
        await click('.command-log summary')
        // 窄屏下整行中心是“复制”，点命令正文才会展开输出。
        await toggle('.shell-cmd-text', '.shell-out')
        await click('.workbench-head')
        await toggle('.tool-collapsed', '.tool-expanded-body')
      }
      await toggle('.think-head', '.think-body')
      await toggle('.src-head', '.src-body')
      await click('.src-mem summary')
      assert.equal(await loc('.src-mem li').count(), 18)
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
      await inside(page, '.src-mem summary')
      if (width === 320) await shot('-memory')
      await click('.src-mem summary')
      await click('.src-head')
      await shot('-sources')
    }
    await inside(page, '.send')
    if (mode === 'menu') {
      const aligned = await page.evaluate(() => {
        const inner = document.querySelector('.thread-inner')
        const style = getComputedStyle(inner)
        const thread = inner.getBoundingClientRect()
        const composer = document.querySelector('.composer').getBoundingClientRect()
        return Math.abs(thread.left + parseFloat(style.paddingLeft) - composer.left) <= 1 &&
          Math.abs(thread.right - parseFloat(style.paddingRight) - composer.right) <= 1
      })
      assert.ok(aligned, '显示或隐藏系统滚动条时，正文左右边缘都要和输入框对齐')
    }
    assert.deepEqual(await page.evaluate(() =>
      [...document.querySelectorAll('html,.topbar,.thread,.composer,.wb-panel,.composer-row,.bubble,.cp-panel')]
        .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => [el.className, el.scrollWidth, el.clientWidth])), [])
    assert.equal(starts, 1)
    assert.equal(requests, mode === 'queue' ? 2 : ['confirm', 'switch'].includes(mode) ? 1 : 0)
    assert.deepEqual(errors, [])
    console.log(JSON.stringify({ name, assets, ok: true }))
    await shot('-end')
  } catch (error) {
    console.error(name, error, errors)
    await shot('-failure')
    process.exitCode = 1
  } finally {
    release()
    await page.close()
  }
}

const browser = await chromium.launch({ executablePath: process.env.OWLAGENT_TEST_CHROME || undefined })
try {
  console.log('Chromium', browser.version())
  for (const [w, h, mode] of [
    [1440,900,'downloads'], [390,844,'downloads'], [320,568,'downloads'],
    [1366,840,'references'], [390,844,'references'], [320,640,'references'],
    [1366,638,'longNames'], [640,300,'longNames'], [568,320,'longNames'], [390,844,'longNames'], [320,540,'longNames'],
    [1440,900,'settingsUpdate'], [390,844,'settingsUpdate'], [1440,900,'settingsNetwork'], [320,640,'settingsNetwork'],
    [1440,900,'toolsJobs'], [390,844,'toolsJobs'], [1440,900,'toolsPlugins'], [390,844,'toolsPlugins'],
    [1440,960,'tools'], [1366,840,'tools'], [390,844,'tools'], [568,320,'tools'], [320,640,'tools'],
    [1440,900,'toolsCloud'], [390,844,'toolsCloud'],
    [1440,900,'startRetry'], [1440,900,'saveModel'], [390,844,'saveModel'],
    [1440,900,'homeMenu'], [390,844,'homeMenu'], [1152,768,'homeMenu'],
    [320,640,'reading'], [390,844,'reading'], [568,320,'reading'], [768,1024,'reading'], [1366,840,'reading'],
    [1640,920,'dense'], [1366,840,'dense'], [390,844,'dense'], [320,640,'dense'],
    [1440,900,'accountAdmin'], [390,844,'accountAdmin'], [1440,900,'accountUser'],
    [320,640,'accountUser'], [568,320,'accountRetry'], [390,844,'accountUser'],
    [1440,900,'backupFlow'], [390,844,'backupFlow'], [320,640,'backupFlow'],
    [1440,900,'prefs'], [390,844,'prefs'], [320,640,'prefs'], [568,320,'prefs'],
    [768,1024,'prefs'], [1366,840,'limited'], [1440,900,'resize'],
    [1366,840,'incomplete'], [390,844,'queue'], [1440,900,'delegates'], [320,568,'delegates'],
    [1440,900,'menu'], [1152,768,'menu'], [390,844,'menu'], [320,640,'menu'], [568,320,'menu'],
    [1366,840,'switch'], [390,844,'drawer'], [568,320,'drawer'], [1279,768,'drawer'],
    [1440,900,'task'], [1366,840,'short'], [390,844,'task'], [320,640,'short'], [320,568,'task'],
    [1366,840,'codeReply'], [390,844,'imageReply'],
    [1366,840,'archive'], [320,640,'archive'],
    [1707,940,'long'], [1366,840,'long'], [768,1024,'long'], [568,320,'long'], [390,844,'long'], [320,640,'long'], [1280,768,'failure'], [1366,840,'confirm'],
    [1440,900,'parts'], [390,844,'parts'], [320,640,'parts'],
    [1366,840,'changes'], [1366,840,'cloud'], [1366,840,'cloudModels'], [1366,840,'reduced'], [1366,840,'blocked'],
  ].filter(([w, , mode]) => !only.length || only.includes(mode) || only.includes(mode + '-' + w))) await check(browser, w, h, mode)
} finally {
  await browser.close()
}

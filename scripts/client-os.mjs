// 界面截图核对时冒充哪个系统的浏览器：OWLAGENT_TEST_OS=windows|linux|mac|macapp，缺省用本机的。
// 再加 OWLAGENT_TEST_FORCED=1 就是 Windows 的「对比度主题」：底色和阴影全被抹掉。
// 同一套界面在三个系统上只有字体、快捷键写法和 Mac 窗口的标题栏不同，换个身份就能在一台电脑上都看一遍。
const CLIENTS = {
  windows: { platform: 'Win32', agent: 'Windows NT 10.0; Win64; x64' },
  linux: { platform: 'Linux x86_64', agent: 'X11; Linux x86_64' },
  mac: { platform: 'MacIntel', agent: 'Macintosh; Intel Mac OS X 10_15_7' },
  macapp: { platform: 'MacIntel', agent: 'Macintosh; Intel Mac OS X 10_15_7', suffix: ' OwlAgentMac/0' },
}

// Playwright 的 ControlOrMeta 看的是测试机。模拟另一种系统时要跟着页面走，
// 否则 Windows 上给 Mac 的输入框发 Ctrl+K，页面会把它留给文字编辑。
export function modKey(key = '', name = process.env.OWLAGENT_TEST_OS) {
  const modifier = !name ? 'ControlOrMeta' : CLIENTS[name]?.platform === 'MacIntel' ? 'Meta' : 'Control'
  return key ? modifier + '+' + key : modifier
}

/** 每开一个页面就调一次，要在 goto 之前。 */
export async function actAs(page, name = process.env.OWLAGENT_TEST_OS) {
  if (process.env.OWLAGENT_TEST_FORCED) await page.emulateMedia({ forcedColors: 'active' })
  if (!name) return
  const client = CLIENTS[name]
  if (!client) throw new Error('OWLAGENT_TEST_OS 只能是 ' + Object.keys(CLIENTS).join(' / '))
  await page.addInitScript(({ platform, agent, suffix }) => {
    const userAgent = navigator.userAgent.replace(/\([^)]*\)/, '(' + agent + ')') + (suffix || '')
    Object.defineProperties(navigator, { platform: { get: () => platform }, userAgent: { get: () => userAgent } })
  }, client)
}

import { commandScore, recentCommands, searchCommands, type Command } from '../components/command';

// 设置搜索只读取固定菜单词条，不读取输入框、服务响应或账号数据。
export const settingsPages = [
  { id: 'display', name: '外观与阅读', icon: 'palette' },
  { id: 'voice', name: '语音与朗读', icon: 'voice' },
  { id: 'keys', name: '快捷键', icon: 'command' },
  { id: 'network', name: '网络连接', icon: 'browser', admin: true },
  { id: 'backup', name: '数据与备份', icon: 'files', admin: true },
  { id: 'system', name: '系统与版本', icon: 'models' },
] as const;

export type SettingsPage = typeof settingsPages[number]['id'];
interface Entry {
  id: string;
  terms: string;
  admin?: boolean;
}

const entries: Record<SettingsPage, Entry[]> = {
  display: [
    { id: 'theme', terms: '使用体验 settings shezhi waiguan 外观设置 浅色 深色 跟随系统 主题 夜间 黑色 白色 配色 外观 明暗 theme light dark night mode system colors colour scheme 介面主題 外觀設定 淺色 跟隨系統 夜間模式 主題 顏色' },
    { id: 'language', terms: '语言 語言 简体中文 繁體中文 繁体 英语 英文 yuyan locale language chinese english traditional simplified 簡體中文 中文繁體 語系 英語 台灣 臺灣 正體中文' },
    { id: 'motion', terms: '动画 动效 减少动态效果 过渡 animations reduced motion transitions effects 動畫 動態效果 減少動態效果 過場動畫' },
    { id: 'size', terms: '阅读字号 zihao ziti font 字体大小 小字 更小 较小 缩小 大字 放大 标准 12 14 16 18 reading font size text smaller small standard large zoom 閱讀字級 字型大小 字體 文字大小 字號 縮小 變小 標準 較小' },
    { id: 'density', terms: '紧凑模式 间距 舒适 排版 compact comfortable message spacing density layout 緊湊模式 訊息間距 舒適' },
  ],
  voice: [
    { id: 'speech', terms: '朗读语音 自动朗读 语音合成 嗓音 语速 试听 音量 音调 TTS voice read aloud auto speech synthesis speed playback volume pitch preview 朗讀語音 自動朗讀 語音合成 語速 試聽 音調' },
    { id: 'mic', terms: '麦克风语音输入 录音 语音识别 听写 microphone voice input recording dictation recognition 麥克風 語音輸入 錄音 語音辨識 聽寫' },
  ],
  keys: [{ id: 'keys', terms: '键盘快捷键 快捷方式 发送 换行 新建对话 设置搜索 对话工作台 对话记录 Alt+N Ctrl+J Ctrl+K Ctrl+B ⌘J ⌘K ⌘B ⇧⌘O Esc Enter keyboard shortcuts send new line new chat settings search workspace history key bindings 快速鍵 鍵盤快速鍵 快捷鍵 傳送 換行 新對話 搜尋設定 對話工作台 對話紀錄' }],
  network: [
    { id: 'proxy', terms: '网络代理 代理地址 地址 proxy address url network proxy 網路代理 位址 代理伺服器' },
    { id: 'vpn', terms: 'VPN 直连 节点 二维码 连接 vless direct node qr code connection vless vpn 直連 節點 連線 二維碼' },
  ],
  backup: [
    { id: 'backup', terms: '一键备份 数据导出 下载备份 数据 download export one click backup data 一鍵備份 匯出資料 下載備份' },
    { id: 'restore', terms: '一键恢复 还原 恢复备份 导入备份 导入 restore import archive zip data 一鍵還原 還原備份 恢復備份 匯入備份' },
    { id: 'schedule', terms: '每日自动备份 每天备份 定时 自动备份开关 daily automatic scheduled backups every day 每日自動備份 每天備份 定時備份 排程備份' },
    { id: 'time', terms: '备份时间 备份小时 时刻 backup time hour 備份時間 備份小時 時刻' },
    { id: 'minute', terms: '备份分钟 backup minute 備份分鐘' },
    { id: 'single', terms: '唯一备份 仅留最新一份 keep only latest single copy newest 唯一備份 僅保留最新一份' },
    { id: 'keep', terms: '保留份数 保留数量 retention count how many copies to keep 保留份數 保留數量' },
    { id: 'reminder', terms: '备份提醒 提醒天数 超期 reminder days overdue 備份提醒 提醒天數' },
    { id: 'directory', terms: '备份目录 保存目录 路径 位置 directory folder location path save 備份目錄 儲存目錄 備份路徑 備份資料夾' },
    { id: 'run', terms: '立即备份 手动备份 manual back up now run create 立即備份 手動備份' },
    { id: 'files', terms: '备份文件 文件列表 旧备份 修复备份 删除备份 files list older repair delete 備份檔案 檔案清單 修復備份 刪除備份' },
    { id: 'password', terms: '备份口令 设置口令 清除口令 加密 密钥 密码 passphrase password encryption key protect clear 備份密碼 備份口令 設定口令 金鑰 加密密碼' },
  ],
  system: [
    { id: 'access', terms: '运行环境 本机 远程访问 服务器 部署 桌面 云端 runtime environment local remote access server deployment desktop cloud 執行環境 本機 遠端存取 伺服器 雲端' },
    { id: 'startup', terms: '开机自启 自动启动 Windows 启动项 登录 Mac Linux 登录项 startup auto start launch at login boot autostart 開機自動啟動 開機啟動 登入項目 自動啟動 啟動項目', admin: true },
    { id: 'about', terms: '关于 OwlAgent 版本 数据目录 磁盘 空间 about version data directory disk space storage 關於 資料目錄 磁碟空間' },
    { id: 'update', terms: '检查更新 升级 下载 check for updates upgrade download package 檢查更新 升級 下載 更新版本', admin: true },
    { id: 'token', terms: '自动检查更新 每日自动检查更新 匿名更新 更新源令牌 令牌 token update source token credential automatic daily update check 自動檢查更新 更新來源 權杖 存取權杖', admin: true },
  ],
};

// 三种界面语言的分类名均可检索。切换语言时保留原始标识和已输入的搜索条件。
const traditionalNames: Record<SettingsSection, string> = {
  display: '外觀與閱讀', voice: '語音與朗讀', keys: '快速鍵',
  network: '網路連線', backup: '資料與備份', system: '系統與版本',
  assistant: '模型與助手', chat: '對話與協作', library: '知識與記憶',
  creation: '創作與檔案', analytics: '資料分析', automation: '任務與流程',
  connections: '通道與閘道器', extensions: '外掛與服務', accounts: '帳號與權限',
};
const englishNames: Record<SettingsSection, string> = {
  display: 'appearance and reading', voice: 'voice and read aloud', keys: 'keyboard shortcuts',
  network: 'network', backup: 'data and backups', system: 'system and version',
  assistant: 'models and assistants', chat: 'chat and collaboration', library: 'knowledge and memory',
  creation: 'creative tools and files', analytics: 'data analysis', automation: 'tasks and workflows',
  connections: 'channels and gateways', extensions: 'plugins and services', accounts: 'accounts and permissions',
};
function normalized(value: string) { return value.toLowerCase().replace(/&/g, ' and ').replace(/\s+/g, ' ').trim(); }

export function searchSettings(query: string, admin: boolean) {
  const words = normalized(query).split(' ');
  const terms = (page: typeof settingsPages[number]) => page.name + ' ' + traditionalNames[page.id] + ' ' + englishNames[page.id];
  const named = (page: typeof settingsPages[number]) => words.every(word => terms(page).includes(word));
  const found = settingsPages.flatMap(page => {
    if ('admin' in page && page.admin && !admin) return [];
    const hit = entries[page.id].find(entry => {
      if (entry.admin && !admin) return false;
      const text = terms(page) + ' ' + entry.terms.toLowerCase();
      return words.every(word => text.includes(word));
    });
    return hit ? [{ ...page, anchor: hit.id }] : [];
  });
  // 分类名里就有这个词的排前面：搜「系统」要先到「系统与版本」，不是主题里的「跟随系统」。
  return found.sort((a, b) => Number(named(b)) - Number(named(a)));
}

// 一个功能只归属一个分类。首层菜单保留高频直达入口，设置中按使用场景排列。
const navigation = [
  { title: '个人偏好', pages: ['display', 'voice', 'keys'] },
  { title: '工作空间', pages: ['assistant', 'chat', 'library', 'creation', 'analytics'] },
  { title: '自动化与连接', pages: ['automation', 'connections', 'extensions', 'network'] },
  { title: '系统管理', pages: ['accounts', 'backup', 'system'] },
] as const;
export type SettingsSection = typeof navigation[number]['pages'][number];
const toolPages = {
  assistant: ['模型与助手', 'models'],
  chat: ['对话与协作', 'chat'],
  library: ['知识与记忆', 'book'],
  creation: ['创作与文件', 'studio'],
  analytics: ['数据分析', 'chart'],
  automation: ['任务与流程', 'clock'],
  connections: ['通道与网关', 'channel'],
  extensions: ['插件与服务', 'plugin'],
  accounts: ['账号与权限', 'users'],
} satisfies Record<Exclude<SettingsSection, SettingsPage>, [string, string]>;

export interface SettingsItem {
  id: SettingsSection | 'recent' | 'results';
  name: string;
  icon: string;
  anchor?: string;
  actions: Command[];
}
interface Section { title: string; items: SettingsItem[] }

// 分类检索与侧栏共用展示顺序。没有显式优先级的项保留注册顺序。
const priority = ['models', 'expert', 'profiles', 'skills', 'knowledge', 'folderkb', 'materials', 'memory',
  'conversation', 'groupchat', 'studio', 'brandStyle', 'act:account', 'users'];
function rank(c: Command) {
  const i = priority.indexOf(c.key);
  return i < 0 ? priority.length : i;
}

export function settingsNavigation(query: string, commands: Command[], canConfigure: boolean,
  admin: boolean, recentKeys: string[]): Section[] {
  const term = query.trim();
  const controls = canConfigure ? searchSettings(term, admin) : [];
  const available = commands.filter(c => c.key !== 'settings');
  const actionsFor = (id: string) => available.filter(c => c.group === id).sort((a, b) => rank(a) - rank(b));
  if (term) {
    // 输入完整分类名时保留整组和原顺序。回车进入分类，不能误执行第一项。
    for (const [key, [name, icon]] of Object.entries(toolPages)) {
      const id = key as keyof typeof toolPages;
      if (![name, traditionalNames[id]].includes(term.replace(/\s+/g, '')) && englishNames[id] !== normalized(term)) continue;
      const actions = actionsFor(id);
      if (actions.length) return [{ title: '搜索结果', items: [{ id, name, icon, actions }] }];
    }
    const items: SettingsItem[] = controls.map(page => ({ ...page, actions: [] }));
    const actions = searchCommands(term, available);
    if (actions.length) {
      // 明确的功能名优先，模糊匹配不能挤掉精确定位的设置项。
      const score = commandScore(term, actions[0]);
      const first = score >= 800 || (score > 600 && items.every(item => item.id === 'keys'));
      items.splice(first ? 0 : items.length, 0, { id: 'results', name: '功能与操作', icon: 'command', actions });
    }
    return [{ title: '搜索结果', items }];
  }
  const groups: Section[] = [];
  const recent = recentCommands(available.filter(c => !c.key.startsWith('act:')), recentKeys).slice(0, 6);
  if (recent.length) groups.push({ title: '', items: [{ id: 'recent', name: '最近使用', icon: 'history', actions: recent }] });
  for (const group of navigation) {
    const items: SettingsItem[] = [];
    for (const id of group.pages) {
      const actions = actionsFor(id);
      const form = controls.find(p => p.id === id);
      if (form) items.push({ ...form, actions });
      else if (actions.length && id in toolPages) {
        const [name, icon] = toolPages[id as keyof typeof toolPages];
        items.push({ id, name, icon, actions });
      }
      // 没有系统设置权限也可以按独立授权查看日志。
      else if (actions.length && id === 'system') items.push({ id, name: '运行日志', icon: 'logs', actions });
    }
    if (items.length) groups.push({ title: group.title, items });
  }
  return groups;
}

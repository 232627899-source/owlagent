import { defineStore } from 'pinia';
import { setUiLocale, uiLocale, type LocaleCode } from '../i18n/ui';
import { makeVoiceScope, makeUserScope, scopedKey, pickAutoSpeak, pickVoiceInput } from '../utils/voicescope';

export const readingSizes = [
  { value: 12, label: '更小' },
  { value: 14, label: '较小' },
  { value: 16, label: '标准' },
  { value: 18, label: '大字' },
] as const;
type ReadingSize = typeof readingSizes[number]['value'];

function savedReadingSize(): ReadingSize {
  const value = localStorage.getItem(LS.readingSize);
  if (value === null) return localStorage.getItem('owlagent.largeText') === '1' ? 18 : 16;
  return readingSizes.find(size => String(size.value) === value)?.value ?? 16;
}

export type ThemeMode = 'dark' | 'light';
/** 用户选的是哪一档。auto＝跟随系统，系统切换深浅色时界面跟着变。 */
export type ThemeChoice = ThemeMode | 'auto';

/** 没选过时，三个系统都用浅色（用户 2026-08-17 定，2026-12-24 重申）。「跟随系统」要用户自己选。index.html 里有同一条。 */
export function pickTheme(saved: string | null): ThemeChoice {
  return saved === 'dark' || saved === 'light' || saved === 'auto' ? saved : 'light';
}
export type { LocaleCode } from '../i18n/ui';

const LS = {
  theme: 'owlagent.theme',
  reduceMotion: 'owlagent.reduceMotion',
  compact: 'owlagent.compact',
  readingSize: 'owlagent.readingSize',
  classicView: 'owlagent.classicView',
  voiceName: 'owlagent.voiceName',
  voiceRate: 'owlagent.voiceRate',
  voicePitch: 'owlagent.voicePitch',
  voiceVolume: 'owlagent.voiceVolume',
  speakEngine: 'owlagent.speakEngine',
  localVoiceName: 'owlagent.localVoiceName',
  modelVoiceId: 'owlagent.modelVoiceId',
  edgeVoiceName: 'owlagent.edgeVoiceName',
  voiceInput: 'owlagent.voiceInput',
  autoSpeak: 'owlagent.autoSpeak',
  minimalMode: 'owlagent.minimalMode',
  clonedVoices: 'owlagent.clonedVoices',
};

/**
 * 朗读引擎四档：
 *   'model'  —— **配置的语音合成大模型**（云端，真人级最自然，需配模型）；没配/失败自动退回浏览器嗓音。
 *   'local'  —— **本地语音合成**（本地多模态 Kokoro-82M，纯 CPU 离线、免费、不出网）；没装模型自动退回浏览器嗓音。
 *   'edge'   —— **微软在线嗓音**（微软 Edge「大声朗读」神经嗓音，免费、无需密钥、需联网；用户 2026-07-08）；
 *              合成失败/网络到不了微软自动退回浏览器嗓音。
 *   'browser'—— **浏览器内置嗓音**（最快、机械音、本机零额度；Chrome 网页里只有 3 个系统嗓音，是浏览器硬限制）。
 * 出厂默认 'edge'（用户 2026-07-08：默认就用微软在线嗓音，几百个真实神经嗓音、免费无需配置，新用户一上来就自然；
 *   合成失败/网络到不了微软会秒退回浏览器嗓音兜底）。只影响从没选过引擎的新用户，老用户各自选过的分毫不动。
 */
export type SpeakEngine = 'model' | 'local' | 'edge' | 'browser';

/** 朗读参数取值范围（与 SpeechSynthesisUtterance 一致）。越界值一律夹回区间，避免引擎异常。 */
export const VOICE_LIMITS = {
  rate: { min: 0.5, max: 2, def: 1 },
  pitch: { min: 0, max: 2, def: 1 },
  volume: { min: 0, max: 1, def: 1 },
};

/** 克隆音色记录：id＝平台音色 ID（朗读/试听时直接当 voice_id 用），label＝面板里显示的名字。 */
export interface ClonedVoice {
  id: string;
  label: string;
}

/** 读 localStorage 里的克隆音色列表：缺失/坏 JSON/非数组一律回退空列表，绝不让坏数据炸面板。 */
function readClonedVoices(): ClonedVoice[] {
  try {
    const raw = localStorage.getItem(LS.clonedVoices);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((v) => v && typeof v.id === 'string' && v.id.trim() !== '')
      .map((v) => ({ id: String(v.id), label: typeof v.label === 'string' && v.label ? v.label : String(v.id) }));
  } catch {
    return [];
  }
}

/** 读 localStorage 里的数值偏好：缺失或非法（NaN）回退默认值，并夹到合法区间。 */
function readNum(key: string, lim: { min: number; max: number; def: number }): number {
  const raw = localStorage.getItem(key);
  if (raw === null) return lim.def;
  const n = Number(raw);
  if (!Number.isFinite(n)) return lim.def;
  return Math.min(lim.max, Math.max(lim.min, n));
}

// 低线程数设备首次打开默认减少动效，给界面和本机服务留出 CPU。用户选择始终优先，不自动写入偏好。
export function pickReduceMotion(saved: string | null, osReduce: boolean, threads = 0): boolean {
  if (saved === '1') return true;
  if (saved === '0') return false;
  return osReduce || (threads > 0 && threads <= 4);
}

/** 系统现在是不是深色。环境不支持 matchMedia 时按浅色。 */
function systemPrefersDark(): boolean {
  try {
    return typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  } catch {
    return false;
  }
}

/** 取系统"减少动态效果"无障碍偏好；环境不支持 matchMedia 时按"不减少"兜底。 */
function osPrefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** 全局前端状态：主题、语言、减少动效、经典/高级视图。其余（当前角色/模型/登录态）后续接入。 */
export const useAppStore = defineStore('app', {
  state: () => ({
    // 选的哪一档（浅色 / 深色 / 跟随系统）。真正显示成什么看下面的 theme。
    themeChoice: pickTheme(localStorage.getItem(LS.theme)),
    systemDark: systemPrefersDark(),
    reduceMotion: pickReduceMotion(localStorage.getItem(LS.reduceMotion), osPrefersReducedMotion(), globalThis.navigator?.hardwareConcurrency),
    // 用户自己选了「减少」。上面那项还包括按线程数自动减少的，那种只停首页装饰，不压全站动画。
    reduceMotionChosen: localStorage.getItem(LS.reduceMotion) === '1',
    compact: localStorage.getItem(LS.compact) === '1',
    readingSize: savedReadingSize(),
    classicView: localStorage.getItem(LS.classicView) === '1',
    // 语音朗读偏好（模块20）：嗓音名（空＝跟随系统自动挑中文嗓音）+ 语速/音调/音量。
    voiceName: localStorage.getItem(LS.voiceName) || '',
    voiceRate: readNum(LS.voiceRate, VOICE_LIMITS.rate),
    voicePitch: readNum(LS.voicePitch, VOICE_LIMITS.pitch),
    voiceVolume: readNum(LS.voiceVolume, VOICE_LIMITS.volume),
    // 朗读引擎选择：出厂默认 'edge'＝微软在线嗓音（免费·联网·几百个真实神经嗓音，用户 2026-07-08 起把它设为默认，
    // 让没配过语音大模型的新用户一上来就能听到自然嗓音；连不通会秒退回浏览器嗓音兜底）；'model'＝语音合成大模型；
    // 'local'＝本地语音合成；'browser'＝浏览器内置嗓音。老用户各自选过的引擎存在本机、分毫不动，这个默认只影响从没选过的新用户。
    speakEngine: ((): SpeakEngine => {
      const v = localStorage.getItem(LS.speakEngine);
      return v === 'model' || v === 'local' || v === 'edge' || v === 'browser' ? v : 'edge';
    })(),
    // 本地语音合成（Kokoro-82M）选中的内置音色名（空＝用服务端默认音色 zf_001）。
    localVoiceName: localStorage.getItem(LS.localVoiceName) || '',
    // 语音合成大模型选中的朗读音色 ID（用户 2026-07-03：大模型档也要像本地/浏览器那样能选音色；空＝跟随模型/服务商默认）。
    modelVoiceId: localStorage.getItem(LS.modelVoiceId) || '',
    // 微软在线嗓音选中的 Edge 神经嗓音 ShortName（用户 2026-07-08；空＝晓晓 zh-CN-XiaoxiaoNeural）。
    edgeVoiceName: localStorage.getItem(LS.edgeVoiceName) || '',
    // 麦克风语音输入开关（用户 2026-07-03）：出厂默认关闭；开启后对话输入框才显示麦克风按钮，说话转文字（本地 ASR 离线）。
    // 初值先读升级前的全局键（向后兼容）；登录后 applyVoiceScope 会按「登录用户」重载成本用户作用域的值
    // （用户 2026-07-06：语音输入按钮没做到用户隔离、不同用户共用一个开关 → 改成分用户各记各的）。
    voiceInput: localStorage.getItem(LS.voiceInput) === '1',
    // 极简模式开关（用户 2026-08-21）：输入框 ⚡ 钮切换——开着时本轮跳过技能自动注入/记忆召回/知识库检索、
    // 推理档压底，普通问答极速直答；能力工具全开不砍，普通模式行为逐字节不变。出厂默认关。
    // 初值先读全局键（向后兼容）；登录后 applyVoiceScope 按用户作用域重载（与语音输入同款分用户口径）。
    minimalMode: localStorage.getItem(LS.minimalMode) === '1',
    // 自动朗读开关（用户 2026-07-03）：出厂默认关闭；开启后 AI 回复一边生成一边自动念出来，不用再点「朗读」。
    // 初值先读升级前的全局键（向后兼容）；登录/进入角色后 applyVoiceScope 会按「用户+角色」重载成本作用域的值。
    autoSpeak: localStorage.getItem(LS.autoSpeak) === '1',
    // 语音偏好的当前身份作用域（用户名|角色id）：由 ChatHome 在登录 / 切角色后注入，
    // 供「自动朗读」按(登录用户 + 当前角色)各记各的、互不串台。空＝退回全局键（向后兼容）。
    voiceScope: '',
    // 用户级作用域（仅登录用户名）：供「麦克风语音输入」按登录用户各记各的（用户 2026-07-06：语音输入按钮要分用户隔离）。
    // 「要不要用麦克风说话」是这个人的输入习惯、跨角色一致，故按用户分区而非用户+角色。空＝退回全局键（向后兼容）。
    userScope: '',
    // 我的克隆音色（用户 2026-07-03 声音克隆）：克隆成功后记在本机，进「朗读音色」下拉直接选。
    // 注意：这是 MiniMax 平台上真实存在的音色资产的"本地台账"，恢复默认设置也不清空（免得音色"丢了"找不回）。
    clonedVoices: readClonedVoices(),
    // 是否云端 / 公开模式（用户 2026-07-13：云端通过域名访问的用户没有系统选择框，整理本机资料要改「上传文件夹」）。
    // 纯运行时状态（不落 localStorage）：App.vue 启动时按后端 /api/bootstrap/state 的 loginRequired 注入。
    //   true＝云端（隐藏「浏览本机文件夹」、改上传）；false＝本地桌面（直接选本机文件夹，行为分毫不变）。
    publicMode: false,
  }),
  getters: {
    locale: () => uiLocale.value,
    /** 当前显示的是深色还是浅色。 */
    theme: (state): ThemeMode => state.themeChoice === 'auto' ? (state.systemDark ? 'dark' : 'light') : state.themeChoice,
  },
  actions: {
    setLocale(value: LocaleCode) {
      return setUiLocale(value);
    },
    setTheme(t: ThemeChoice) {
      this.themeChoice = t;
      localStorage.setItem(LS.theme, t);
    },
    /** 系统切了深浅色，由 App.vue 转告。 */
    setSystemDark(dark: boolean) {
      this.systemDark = dark;
    },
    toggleTheme() {
      this.setTheme(this.theme === 'dark' ? 'light' : 'dark');
    },
    setReduceMotion(v: boolean) {
      this.reduceMotion = v;
      this.reduceMotionChosen = v;
      localStorage.setItem(LS.reduceMotion, v ? '1' : '0');
    },
    setReadingSize(value: ReadingSize) {
      this.readingSize = value;
      localStorage.setItem(LS.readingSize, String(value));
    },
    setCompact(v: boolean) {
      this.compact = v;
      localStorage.setItem(LS.compact, v ? '1' : '0');
    },
    // 由 App.vue 启动探测后注入：是否云端 / 公开模式（决定「整理本机资料」用系统选择框还是上传文件夹）。纯运行时、不落盘。
    setPublicMode(v: boolean) {
      this.publicMode = v;
    },
    toggleClassicView() {
      this.classicView = !this.classicView;
      localStorage.setItem(LS.classicView, this.classicView ? '1' : '0');
    },
    setVoiceName(name: string) {
      this.voiceName = name;
      localStorage.setItem(LS.voiceName, name);
    },
    setVoiceRate(v: number) {
      this.voiceRate = Math.min(VOICE_LIMITS.rate.max, Math.max(VOICE_LIMITS.rate.min, v));
      localStorage.setItem(LS.voiceRate, String(this.voiceRate));
    },
    setVoicePitch(v: number) {
      this.voicePitch = Math.min(VOICE_LIMITS.pitch.max, Math.max(VOICE_LIMITS.pitch.min, v));
      localStorage.setItem(LS.voicePitch, String(this.voicePitch));
    },
    setVoiceVolume(v: number) {
      this.voiceVolume = Math.min(VOICE_LIMITS.volume.max, Math.max(VOICE_LIMITS.volume.min, v));
      localStorage.setItem(LS.voiceVolume, String(this.voiceVolume));
    },
    /** 选朗读引擎：'model'＝语音合成大模型 / 'local'＝本地语音合成 / 'edge'＝微软在线嗓音 / 'browser'＝浏览器嗓音（无效值一律回退出厂默认 'edge'）。 */
    setSpeakEngine(v: SpeakEngine) {
      this.speakEngine = v === 'model' || v === 'local' || v === 'edge' || v === 'browser' ? v : 'edge';
      localStorage.setItem(LS.speakEngine, this.speakEngine);
    },
    /** 选本地语音合成的内置音色（空＝服务端默认音色 zf_001）。 */
    setLocalVoiceName(name: string) {
      this.localVoiceName = name;
      localStorage.setItem(LS.localVoiceName, name);
    },
    /** 选语音合成大模型的朗读音色 ID（空＝跟随模型/服务商默认）。朗读与试听请求都会带上它。 */
    setModelVoiceId(id: string) {
      this.modelVoiceId = id;
      localStorage.setItem(LS.modelVoiceId, id);
    },
    /** 选微软在线嗓音的 Edge 神经嗓音 ShortName（空＝晓晓 zh-CN-XiaoxiaoNeural）。朗读与试听请求都会带上它。 */
    setEdgeVoiceName(name: string) {
      this.edgeVoiceName = name;
      localStorage.setItem(LS.edgeVoiceName, name);
    },
    /** 开/关麦克风语音输入：关闭时对话输入框的麦克风按钮隐藏；开启后才显示、点了说话转文字。
     *  按当前用户作用域写盘：只动本用户的键、绝不回写全局，故改一个用户永远不串到另一个（用户 2026-07-06 分用户隔离）。 */
    setVoiceInput(v: boolean) {
      this.voiceInput = v;
      localStorage.setItem(scopedKey(LS.voiceInput, this.userScope), v ? '1' : '0');
    },
    /** 开/关极简模式（2026-08-21）：按当前用户作用域写盘，只动本用户的键（与语音输入同款隔离口径）。 */
    setMinimalMode(v: boolean) {
      this.minimalMode = v;
      localStorage.setItem(scopedKey(LS.minimalMode, this.userScope), v ? '1' : '0');
    },
    /** 开/关自动朗读：开启后 AI 回复边生成边自动念（流式逐句）；关闭只影响之后的回复，正在念的用「停止」钮停。
     *  按当前作用域（用户+角色）写盘：只动本作用域的键、绝不回写全局，故改一个用户/角色永远不串到另一个。 */
    setAutoSpeak(v: boolean) {
      this.autoSpeak = v;
      localStorage.setItem(scopedKey(LS.autoSpeak, this.voiceScope), v ? '1' : '0');
    },
    /**
     * 注入身份作用域并据此重载两个语音开关（切用户/切角色都整页刷新，故这些值一页内稳定）：
     *  - 自动朗读 autoSpeak 走「分用户 ＋ 分角色」作用域（用户 2026-07-03）：默认助手首次沿用历史全局迁移、其余角色出厂默认关；
     *  - 麦克风语音输入 voiceInput 走「仅分用户」作用域（用户 2026-07-06：语音输入按钮要分用户隔离，不同用户各记各的）——
     *    输入习惯跨角色一致，故按用户分区；roleId 变了 userScope 不变，两次注入都会把它重载成本用户自己的值。
     */
    applyVoiceScope(username: string, roleId: string) {
      this.voiceScope = makeVoiceScope(username, roleId);
      this.userScope = makeUserScope(username);
      this.autoSpeak = pickAutoSpeak(
        localStorage.getItem(scopedKey(LS.autoSpeak, this.voiceScope)),
        localStorage.getItem(LS.autoSpeak),
        roleId,
      );
      this.voiceInput = pickVoiceInput(
        localStorage.getItem(scopedKey(LS.voiceInput, this.userScope)),
        localStorage.getItem(LS.voiceInput),
      );
      this.minimalMode = pickVoiceInput(
        localStorage.getItem(scopedKey(LS.minimalMode, this.userScope)),
        localStorage.getItem(LS.minimalMode),
      );
    },
    /** 记一条克隆音色（克隆成功时调）：按 ID 去重、最新的排最前，持久化到本机。 */
    addClonedVoice(id: string, label?: string) {
      const vid = (id || '').trim();
      if (!vid) return;
      const name = (label || '').trim() || vid;
      this.clonedVoices = [{ id: vid, label: name }, ...this.clonedVoices.filter((v) => v.id !== vid)];
      localStorage.setItem(LS.clonedVoices, JSON.stringify(this.clonedVoices));
    },
    /** 一键恢复朗读出厂设置：引擎回到微软在线嗓音（出厂默认）、嗓音回「跟随系统」、语速/音调/音量归位、本地/大模型/微软在线音色清空。 */
    resetVoice() {
      this.setSpeakEngine('edge');
      this.setLocalVoiceName('');
      this.setModelVoiceId('');
      this.setEdgeVoiceName('');
      this.setVoiceName('');
      this.setVoiceRate(VOICE_LIMITS.rate.def);
      this.setVoicePitch(VOICE_LIMITS.pitch.def);
      this.setVoiceVolume(VOICE_LIMITS.volume.def);
    },
  },
});

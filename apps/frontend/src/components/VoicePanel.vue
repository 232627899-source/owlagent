<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
import { clientOs } from '../utils/platform';
import { serviceHost, microphoneProblem, microphoneError, requestMicrophone } from '../utils/deviceAccess';
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import { useAppStore, VOICE_LIMITS } from '../stores/app';
import { useAuthStore } from '../stores/auth';
import { apiGet } from '../api/client';
import { encodeWavPcm16Mono, bytesToBase64 } from '../utils/wavenc';
import { groupEdgeVoices, edgePreviewSample } from '../utils/edgevoices';
import { ICONS } from '../utils/icons';

/**
 * 语音合成配置（05 篇模块 20 / 权限 settings）——纯前端：
 * 用浏览器内置 speechSynthesis 选朗读嗓音、调语速/音调/音量，并即时试听。
 * 偏好存进 app store（localStorage 持久化），消息列表的「朗读」按钮会读取这套参数。
 * 设备/浏览器没有该能力时本面板给出优雅提示（08#43 缺件优雅降级），零后端、零额度。
 */
const emit = defineEmits<{ (e: 'close'): void }>();
// embedded=true：内嵌进「使用体验」设置里，只渲染控件、不要弹层/标题/关闭按钮（用户 2026-06-13 把语音并进使用体验）。
defineProps<{ embedded?: boolean }>();
const app = useAppStore();
const auth = useAuthStore();

const supported = typeof window !== 'undefined' && 'speechSynthesis' in window;
const voices = ref<SpeechSynthesisVoice[]>([]);
const speaking = ref(false);

/** 后端是否配了语音合成大模型（探一次给「朗读引擎」选择做如实提示：配了显模型名、没配提示会用浏览器嗓音）。
 *  best-effort：探测失败（无 chat 权限/网络异常）就把 probed 置回 false、不显示这条状态——绝不误导、也不影响朗读本身。 */
const ttsStatus = ref<{ probed: boolean; configured: boolean; model?: string }>({ probed: false, configured: false });
async function probeTtsStatus(): Promise<void> {
  try {
    const s = await apiGet<{ configured?: boolean; model?: string }>('/api/chat/tts/status');
    ttsStatus.value = { probed: true, configured: !!s?.configured, model: s?.model };
  } catch {
    ttsStatus.value = { probed: false, configured: false };
  }
}

/** 语音合成大模型可选音色（用户 2026-07-03「大模型档也要像本地/浏览器那样能选音色」）：
 *  问后端 /api/chat/tts/voices（MiniMax＝官方系统音色榜单、灵刻＝问平台该模型的参数定义、其它厂商＝空列表）。
 *  best-effort：取失败就当没列表（如实显示"列不出"+可手填音色 ID），绝不因它影响朗读。 */
const modelVoices = ref<{ probed: boolean; loading: boolean; configured: boolean; source: string; voices: Array<{ id: string; label: string }> }>({
  probed: false,
  loading: false,
  configured: false,
  source: 'none',
  voices: [],
});
/** 选中了列表之外的音色（如手填的音色 ID）→ 下拉显示「自定义」并露出手填框。 */
const modelVoiceCustom = ref(false);
async function probeModelVoices(): Promise<void> {
  if (modelVoices.value.loading) return;
  modelVoices.value.loading = true;
  try {
    const s = await apiGet<{ configured?: boolean; source?: string; voices?: Array<{ id?: string; label?: string }> }>('/api/chat/tts/voices');
    const voices = (Array.isArray(s?.voices) ? s.voices : [])
      .filter((v) => v && typeof v.id === 'string' && v.id)
      .map((v) => ({ id: String(v.id), label: String(v.label || v.id) }));
    modelVoices.value = { probed: true, loading: false, configured: !!s?.configured, source: String(s?.source || 'none'), voices };
    // 已存的音色既不在系统榜单里、也不是「我的克隆音色」→ 自动切到"自定义"模式，把它显示在手填框里，绝不悄悄丢弃用户的选择
    modelVoiceCustom.value =
      !!app.modelVoiceId && !voices.some((v) => v.id === app.modelVoiceId) && !app.clonedVoices.some((v) => v.id === app.modelVoiceId);
  } catch {
    modelVoices.value = { probed: false, loading: false, configured: false, source: 'none', voices: [] };
  }
}
function onModelVoicePick(v: string): void {
  if (v === '__custom__') {
    modelVoiceCustom.value = true; // 保留已填的 ID，让用户接着改
    return;
  }
  modelVoiceCustom.value = false;
  app.setModelVoiceId(v);
}

/** 微软在线嗓音（Edge 神经嗓音）目录：给「微软在线嗓音」这一档的下拉用（用户 2026-07-08「把所有 edge tts 嗓音都加进来」）。
 *  best-effort：优先联网拉微软完整目录，拉不到后端会回内置中文清单兜底（source:'builtin'），下拉绝不空着。 */
const edgeVoices = ref<{ probed: boolean; loading: boolean; source: string; voices: Array<{ id: string; label: string; lang: string }> }>({
  probed: false,
  loading: false,
  source: 'none',
  voices: [],
});
async function probeEdgeVoices(): Promise<void> {
  if (edgeVoices.value.loading || (edgeVoices.value.probed && edgeVoices.value.voices.length)) return; // 已拿到就不重复拉
  edgeVoices.value.loading = true;
  try {
    const s = await apiGet<{ source?: string; voices?: Array<{ id?: string; label?: string; lang?: string }> }>('/api/chat/tts/edge/voices');
    const voices = (Array.isArray(s?.voices) ? s.voices : [])
      .filter((v) => v && typeof v.id === 'string' && v.id)
      .map((v) => ({ id: String(v.id), label: String(v.label || v.id), lang: String(v.lang || '') }));
    edgeVoices.value = { probed: true, loading: false, source: String(s?.source || 'none'), voices };
  } catch {
    edgeVoices.value = { probed: true, loading: false, source: 'none', voices: [] };
  }
}
/** 下拉分组：中文一组排最前，其余 70 多种语言各成一组、常用语种在前（groupEdgeVoices 纯函数·同一逻辑只留一处）。
 *  微软目录 300+ 嗓音横跨 70 多种语言，一坨平铺根本找不着；按语言分组后下拉里靠加粗组名一眼扫到想要的。 */
const edgeVoiceGroups = computed(() => groupEdgeVoices(edgeVoices.value.voices));

/** 合成慢/失败多半是本机到「合成服务器」的网络绕路——按当前引擎给出该「直连/绕过代理」的确切域名（同一逻辑只留一处）：
 *  大模型档＝语音服务商 MiniMax 两个官方域名；微软在线嗓音档＝微软 speech.platform.bing.com；
 *  本地档是纯本机运算（127.0.0.1）不联网、没有「域名要绕过」这回事，返回空（别误导用户去改网络）。 */
function synthHost(engine: 'model' | 'local' | 'edge'): string {
  if (engine === 'edge') return 'speech.platform.bing.com';
  if (engine === 'local') return '';
  return 'api.minimaxi.com、api.minimax.chat';
}
/** 试听等太久（≥8 秒）时按当前引擎给「对症」的排查提示：大模型/微软各指自己的域名去绕过代理；
 *  本地是纯本机运算与网络无关（慢＝首次在加载模型），绝不叫用户去改网络设置。 */
const slowSynthHint = computed(() => {
  const eng = app.speakEngine;
  if (eng === 'local') return uiText('有点慢——本地语音合成是纯本机运算（不联网），首次要把模型加载进内存，慢几秒正常，稍等即可。');
  const who = eng === 'edge' ? uiText('微软') : uiText('语音服务商');
  const host = synthHost(eng === 'edge' ? 'edge' : 'model');
  return uiText('有点慢——{0}本身合成只要几秒，多半是本机网络到{1}绕路了：若开着加速器/VPN，把 {2} 设为「直连/绕过代理」会明显变快。', [who, who, host]);
});

/** ============ 声音克隆（用户 2026-07-03）：录自己的声音生成专属音色 ============
 *  · **语音合成大模型档（MiniMax）**：录音上传平台克隆。平台硬规则如实执行、如实告知：源录音至少 10 秒
 *    （不足平台不收）、录满 60 秒自动提交；克隆免费，克隆音色**第一次**用于合成时 MiniMax 收一次性
 *    使用费（约 ¥9.9）。只在语音合成大模型＝MiniMax 时显示（其它厂商没有克隆接口，不摆做不到的按钮）。
 *  · **本地语音合成档（Kokoro-82M）**：2026-07-21 换模型后**不支持声音克隆**（它没有参考音频编码能力）——
 *    如实不摆按钮（要克隆走 MiniMax 那档）；旧 MOSS 时代的本地克隆音色已随旧模型移除。
 *  · 浏览器嗓音档没有克隆：网页标准只能用系统装好的嗓音、没有注入自定义音色的入口（如实不摆按钮）。 */
const CLONE_MIN_S = 10; // MiniMax 平台硬下限：源音频至少 10 秒
const CLONE_MAX_S = 60; // 录满 60 秒自动停并提交（60 秒足够克隆、防误开一直录）
let cloneEngine: 'model' | 'local' = 'model'; // 这段录音克隆给哪一档（按下按钮那一刻定死，防录一半切档串台；当前只开放 MiniMax 云端克隆）
const cloneRec = ref(false); // 正在录音
const cloneBusy = ref(false); // 正在上传/克隆（等平台返回）
const cloneSecs = ref(0); // 已录秒数（按真实采样数算，和服务端校验口径一致）
const cloneNotice = ref(''); // 克隆结果/错误提示（人话、如实）
let cloneStream: MediaStream | null = null;
let cloneCtx: AudioContext | null = null;
let cloneSrc: MediaStreamAudioSourceNode | null = null;
let cloneNode: ScriptProcessorNode | null = null;
let cloneChunks: Float32Array[] = [];
let cloneSamples = 0;
let cloneRate = 48000;
let cloneStopping = false; // 防录满自动停时音频回调再进来重复提交

/** 收干净克隆录音的一切资源（幂等；停止/出错/切走/卸载都走这里）。 */
let openingClone: AbortController | undefined;
function cloneTeardown() {
  openingClone?.abort();
  openingClone = undefined;
  if (cloneNode) cloneNode.onaudioprocess = null;
  try {
    cloneNode?.disconnect();
  } catch {
    /* ignore */
  }
  try {
    cloneSrc?.disconnect();
  } catch {
    /* ignore */
  }
  try {
    void cloneCtx?.close();
  } catch {
    /* ignore */
  }
  try {
    cloneStream?.getTracks().forEach((t) => t.stop());
  } catch {
    /* ignore */
  }
  cloneNode = null;
  cloneSrc = null;
  cloneCtx = null;
  cloneStream = null;
  cloneRec.value = false;
}

/** 点「声音克隆」按钮：没在录 → 开麦克风开始录；在录 → 停止并提交克隆。 */
async function cloneToggle() {
  if (cloneBusy.value) return; // 正在上传/克隆，等结果
  if (cloneRec.value) {
    cloneStopping = true;
    await cloneFinish();
    return;
  }
  cloneEngine = 'model'; // 克隆只开放 MiniMax 云端（本地 Kokoro 不支持克隆）
  cloneNotice.value = '';
  if (openingClone) return;
  cloneNotice.value = microphoneProblem();
  if (cloneNotice.value) return;
  const pending = new AbortController();
  openingClone = pending;
  try {
    const stream = await requestMicrophone(pending.signal);
    if (!stream) return;
    cloneStream = stream;
  } catch (err) {
    if (!pending.signal.aborted) cloneNotice.value = microphoneError(err, clientOs);
    return;
  } finally {
    if (openingClone === pending) openingClone = undefined;
  }
  try {
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    cloneCtx = new Ctor();
    cloneRate = cloneCtx.sampleRate;
    cloneSrc = cloneCtx.createMediaStreamSource(cloneStream);
    cloneNode = cloneCtx.createScriptProcessor(4096, 1, 1);
    cloneChunks = [];
    cloneSamples = 0;
    cloneSecs.value = 0;
    cloneStopping = false;
    cloneNode.onaudioprocess = (ev: AudioProcessingEvent) => {
      if (cloneStopping) return;
      const ch = ev.inputBuffer.getChannelData(0);
      cloneChunks.push(new Float32Array(ch)); // 必须拷贝：inputBuffer 会被复用
      cloneSamples += ch.length;
      cloneSecs.value = Math.floor(cloneSamples / cloneRate);
      if (cloneSamples / cloneRate >= CLONE_MAX_S) {
        cloneStopping = true;
        void cloneFinish(); // 录满自动停并提交，防误开一直录
      }
    };
    cloneSrc.connect(cloneNode);
    cloneNode.connect(cloneCtx.destination); // 只读不写 → 输出恒静音无回声，但保证 onaudioprocess 持续触发
    cloneRec.value = true;
  } catch {
    cloneTeardown();
    cloneNotice.value = uiText('启动录音失败，请重试。');
  }
}

/** 停录 → 校验时长（≥10 秒平台硬下限；不足如实说清、不白传）→ WAV → 上传 MiniMax 克隆 → 记台账并选中音色。 */
async function cloneFinish() {
  const chunks = cloneChunks;
  const rate = cloneRate;
  const secs = cloneSamples / rate;
  cloneTeardown();
  cloneChunks = [];
  if (secs < CLONE_MIN_S) {
    cloneNotice.value = uiText('这段只录了 {0} 秒——MiniMax 平台要求克隆源录音至少 {1} 秒（硬下限，不足不收）。请再点一次，对着麦克风自然朗读 20 秒左右。', [secs.toFixed(1), CLONE_MIN_S]);
    return;
  }
  cloneBusy.value = true;
  cloneNotice.value = uiText('正在上传录音、克隆音色…（一般几秒到几十秒，取决于网络）');
  try {
    const wav = encodeWavPcm16Mono(chunks, rate);
    const b64 = bytesToBase64(new Uint8Array(wav));
    const resp = await fetch('/api/chat/tts/clone', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}) },
      body: JSON.stringify({ audio: b64 }),
    });
    const j = (await resp.json().catch(() => ({}))) as { voiceId?: string; label?: string; error?: string };
    if (resp.ok && j.voiceId) {
      const d = new Date();
      const two = (n: number) => String(n).padStart(2, '0');
      const label = `我的克隆音色 ${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
      app.addClonedVoice(j.voiceId, label);
      modelVoiceCustom.value = false;
      app.setModelVoiceId(j.voiceId);
      cloneNotice.value = uiText('✅ 克隆成功，已选中「{0}」——点「试听」听听自己的声音。提醒：这个音色第一次用于朗读/试听时，MiniMax 平台收一次性使用费（约 ¥9.9），之后不再收。', [label]);
    } else {
      cloneNotice.value = uiText('克隆没成功：{0}', [String(j.error || `HTTP ${resp.status}`).slice(0, 200)]);
    }
  } catch {
    cloneNotice.value = uiText('克隆没成功：没连上服务器，请稍后再试。');
  } finally {
    cloneBusy.value = false;
  }
}

// 录音期间切到别的档（正在录的那档界面都不显示了）→ 丢弃录到一半的克隆录音，绝不留个隐形麦克风一直开着；
// 切档同时清掉克隆提示，防止它出现在另一档的界面下面。
watch(
  () => app.speakEngine,
  (v) => {
    cloneNotice.value = '';
    if ((cloneRec.value || openingClone) && v !== cloneEngine) {
      cloneStopping = true;
      cloneTeardown();
    }
  },
);

/** 本地语音合成（本地多模态 Kokoro-82M）状态：探本机 38086 那口在不在、模型加载好没、有哪些音色——给「本地语音合成」这一档如实提示。
 *  best-effort：探测失败就 probed=false、不显示状态，绝不误导、也不影响朗读本身。 */
interface LocalVoiceDetail {
  voice: string;
  display_name?: string;
  group?: string;
}
const localTts = ref<{
  probed: boolean;
  up: boolean;
  modelLoaded: boolean;
  voice?: string;
  voices?: string[];
  voiceDetails?: LocalVoiceDetail[];
  error?: string;
  startable?: boolean;
  /** 缺组件时怎么装：后端按它所在电脑的系统写；Windows 和旧后端不给，用页面原来的话。 */
  hint?: string;
}>({
  probed: false,
  up: false,
  modelLoaded: false,
});
async function probeLocalTtsStatus(): Promise<void> {
  try {
    const s = await apiGet<{
      up?: boolean;
      modelLoaded?: boolean;
      voice?: string;
      voices?: string[];
      voiceDetails?: LocalVoiceDetail[];
      error?: string;
      startable?: boolean;
      hint?: string;
    }>('/api/chat/tts/local/status');
    localTts.value = {
      probed: true,
      up: !!s?.up,
      modelLoaded: !!s?.modelLoaded,
      voice: s?.voice,
      voices: Array.isArray(s?.voices) ? s?.voices : undefined,
      voiceDetails: Array.isArray(s?.voiceDetails) ? s?.voiceDetails.filter((d) => d && typeof d.voice === 'string' && d.voice) : undefined,
      error: s?.error,
      startable: !!s?.startable,
      hint: s?.hint,
    };
  } catch {
    localTts.value = { probed: false, up: false, modelLoaded: false };
  }
}
/** 本地音色下拉分组（Kokoro-82M，103 个音色）：按服务端 voiceDetails 的 group 分组（中文女声/中文男声/英文女声/英文男声），
 *  显示人话名（display_name）。老版本地服务没有 voiceDetails → 平铺音色名，优雅退化不出错。 */
const localVoiceGroups = computed((): Array<{ label: string; items: LocalVoiceDetail[] }> => {
  const details = localTts.value.voiceDetails || [];
  if (!details.length) {
    const names = localTts.value.voices || [];
    return names.length ? [{ label: uiText('内置音色'), items: names.map((v) => ({ voice: v })) }] : [];
  }
  const order = [uiText('中文女声'), uiText('中文男声'), uiText('英文女声'), uiText('英文男声')];
  const groups = new Map<string, LocalVoiceDetail[]>();
  for (const d of details) {
    const g = d.group || uiText('内置音色');
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(d);
  }
  return [...groups.entries()]
    .sort((a, b) => (order.indexOf(a[0]) + 9) - (order.indexOf(b[0]) + 9))
    .map(([label, items]) => ({ label, items }));
});
/** 默认音色的人话名（下拉里「默认音色（…）」用）：voiceDetails 里有就显示人话名，否则显示音色 ID。 */
const localDefaultVoiceLabel = computed(() => {
  const id = localTts.value.voice || '';
  const d = (localTts.value.voiceDetails || []).find((x) => x.voice === id);
  return d?.display_name || id || uiText('跟随服务端');
});

/** 中文优先排序：中文嗓音排前、其余按名称；同组内本地嗓音优先（更稳更快）。 */
function isZh(v: SpeechSynthesisVoice): boolean {
  return /zh|chinese|中文|普通话|cmn|yue/i.test(`${v.lang} ${v.name}`);
}
function loadVoices() {
  if (!supported) return;
  const list = window.speechSynthesis.getVoices().slice();
  list.sort((a, b) => {
    const za = isZh(a) ? 0 : 1;
    const zb = isZh(b) ? 0 : 1;
    if (za !== zb) return za - zb;
    if (!!a.localService !== !!b.localService) return a.localService ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  voices.value = list;
}

onMounted(() => {
  probeTtsStatus(); // 不受 supported 影响：即便浏览器没有内置嗓音，只要配了大模型仍能真人级朗读
  probeLocalTtsStatus(); // 探本地语音合成是否就位（同上，与浏览器嗓音无关）
  if (app.speakEngine === 'model') probeModelVoices(); // 进来就选着大模型档 → 顺手把音色列表取好
  if (app.speakEngine === 'edge') probeEdgeVoices(); // 进来就选着微软在线嗓音档 → 顺手把嗓音清单取好
  if (!supported) return;
  loadVoices();
  // voices 常是异步装载（尤其首次进页面 getVoices() 可能为空），监听 voiceschanged 补齐。
  window.speechSynthesis.addEventListener('voiceschanged', loadVoices);
});
onBeforeUnmount(() => {
  stopPreview(); // 关面板时停掉一切试听（浏览器嗓音 / 服务器音频 / 在途请求），别让声音飘到别的界面
  cloneStopping = true;
  cloneTeardown(); // 关面板时也关掉克隆录音的麦克风（绝不留隐形麦克风开着）
  if (supported) window.speechSynthesis.removeEventListener('voiceschanged', loadVoices);
});

// 只展示"能真出声"的本机嗓音；云端(Online/Natural)在浏览器里基本不出声，隐藏不添乱——仅当本机一个都没有时才兜底显示全部（用户 2026-06-13）。
const hasLocal = computed(() => voices.value.some((v) => v.localService));
const shownVoices = computed(() => (hasLocal.value ? voices.value.filter((v) => v.localService) : voices.value));
const zhVoices = computed(() => shownVoices.value.filter(isZh));
const otherVoices = computed(() => shownVoices.value.filter((v) => !isZh(v)));

/** 试听：用当前（未保存即生效的 store）参数念一句中文示例。再点一次＝停止。 */
const SAMPLE = '你好，我是你的智能助理 OwlAgent，很高兴为你朗读这段文字。';
const notice = ref(''); // 出声异常时的人话提示（如云端嗓音不出声、已自动切本机）

/** 当前选中的是否为"云端嗓音"（localService=false，如微软 Online/Natural）——这类在部分浏览器里点试听/朗读会静默不出声。 */
const selectedIsCloud = computed(() => {
  const v = app.voiceName ? voices.value.find((x) => x.name === app.voiceName) : undefined;
  return !!v && !v.localService;
});

/** 选一个"能真出声"的中文嗓音：选中的优先；否则优先本机(localService)中文嗓音，再退任意中文。 */
function bestZh(): SpeechSynthesisVoice | undefined {
  const picked = app.voiceName ? voices.value.find((v) => v.name === app.voiceName) : undefined;
  return picked || voices.value.find((v) => isZh(v) && v.localService) || voices.value.find(isZh);
}

let watchdog: number | undefined;
function clearWatch() {
  if (watchdog !== undefined) {
    clearTimeout(watchdog);
    watchdog = undefined;
  }
}

/** 真正发声；带"看门狗"：云端/Online 嗓音常静默不出声且不触发任何事件 → 1.8s 没开口即判失败、兜底到本机嗓音。 */
function speakWith(voice: SpeechSynthesisVoice | undefined, isFallback = false) {
  const synth = window.speechSynthesis;
  synth.cancel();
  const u = new SpeechSynthesisUtterance(SAMPLE);
  u.lang = voice?.lang || 'zh-CN';
  if (voice) u.voice = voice;
  u.rate = app.voiceRate;
  u.pitch = app.voicePitch;
  u.volume = app.voiceVolume;
  let started = false;
  u.onstart = () => {
    started = true;
    clearWatch();
  };
  u.onend = () => {
    speaking.value = false;
    clearWatch();
  };
  u.onerror = () => {
    clearWatch();
    onSilent(voice, isFallback);
  };
  speaking.value = true;
  synth.speak(u);
  clearWatch();
  watchdog = window.setTimeout(() => {
    if (!started && speaking.value) {
      synth.cancel();
      onSilent(voice, isFallback);
    }
  }, 1800);
}

/** 没出声的兜底：能找到本机中文嗓音就用它重念并提示；否则给排查提示。isFallback 防无限兜底。 */
function onSilent(failed: SpeechSynthesisVoice | undefined, isFallback: boolean) {
  const local = voices.value.find((v) => isZh(v) && v.localService);
  if (!isFallback && local && (!failed || !failed.localService)) {
    notice.value = uiText('「{0}」是云端嗓音，浏览器里点试听不出声；已自动用本机嗓音「{1}」念给你听。日常朗读请选标「本机」的嗓音。', [failed?.name ?? '所选嗓音', local.name]);
    speakWith(local, true);
  } else {
    speaking.value = false;
    notice.value = uiText('没出声：请检查系统是否静音 / 音量为 0，或本机暂无可用语音引擎。可换一个标「本机」的嗓音重试。');
  }
}

/** 试听音频（服务器合成返回的音频元素）与在途合成请求——切走/停止/卸载时统一收掉。 */
let previewAudio: HTMLAudioElement | null = null;
let previewAbort: AbortController | null = null;

/** 大模型/本地合成在途的实时计秒（>0 才显示）：让"正在合成"看得见，慢也知道慢在哪，绝不无声干等（用户 2026-07-03「点试听没声音」）。 */
const previewSecs = ref(0);
let previewTick: number | undefined;
function clearPreviewTick() {
  if (previewTick !== undefined) {
    clearInterval(previewTick);
    previewTick = undefined;
  }
  previewSecs.value = 0;
}

/** 停掉一切试听：浏览器嗓音、服务器音频、在途合成请求。 */
function stopPreview() {
  clearWatch();
  clearPreviewTick();
  if (supported) window.speechSynthesis.cancel();
  if (previewAudio) {
    try {
      previewAudio.pause();
      previewAudio.src = '';
    } catch {
      /* ignore */
    }
    previewAudio = null;
  }
  if (previewAbort) {
    try {
      previewAbort.abort();
    } catch {
      /* ignore */
    }
    previewAbort = null;
  }
  speaking.value = false;
}

/** 试听：按当前选中的朗读引擎念一句示例，再点一次＝停止。
 *  · browser：本机 SpeechSynthesis（中文示例）；
 *  · model/local：真打后端合成、播放返回的音频（中文示例）；没配/没就位则如实告知并退回浏览器嗓音试听（与朗读时的优雅降级一致，绝不哑火）；
 *  · edge：微软在线嗓音——按所选嗓音的**语言**念本语种示例（选法语嗓音念法语、日语念日语…），外语嗓音也听得出真实水平；中文/没选＝中文示例。 */
function preview() {
  if (speaking.value) {
    stopPreview();
    notice.value = uiText('已停止试听。');
    return;
  }
  if (cloneRec.value) {
    notice.value = uiText('正在录克隆音（试听的声音会串进录音里）——先点「停止并克隆」或录完再试听。');
    return;
  }
  notice.value = '';
  if (app.speakEngine === 'browser') {
    if (!supported) {
      notice.value = uiText('当前浏览器不支持内置语音朗读，换用较新的 Chrome / Edge / Safari 即可。');
      return;
    }
    speakWith(bestZh());
    return;
  }
  previewServer(app.speakEngine === 'local' ? 'local' : app.speakEngine === 'edge' ? 'edge' : 'model');
}

/** 真打后端合成并播放试听音频（model＝/api/chat/tts；local＝/api/chat/tts/local；edge＝/api/chat/tts/edge 微软在线嗓音）。 */
async function previewServer(engine: 'model' | 'local' | 'edge') {
  const endpoint = engine === 'local' ? '/api/chat/tts/local' : engine === 'edge' ? '/api/chat/tts/edge' : '/api/chat/tts';
  const body: Record<string, unknown> =
    engine === 'local'
      ? { text: SAMPLE, voice: app.localVoiceName || undefined }
      : engine === 'edge'
        ? { text: edgePreviewSample(app.edgeVoiceName, SAMPLE), rate: app.voiceRate, voice: app.edgeVoiceName || undefined }
        : { text: SAMPLE, speed: app.voiceRate, voiceId: app.modelVoiceId || undefined };
  const ac = new AbortController();
  previewAbort = ac;
  speaking.value = true; // 合成请求在途也算"试听中"（按钮显示"停止试听"、可随时点停）
  // 合成在途实时计秒：慢也让人看见在干活，而不是无声干等（等久了还给出网络排查提示）
  const t0 = Date.now();
  previewSecs.value = 1;
  previewTick = window.setInterval(() => {
    previewSecs.value = Math.max(1, Math.round((Date.now() - t0) / 1000));
  }, 1000);
  let resp: Response;
  try {
    resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}) },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
  } catch (e) {
    if (previewAbort === ac) previewAbort = null;
    clearPreviewTick();
    if ((e as { name?: string })?.name === 'AbortError') return; // 用户点了停止
    fallbackPreview(engine, uiText('没连上'));
    return;
  }
  if (previewAbort === ac) previewAbort = null;
  clearPreviewTick();
  if (!speaking.value) return; // 期间已被停止
  const ct = resp.headers.get('Content-Type') || '';
  if (!resp.ok || ct.includes('application/json')) {
    // 拿到的是 JSON 而不是音频：把**真实原因**如实上浮（绝不把"合成失败"笼统说成"还没配置"）——
    //   {noModel:true}＝真没配模型；{error:…}＝配了但这次失败（如网络到服务商连不通/平台报错）。
    let j: { noModel?: boolean; error?: string } = {};
    try {
      j = (await resp.json()) as typeof j;
    } catch {
      /* 非 JSON 响应体，按状态归类 */
    }
    if (j?.error) {
      let why = uiText('这次合成失败（{0}）', [String(j.error).slice(0, 160)]);
      const host = synthHost(engine);
      if (host && /连接|超时|timed?\s*out|连不上/i.test(String(j.error))) {
        why += uiText('。多半是本机到{0}的网络绕路了——若开着加速器/VPN，把 {1} 设为「直连」会明显好转', [engine === 'edge' ? '微软' : '语音服务商', host]);
      }
      fallbackPreview(engine, why);
    } else {
      fallbackPreview(engine, engine === 'local' ? uiText('还没就位') : uiText('还没配置'));
    }
    return;
  }
  let blob: Blob | null = null;
  try {
    blob = await resp.blob();
  } catch {
    blob = null;
  }
  if (!blob || blob.size === 0) {
    fallbackPreview(engine, uiText('没拿到音频'));
    return;
  }
  if (!speaking.value) return;
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  audio.volume = app.voiceVolume ?? 1;
  previewAudio = audio;
  const done = () => {
    URL.revokeObjectURL(url);
    if (previewAudio === audio) previewAudio = null;
    speaking.value = false;
  };
  audio.onended = done;
  audio.onerror = () => {
    // 播放失败也要让人知道（原先静默收尾＝看起来像"点了没反应"）
    done();
    notice.value = uiText('合成的音频拿到了，但浏览器播放失败——请再试一次；反复失败可换较新的 Chrome / Edge。');
  };
  try {
    await audio.play();
  } catch {
    done();
    notice.value = uiText('浏览器拦截了自动播放，请再点一次「试听」。');
  }
}

/** 后端没就位时的诚实兜底：如实说明，并用浏览器嗓音把这句示例念给用户听（和朗读时一样自动退回，绝不哑火）。 */
function fallbackPreview(engine: 'model' | 'local' | 'edge', why: string) {
  const label = engine === 'local' ? uiText('本地语音合成') : engine === 'edge' ? uiText('微软在线嗓音') : uiText('语音合成大模型');
  if (supported) {
    notice.value = uiText('{0}{1}，已用浏览器嗓音先念给你听（朗读时也会这样自动退回浏览器嗓音，绝不哑火）。', [label, why]);
    speakWith(bestZh(), true);
  } else {
    speaking.value = false;
    notice.value = uiText('{0}{1}，且本机浏览器也没有可用的内置嗓音可退回。', [label, why]);
  }
}

function onRate(e: Event) {
  app.setVoiceRate(Number((e.target as HTMLInputElement).value));
}
function onPitch(e: Event) {
  app.setVoicePitch(Number((e.target as HTMLInputElement).value));
}
function onVolume(e: Event) {
  app.setVoiceVolume(Number((e.target as HTMLInputElement).value));
}
function onReset() {
  stopPreview();
  if (cloneRec.value || openingClone) {
    cloneStopping = true;
    cloneTeardown(); // 恢复默认时丢弃录到一半的克隆录音
  }
  notice.value = '';
  cloneNotice.value = '';
  app.resetVoice(); // 恢复出厂：引擎回浏览器嗓音、参数归位、本地/大模型音色清空（已克隆的音色台账保留，不会丢）
}
/** 当前值落在滑杆的哪个位置（0～1），给样式画已滑过的那一段。 */
const sliderAt = (value: number, { min, max }: { min: number; max: number }) => ({ '--at': (value - min) / (max - min) });
</script>

<template>
  <div :class="embedded ? 'voice-embed' : 'overlay'" v-backdrop-close="embedded ? () => {} : () => emit('close')">
    <div :class="embedded ? 'voice-inner' : 'panel'" v-bind="embedded ? {} : { role: 'dialog', 'aria-modal': 'true', 'aria-label': $ui('语音合成') }">
      <header v-if="!embedded" class="ph">
        <strong>语音合成</strong>
        <button class="x" @click="emit('close')" aria-label="关闭" v-html="ICONS.close"></button>
      </header>
      <div v-if="!embedded" class="hint">选择朗读方式后，可以试听语速和音色。</div>

      <!-- 朗读引擎四选一：语音合成大模型 / 本地语音合成 / 微软在线嗓音 / 浏览器嗓音（用户 2026-07-02 起，2026-07-08 加微软在线嗓音）。任一档没就位，朗读都自动退回浏览器嗓音，请留意实际使用的嗓音。 -->
      <div class="field">
        <span class="lab">朗读方式</span>
        <div class="seg2" role="group" aria-label="朗读方式">
          <button class="seg2-b" type="button" :aria-pressed="app.speakEngine === 'model'" @click="app.setSpeakEngine('model'); probeModelVoices()">语音合成大模型</button>
          <button class="seg2-b" type="button" :aria-pressed="app.speakEngine === 'local'" @click="app.setSpeakEngine('local'); probeLocalTtsStatus()">本地语音合成</button>
          <button class="seg2-b" type="button" :aria-pressed="app.speakEngine === 'edge'" @click="app.setSpeakEngine('edge'); probeEdgeVoices()">微软在线嗓音</button>
          <button class="seg2-b" type="button" :aria-pressed="app.speakEngine === 'browser'" @click="app.setSpeakEngine('browser')">浏览器嗓音</button>
        </div>
        <p v-if="app.speakEngine === 'model'" class="seg2-tip">
          <template v-if="ttsStatus.probed && ttsStatus.configured">使用 {{ ttsStatus.model }} 合成语音，失败时会尝试使用浏览器嗓音。</template>
          <template v-else-if="ttsStatus.probed">暂用浏览器嗓音。可在“模型”中配置语音合成模型。</template>
          <template v-else>正在检查语音合成模型。服务不可用时会尝试使用浏览器嗓音。</template>
        </p>
        <p v-else-if="app.speakEngine === 'local'" class="seg2-tip">
          <template v-if="localTts.probed && localTts.up && localTts.modelLoaded">
            本地语音合成已就绪<template v-if="localTts.voice">（默认音色 {{ localTts.voice }}<template v-if="localTts.voices && localTts.voices.length"> 等 {{ localTts.voices.length }} 个音色</template>）</template>，由{{ serviceHost }}处理，无需调用外部语音平台。
          </template>
          <template v-else-if="localTts.probed && localTts.up && !localTts.modelLoaded">
            <template v-if="localTts.error">本地语音模型加载失败，{{ localTts.hint || '请在一键配置包中检查「本地语音合成与识别」。' }}</template>
            <template v-else>首次朗读时加载语音模型。加载期间可以继续对话。</template>
          </template>
          <template v-else-if="localTts.probed && !localTts.up && localTts.startable">
            点击“试听”或开始朗读时，{{ serviceHost }}会自动启动本地语音服务。
          </template>
          <template v-else-if="localTts.probed && !localTts.up">
            <template v-if="localTts.hint">{{ serviceHost }}上没有语音组件。{{ localTts.hint }}</template>
            <template v-else>请在{{ serviceHost }}上使用一键配置包安装「本地语音合成与识别」。</template>安装前可选用浏览器嗓音。
          </template>
          <template v-else>正在检查{{ serviceHost }}上的语音合成服务。若服务不可用，会尝试使用浏览器嗓音。</template>
        </p>
        <p v-else-if="app.speakEngine === 'edge'" class="seg2-tip">
          朗读内容会发送给微软在线服务。连接失败时会尝试使用浏览器嗓音。
          <template v-if="edgeVoices.probed && edgeVoices.source === 'live'">可选 {{ edgeVoices.voices.length }} 种嗓音。</template>
          <template v-else-if="edgeVoices.source === 'builtin'">当前显示内置嗓音列表。</template>
        </p>
        <p v-else class="seg2-tip">使用当前设备的浏览器嗓音。标注“云端”的嗓音需要联网。浏览器硬限制：Chrome 网页里能用的系统嗓音只有这几个，装再多也读不到；想要更多、更真实的免费嗓音，选上面的「微软在线嗓音」。</p>
      </div>

      <!-- 每档朗读引擎只显示"自己的"配置（用户 2026-07-03：别把浏览器嗓音那套嗓音/音调/音量再显示到大模型/本地档下）。 -->

      <!-- 浏览器嗓音：本机 SpeechSynthesis 的 嗓音 / 语速 / 音调 / 音量 -->
      <template v-if="app.speakEngine === 'browser'">
        <div v-if="!supported" class="empty rich">
          <p class="rt">当前浏览器不支持内置语音朗读</p>
          <p class="rs">换用较新的 Chrome / Edge / Safari 即可；或改用上面的「语音合成大模型 / 本地语音合成」。</p>
        </div>
        <template v-else>
          <!-- 嗓音 -->
          <label class="field">
            <span class="lab">朗读嗓音</span>
            <select class="sel" :value="app.voiceName" @change="app.setVoiceName(($event.target as HTMLSelectElement).value)">
              <option value="">跟随系统（自动选中文嗓音）</option>
              <optgroup v-if="zhVoices.length" label="中文">
                <option v-for="v in zhVoices" :key="v.name" :value="v.name">{{ v.name }} · {{ v.localService ? '本机' : '云端' }}</option>
              </optgroup>
              <optgroup v-if="otherVoices.length" label="其他语言">
                <option v-for="v in otherVoices" :key="v.name" :value="v.name">{{ v.name }} · {{ v.localService ? '本机' : '云端' }}</option>
              </optgroup>
            </select>
          </label>
          <p v-if="selectedIsCloud" class="cloud-warn">⚠️ 这是云端嗓音（Online/Natural），部分浏览器点试听/朗读会不出声；建议选标「本机」的嗓音。</p>
          <p v-if="!voices.length" class="loading">正在加载系统嗓音…如果一直为空，说明本机未安装可用的语音引擎。</p>

          <!-- 语速 -->
          <div class="field">
            <span class="lab">语速 <em>{{ app.voiceRate.toFixed(2) }}×</em></span>
            <input class="range" type="range" :style="sliderAt(app.voiceRate, VOICE_LIMITS.rate)" :min="VOICE_LIMITS.rate.min" :max="VOICE_LIMITS.rate.max" step="0.05" :value="app.voiceRate" @input="onRate" />
            <div class="scale rate"><span>慢</span><span>正常</span><span>快</span></div>
          </div>

          <!-- 音调 -->
          <div class="field">
            <span class="lab">音调 <em>{{ app.voicePitch.toFixed(2) }}</em></span>
            <input class="range" type="range" :style="sliderAt(app.voicePitch, VOICE_LIMITS.pitch)" :min="VOICE_LIMITS.pitch.min" :max="VOICE_LIMITS.pitch.max" step="0.05" :value="app.voicePitch" @input="onPitch" />
            <div class="scale"><span>低沉</span><span>自然</span><span>清亮</span></div>
          </div>

          <!-- 音量 -->
          <div class="field">
            <span class="lab">音量 <em>{{ Math.round(app.voiceVolume * 100) }}%</em></span>
            <input class="range" type="range" :style="sliderAt(app.voiceVolume, VOICE_LIMITS.volume)" :min="VOICE_LIMITS.volume.min" :max="VOICE_LIMITS.volume.max" step="0.05" :value="app.voiceVolume" @input="onVolume" />
            <div class="scale"><span>静</span><span></span><span>响</span></div>
          </div>
        </template>
      </template>

      <!-- 语音合成大模型：选朗读音色（用户 2026-07-03「像本地/浏览器那样能选音色」）+ 语速（都透传给云端合成） -->
      <template v-else-if="app.speakEngine === 'model'">
        <!-- 音色：我的克隆音色排最前，其后是系统榜单（MiniMax＝官方音色、灵刻＝平台选项）；列不出→如实说明+可手填音色 ID -->
        <label v-if="modelVoices.probed && modelVoices.configured && (modelVoices.voices.length || app.clonedVoices.length)" class="field">
          <span class="lab">朗读音色 <em>{{ modelVoices.voices.length + app.clonedVoices.length }} 个可选</em></span>
          <select class="sel" :value="modelVoiceCustom ? '__custom__' : app.modelVoiceId" @change="onModelVoicePick(($event.target as HTMLSelectElement).value)">
            <option value="">默认音色（跟随模型）</option>
            <optgroup v-if="app.clonedVoices.length" label="我的克隆音色">
              <option v-for="v in app.clonedVoices" :key="'clone-' + v.id" :value="v.id">{{ v.label }}</option>
            </optgroup>
            <optgroup v-if="app.clonedVoices.length && modelVoices.voices.length" label="系统音色">
              <option v-for="v in modelVoices.voices" :key="v.id" :value="v.id">{{ v.label }}</option>
            </optgroup>
            <template v-if="!app.clonedVoices.length">
              <option v-for="v in modelVoices.voices" :key="v.id" :value="v.id">{{ v.label }}</option>
            </template>
            <option value="__custom__">自定义音色 ID…（手填）</option>
          </select>
        </label>
        <label v-if="modelVoiceCustom || (modelVoices.probed && modelVoices.configured && !modelVoices.voices.length && !app.clonedVoices.length)" class="field">
          <span class="lab">音色 ID<em>留空＝默认音色</em></span>
          <input
            class="sel"
            type="text"
            :value="app.modelVoiceId"
            placeholder="填服务商的音色 ID（如克隆音色的 voice_id）"
            @input="app.setModelVoiceId(($event.target as HTMLInputElement).value.trim())"
          />
        </label>
        <p v-if="modelVoices.probed && modelVoices.configured && !modelVoices.voices.length && !app.clonedVoices.length" class="eng-note">
          暂未获取到音色列表。可手填服务商提供的音色 ID，留空使用默认音色。
        </p>
        <p v-else-if="modelVoices.loading" class="loading">正在获取该模型的可选音色…</p>

        <!-- 声音克隆（用户 2026-07-03）：只在 MiniMax 显示（其它厂商没有这条克隆接口，不摆做不到的按钮） -->
        <div v-if="modelVoices.source === 'minimax'" class="field">
          <span class="lab">声音克隆 <em v-if="cloneRec">🔴 已录 {{ cloneSecs }} 秒{{ cloneSecs < CLONE_MIN_S ? `（至少 ${CLONE_MIN_S} 秒）` : '' }}</em></span>
          <button class="btn clone-btn" type="button" :class="{ rec: cloneRec }" :disabled="cloneBusy" @click="cloneToggle">
            {{ cloneBusy ? '正在克隆音色…' : cloneRec ? '停止并克隆' : '🎙️ 克隆我的声音' }}
          </button>
          <p class="eng-note" style="margin: 8px 0 0">
            点一下开麦克风，<b>自然朗读 20 秒左右</b>（平台要求至少 10 秒，录满 60 秒自动提交），再点「停止并克隆」——生成你的专属音色并自动选中。
            克隆免费；克隆出的音色<b>第一次</b>用于朗读/试听时 MiniMax 收一次性使用费（约 ¥9.9），之后不再收。
          </p>
          <p v-if="cloneNotice" class="notice" style="margin-top: 8px">{{ cloneNotice }}</p>
        </div>
        <div class="field">
          <span class="lab">语速 <em>{{ app.voiceRate.toFixed(2) }}×</em></span>
          <input class="range" type="range" :style="sliderAt(app.voiceRate, VOICE_LIMITS.rate)" :min="VOICE_LIMITS.rate.min" :max="VOICE_LIMITS.rate.max" step="0.05" :value="app.voiceRate" @input="onRate" />
          <div class="scale rate"><span>慢</span><span>正常</span><span>快</span></div>
        </div>
      </template>

      <!-- 本地语音合成（Kokoro-82M）：选音色（103 个内置音色按 中文女声/中文男声/英文 分组）。服务没起时如实提示、不给空控件。 -->
      <template v-else-if="app.speakEngine === 'local'">
        <label v-if="localTts.up && localVoiceGroups.length" class="field">
          <span class="lab">本地音色 <em>{{ localTts.voices?.length || 0 }} 个可选</em></span>
          <select class="sel" :value="app.localVoiceName" @change="app.setLocalVoiceName(($event.target as HTMLSelectElement).value)">
            <option value="">默认音色（{{ localDefaultVoiceLabel }}）</option>
            <optgroup v-for="g in localVoiceGroups" :key="'lg-' + g.label" :label="g.label">
              <option v-for="d in g.items" :key="'lv-' + d.voice" :value="d.voice">{{ d.display_name || d.voice }}</option>
            </optgroup>
          </select>
        </label>
      </template>

      <!-- 微软在线嗓音（Edge「大声朗读」神经嗓音）：选嗓音 + 语速。免费·无需密钥·需联网；到不了微软会自动退回浏览器嗓音，请留意实际使用的嗓音。 -->
      <template v-else>
        <label class="field">
          <span class="lab">朗读嗓音</span>
          <select class="sel" :value="app.edgeVoiceName" @change="app.setEdgeVoiceName(($event.target as HTMLSelectElement).value)">
            <option value="">自动匹配语言</option>
            <optgroup v-for="g in edgeVoiceGroups" :key="g.key" :label="g.label">
              <option v-for="v in g.voices" :key="v.id" :value="v.id">{{ v.label }}</option>
            </optgroup>
          </select>
        </label>
        <p class="seg2-tip">不选时按内容语言自动挑嗓音：中文用晓晓，英/日/韩/俄自动换对应嗓音。</p>
        <p v-if="edgeVoices.loading" class="loading">正在获取微软在线嗓音清单…</p>

        <!-- 语速 -->
        <div class="field">
          <span class="lab">语速 <em>{{ app.voiceRate.toFixed(2) }}×</em></span>
          <input class="range" type="range" :style="sliderAt(app.voiceRate, VOICE_LIMITS.rate)" :min="VOICE_LIMITS.rate.min" :max="VOICE_LIMITS.rate.max" step="0.05" :value="app.voiceRate" @input="onRate" />
          <div class="scale rate"><span>慢</span><span>正常</span><span>快</span></div>
        </div>
      </template>

      <!-- 试听 / 恢复默认：四档通用（试听按当前引擎发声；大模型/本地/微软没就位则退回浏览器嗓音念给你听，绝不哑火） -->
      <div class="actions">
        <button class="btn primary" @click="preview">{{ speaking ? '停止试听' : '试听' }}</button>
        <button class="btn" @click="onReset">恢复默认</button>
      </div>
      <!-- 合成在途实时计秒：让"正在干活"看得见；等过 8 秒按「当前引擎」如实给对症排查法（微软档指 speech.platform.bing.com、
           大模型档指 MiniMax 域名、本地档是本机运算与网络无关）——用户 2026-07-03「点试听没声音」，2026-07-08 edge 设为默认后修正误导 -->
      <p v-if="previewSecs > 0" class="synth-wait">
        正在合成试听语音…已等 {{ previewSecs }} 秒<template v-if="previewSecs >= 8">。{{ slowSynthHint }}</template>
      </p>
      <p v-if="notice" class="notice">{{ notice }}</p>
    </div>
  </div>
</template>

<style scoped>
/* 内嵌进「语音与朗读」设置时：不要弹层，只是一段控件 */
.voice-embed {
  display: block;
}
.voice-inner {
  border-top: 1px solid var(--line-soft);
  padding: 16px 0 0;
  margin-top: 6px;
}
.overlay {
  position: fixed;
  inset: 0;
  z-index: 55;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: var(--overlay-bg);
}
.panel {
  width: min(520px, 100%);
  max-height: 86dvh;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 0 22px 22px;
  border-radius: var(--ui-panel-radius);
  background: var(--dialog-surface);
  box-shadow: var(--ui-shadow);
}
.ph {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 58px;
  background: var(--dialog-surface);
}
.ph strong {
  font-size: var(--ui-title);
  font-weight: 600;
  color: var(--fg);
}
.x {
  order: -1; /* 关闭统一在左上角 */
  flex: none;
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  margin-left: -4px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: var(--chip-bg);
  color: var(--fg-dim);
  font-size: 14px;
  cursor: pointer;
}
.x :deep(svg) { width: 14px; height: 14px; }
.x:hover { color: var(--fg); background: var(--chip-hover); }
.hint, .seg2-tip, .eng-note, .loading, .cloud-warn, .synth-wait, .notice {
  font-size: var(--font-caption);
  line-height: 1.65;
  color: var(--fg-dim);
}
.hint { margin-bottom: 18px; }
.empty.rich {
  padding: 26px 16px;
  text-align: center;
}
.rt {
  margin: 0 0 6px;
  font-size: var(--font-reading);
  font-weight: 600;
  color: var(--fg);
}
.rs {
  margin: 0;
  font-size: var(--font-caption);
  line-height: 1.6;
  color: var(--fg-dim);
}
.field {
  display: block;
  margin-bottom: 20px;
}
.lab {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: var(--font-control);
  font-weight: 500;
  color: var(--fg);
  margin-bottom: 7px;
}
.lab em {
  font-style: normal;
  font-weight: 400;
  font-size: var(--font-caption);
  color: var(--fg-dim);
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.sel {
  min-width: 0;
  width: 100%;
  min-height: 36px;
  border: 1px solid var(--glass-border);
  background-color: var(--input-bg);
  border-radius: var(--control-radius);
  padding: 6px 11px;
  color: var(--fg);
  font-size: var(--font-control);
  outline: none;
}
.sel:focus {
  border-color: color-mix(in srgb, var(--primary-fill) 70%, transparent);
  box-shadow: var(--focus-ring);
}
.seg2 {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 2px;
  padding: 2px;
  border-radius: 10px;
  background: var(--chip-bg);
}
.seg2-b {
  min-width: 0;
  min-height: 30px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--fg);
  padding: 4px 6px;
  font-size: var(--font-caption);
  text-wrap: balance;
  cursor: pointer;
}
.seg2-b:not([aria-pressed=true]):hover { background: color-mix(in srgb, var(--fg) 5%, transparent); }
.seg2-b[aria-pressed=true] {
  background: var(--segment-on);
  box-shadow: var(--segment-shadow);
  font-weight: 600;
}
/* 说明文字跟着它上面那个控件走，离下一项远一些。 */
.seg2-tip { margin: 8px 0 0; }
.eng-note { margin: 2px 0 20px; }
.field + :is(.seg2-tip, .eng-note, .loading, .cloud-warn) { margin: -12px 0 20px; }
:is(.seg2-tip, .eng-note, .cloud-warn) + .loading { margin: -14px 0 20px; }
.eng-note b {
  color: var(--fg);
  font-weight: 600;
}
.cloud-warn { color: var(--warn); }
.synth-wait { margin: 10px 0 0; }
.notice {
  margin: 12px 0 0;
  padding: 10px 14px;
  border-radius: var(--ui-radius);
  background: var(--chip-bg); /* 嵌在设置里时外面已经是卡片底色，用同一个颜色就看不出这块提示 */
}
/* 自己画滑杆：浏览器自带的在深色下，没滑到的那一段是刺眼的白条。--at 是当前值所在的比例。 */
.range {
  --track: linear-gradient(to right, var(--primary-fill) calc(9px + (100% - 18px) * var(--at)), var(--switch-off) 0);
  appearance: none;
  display: block;
  margin: 0;
  width: 100%;
  height: 22px;
  background: none;
  cursor: pointer;
}
.range::-webkit-slider-runnable-track { height: 4px; border-radius: 2px; background: var(--track); }
.range::-moz-range-track { height: 4px; border-radius: 2px; background: var(--track); }
.range::-webkit-slider-thumb { appearance: none; width: 18px; height: 18px; margin-top: -7px; border-radius: 50%; background: #fff; box-shadow: 0 0 0 .5px #0000002e, 0 1px 3px #0000003d; }
.range::-moz-range-thumb { width: 18px; height: 18px; border: 0; border-radius: 50%; background: #fff; box-shadow: 0 0 0 .5px #0000002e, 0 1px 3px #0000003d; }
.range:focus-visible { outline: 3px solid color-mix(in srgb, var(--primary-fill) 62%, transparent); outline-offset: 2px; border-radius: 6px; }
@media (forced-colors: active) { .range { appearance: auto; } }
.scale {
  display: flex;
  justify-content: space-between;
  margin-top: 4px;
  font-size: var(--font-caption);
  color: var(--fg-dim);
}
/* 语速从 0.5 到 2 倍，正常的 1 倍在三分之一处；18px 是滑块圆钮的宽度。 */
.scale.rate { position: relative; }
.scale.rate span:nth-child(2) { position: absolute; left: calc(9px + (100% - 18px) / 3); transform: translateX(-50%); }
.actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 22px;
}
.btn {
  min-height: 34px;
  min-width: 96px;
  padding: 6px 20px;
  border: 0;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: var(--font-control);
  font-weight: 500;
  cursor: pointer;
}
.btn:hover:not(:disabled) {
  background: var(--chip-hover);
}
.btn.primary {
  order: 1;
  color: #fff;
  background: var(--primary-fill);
  font-weight: 600;
}
.btn.primary:hover:not(:disabled) { background: var(--primary-hover); }
/* 声音克隆按钮：录音中变琥珀色，看得出麦克风开着 */
.clone-btn.rec, .clone-btn.rec:hover:not(:disabled) {
  color: var(--text-amber);
  background: color-mix(in srgb, var(--text-amber) 12%, transparent);
}
.clone-btn:disabled {
  opacity: 0.6;
  cursor: default;
}
@media (max-width: 860px) {
  .seg2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (hover: none), (max-width: 860px) {
  .seg2-b, .sel, .btn { min-height: 42px; }
  .range { min-height: 40px; }
}
/* 小于 16px 时，手机浏览器点一下会放大整页。 */
@media (hover: none) { .sel { font-size: max(16px, var(--font-control)); } }
</style>

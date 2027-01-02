<script setup lang="ts">
import { ui as uiText, uiLocale } from '../i18n/ui';
// 实时翻译（独立功能·用户 2026-08-04 明令「打开麦克风说话，实时显示翻译后的文字」）：
// 麦克风常开 → VAD 自动切句（micvad·与语音输入同一套）→ /api/chat/asr 出原文 → /api/chat/translate 出译文，
// 说一句翻一句、原文上小字译文下大字滚动上屏。识别走本机 SenseVoice/云端语音识别（与语音输入同一路），翻译走当前对话模型。
import { microphoneError, microphoneProblem, requestMicrophone } from '../utils/deviceAccess';
import { clientOs } from '../utils/platform';
import { ICONS } from '../utils/icons';
import { saveBlob } from '../utils/textfile';
import { nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue';
import { useAuthStore } from '../stores/auth';
import { MicSegmenter, frameRms } from '../utils/micvad';
import { bytesToBase64, encodeWavPcm16Mono } from '../utils/wavenc';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: 'close'): void }>();

interface Seg {
  id: number;
  src: string;
  dst: string;
  state: 'busy' | 'done' | 'error';
  err?: string;
}

const auth = useAuthStore();
const owner = auth.identityEpoch;
const lifetime = new AbortController();
const username = auth.user?.username;
const sameSession = () => !lifetime.signal.aborted && auth.identityEpoch === owner && auth.user?.username === username;
const recording = ref(false);
const errText = ref('');
const segs = ref<Seg[]>([]);
const target = ref('');
const listEl = ref<HTMLElement | null>(null);
// 翻译记录文档（用户 2026-08-05：保存按钮把本次翻译存成一整个文档·记录里查看/下载/每条可删）
const showHistory = ref(false);
const docs = ref<{ id: string; at: number; title: string; count: number }[]>([]);
const viewDoc = ref<{ title: string; markdown: string; at?: number; count?: number } | null>(null);
const savingDoc = ref(false);
const saveMsg = ref('');
const confirmClearSegs = ref(false); // 清空字幕先确认（打了半天的字幕误点清空很心疼——与别处清空类一致）

let noticeTimer: ReturnType<typeof setTimeout> | undefined;
let noticeVersion = 0;
function clearNotice() {
  noticeVersion++;
  if (noticeTimer !== undefined) clearTimeout(noticeTimer);
  noticeTimer = undefined;
  saveMsg.value = '';
}

async function saveSession() {
  clearNotice();
  const version = noticeVersion;
  const notify = (text: string, wait: number) => {
    if (version !== noticeVersion || !props.open || !sameSession()) return;
    saveMsg.value = text;
    noticeTimer = setTimeout(clearNotice, wait);
  };
  const srcAll = segs.value.map((s) => s.src).join(' ').trim();
  const dstAll = segs.value.filter((s) => s.dst.trim()).map((s) => s.dst.trim()).join(' ').trim();
  if (!srcAll && !dstAll) {
    notify(uiText('还没有内容可保存'), 2500);
    return;
  }
  savingDoc.value = true;
  const now = new Date();
  const title = uiText('实时翻译记录') + ' ' + now.toLocaleString(uiLocale.value, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const head = uiText('> 目标语言：') + (uiLocale.value === 'en' ? ': ' : '') + (target.value || uiText('中英互译'));
  const count = uiText('共') + ' ' + segs.value.length + ' ' + uiText('句');
  const md = ['# ' + title, '', [head, count, now.toLocaleString(uiLocale.value)].join(' · '), '',
    uiText('## 译文'), '', dstAll || uiText('（无）'), '', uiText('## 原文'), '', srcAll || uiText('（无）'), ''].join('\n');
  try {
    const r = await fetch('/api/chat/translate/docs', { method: 'POST', headers: headers(), signal: lifetime.signal, body: JSON.stringify({ title, markdown: md, count: segs.value.length }) });
    const j = (await r.json()) as { ok?: boolean; error?: string };
    notify(j.ok ? uiText('✓ 已保存（点右上角「记录」查看/下载）') : (j.error || uiText('保存失败')), 3000);
  } catch {
    notify(uiText('保存失败（连接问题）'), 3000);
  }
  savingDoc.value = false;
}

async function openHistory() {
  if (showHistory.value) {
    showHistory.value = false;
    viewDoc.value = null;
    return;
  }
  showHistory.value = true;
  viewDoc.value = null;
  try {
    const r = await fetch('/api/chat/translate/docs', { headers: headers(), signal: lifetime.signal });
    const j = (await r.json()) as { items?: { id: string; at: number; title: string; count: number }[] };
    if (sameSession()) docs.value = j.items || [];
  } catch {
    if (sameSession()) docs.value = [];
  }
}

async function viewDocContent(id: string) {
  try {
    const r = await fetch('/api/chat/translate/docs/' + id + '/content', { headers: headers(), signal: lifetime.signal });
    const doc = (await r.json()) as { title: string; markdown: string };
    if (sameSession()) viewDoc.value = doc;
  } catch { /* 读取失败不打扰 */ }
}

/** 下载 Word：生成要一会儿——按钮给 loading 态，失败也别静默（慢和失败用户要分得清）。 */
const downloadingId = ref<string>('');
async function downloadDoc(id: string, title: string) {
  if (downloadingId.value) return; // 防连点
  downloadingId.value = id;
  try {
    const r = await fetch('/api/chat/translate/docs/' + id + '/download', { headers: headers(), signal: lifetime.signal });
    if (!sameSession()) return;
    if (!r.ok) {
      errText.value = uiText('生成 Word 没成功（') + r.status + uiText('），请稍后再试。');
      return;
    }
    const blob = await r.blob();
    if (sameSession()) saveBlob(blob, (title || '实时翻译记录') + '.docx');
  } catch {
    if (sameSession()) errText.value = uiText('下载没成功——可能是网络断了，请稍后再试。');
  } finally {
    downloadingId.value = '';
  }
}

/** 删除翻译记录：先确认（打了半天的记录误删很心疼）；失败要报一声（静默会让用户以为删掉了）。 */
const confirmDelId = ref<string>('');
const delBusy = ref(false);
async function deleteDoc(id: string) {
  if (delBusy.value) return;
  delBusy.value = true;
  try {
    const r = await fetch('/api/chat/translate/docs/' + id, { method: 'DELETE', headers: headers(), signal: lifetime.signal });
    if (!sameSession()) return;
    if (!r.ok) {
      errText.value = uiText('删除没成功（') + r.status + uiText('），请稍后再试。');
      return;
    }
    docs.value = docs.value.filter((d) => d.id !== id);
    viewDoc.value = null;
    confirmDelId.value = '';
  } catch {
    if (sameSession()) errText.value = uiText('删除没成功——可能是网络断了，请稍后再试。');
  } finally {
    delBusy.value = false;
  }
}

const TARGETS = [
  { v: '', get label() { return uiText('中英互译（自动）'); } },
  { v: 'English', get label() { return uiText('翻译成 English'); } },
  { v: '中文', get label() { return uiText('翻译成中文'); } },
  { v: '日本語', get label() { return uiText('翻译成日语'); } },
  { v: '한국어', get label() { return uiText('翻译成韩语'); } },
];

const capture = shallowRef<AbortController | null>(null);
let stream: MediaStream | null = null;
let ctx: AudioContext | null = null;
let source: MediaStreamAudioSourceNode | null = null;
let proc: ScriptProcessorNode | null = null;
let vad = new MicSegmenter();
let segChunks: Float32Array[] = [];
let sampleRate = 48000;
let seq = 0;
const listeningNow = ref(false); // 正在收声（一开口就有生命迹象·不等切句）
const recognizing = ref(0); // 同时识别多句时，先返回的一句不能把其他句子的提示清掉。
let captions = new AbortController();
function clearCaptions() {
  captions.abort();
  captions = new AbortController();
  recognizing.value = 0;
  segs.value = [];
  confirmClearSegs.value = false;
}

function headers(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (auth.token) h.Authorization = `Bearer ${auth.token}`;
  return h;
}

async function scrollBottom() {
  await nextTick();
  if (listEl.value) listEl.value.scrollTop = listEl.value.scrollHeight;
}

async function start() {
  if (!props.open || !sameSession() || capture.value) return;
  errText.value = microphoneProblem();
  if (errText.value) return;
  const request = new AbortController();
  capture.value = request;
  const active = () => capture.value === request && !request.signal.aborted && props.open && sameSession();
  try {
    const granted = await requestMicrophone(request.signal);
    // 权限弹窗可能在关闭后才返回，或在 Promise 交接的一瞬间被下一次录音取代。
    if (!granted) return;
    if (!active()) {
      releaseTracks(granted);
      return;
    }
    stream = granted;
  } catch (e) {
    if (!active()) return;
    capture.value = null;
    errText.value = microphoneError(e, clientOs);
    return;
  }
  try {
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    ctx = new Ctor();
    sampleRate = ctx.sampleRate;
    source = ctx.createMediaStreamSource(stream);
    proc = ctx.createScriptProcessor(4096, 1, 1);
    vad = new MicSegmenter({ silenceCutMs: 500 }); // 停顿 0.5 秒就切句（默认 0.7 偏肉·实时翻译要更跟嘴）
    segChunks = [];
    proc.onaudioprocess = (ev: AudioProcessingEvent) => {
      if (active()) onMicFrame(ev.inputBuffer.getChannelData(0));
    };
    source.connect(proc);
    proc.connect(ctx.destination); // 只读不写 → 无回声
    recording.value = true;
    // 预热本机语音识别（启动 3~5 秒藏进开口前的时间·没配云端识别时才预热，与语音输入同一口径）
    void fetch('/api/chat/asr/prewarm', { method: 'POST', headers: headers(), body: '{}', signal: request.signal }).catch(() => {});
  } catch {
    teardownMic();
    errText.value = uiText('启动录音失败');
  }
}

function onMicFrame(ch: Float32Array) {
  segChunks.push(new Float32Array(ch)); // 拷贝：inputBuffer 会复用
  const frameMs = (ch.length / sampleRate) * 1000;
  const action = vad.feed(frameRms(ch), frameMs);
  listeningNow.value = vad.speechMs > 0 && vad.silenceMs < vad.opts.silenceCutMs; // 一张口就亮「正在听」
  if (action === 'cut') {
    listeningNow.value = false;
    cutSegment();
  } else if (action === 'idle-reset') {
    listeningNow.value = false;
    segChunks = segChunks.slice(-2); // 一直没人说话：丢静音留尾巴防掐字头
    vad.noteKept(segChunks.length * frameMs);
  }
}

function cutSegment() {
  const chunks = segChunks;
  const had = vad.hasSpeech();
  segChunks = [];
  vad.reset();
  if (!had || !chunks.length) return;
  const wav = encodeWavPcm16Mono(chunks, sampleRate);
  void handleSegment(wav);
}

/** 一句的完整链路：识别出原文 → 上屏（占位）→ **流式**翻译逐字涌现（用户 2026-08-05「要流式输出」）。每句独立异步，互不等。 */
async function handleSegment(wav: ArrayBuffer) {
  // 收尾那句允许关窗后完成，清空字幕或切换身份后则不能再写入、更不能借用新账号的令牌。
  if (!sameSession()) return;
  const { signal } = captions;
  const language = target.value || undefined;
  const requestHeaders = headers();
  const current = () => !signal.aborted && sameSession();
  const mic = capture.value;
  recognizing.value++;
  let text = '';
  try {
    const r = await fetch('/api/chat/asr', {
      method: 'POST',
      headers: requestHeaders,
      signal,
      body: JSON.stringify({ audio: bytesToBase64(new Uint8Array(wav)) }),
    });
    const j = (await r.json()) as { text?: string; error?: string };
    if (!current()) return;
    text = (j.text || '').trim();
    if (!text && j.error && r.status >= 500) {
      if (capture.value === mic) errText.value = j.error;
      return;
    }
  } catch {
    if (current() && capture.value === mic) errText.value = uiText('识别服务连不上（后端没在跑？）');
    return;
  } finally {
    if (current()) recognizing.value--;
  }
  if (!text) return; // 这段只是气声/噪音：丢掉（不当没听清上屏）
  const seg = reactive<Seg>({ id: ++seq, src: text, dst: '', state: 'busy' });
  segs.value.push(seg);
  void scrollBottom();
  try {
    const r2 = await fetch('/api/chat/translate', {
      method: 'POST',
      headers: requestHeaders,
      signal,
      body: JSON.stringify({ text, target: language }),
    });
    if (!current()) return;
    if (!r2.ok || !r2.body) {
      seg.state = 'error';
      seg.err = uiText('翻译没出结果');
      void scrollBottom();
      return;
    }
    // NDJSON 流：{delta:分片}×N → {result:全文} / {error}——逐片上屏
    const reader = r2.body.getReader();
    const dec = new TextDecoder('utf-8');
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (!current()) return;
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line) as { delta?: string; result?: string; error?: string };
          if (typeof ev.delta === 'string') {
            seg.dst += ev.delta;
            void scrollBottom();
          } else if (ev.result) {
            seg.dst = ev.result;
            seg.state = 'done';
          } else if (ev.error) {
            seg.state = 'error';
            seg.err = ev.error;
          }
        } catch { /* 半行等下帧 */ }
      }
    }
    if (seg.state === 'busy') {
      if (seg.dst.trim()) seg.state = 'done'; // 流里没给 result 也有全文（兜底不丢）
      else {
        seg.state = 'error';
        seg.err = uiText('翻译没出结果');
      }
    }
  } catch {
    if (!current()) return;
    seg.state = 'error';
    seg.err = uiText('翻译服务连不上');
  }
  void scrollBottom();
}

function stop() {
  try {
    if (recording.value && vad.hasSpeech() && segChunks.length) cutSegment(); // 收尾这句也翻完，不丢
  } finally {
    teardownMic();
  }
}

function releaseTracks(media: MediaStream) {
  for (const track of media.getTracks()) {
    try { track.stop(); } catch { /* 继续释放其余轨道 */ }
  }
}

function teardownMic() {
  capture.value?.abort();
  capture.value = null;
  recording.value = false;
  listeningNow.value = false;
  if (proc) proc.onaudioprocess = null;
  try { proc?.disconnect(); } catch { /* 节点已经断开 */ }
  try { source?.disconnect(); } catch { /* 节点已经断开 */ }
  if (stream) releaseTracks(stream);
  try { void ctx?.close().catch(() => {}); } catch { /* 上下文已经关闭 */ }
  proc = null;
  source = null;
  stream = null;
  ctx = null;
  segChunks = [];
}

function toggle() {
  if (recording.value) stop();
  else void start();
}

watch(
  () => props.open,
  (v) => {
    if (!v) {
      clearNotice();
      stop();
    }
  },
);
onBeforeUnmount(() => {
  lifetime.abort();
  captions.abort();
  clearNotice();
  teardownMic();
});
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="tl-mask" v-backdrop-close="() => emit('close')">
      <div class="tl-card" role="dialog" aria-modal="true" aria-label="实时翻译">
        <div class="tl-head">
          <span class="tl-title"><span class="tl-ic" aria-hidden="true" v-html="ICONS.translate"></span>实时翻译</span>
          <select v-model="target" class="tl-select" title="目标语言" aria-label="目标语言">
            <option v-for="t in TARGETS" :key="t.v" :value="t.v">{{ t.label }}</option>
          </select>
          <button type="button" class="tl-hbtn" :class="{ on: showHistory }" title="已保存的翻译记录文档" @click="openHistory"><span class="tl-ic" aria-hidden="true" v-html="ICONS.history"></span>记录</button>
          <button type="button" class="tl-x" title="关闭" aria-label="关闭" @click="emit('close')" v-html="ICONS.close"></button>
        </div>

        <div class="tl-status" :class="{ on: recording }">
          <span class="tl-dot"></span>
          <span v-if="recording">正在听——说一句、翻一句，译文自动上屏</span>
          <span v-else>点击下方「开始说话」，打开麦克风边说边翻</span>
        </div>
        <div v-if="listeningNow" class="tl-livehint">正在听您说…</div>
        <div v-else-if="recognizing" class="tl-livehint">识别中…（翻译马上跟上）</div>
        <div v-if="errText" class="tl-err">⚠️ {{ errText }}</div>

        <div ref="listEl" class="tl-list">
          <template v-if="showHistory">
            <div v-if="viewDoc" class="tl-docview">
              <div class="tl-docview-head">
                <span class="tl-docview-title">{{ viewDoc.title }}</span>
                <button type="button" class="tl-hbtn" @click="viewDoc = null">返回列表</button>
              </div>
              <pre class="tl-docview-body">{{ viewDoc.markdown }}</pre>
            </div>
            <template v-else>
              <div v-if="!docs.length" class="tl-empty">还没有保存过翻译记录——点下方「保存」把本次内容存成一个 Word 文档。</div>
              <div v-for="d in docs" :key="d.id" class="tl-seg tl-docrow">
                <div class="tl-docrow-info">
                  <div class="tl-doctitle">{{ d.title }}</div>
                  <div class="tl-htime">{{ new Date(d.at).toLocaleString(uiLocale) }} · {{ d.count }} 句</div>
                </div>
                <div class="tl-docrow-acts">
                  <button type="button" class="tl-hbtn" @click="viewDocContent(d.id)">查看</button>
                  <button type="button" class="tl-hbtn" :disabled="!!downloadingId" @click="downloadDoc(d.id, d.title)">{{ downloadingId === d.id ? '生成中…' : '下载' }}</button>
                  <template v-if="confirmDelId === d.id">
                    <button type="button" class="tl-hbtn tl-del" :disabled="delBusy" @click="deleteDoc(d.id)">确认删除</button>
                    <button type="button" class="tl-hbtn" :disabled="delBusy" @click="confirmDelId = ''">取消</button>
                  </template>
                  <button v-else type="button" class="tl-hbtn tl-del" @click="confirmDelId = d.id">删除</button>
                </div>
              </div>
            </template>
          </template>
          <template v-else>
            <div v-if="!segs.length" class="tl-empty">
              <span>开口试试：「你好，欢迎来我们工厂参观」——</span><span>识别走本机语音识别（离线免费），</span><span>翻译走您配置的对话模型。</span>
            </div>
            <!-- 一整段式（用户 2026-08-05「流式输出不要一行一行的，都放在一整段里面」）：原文整段小字、译文整段大字流式续写 -->
            <div v-else class="tl-flow selectable">
              <div class="tl-flow-src">{{ segs.map((s) => s.src).join(' ') }}</div>
              <div class="tl-flow-dst">
                <template v-for="s in segs" :key="s.id"><template v-if="s.state === 'error'">⚠️（这句没翻成） </template><template v-else>{{ s.dst }} </template><span v-if="s.state === 'busy' && !s.dst" class="tl-caret">▍</span></template><span v-if="segs.length && segs[segs.length - 1].state === 'busy' && segs[segs.length - 1].dst" class="tl-caret">▍</span>
              </div>
            </div>
          </template>
        </div>

        <div v-if="saveMsg" class="tl-savemsg">{{ saveMsg }}</div>
        <div class="tl-foot">
          <button type="button" class="tl-mic" :class="{ rec: recording }" :disabled="!!capture && !recording" @click="toggle">
            <svg v-if="recording" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2.5"/></svg>
            <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M6 11a6 6 0 0 0 12 0M12 17v3.5M8.5 20.5h7"/></svg>
            {{ recording ? '停止' : '开始说话' }}
          </button>
          <button type="button" class="tl-save" :disabled="savingDoc" title="把本次翻译的所有内容保存为一个 Word 文档" @click="saveSession">
            <span v-if="!savingDoc" class="tl-ic" aria-hidden="true" v-html="ICONS.download"></span>{{ savingDoc ? '保存中…' : '保存' }}
          </button>
          <template v-if="segs.length && confirmClearSegs">
            <span class="tl-cq">清空本次全部字幕？</span>
            <button type="button" class="tl-clear" @click="clearCaptions">确认清空</button>
            <button type="button" class="tl-save" @click="confirmClearSegs = false">取消</button>
          </template>
          <button v-else-if="segs.length" type="button" class="tl-clear" title="清空字幕" @click="confirmClearSegs = true">清空</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.tl-mask {
  position: fixed;
  inset: 0;
  z-index: 90;
  background: var(--overlay-bg);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}
.tl-card {
  width: min(680px, 96vw);
  height: min(560px, 88vh);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.tl-head {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--line-soft);
}
.tl-title {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 8px;
}
.tl-ic { flex: none; display: block; }
.tl-ic :deep(svg), .tl-mic svg { display: block; width: 16px; height: 16px; }
.tl-x :deep(svg) { width: 14px; height: 14px; }
.tl-title .tl-ic { color: var(--action-ink); }
.tl-title .tl-ic :deep(svg) { width: 20px; height: 20px; }
.tl-status {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 11px 18px 8px;
  font-size: 13px;
  color: var(--fg-dim);
}
.tl-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--fg-faint);
  flex: none;
}
/* 和系统的麦克风提示一样，用橙点表示正在听。 */
.tl-status.on .tl-dot {
  background: var(--warn);
  animation: tlPulse 1.2s ease-in-out infinite;
}
.tl-status.on { color: var(--fg); }
@keyframes tlPulse {
  0%, 100% { opacity: 0.35; transform: scale(0.85); }
  50% { opacity: 1; transform: scale(1.15); }
}
.tl-err {
  margin: 0 18px 6px;
  font-size: 13px;
  line-height: 1.55;
  color: var(--danger);
}
.tl-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px 18px 14px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.tl-list > * {
  flex-shrink: 0;
}
.tl-empty {
  margin: auto;
  max-width: 400px;
  text-align: center;
  font-size: 14px;
  line-height: 1.75;
  color: var(--fg-dim);
}
.tl-empty > span { display: inline-block; } /* 按分句换行，不把词从中间断开 */
.tl-seg,
.tl-flow {
  padding: 13px 16px;
  border-radius: var(--ui-radius);
  background: var(--tile-bg);
}
.tl-livehint {
  margin: 0 18px 6px;
  font-size: 13px;
  color: var(--action-ink);
}
.tl-caret { color: var(--action-ink); animation: tlPulse 0.9s ease-in-out infinite; }
.tl-hbtn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 30px;
  padding: 4px 13px;
  border: none;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.tl-hbtn:not(:disabled):hover { background: var(--chip-hover); }
.tl-hbtn:disabled { opacity: 0.5; cursor: default; }
.tl-hbtn.on {
  background: color-mix(in srgb, var(--primary-fill) 14%, transparent);
  color: var(--action-ink);
}
.tl-savemsg { margin: 0 18px 8px; font-size: 13px; color: var(--fg-dim); }
.tl-docrow { display: flex; flex-wrap: wrap; align-items: center; gap: 9px; padding: 11px 13px 11px 16px; }
.tl-docrow-info { flex: 1 1 200px; min-width: 0; }
.tl-doctitle { font-size: 14px; font-weight: 500; color: var(--fg); overflow-wrap: anywhere; }
.tl-docrow-acts { display: flex; gap: 6px; flex: none; }
.tl-hbtn.tl-del { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
/* 后面跟着「取消」的那一枚是真正执行删除的，用红底。「取消」留在原来「删除」的位置，连点两下不会误删。 */
.tl-hbtn.tl-del:not(:last-child),
.tl-hbtn.tl-del:not(:disabled):hover { color: #fff; background: var(--danger-fill); }
.tl-docview { display: flex; flex-direction: column; gap: 9px; height: 100%; }
.tl-docview-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.tl-docview-title { min-width: 0; font-size: 15px; font-weight: 600; color: var(--fg); overflow-wrap: anywhere; }
.tl-docview-body {
  flex: 1;
  overflow-y: auto;
  margin: 0;
  font-family: inherit;
  font-size: 14px;
  line-height: 1.8;
  color: var(--fg);
  white-space: pre-wrap;
  word-break: break-word;
}
.tl-htime { font-size: 12px; color: var(--fg-dim); margin-top: 2px; }
/* 原文整段小字、译文整段大字（用户 2026-08-05「流式输出不要一行一行的，都放在一整段里面」） */
.tl-flow-src {
  font-size: 13px;
  color: var(--fg-dim);
  line-height: 1.7;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--line-soft);
}
.tl-flow-dst {
  padding-top: 10px;
  font-size: 17px;
  font-weight: 500;
  color: var(--fg);
  line-height: 1.75;
  word-break: break-word;
}
.tl-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 9px;
  padding: 13px 16px;
  border-top: 1px solid var(--line-soft);
}
.tl-mic,
.tl-save,
.tl-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 40px;
  padding: 8px 18px;
  border: none;
  border-radius: var(--button-radius);
  background: var(--chip-bg);
  color: var(--fg);
  font-size: 14px;
  font-weight: 500;
  cursor: pointer;
}
/* 底栏最多同时排五样：开始、保存、问句、确认清空、取消。字不许折行，放不下就换到下一行。 */
.tl-mic, .tl-save, .tl-clear, .tl-cq { white-space: nowrap; }
.tl-mic {
  flex: 2 1 150px;
  background: var(--primary-fill);
  color: #fff;
  font-weight: 600;
}
.tl-mic:hover { background: var(--primary-hover); }
.tl-mic.rec { background: var(--danger-fill); }
.tl-mic.rec:hover { filter: brightness(1.06); }
.tl-save { flex: 1 1 auto; }
.tl-save:not(:disabled):hover { background: var(--chip-hover); }
.tl-save:disabled { opacity: 0.5; cursor: default; }
.tl-cq {
  font-size: 13px;
  color: var(--fg);
}
.tl-clear {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger) 9%, transparent);
}
.tl-clear:hover,
.tl-cq + .tl-clear { color: #fff; background: var(--danger-fill); }
@media (max-width: 700px) {
  .tl-mask { padding: max(6px, env(safe-area-inset-top)) 6px max(6px, env(safe-area-inset-bottom)); }
  .tl-card { width: 100%; height: min(620px, 100%); }
  .tl-card .tl-x { width: 40px; height: 40px; }
}
@media (max-width: 700px), (hover: none) {
  .tl-hbtn { min-height: 40px; }
}
/* 手机上标题栏放不下一行，语言和记录换到第二行，标题不折断。 */
@media (max-width: 430px) {
  .tl-empty { font-size: 13px; }
  .tl-head { flex-wrap: wrap; }
  .tl-title { flex-basis: calc(100% - 60px); }
  .tl-select { flex: 1; }
  .tl-mic, .tl-save, .tl-clear { padding-inline: 14px; }
}
</style>

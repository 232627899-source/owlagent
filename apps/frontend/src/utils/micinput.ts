import { ui as uiText } from '../i18n/ui.js';
/**
 * 麦克风语音输入控制器（2026-08-24 从 ChatHome.vue 等价拆出·第八片状态下沉）：
 * 流式语音输入整套状态机——开录建音频图、能量 VAD 切段（utils/micvad）、段编码 PCM WAV（utils/wavenc）、
 * 送 /api/chat/asr 识别、按说话顺序回填输入框；滚动识别上屏（开口段每 ~0.6s 抢先识别一版·定稿到来即替换）、
 * 用户手改就地固化（micBaked·定稿不再追加·绝不重复/覆盖）。原 ChatHome 811-1136 行整族平移，函数体逐字未改；
 * 对外只露工厂 createMicInput，组件注入 auth/input 两个依赖，拿回 micState/onMicClick/disposeMic 接线件。
 *
 * 用户 2026-07-03「取消 60 秒限制·不限时长·流式输入」+「是边听边输入到对话框里面的」：
 *  只在「使用体验」里开了语音输入(app.voiceInput)时，输入框才显示麦克风按钮（模板 v-if·不随本族）。
 *  录音走 Web Audio（ScriptProcessor 抓 Float32，无需 worklet 文件）；不再"攒满一整段停录才识别"，
 *  而是边录边用能量 VAD 在「说完一句的自然停顿」处切段（长句还有 3.5s 后逢小换气的软切），
 *  每段就地编码成 16bit 单声道 PCM WAV（本机 SenseVoice 只吃 PCM WAV）送 /api/chat/asr，识别结果按说话
 *  顺序回填——不限总时长、内存有界（单段封顶 15 秒，纯静音不攒不发）。
 *  真·边听边打字＝「滚动识别上屏」：还没说完的开口段每约 0.6s 拿"到目前为止的音频"先识别一版
 *  抢先显示在输入框里（micHypo·会随继续说话自我修正），段一定稿就用最终识别替换——字在说话过程中
 *  就持续上屏，不用等停顿。输入框内容始终 = 开录时的草稿(micBase) + 已定稿(micFinal) + 各段抢先文字；
 *  用户中途手动改输入框（含点发送清空）＝以他改后的为准：已显示的抢先文字就地"固化"成普通文字
 *  （对应段的定稿不再追加、绝不重复/覆盖他的改动），之后说的话进新段接着边听边打。
 */
import { clientOs } from './platform';
import { ref, type Ref } from 'vue';
import { microphoneProblem, microphoneError, requestMicrophone } from './deviceAccess';
import { MicSegmenter, frameRms } from './micvad';
import { encodeWavPcm16Mono, bytesToBase64 } from './wavenc';
import type { useAuthStore } from '../stores/auth';

export type MicState = 'idle' | 'recording' | 'transcribing';

/** 控制器依赖（组件注入）：auth＝登录态（识别/预热请求带 token）、input＝输入框草稿 ref（滚动上屏的唯一写入对象）。 */
export interface MicInputDeps {
  auth: ReturnType<typeof useAuthStore>;
  input: Ref<string>;
}

/** 建一台语音输入控制器（组件挂一台；模板接 micState/onMicClick，卸载调 disposeMic）。 */
export function createMicInput(deps: MicInputDeps) {
  const { auth, input } = deps;
  const micState = ref<MicState>('idle');
  let session = new AbortController();
  let opening = false;
  let micStream: MediaStream | null = null;
  let micCtx: AudioContext | null = null;
  let micSource: MediaStreamAudioSourceNode | null = null;
  let micProcessor: ScriptProcessorNode | null = null;
  let micSampleRate = 48000;
  let micVad = new MicSegmenter(); // 切段大脑（纯逻辑在 utils/micvad.ts·后端门禁真跑它）
  let segChunks: Float32Array[] = []; // 当前段已攒的采样（切段即清，不随录音时长无限涨）
  let micSeq = 0; // 分段序号（按说话顺序发出）；micSeq 同时就是"当前还开着口的段"的段号
  let micResults: (string | null | undefined)[] = []; // seq → 定稿识别文字；null=失败/空段；undefined=还没回
  let micFlushPtr = 0; // 已按序定稿的进度
  let micInflight = 0; // 在途定稿识别请求数（停录后等它清零才回空闲）
  let micAppended = false; // 本轮是否已上过字（决定停录后要不要提示没听清）
  let micErrAlerted = false; // 识别报错整轮只提示一次，绝不逐段弹窗轰炸
  let micSentAny = false; // 本轮是否发出过至少一段（区分「没说话」和「说了但没听清」）
  // —— 滚动识别上屏（边听边打字）的拼装状态 ——
  let micBase = ''; // 开录时输入框里已有的草稿（后接一个空格），机器文字拼在它后面
  let micFinal = ''; // 已定稿并纳入拼装的文字（按说话顺序累积）
  let micHypo: (string | undefined)[] = []; // seq → 该段的抢先识别文字（定稿到来即替换；开口段的会随说话自我修正）
  let micBaked = new Set<number>(); // 用户手改输入框时被"就地固化"的段号：文字已属于用户，定稿不再追加（防重复）
  let micComposed: string | null = null; // 上次拼装写进输入框的完整值（据此发现"用户手动改过"）
  let micPartialInflight = false; // 在途抢先识别请求——永远最多一个，绝不轰炸本机识别
  let micPartialSentMs = 0; // 上次抢先识别时开口段已累计的说话毫秒数（没攒出新话就不重发）
  let micPartialTimer: number | null = null; // 抢先识别节拍器（约 0.6s 一拍）

  /** 点麦克风：空闲→开录；录音中→停录（在途识别照常回填完）；识别收尾中→忽略（防重复点）。 */
  function onMicClick() {
    if (micState.value === 'idle') void startMicInput();
    else if (micState.value === 'recording') stopMicInput();
  }

  /** 开录：请求麦克风权限 → 建音频图 → 逐帧喂 VAD 分段（不设时长上限）。 */
  async function startMicInput() {
    if (micState.value !== 'idle') return;
    if (opening) return;
    const problem = microphoneProblem();
    if (problem) return alert(problem);
    opening = true;
    session.abort();
    session = new AbortController();
    const { signal } = session;
    try {
      const stream = await requestMicrophone(signal);
      if (!stream) return;
      micStream = stream;
    } catch (err) {
      if (!signal.aborted) alert(microphoneError(err, clientOs));
      return;
    } finally {
      if (!signal.aborted) opening = false;
    }
    try {
      const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      micCtx = new Ctor();
      micSampleRate = micCtx.sampleRate;
      micSource = micCtx.createMediaStreamSource(micStream);
      micProcessor = micCtx.createScriptProcessor(4096, 1, 1);
      // 归零本轮所有分段/回填状态
      micVad = new MicSegmenter();
      segChunks = [];
      micSeq = 0;
      micResults = [];
      micFlushPtr = 0;
      micInflight = 0;
      micAppended = false;
      micErrAlerted = false;
      micSentAny = false;
      // 滚动上屏基线：机器文字拼在开录时草稿的后面；micComposed 记住"现在框里是什么"，此后一变即知是用户改的
      micBase = input.value.trim() ? input.value.trim() + ' ' : '';
      micFinal = '';
      micHypo = [];
      micBaked = new Set();
      micComposed = input.value;
      micPartialInflight = false;
      micPartialSentMs = 0;
      if (micPartialTimer !== null) clearInterval(micPartialTimer);
      micPartialTimer = window.setInterval(() => {
        void tryPartial();
      }, 600);
      micProcessor.onaudioprocess = (ev: AudioProcessingEvent) => {
        onMicFrame(ev.inputBuffer.getChannelData(0));
      };
      micSource.connect(micProcessor);
      micProcessor.connect(micCtx.destination); // 只读 inputBuffer、不写 outputBuffer → 输出恒静音、无回声，但保证 onaudioprocess 持续触发
      micState.value = 'recording';
      // 预热：录音一开始就叫后端把本机语音识别拉起来（按需自启约 3~10 秒），启动时间藏进说话时间里
      void fetch('/api/chat/asr/prewarm', {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json', ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}) },
      }).catch(() => {});
    } catch {
      teardownMic();
      micState.value = 'idle';
      alert(uiText('启动录音失败'));
    }
  }

  /** 每帧（约 85ms）：采样攒进当前段 + 喂 VAD；VAD 说切就切段送识别、说丢就丢静音。 */
  function onMicFrame(ch: Float32Array) {
    segChunks.push(new Float32Array(ch)); // 必须拷贝：inputBuffer 会被复用
    const frameMs = (ch.length / micSampleRate) * 1000;
    const action = micVad.feed(frameRms(ch), frameMs);
    if (action === 'cut') {
      cutSegment(); // 一句说完（或连续说满 15 秒硬切）→ 这段送识别、开新段
    } else if (action === 'idle-reset') {
      segChunks = segChunks.slice(-2); // 一直没人说话：丢掉攒的静音、留两帧尾巴防掐下个字头
      micVad.noteKept(segChunks.length * frameMs);
    }
  }

  /** 把当前段封口：有真人声就编码 WAV 送定稿识别（结果按序回填），纯静音直接丢；随后开新段。
   *  该段的抢先文字（micHypo）留在屏上不动——定稿一到就替换，中间不闪没。 */
  function cutSegment() {
    const chunks = segChunks;
    const hadSpeech = micVad.hasSpeech();
    segChunks = [];
    micVad.reset();
    micPartialSentMs = 0; // 新开口段从零攒话
    if (!hadSpeech || !chunks.length) return;
    const wav = encodeWavPcm16Mono(chunks, micSampleRate);
    if (!wav || wav.byteLength <= 44) return;
    const seq = micSeq++;
    micSentAny = true;
    micInflight++;
    const { signal } = session;
    void (async () => {
      try {
        const b64 = bytesToBase64(new Uint8Array(wav));
        const resp = await fetch('/api/chat/asr', {
          method: 'POST', signal,
          headers: {
            'Content-Type': 'application/json',
            ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
          },
          body: JSON.stringify({ audio: b64 }),
        });
        const data = (await resp.json().catch(() => ({}))) as { text?: string; error?: string };
        if (signal.aborted) return;
        if (!resp.ok) {
          micResults[seq] = null;
          micSegError(data?.error || uiText('语音识别失败'));
        } else {
          micResults[seq] = String(data?.text || '').trim() || null;
        }
      } catch {
        if (signal.aborted) return;
        micResults[seq] = null;
        micSegError(uiText('语音识别请求失败：请确认后端在运行'));
      } finally {
        if (!signal.aborted) {
          micInflight--;
          flushMicResults();
          maybeFinishMic();
        }
      }
    })();
  }

  /** 定稿按「说话顺序」并入拼装（网络先后可能乱序，靠序号排队，绝不串位）：
   *  正常段＝定稿替换它的抢先文字；定稿失败/空而屏上已有抢先文字＝保留抢先文字（已见的字绝不收回）；
   *  被用户固化过的段＝什么都不追加（那些字已属于用户，追加就是重复）。 */
  function flushMicResults() {
    let changed = false;
    while (micFlushPtr < micSeq && micResults[micFlushPtr] !== undefined) {
      const seq = micFlushPtr;
      const text = micResults[seq];
      micFlushPtr++;
      const hypo = micHypo[seq];
      micHypo[seq] = undefined;
      changed = true;
      if (micBaked.has(seq)) {
        micBaked.delete(seq);
        continue; // 固化段：文字已在用户手里（或已随发送带走），定稿绝不再追加
      }
      const finalText = (text || '').trim() || (hypo || '');
      if (!finalText) continue; // 失败/空段且屏上也没字：跳过但进度照走，后面的段不被堵住
      micFinal += finalText; // SenseVoice 自带标点，中文段间不需要空格
      micAppended = true;
    }
    if (changed) composeMic();
  }

  /** 把「草稿 + 已定稿 + 各段抢先文字」拼装写进输入框（滚动上屏的唯一出口）。
   *  写之前先看框里是不是还是我们上次写的值——不是＝用户手动改过（含点发送清空）：
   *  以他改后的为准整体收编成新基底，已显示的抢先文字就地固化（对应定稿不再追加，绝不重复/覆盖），
   *  开着口的段固化后立即封口，之后说的话进新段接着边听边打。 */
  function composeMic() {
    if (micState.value === 'idle') return; // 整轮已结束：绝不再碰输入框
    if (micComposed !== null && input.value !== micComposed) {
      micBase = input.value;
      micFinal = '';
      let openBaked = false;
      for (let q = micFlushPtr; q <= micSeq; q++) {
        if (micHypo[q] !== undefined) {
          micBaked.add(q);
          micHypo[q] = undefined;
          if (q === micSeq) openBaked = true;
        }
      }
      micComposed = input.value;
      if (openBaked && micState.value === 'recording') cutSegment(); // 开口段已固化：封口开新段，后面的话照常上屏
    }
    let s = micBase + micFinal;
    for (let q = micFlushPtr; q <= micSeq; q++) {
      const h = micHypo[q];
      if (h) s += h;
    }
    if (input.value === s) {
      micComposed = s;
      return;
    }
    input.value = s;
    micComposed = s;
  }

  /** 抢先识别（边听边打字的心跳）：开口段攒出新话且没有在途请求时，把"到目前为止的音频"送识别，
   *  回来的文字抢先上屏（下一拍会自我修正）。失败保持安静——定稿那路会诚实报错，这里绝不弹窗轰炸。 */
  async function tryPartial() {
    if (micState.value !== 'recording' || micPartialInflight) return;
    const { signal } = session;
    const segId = micSeq;
    if (micBaked.has(segId)) return; // 开口段被用户固化：等 composeMic 封口开新段
    if (!micVad.hasSpeech()) return; // 还没攒出够格的人声
    if (micVad.speechMs < micPartialSentMs + 260) return; // 没新话就不重发（防原地空转重识别）
    const wav = encodeWavPcm16Mono(segChunks, micSampleRate);
    if (!wav || wav.byteLength <= 44) return;
    const sentMs = micVad.speechMs;
    micPartialInflight = true;
    try {
      const b64 = bytesToBase64(new Uint8Array(wav));
      const resp = await fetch('/api/chat/asr', {
        method: 'POST', signal,
        headers: {
          'Content-Type': 'application/json',
          ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
        },
        body: JSON.stringify({ audio: b64 }),
      });
      const data = (await resp.json().catch(() => ({}))) as { text?: string };
      if (signal.aborted || micSeq !== segId) return;
      micPartialSentMs = sentMs;
      if (!resp.ok) return;
      const t = String(data?.text || '').trim();
      // 只有这段还开着口（没被切走）且本轮还没结束，抢先文字才上屏；段已切走就等定稿，绝不错位。
      // （await 期间录音可能已被停掉；TS 的控制流收窄跨 await 不失效，故显式拓宽再比较）
      if (t && (micState.value as MicState) !== 'idle' && micSeq === segId && !micBaked.has(segId)) {
        micHypo[segId] = t;
        micAppended = true;
        composeMic();
      }
    } catch {
      if (!signal.aborted && micSeq === segId) micPartialSentMs = sentMs; // 网络失败也不原地重试轰炸；下一拍攒出新话再试
    } finally {
      if (!signal.aborted) micPartialInflight = false;
    }
  }

  /** 识别通道出错：整轮只提示一次，并顺手停录——识别都不通了，让人对着话筒白说没意义。 */
  function micSegError(msg: string) {
    if (micErrAlerted) return;
    micErrAlerted = true;
    alert(msg);
    if (micState.value === 'recording') stopMicInput();
  }

  /** 停录后：在途识别清零才回空闲；整轮说了话却一个字没出，如实提示一次「没听清」。 */
  function maybeFinishMic() {
    if (micState.value === 'recording') return; // 还在录，不收尾
    if (micInflight > 0) {
      micState.value = 'transcribing';
      return;
    }
    if (micState.value === 'transcribing') micState.value = 'idle';
    if (!micAppended && micSentAny && !micErrAlerted) {
      micSentAny = false; // 防重入重复弹
      alert(uiText('没听清，请再说一次'));
    }
  }

  /** 停录：封掉最后一段送识别；麦克风立即释放（红点消失），在途识别照常回填完才回空闲。 */
  function stopMicInput() {
    if (micState.value !== 'recording') return;
    cutSegment(); // 最后一段（内部自判：纯静音就地丢弃）
    teardownMic();
    segChunks = []; // 停录后残帧不再有用，释放内存
    micState.value = micInflight > 0 ? 'transcribing' : 'idle';
    maybeFinishMic();
  }

  /** 关麦克风、拆音频图、释放设备（红点消失）。可重复调用、幂等。 */
  function teardownMic() {
    if (micPartialTimer !== null) {
      clearInterval(micPartialTimer);
      micPartialTimer = null; // 停掉抢先识别节拍器（在途那一发由 tryPartial 自己的守卫丢弃）
    }
    try {
      if (micProcessor) micProcessor.onaudioprocess = null;
      micProcessor?.disconnect();
    } catch {
      /* 忽略 */
    }
    try {
      micSource?.disconnect();
    } catch {
      /* 忽略 */
    }
    try {
      if (micCtx && micCtx.state !== 'closed') void micCtx.close();
    } catch {
      /* 忽略 */
    }
    try {
      micStream?.getTracks().forEach((tk) => tk.stop());
    } catch {
      /* 忽略 */
    }
    micProcessor = null;
    micSource = null;
    micCtx = null;
    micStream = null;
  }

  /** 卸载/切走：确保麦克风被释放（绝不留着红点常亮）+ 残帧清掉。 */
  function disposeMic() {
    session.abort();
    opening = false;
    micState.value = 'idle';
    teardownMic();
    segChunks = [];
  }

  return {
    micState, // 模板：录音中红点/识别中转圈/空闲三态按钮
    onMicClick, // 模板：点麦克风（空闲开录·录音中停录）
    disposeMic, // onBeforeUnmount：释放麦克风、绝不留红点
  };
}

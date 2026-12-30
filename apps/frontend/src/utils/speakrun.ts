/**
 * 语音朗读控制器（2026-08-24 从 ChatHome.vue 等价拆出·第七片状态下沉）：
 * 把 AI 回复念出来的整套状态机——流式跟读/整条朗读、服务器合成（model/local/edge）/浏览器嗓音、
 * 断句入队→预取下批→边合成边播→失败退化浏览器嗓音（绝不哑火）。
 * 原 ChatHome 812-1334 行整族平移，函数体逐字未改；对外只露一个工厂 createSpeakController，
 * 组件把 app/auth/currentId/mdToPlainText 四个依赖注进来，拿回 speakingIdx/speakMsg 等接线件。
 *
 * 用户 2026-07-02 定调三档引擎：'model'＝配置的语音合成大模型（/api/chat/tts）、'local'＝本地 Kokoro（/api/chat/tts/local）、
 * 'browser'＝浏览器内置嗓音；任一档没就位自动退回浏览器嗓音，绝不哑火（后加第四档 'edge' 微软在线嗓音·2026-07-08 设为出厂默认）。
 * 用户 2026-07-03 再定调**流式朗读 + 自动朗读**：
 * ① 朗读不再「整篇合成完才开口」（等太久）：正文按句切批（utils/speakfeed.pullSentences），
 *    逐批打后端合成、**边合成边播**——播第 N 批时预取第 N+1 批，句间无缝；首批单句最快开口。
 * ② 「使用体验」里新增自动朗读开关：开启后 AI 回复**边生成边自动念**（跟着流式 delta 断句入队），不用再点「朗读」；
 *    思考过程 <think> 与代码块绝不念（speakfeed 里整段跳过）。
 * ③ 手动点「朗读」也走同一条流水线（同一份状态机，同一逻辑只留一处）。
 * ④ 浏览器也没有嗓音能力时按钮才隐藏（08#43 缺件优雅降级）。
 */
import { ref, type Ref } from 'vue';
import { pullSentences, batchCharCap, emaUpdate, stripUrlsForSpeech, stripListMarkerForSpeech, splitForTts } from './speakfeed';
import { autoEdgeVoiceForText } from './edgevoices';
import type { ViewMessage } from './conversation';
import type { useAppStore } from '../stores/app';
import type { useAuthStore } from '../stores/auth';

/** 控制器依赖（组件注入）：app＝语音偏好 store、auth＝登录态（合成请求带 token）、
 *  currentId＝当前对话 id（自动朗读只念眼前这窗）、mdToPlainText＝组件侧 markdown→纯文本（复制那条也用它，同一逻辑只留一处）。 */
export interface SpeakRunDeps {
  app: ReturnType<typeof useAppStore>;
  auth: ReturnType<typeof useAuthStore>;
  currentId: Ref<string>;
  mdToPlainText: (md: string) => string;
}

/** 一次朗读的全部状态（同一时刻至多一场）：流式跟读或整条朗读、服务器合成或浏览器嗓音，全在这一个状态机里。 */
interface SpeakRun {
  idx: number; // 消息下标（点亮哪条的「停止」按钮）
  msg: ViewMessage | null; // 流式跟读的消息（null＝整条一次性朗读）
  convId: string | null; // 流式跟读所在对话（点「停止生成」时连朗读一起停）
  engine: 'model' | 'local' | 'edge'; // 服务器合成引擎（degraded=true 时不再用）
  queue: string[]; // 已断句、待合成的纯文本句子
  feedPtr: number; // pullSentences 的断句水位（只对流式跟读有意义）
  feeding: boolean; // 回复还在生成中（onDone/onError 后置 false，念完队列即收尾）
  batches: number; // 已取批数（首批单句最快开口，后续批合并减少接缝）
  /** 本场实测「每字合成毫秒」速度账（emaUpdate 维护：变慢立即采纳·变快温和跟进）。
   *  刻意**按场立新账**（不跨场保留）：用户切换语音合成大模型后（后端按当前配置逐请求取模型），
   *  新一场首批单句就实测出新模型真速度、第二批起按它封批——绝不拿旧模型的快账攒出超 3 秒的大批
   *  （用户 2026-07-03「切换语音合成大模型的时候，段与段间隔也要封在 3 秒内」）。 */
  msPerChar: number | null;
  next: { url: string; text: string } | null; // 已合成、待播的下一批（预取一批实现无缝）
  playing: HTMLAudioElement | null; // 正在播的服务器音频
  pumping: boolean; // 合成泵在跑（防重入）
  degraded: boolean; // 已退回浏览器嗓音（引擎选 browser 时生来即 true）
  uttering: boolean; // 浏览器嗓音正在念（防重入）
  bVoice: SpeechSynthesisVoice | null; // 浏览器嗓音（选定后固定，别句句换嗓）
  bZh: SpeechSynthesisVoice | null; // 本机中文嗓音（云端嗓音静默时的替补）
  bPicked: boolean; // 嗓音已挑过（挑不到也不再挑）
  bProven: boolean; // 浏览器嗓音已证明能出声（之后不再上看门狗）
  abort: AbortController | null; // 在途合成请求（停止时中止）
  dead: boolean; // 已被停止（一切回调见它就收手）
}

/** 把语速夹到语音合成大模型可接受的区间（MiniMax 等 0.5~2.0）；非法值回 1（原生默认）。 */
export function clampTtsSpeed(v: number): number {
  const n = typeof v === 'number' && isFinite(v) ? v : 1;
  return Math.min(2, Math.max(0.5, n));
}

/** 浏览器嗓音是不是中文嗓（挑嗓音/找替补用）：lang 或 name 含中文线索即算。 */
export function ttsIsZh(v: SpeechSynthesisVoice): boolean {
  return /zh|chinese|中文|普通话|cmn|yue/i.test(`${v.lang} ${v.name}`);
}

/** 建一台朗读控制器（同一时刻至多一场朗读；组件挂一台、模板与流式层照返回件接线）。 */
export function createSpeakController(deps: SpeakRunDeps) {
  const { app, auth, currentId, mdToPlainText } = deps;
  const ttsSupported = typeof window !== 'undefined' && 'speechSynthesis' in window;
  const speakingIdx = ref(-1); // 正在朗读的消息下标；-1＝没有在读
  let speakRun: SpeakRun | null = null;
  /** 用户在流式跟读中手动按了「停止」的消息——本条后续 delta 不再自动重启朗读（尊重用户的停止）。 */
  const autoSpeakMuted = new WeakSet<ViewMessage>();

  /** 掐掉当前朗读场（音频/在途请求/队列全清）；浏览器嗓音的 cancel 由 stopSpeaking 统一做。 */
  function killSpeakRun(): void {
    const run = speakRun;
    if (!run) return;
    speakRun = null;
    run.dead = true;
    run.feeding = false;
    run.queue.length = 0;
    if (run.abort) {
      try {
        run.abort.abort();
      } catch {
        /* ignore */
      }
      run.abort = null;
    }
    if (run.next) {
      try {
        URL.revokeObjectURL(run.next.url);
      } catch {
        /* ignore */
      }
      run.next = null;
    }
    if (run.playing) {
      try {
        run.playing.pause();
        run.playing.src = '';
      } catch {
        /* ignore */
      }
      run.playing = null;
    }
  }
  /** 停掉一切正在进行的朗读：浏览器嗓音 + 服务器音频 + 在途合成请求（切条/停止/卸载统一走它）。 */
  function stopSpeaking(): void {
    if (ttsSupported) window.speechSynthesis.cancel();
    killSpeakRun();
  }
  /** 停止生成＝这条对话的自动跟读朗读也一起停（用户要的是"安静下来"，不能嘴上还接着念攒下的句子）。 */
  function stopSpeakForConv(convId: string): void {
    if (speakRun && !speakRun.dead && speakRun.msg && speakRun.convId === convId) {
      autoSpeakMuted.add(speakRun.msg);
      stopSpeaking();
      speakingIdx.value = -1;
    }
  }
  function speakMsg(m: ViewMessage, idx: number) {
    if (speakingIdx.value === idx) {
      // 再点正在读的这条＝停止（浏览器嗓音 / 服务器音频 / 在途请求都停掉）；
      // 若停的是流式跟读，本条后续 delta 不再自动重启（尊重用户的停止）。
      if (speakRun?.msg) autoSpeakMuted.add(speakRun.msg);
      stopSpeaking();
      speakingIdx.value = -1;
      return;
    }
    stopSpeaking(); // 切到另一条前先停掉上一条
    const raw = (m.content || '').trim();
    if (!raw) return;
    speakingIdx.value = idx;
    startSpeakRun(idx, null, raw); // 手动点＝整条朗读（同一条流式流水线：逐句合成、边合成边播，不再等整篇）
  }
  /** 自动朗读（用户 2026-07-03）：流式 delta 每来一段就喂断句器，凑满一句即入队合成——回复边生成边念。
   *  规矩：① 开关关着不念；② 正在跟读本条 → 继续喂；③ 有别的朗读在进行（手动点的/上一条）→ 新回复优先，
   *  但**手动整条朗读绝不打断**（用户明确点的）；④ 用户手动停过本条 → 不再自动重启；⑤ 只念眼前这窗的对话。 */
  function autoSpeakOnDelta(aiMsg: ViewMessage, arr: ViewMessage[], convId: string): void {
    const run = speakRun;
    if (run && !run.dead && run.msg === aiMsg) {
      speakFeedTick(); // 已在跟读本条——开关中途关掉也把这条喂完（feeding 不断炊，念到自然收尾）
      return;
    }
    if (!app.autoSpeak) return;
    if (autoSpeakMuted.has(aiMsg)) return; // 用户手动停过这条——不再自动重启
    if (run && !run.dead && !run.msg) return; // 手动整条朗读在播——不打断用户明确点的
    if (!run && speakingIdx.value >= 0) return; // 兜底：有别的朗读态在（理论不发生）
    if (currentId.value !== convId) return; // 已切到别的对话——只念眼前这窗
    const idx = arr.indexOf(aiMsg);
    if (idx < 0) return;
    stopSpeaking(); // 上一条的自动跟读让位：新回复优先
    speakingIdx.value = idx;
    startSpeakRun(idx, aiMsg, undefined, convId);
  }
  /** 朗读文本统一净化（同一逻辑只留一处，三个入队处共用）：先 markdown→纯文本，再净掉裸网址（逐字念网址很难听）、
   *  再剥行首有序列表号（「1.内容」不剥会被念成「一点内容」），最后 trim。显示/复制绝不走这里（要留可点真网址与真编号）。 */
  function toSpeechText(s: string): string {
    return stripListMarkerForSpeech(stripUrlsForSpeech(mdToPlainText(s))).trim();
  }
  /** 开一场朗读：msg 给了＝流式跟读（随 delta 断句入队）；msg 为 null＝整条朗读（wholeText 一次断完入队）。 */
  function startSpeakRun(idx: number, msg: ViewMessage | null, wholeText?: string, convId?: string): void {
    killSpeakRun(); // 双保险（调用方已 stopSpeaking）
    const run: SpeakRun = {
      idx,
      msg,
      convId: convId || null,
      engine: app.speakEngine === 'local' ? 'local' : app.speakEngine === 'edge' ? 'edge' : 'model',
      queue: [],
      feedPtr: 0,
      feeding: !!msg,
      batches: 0,
      msPerChar: null,
      next: null,
      playing: null,
      pumping: false,
      degraded: app.speakEngine === 'browser', // 用户明确选了浏览器嗓音 → 生来就走浏览器，不打服务器
      uttering: false,
      bVoice: null,
      bZh: null,
      bPicked: false,
      bProven: false,
      abort: null,
      dead: false,
    };
    speakRun = run;
    if (msg) {
      speakFeedTick(); // 已生成的部分先断一轮（自动朗读常在首个 delta 就触发，此时可能已有几句）
      return;
    }
    const { sentences } = pullSentences(wholeText || '', 0, true);
    const spoken = sentences.map(toSpeechText).filter(Boolean);
    if (!spoken.length) {
      finishSpeakRun(run); // 全是代码/思考/标点——没有可念的，诚实收尾
      return;
    }
    run.queue.push(...spoken);
    kickSpeakRun(run);
  }
  /** 流式跟读：从消息现有 content 的断句水位往后断新句，入队并拉泵。 */
  function speakFeedTick(): void {
    const run = speakRun;
    if (!run || run.dead || !run.msg || !run.feeding) return;
    const content = run.msg.content || '';
    if (content.length < run.feedPtr) {
      // 内容回退（重试清空等）——这场跟读作废
      stopSpeaking();
      speakingIdx.value = -1;
      return;
    }
    const r = pullSentences(content, run.feedPtr, false);
    run.feedPtr = r.ptr;
    if (!r.sentences.length) return;
    const spoken = r.sentences.map(toSpeechText).filter(Boolean);
    if (spoken.length) {
      run.queue.push(...spoken);
      kickSpeakRun(run);
    }
  }
  /** 回复生成完（onDone）：把结尾的半句也断出来，然后收火——队列念完即自然收尾。
   *  注意：流式层的 finally 保证 onDone 在 onError 之后也会到——那时 feeding 已被 speakFeedAbort 关掉，
   *  这里就**绝不再断新句**（content 里已拼上 ⚠️ 错误提示，念出来就闹笑话）。 */
  function speakFeedDone(msg: ViewMessage): void {
    const run = speakRun;
    if (!run || run.dead || run.msg !== msg) return;
    if (!run.feeding) {
      kickSpeakRun(run); // 出错已收火：只拉一把让泵收尾
      return;
    }
    const content = msg.content || '';
    if (content.length >= run.feedPtr) {
      const r = pullSentences(content, run.feedPtr, true);
      run.feedPtr = r.ptr;
      const spoken = r.sentences.map(toSpeechText).filter(Boolean);
      if (spoken.length) run.queue.push(...spoken);
    }
    run.feeding = false;
    kickSpeakRun(run); // 没新句也拉一把：让泵有机会收尾（队列早已念完的场合）
  }
  /** 回复中途出错（onError）：收火但不念结尾半句（⚠️ 错误提示在这之后才拼进 content，绝不会被念出来）。 */
  function speakFeedAbort(msg: ViewMessage): void {
    const run = speakRun;
    if (!run || run.dead || run.msg !== msg) return;
    run.feeding = false;
    kickSpeakRun(run);
  }
  /** 拉一把当前场的「出声引擎」：没退化走服务器合成泵，退化了走浏览器嗓音泵。 */
  function kickSpeakRun(run: SpeakRun): void {
    if (run.dead) return;
    if (run.degraded) speakBrowserPump(run);
    else void speakPump(run);
  }
  /** 队列空、没在播、没在合成、也不再有新句 → 这场朗读功成身退（按钮回落）。 */
  function maybeFinishSpeakRun(run: SpeakRun): void {
    if (run.dead || run.feeding || run.pumping || run.uttering) return;
    if (run.queue.length || run.next || run.playing) return;
    finishSpeakRun(run);
  }
  function finishSpeakRun(run: SpeakRun): void {
    run.dead = true;
    if (speakRun === run) speakRun = null;
    if (speakingIdx.value === run.idx) speakingIdx.value = -1;
  }
  /** 从队列取一批文本：首批只取单句（最快开口）；后续批贪心合并、上限按**本场实测**合成速度自适应
   *  （batchCharCap：3 秒预算 ÷ run.msPerChar 速度账·夹 16~240 字）——合成一批最多约 3 秒，
   *  批间静音封在 3 秒内（用户 2026-07-03：「每次输出和下一次输出间隔不要超过 3 秒」）。
   *  速度账按场立新账：换了语音合成大模型，首批单句实测出真速度、第二批起就按新账封批（切换也守 3 秒）。 */
  function takeBatch(run: SpeakRun): string {
    let s = run.queue.shift() || '';
    const cap = run.batches === 0 ? 0 : batchCharCap(run.msPerChar);
    // 微软档 + 没手动选嗓音（按内容语言自动挑）时，合批不跨语言边界：让每一批都是单一语言、
    // 配同一个嗓音——中文那句用晓晓念、英文那句用英文嗓音念，绝不把一句英文并进中文批里被晓晓念。
    // 其余情况（选了固定嗓音／model／local）语言不影响嗓音，照旧只按 3 秒预算合批，行为一字不变。
    const autoVoice = run.engine === 'edge' && !app.edgeVoiceName;
    const batchVoice = autoVoice ? autoEdgeVoiceForText(s) : undefined;
    while (cap && run.queue.length && s.length + run.queue[0].length <= cap) {
      if (autoVoice && autoEdgeVoiceForText(run.queue[0]) !== batchVoice) break; // 下一句换了语言 → 留到下一批用对应嗓音念
      if (!/[。！？!?；;，,.、：:…—]$/.test(s)) s += '。'; // 句间没标点就补个句号，念起来有停顿
      s += run.queue.shift() as string;
    }
    run.batches++;
    return s;
  }
  /** 服务器合成泵：预取一批（合成下一批音频）+ 播一批，循环到队列干、播放完。
   *  播第 N 批的同时后台合成第 N+1 批——批间无缝；任何一步失败/被拦 → 整场退回浏览器嗓音接着念（绝不丢句）。 */
  async function speakPump(run: SpeakRun): Promise<void> {
    if (run.pumping || run.dead || run.degraded) return;
    run.pumping = true;
    try {
      for (;;) {
        if (run.dead) return;
        if (!run.next && run.queue.length) {
          const text = takeBatch(run);
          const url = await synthOne(run, text);
          if (run.dead) {
            if (url) URL.revokeObjectURL(url);
            return;
          }
          if (url === null) {
            degradeToBrowser(run, text); // 没配模型/合成失败 → 浏览器嗓音接着念（含这批）
            return;
          }
          run.next = { url, text };
          continue;
        }
        if (!run.playing && run.next) {
          const { url, text } = run.next;
          run.next = null;
          const audio = new Audio(url);
          audio.volume = app.voiceVolume ?? 1;
          run.playing = audio;
          const onDone = () => {
            URL.revokeObjectURL(url);
            if (run.playing === audio) run.playing = null;
            if (!run.dead) kickSpeakRun(run); // 播完这批 → 播下一批/继续预取/收尾
          };
          audio.onended = onDone;
          audio.onerror = onDone; // 播到一半坏了：跳过这批接着走（下批大概率正常）
          try {
            await audio.play();
          } catch {
            // 自动播放被浏览器拦住/起播失败 → 退回浏览器嗓音把这批接着念
            URL.revokeObjectURL(url);
            if (run.playing === audio) run.playing = null;
            if (!run.dead) degradeToBrowser(run, text);
            return;
          }
          continue;
        }
        break; // 没活可干：等 enqueue / 播完回调 / feedDone 再拉泵
      }
    } finally {
      run.pumping = false;
    }
    maybeFinishSpeakRun(run);
  }
  // —— 微软在线嗓音「本会话连不通就别再白等」（用户 2026-07-08 把 edge 设为默认后的责任兜底）——
  //   edge 走的是微软服务器；若本机网络到不了微软，原来每念一条消息都会先打一次 edge、失败再退回浏览器嗓音——
  //   最糟的是网络把连接闷掉（不是快速拒绝）时，后端要等满 20 秒超时才返回，于是**每条消息都要卡约 20 秒**才出声。
  //   这里在本会话内**连着 2 条都失败**才判定"连不通"（防偶发一次抖动就误伤整场 edge 本能用的用户），之后同一会话
  //   直接走浏览器嗓音、不再白等；刷新页面（新会话）自动重试 edge。只是省掉白等那一趟，绝不改变"念得出、不哑火"。
  let edgeSynthDown = false; // 本会话已判定连不通微软（刷新即清零重试）
  let edgeFailStreak = 0; // 连续失败计数（成功即清零）
  // 微软在线嗓音走境外服务器：网络被"闷住"（连接挂着既不通也不拒绝）时，后端要等满 20 秒才超时——
  //   自动朗读就成了"干等一大截才出声"，用户体感等同哑火。这里在客户端先设一道更短的超时：
  //   连不通就尽快中止、退回浏览器嗓音先出声（绝不哑火），并判定本会话别再白等（刷新页面自动重试微软）。
  const EDGE_SYNTH_CLIENT_TIMEOUT_MS = 8000;
  function noteEdgeOutcome(engine: SpeakRun['engine'], ok: boolean): void {
    if (engine !== 'edge') return; // 只统计 edge；model/local 各有各的就位判断，别混
    if (ok) {
      edgeFailStreak = 0;
      return;
    }
    edgeFailStreak++;
    if (edgeFailStreak >= 2) edgeSynthDown = true;
  }
  /** 合成一批：engine='model' 打 /api/chat/tts（配置的语音合成大模型），'local' 打 /api/chat/tts/local（本地 Kokoro），
   *  'edge' 打 /api/chat/tts/edge（微软在线神经嗓音）。
   *  成功回音频 objectURL；没配模型（JSON 回执）/失败/中止一律回 null（由调用方决定退化或收手）。
   *  顺手实测「这批合成花了多少毫秒/字」记进本场速度账——takeBatch 靠它把下一批封在 3 秒预算内。 */
  async function synthOne(run: SpeakRun, text: string): Promise<string | null> {
    if (run.engine === 'edge' && edgeSynthDown) return null; // 本会话已确认连不通微软 → 直接退回浏览器嗓音，别再白等一趟
    const ac = new AbortController();
    run.abort = ac;
    // 仅微软在线嗓音套这道客户端超时：网络被闷住时别干等后端满 20 秒，尽快退回浏览器嗓音出声。
    //   本地/大模型首调常要几秒起模型，不套这道以免误伤；用户主动停止走 ac.signal.aborted 那条、不计失败。
    let edgeTimedOut = false;
    let edgeTimer = 0;
    if (run.engine === 'edge') {
      edgeTimer = window.setTimeout(() => {
        edgeTimedOut = true;
        try {
          ac.abort();
        } catch {
          /* ignore */
        }
      }, EDGE_SYNTH_CLIENT_TIMEOUT_MS);
    }
    const endpoint =
      run.engine === 'local' ? '/api/chat/tts/local' : run.engine === 'edge' ? '/api/chat/tts/edge' : '/api/chat/tts';
    const body: Record<string, unknown> =
      run.engine === 'local'
        ? { text, voice: app.localVoiceName || undefined }
        : run.engine === 'edge'
          ? { text, rate: clampTtsSpeed(app.voiceRate), voice: app.edgeVoiceName || autoEdgeVoiceForText(text) }
          : { text, speed: clampTtsSpeed(app.voiceRate), voiceId: app.modelVoiceId || undefined };
    const t0 = performance.now();
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      if (edgeTimer) {
        clearTimeout(edgeTimer);
        edgeTimer = 0;
      }
      if (run.abort === ac) run.abort = null;
      if (!resp.ok) {
        noteEdgeOutcome(run.engine, false);
        return null; // 502 等 → 退回浏览器嗓音
      }
      const ct = resp.headers.get('Content-Type') || '';
      if (ct.includes('application/json')) {
        noteEdgeOutcome(run.engine, false);
        return null; // {noModel:true} → 没配语音模型
      }
      const blob = await resp.blob();
      if (!blob || blob.size === 0) {
        noteEdgeOutcome(run.engine, false);
        return null;
      }
      // 实测每字合成毫秒记进本场速度账（emaUpdate：变慢立即采纳保 3 秒承诺·变快温和跟进防抖）
      run.msPerChar = emaUpdate(run.msPerChar, (performance.now() - t0) / Math.max(1, text.length));
      noteEdgeOutcome(run.engine, true); // 这批 edge 合成成功 → 连续失败计数清零
      return URL.createObjectURL(blob);
    } catch {
      if (edgeTimer) {
        clearTimeout(edgeTimer);
        edgeTimer = 0;
      }
      if (run.abort === ac) run.abort = null;
      if (edgeTimedOut) {
        // 客户端超时＝本机这会儿多半连不通微软：判定本会话别再白等，只有第一条会等这 8 秒、其余直接走浏览器嗓音
        edgeSynthDown = true;
        noteEdgeOutcome(run.engine, false);
      } else if (!ac.signal.aborted) {
        noteEdgeOutcome(run.engine, false); // 用户主动停止不算失败，只统计真正的连接/网络错
      }
      return null; // 中止/网络错——dead 与否由调用方判断
    }
  }
  /** 服务器合成走不通 → 整场退化到浏览器嗓音接着念：失败那批塞回队头（绝不丢句）；
   *  若上一批服务器音频还在播，等它播完再由回调接上浏览器嗓音（绝不重声叠音）。 */
  function degradeToBrowser(run: SpeakRun, pendingText: string): void {
    if (run.dead) return;
    run.degraded = true;
    if (run.next) {
      // 理论上退化时不会有已预取未播的批（防御性收掉，文本塞回队头保顺序）
      try {
        URL.revokeObjectURL(run.next.url);
      } catch {
        /* ignore */
      }
      run.queue.unshift(run.next.text);
      run.next = null;
    }
    if (pendingText) run.queue.unshift(pendingText);
    if (!run.playing) speakBrowserPump(run);
  }
  /** 浏览器嗓音泵：从同一个队列取批、逐段顺念（引擎选 browser、或服务器合成退化后都走这里）。
   *  单批过长时用 splitForTts 再切（浏览器 TTS 对超长单条会卡/截断），多出的段塞回队头保顺序。 */
  function speakBrowserPump(run: SpeakRun): void {
    if (run.dead || run.uttering || run.playing) return; // playing：退化时上一批服务器音频还在播——播完回调会再拉
    if (!ttsSupported) {
      // 浏览器也没有嗓音能力 → 诚实收尾（按钮回落），绝不假装在读
      run.queue.length = 0;
      run.feeding = false;
      finishSpeakRun(run);
      return;
    }
    let parts: string[] = [];
    while (!parts.length) {
      if (!run.queue.length) {
        maybeFinishSpeakRun(run);
        return;
      }
      parts = splitForTts(takeBatch(run));
    }
    if (parts.length > 1) run.queue.unshift(...parts.slice(1));
    speakBrowserOne(run, parts[0], false);
  }
  /** 念一段：嗓音只挑一次（选定的优先；否则**优先本机中文嗓音**——云端 Online/Natural 嗓音常静默不出声，再退任意中文）。
   *  看门狗守到首次开口为止——1.8s 没开口判静默 → 换本机中文嗓音把这段重念（只兜一次）；一旦开过口就不再守。 */
  function speakBrowserOne(run: SpeakRun, text: string, isRetry: boolean): void {
    const synth = window.speechSynthesis;
    if (!run.bPicked) {
      run.bPicked = true;
      const list = synth.getVoices();
      const localZh = list.find((v) => ttsIsZh(v) && v.localService) || null;
      const picked = app.voiceName ? list.find((v) => v.name === app.voiceName) : undefined;
      run.bZh = localZh;
      run.bVoice = picked || localZh || list.find(ttsIsZh) || null;
    }
    run.uttering = true;
    const u = new SpeechSynthesisUtterance(text);
    const voice = isRetry ? run.bZh : run.bVoice;
    u.lang = voice?.lang || 'zh-CN';
    if (voice) u.voice = voice;
    // 语速/音调/音量：读「语音」面板的偏好（store 已夹到合法区间，默认 1/1/1 即原生默认）。
    u.rate = app.voiceRate;
    u.pitch = app.voicePitch;
    u.volume = app.voiceVolume;
    let started = false;
    let settled = false;
    let timer: number | undefined;
    const clear = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const failOver = () => {
      settled = true;
      clear();
      run.uttering = false;
      if (run.dead) return;
      if (!isRetry && run.bZh && run.bVoice !== run.bZh) {
        run.bVoice = run.bZh; // 之后的段也固定用本机中文嗓音
        speakBrowserOne(run, text, true);
      } else {
        // 换嗓也不行——诚实收尾（按钮回落），绝不空转装读
        run.queue.length = 0;
        run.feeding = false;
        finishSpeakRun(run);
      }
    };
    u.onstart = () => {
      started = true;
      run.bProven = true;
      clear();
    };
    u.onend = () => {
      if (settled) return;
      settled = true;
      clear();
      run.uttering = false;
      if (!run.dead) speakBrowserPump(run); // 顺念下一段
    };
    u.onerror = () => {
      if (settled) return;
      if (run.dead) {
        settled = true;
        clear();
        run.uttering = false;
        return;
      }
      failOver();
    };
    synth.speak(u);
    // 看门狗守到首次开口（检测云端嗓音静默）；开过口就证明嗓音能出声，不再守。
    if (!run.bProven && !isRetry) {
      timer = window.setTimeout(() => {
        if (!started && !settled && !run.dead) {
          synth.cancel(); // cancel 会异步触发本段 onend/onerror——settled 已置，不会双跑
          failOver();
        }
      }, 1800);
    }
  }

  return {
    ttsSupported, // 模板：浏览器没嗓音能力时隐藏朗读按钮（缺件优雅降级）
    speakingIdx, // 模板：点亮正在读那条的「停止」
    speakMsg, // 模板：点「朗读/停止」
    autoSpeakOnDelta, // 流式层：delta 喂断句（自动朗读边生成边念）
    speakFeedDone, // 流式层：onDone 收尾（结尾半句也念上）
    speakFeedAbort, // 流式层：onError 收火（⚠️ 错误提示绝不被念出来）
    stopSpeaking, // 切条/卸载统一停
    stopSpeakForConv, // 停止生成＝这条对话的自动跟读一起停
  };
}

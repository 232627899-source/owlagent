/**
 * 录屏「没录到声音」到底为什么——纯函数、零 DOM，供 StudioPanel 判因、剪辑器给对症提示、后端回归门禁共用。
 *
 * 为什么要有这一处：录完发现没声音，浏览器返回的那条「一条音频轨都没有」是同一个事实，但原因天差地别——
 *   ①压根没开麦克风、也没勾「启用系统音频」→ 该提醒下次记得开；
 *   ②开了系统声、可这次共享的是「某个窗口」→ 浏览器根本没法单独抓一个窗口里的声音，得改共享整屏或标签页；
 *   ③开了声、共享的也是整屏/标签页，但浏览器共享弹窗里那个**独立**的「分享系统音频 / 分享标签页音频」小勾没勾上
 *     （它和选「整个屏幕」是两码事、要单独勾）→ 该提醒下次把那个勾也勾上。
 * 老提示一律说成「你没开系统音频」，对第②③种是**假话**（人家明明开了）——用户真机就撞上「共享了系统声音却被误报没录到」。
 * 把「为什么」判出来，界面才能给对的那句话，不冤枉用户。
 *
 * 这个纯核只按几条事实分因，不碰任何浏览器 API：没缺声（真录到了）恒返回空串，调用方据此根本不提醒。
 */

/**
 * 没录到声音的原因分档：
 *   ''             —— 没缺声（真录到了音频轨），不用提醒。
 *   'none-requested' —— 压根没请求任何声音（既没勾麦克风、也没勾系统声）。
 *   'window-share'   —— 请求了系统声，但共享的是「某个窗口」——浏览器抓不到单个窗口的声音。
 *   'not-captured'   —— 请求了声音、共享面也支持，但浏览器没把声音给过来（多半是弹窗里那个独立的「分享音频」勾没勾上，或麦克风被拦）。
 */
export type AudioMissReason = '' | 'none-requested' | 'window-share' | 'not-captured';

export interface AudioMissInput {
  /** 录制流里到底有没有拿到音频轨（true＝真录到了声音）。 */
  hasAudioTrack: boolean;
  /** 用户这次勾了「启用系统音频」（想录电脑里的声音）。 */
  wantedSystemAudio: boolean;
  /** 用户这次勾了「录麦克风」（讲解配音）。 */
  wantedMic: boolean;
  /** 共享面（屏幕轨 displaySurface 原值）：'monitor' 整屏 / 'window' 某窗口 / 'browser' 某标签页 / '' 未知。 */
  surface: string;
}

/**
 * 判「没录到声音」的原因。纯函数：同输入同输出、可在 node 里跑测。
 *   真录到了→''（不提醒）；没请求任何声音→'none-requested'；请求了系统声却共享单窗口→'window-share'；其余请求了却没给到→'not-captured'。
 */
export function classifyAudioMiss(o: AudioMissInput): AudioMissReason {
  if (o.hasAudioTrack) return ''; // 真录到了，没缺声，不提醒
  const wanted = !!o.wantedSystemAudio || !!o.wantedMic;
  if (!wanted) return 'none-requested'; // 压根没开任何声音——该提醒下次记得开
  // 想录系统声、却共享了「某个窗口」：浏览器抓不到单个窗口的声音（只有整屏/标签页可能带声）——这是选错了共享面，不是没开声
  if (o.wantedSystemAudio && o.surface === 'window') return 'window-share';
  // 开了声、共享面也支持，可浏览器没把声给过来：多半是弹窗里那个独立的「分享音频」勾没勾（或麦克风被拦）
  return 'not-captured';
}

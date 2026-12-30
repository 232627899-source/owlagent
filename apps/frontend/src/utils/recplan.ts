/**
 * 录制编排：一次录屏要开几台录制器、每台录哪路声音——纯函数、零 DOM，供 StudioPanel 与后端回归门禁共用。
 *
 * 为什么要有这一处：用户要「桌面录制和摄像头录制作为两条真正独立的视频轨」（REQ 4f）。
 * 老做法是把摄像头烧进屏幕画面的右下角圆形小窗、合成成一路轨——录完就定死了，事后想挪位置/改大小/单独调都没门（破坏性）。
 * 新做法是同时开**两台** MediaRecorder：一台录桌面、一台录摄像头，各自成片，进剪辑器后成「底轨（桌面铺满）+ 叠加轨（摄像头小窗）」，
 * 可拖动改位、拖四角缩放、导出时各带原声合成画中画——真正的非破坏性可编辑（与整个剪辑台的调性一致）。
 *
 * 这个纯核只决策「要不要双轨、双轨时每台各录哪路声音」，不碰任何浏览器 API：
 *   - dual：只有「用户勾了摄像头」且「摄像头视频轨真的拿到了」才双轨；没勾摄像头、或摄像头没拿到 → 单轨录屏（原路径·零回归）。
 *   - 双轨时声音分家：桌面这台录系统声（用户勾了才录）、摄像头这台录麦克风（用户勾了才录·麦克风本就是随摄像头一次授权拿的）。
 *     两路声音各自留在各自的轨里，导出合成画中画时再一并混音（各带原声）——不预混、不丢任一路。
 *   - 单轨时这俩字段无意义、恒为 'none'：调用方走原有单轨组装逻辑，绝不参考它们（关注点单一，好测好推理）。
 */

export interface RecPlanInput {
  /** 用户勾了「同时录摄像头」。 */
  cam: boolean;
  /** 用户勾了「录麦克风」（讲解配音）。 */
  mic: boolean;
  /** 用户勾了「录系统声音」（电脑屏幕里的声音）。 */
  sysAudio: boolean;
  /** 摄像头视频轨是否真的拿到了（getUserMedia 成功且确有 video 轨）——没拿到就退单轨录屏，绝不空开第二台。 */
  hasCamVideo: boolean;
}

export interface RecPlan {
  /** 是否走「桌面 + 摄像头」双轨录制（两台 MediaRecorder、两段独立视频）。false＝单轨录屏（原路径）。 */
  dual: boolean;
  /** 桌面这台录哪种声音：'system'＝录系统声 / 'none'＝不录（单轨或没勾系统声）。 */
  desktopAudio: 'system' | 'none';
  /** 摄像头这台录哪种声音：'mic'＝录麦克风 / 'none'＝不录（单轨或没勾麦克风）。 */
  cameraAudio: 'mic' | 'none';
}

/**
 * 决策本次录制的编排。纯函数：同输入同输出、可在 node 里跑测。
 * dual 只在「勾了摄像头 且 摄像头视频真拿到」时为真；单轨时两路声音字段恒 'none'（调用方不参考、走原单轨逻辑）。
 */
export function planRecording(o: RecPlanInput): RecPlan {
  const dual = !!o.cam && !!o.hasCamVideo;
  return {
    dual,
    desktopAudio: dual && o.sysAudio ? 'system' : 'none',
    cameraAudio: dual && o.mic ? 'mic' : 'none',
  };
}

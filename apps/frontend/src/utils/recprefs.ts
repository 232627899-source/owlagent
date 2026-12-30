/**
 * 录制选项的「记住上次」——纯函数、零 DOM，供 StudioPanel 与后端回归门禁共用。
 *
 * 为什么要记住：反复录教程的人每次都想要同一套麦克风/摄像头/系统音频设置，每次开面板都要重勾就是徒增摩擦
 * （「别让用户当测试员·能推断别手填」）。这里只负责把三项布尔「读回 / 存下」：坏数据、缺项、非布尔一律
 * 逐项回落到出厂默认，绝不抛错、绝不被脏值带偏；localStorage 的读写玻璃薄壳留在组件里，本模块保持可在 node 里跑测。
 *
 * 注：开录前 3 秒倒数原是可勾选项，现改为恒定行为（永远倒数），故不再作为偏好持久化（不留死配置）；
 * 旧存档里遗留的 countdown 键会被忽略，缺失的 sysAudio 回落默认开——升级平滑、不丢任何一项。
 */

export interface RecPrefs {
  /** 是否同时录入麦克风（讲解配音）。 */
  mic: boolean;
  /** 是否同时录制摄像头（画中画）。 */
  cam: boolean;
  /** 是否录制电脑屏幕的声音（系统音频）。 */
  sysAudio: boolean;
}

/** 出厂默认：麦克风开、摄像头关、系统音频开（首次使用最稳妥的一套）。 */
export const DEFAULT_REC_PREFS: RecPrefs = { mic: true, cam: false, sysAudio: true };

/** localStorage 键名（studio 命名空间下，独立于令牌/主题等其它偏好）。 */
export const REC_PREFS_KEY = 'owlagent.studio.recPrefs';

/** 逐项取布尔，非布尔就回落默认——单点收口，parse 三项共用。 */
function pickBool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

/** 读回上次的录制选项：空/坏 JSON/非对象 → 出厂默认；对象则逐项按布尔白名单取，缺项/脏值回落默认。 */
export function parseRecPrefs(raw: string | null | undefined): RecPrefs {
  if (!raw) return { ...DEFAULT_REC_PREFS };
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { ...DEFAULT_REC_PREFS };
  }
  if (!o || typeof o !== 'object') return { ...DEFAULT_REC_PREFS };
  return {
    mic: pickBool(o.mic, DEFAULT_REC_PREFS.mic),
    cam: pickBool(o.cam, DEFAULT_REC_PREFS.cam),
    sysAudio: pickBool(o.sysAudio, DEFAULT_REC_PREFS.sysAudio),
  };
}

/** 存下录制选项：只序列化三项布尔（强制 !! 归一），绝不把别的键塞进存储（含已废的 countdown）。 */
export function serializeRecPrefs(p: RecPrefs): string {
  return JSON.stringify({ mic: !!p.mic, cam: !!p.cam, sysAudio: !!p.sysAudio });
}

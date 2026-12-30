/**
 * WAV 编码小工具（纯函数，零依赖）：麦克风 Float32 分片 → 16bit 单声道 PCM WAV。
 *
 * 供两处共用（同一逻辑只留一处·5g）：
 *   · ChatHome 语音输入（说话转文字，送 /api/chat/asr）；
 *   · VoicePanel 声音克隆（录一段自己的声音，送 /api/chat/tts/clone）。
 * 采样率＝录音时 AudioContext 的真实采样率，下游（ASR/克隆平台）自会重采样。
 */

/** Float32 分片 → 16bit 单声道 PCM WAV（ArrayBuffer）。 */
export function encodeWavPcm16Mono(chunks: Float32Array[], sampleRate: number): ArrayBuffer {
  let total = 0;
  for (const c of chunks) total += c.length;
  const buf = new ArrayBuffer(44 + total * 2);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + total * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk 长度
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // 单声道
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // 字节率 = 采样率 × 2（16bit 单声道）
  view.setUint16(32, 2, true); // 块对齐
  view.setUint16(34, 16, true); // 位深
  writeStr(36, 'data');
  view.setUint32(40, total * 2, true);
  let off = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      let s = c[i];
      s = s < -1 ? -1 : s > 1 ? 1 : s; // 夹到 [-1,1] 防溢出爆音
      view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      off += 2;
    }
  }
  return buf;
}

/** Uint8Array → base64（分块 apply，避免一次展开百万参数爆栈）。 */
export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

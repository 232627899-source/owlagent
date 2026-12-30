/**
 * NDJSON（每行一个 JSON 对象）流式读取——「边收边处理」的通用地基。
 *
 * 为什么要它：一键「自动剪掉停顿」在后端跑 ffmpeg 可能好几分钟，引擎逐段吐进度
 * （读取视频信息→分析画面静止段→分析静音段→剪掉 N 段·拼接成片），后端把这些进度按行推下来，
 * 前端必须逐行读、当前阶段实时上屏，而不是干瞪一句写死的「自动剪辑中…」等到最后。
 * apiFetch 是「读完整段文本再 JSON.parse」的一锤子买卖、拿不到中途进度，故单独走这条读流。
 *
 * 铁律：
 *  · 网络会把一行从任意字节位置切成两块——必须用缓冲把跨块断开的行拼回来，绝不半途 parse 出残行；
 *  · 最后一行可能没有换行结尾（收尾的 result 行）——读到底后要把缓冲里剩下的整行也吐出来，绝不吞收尾；
 *  · 夹杂空行 / 网关碎片等非 JSON 噪声——只跳过那一行、继续读后面的正经事件，绝不让一行坏数据炸掉整条流。
 */
export async function readNdjsonStream(
  stream: ReadableStream<Uint8Array>,
  onEvent: (ev: Record<string, unknown>) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const flushLine = (line: string) => {
    const s = line.trim();
    if (!s) return; // 空行/纯空白：跳过
    try {
      onEvent(JSON.parse(s) as Record<string, unknown>);
    } catch {
      /* 非 JSON 噪声行：跳过，绝不炸整条流 */
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        flushLine(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
      }
    }
    buf += decoder.decode(); // 冲掉多字节字符的尾巴
    flushLine(buf); // 末行没有换行结尾也要吐出（收尾的 result/error 行）
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* 已释放，忽略 */
    }
  }
}

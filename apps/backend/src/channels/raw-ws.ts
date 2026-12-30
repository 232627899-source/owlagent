/**
 * 净室·零依赖 WebSocket 客户端（RFC 6455），基于 Node 内置 https + crypto 手写帧。
 *
 * 为什么不用 Node 内置全局 WebSocket(undici)：企业微信 openws 服务器(Wwebsvr) 会拒绝 undici 握手
 * （实测内置 WebSocket → close 1006 失败；而裸 https.request 升级握手 → 101 必成）。推测 undici 默认请求
 * permessage-deflate 压缩扩展或附加头被该服务器拒。本客户端只发 4 个标准 WS 升级头（Connection/Upgrade/
 * Sec-WebSocket-Key/Version），与实测可用的握手一致，故能连上。
 *
 * 暴露与 WHATWG WebSocket 近似的子集（addEventListener('open'|'message'|'close'|'error') / send / close），
 * 让 wecom-gateway 几乎零改动切换。支持文本帧收发 + 二进制帧接收 + ping/pong + close。
 * 文本帧 message 回调收到 { data: string }（企微 JSON 信令用）；二进制帧收到 { data: Buffer, binary: true }
 * （如 Edge 在线语音合成回传的 MP3 音频分片用）。企微网关只收文本、永不触达二进制分支，互不影响。
 * 客户端→服务端帧按 RFC 必须**掩码**；服务端→客户端帧通常不掩码，按帧头标志处理。
 */
import https from 'node:https';
import crypto from 'node:crypto';
import type { Socket } from 'node:net';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

type WsEventType = 'open' | 'message' | 'close' | 'error';

export class RawWebSocket {
  private emitter = new EventEmitter();
  private socket?: Socket;
  private buf: Buffer = Buffer.alloc(0);
  private closed = false;
  private fragOpcode = 0;
  private frags: Buffer[] = [];

  constructor(url: string, opts: { headers?: Record<string, string>; timeoutMs?: number } = {}) {
    const u = new URL(url);
    const key = crypto.randomBytes(16).toString('base64');
    const req = https.request({
      host: u.hostname,
      port: u.port ? Number(u.port) : 443,
      path: (u.pathname || '/') + (u.search || ''),
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        ...(opts.headers || {}),
      },
      timeout: opts.timeoutMs ?? 30000,
    });
    req.on('upgrade', (res, socket) => {
      const accept = String(res.headers['sec-websocket-accept'] || '');
      const expect = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
      if (accept !== expect) {
        this.fail('握手校验失败（Sec-WebSocket-Accept 不匹配）');
        try { socket.destroy(); } catch { /* ignore */ }
        return;
      }
      this.socket = socket as Socket;
      socket.on('data', (d: Buffer) => this.onData(d));
      socket.on('close', () => this.emitClose(1006, '连接关闭'));
      socket.on('error', (e: Error) => this.fail(e.message));
      this.emitter.emit('open');
    });
    // 收到普通 HTTP 响应（非 101）→ 握手被拒
    req.on('response', (res) => {
      this.fail(`握手被拒：HTTP ${res.statusCode}`);
      res.resume();
    });
    req.on('timeout', () => { try { req.destroy(); } catch { /* ignore */ } this.fail('握手超时'); });
    req.on('error', (e) => this.fail(e.message));
    req.end();
  }

  /** 与 WHATWG 近似：注册事件。message 文本帧收到 { data: string }、二进制帧收到 { data: Buffer, binary: true }；
   *  close 收到 { code, reason }；error 收到 { message }。 */
  addEventListener(type: WsEventType, cb: (ev: unknown) => void): void {
    this.emitter.on(type, cb);
  }

  /** 发送文本帧（客户端帧必须掩码）。 */
  send(text: string): void {
    if (!this.socket || this.closed) return;
    this.socket.write(this.encodeFrame(0x1, Buffer.from(text, 'utf-8')));
  }

  /** 主动关闭（发 close 帧 + 收尾）。 */
  close(): void {
    if (this.closed) { return; }
    try {
      if (this.socket) {
        this.socket.write(this.encodeFrame(0x8, Buffer.alloc(0)));
        this.socket.end();
      }
    } catch { /* ignore */ }
    this.emitClose(1000, '主动关闭');
  }

  // —— 内部 —— //

  private encodeFrame(opcode: number, payload: Buffer): Buffer {
    const mask = crypto.randomBytes(4);
    const len = payload.length;
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
    let header: Buffer;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | len]);
    } else if (len < 65536) {
      header = Buffer.allocUnsafe(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.allocUnsafe(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, mask, masked]);
  }

  private onData(d: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    // 循环解析所有完整帧；不完整则等待下一批数据。
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const hasMask = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < off + 2) return;
        len = this.buf.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (this.buf.length < off + 8) return;
        len = Number(this.buf.readBigUInt64BE(off));
        off += 8;
      }
      let maskKey: Buffer | undefined;
      if (hasMask) {
        if (this.buf.length < off + 4) return;
        maskKey = this.buf.subarray(off, off + 4);
        off += 4;
      }
      if (this.buf.length < off + len) return; // 帧体未到齐
      let payload = this.buf.subarray(off, off + len);
      if (hasMask && maskKey) {
        const u = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) u[i] = payload[i] ^ maskKey[i % 4];
        payload = u;
      } else {
        payload = Buffer.from(payload); // 拷贝，切断对 this.buf 的引用
      }
      this.buf = this.buf.subarray(off + len);
      this.handleFrame(fin, opcode, payload);
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x8) { this.emitClose(1000, '服务端关闭'); return; } // close
    if (opcode === 0x9) { // ping → 回 pong（带原 payload）
      try { this.socket?.write(this.encodeFrame(0xA, payload)); } catch { /* ignore */ }
      return;
    }
    if (opcode === 0xA) return; // pong：忽略
    // 数据帧：0x1 文本 / 0x2 二进制 / 0x0 续帧
    if (opcode === 0x0) {
      this.frags.push(payload);
    } else {
      this.frags = [payload];
      this.fragOpcode = opcode;
    }
    if (fin) {
      const full = this.frags.length === 1 ? this.frags[0] : Buffer.concat(this.frags);
      this.frags = [];
      if (this.fragOpcode === 0x1) {
        this.emitter.emit('message', { data: full.toString('utf-8') });
      } else if (this.fragOpcode === 0x2) {
        // 二进制帧（如 Edge 在线语音合成回传的 MP3 音频分片）：以 Buffer 形态派发、binary:true 区分于文本帧。
        // 企微网关只收文本 JSON 信令、永不触达此分支，故此新增对它零影响（门禁已钉死文本帧行为逐字节不变）。
        this.emitter.emit('message', { data: full, binary: true });
      }
    }
  }

  private emitClose(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.emitter.emit('close', { code, reason });
  }

  private fail(message: string): void {
    if (!this.closed) this.emitter.emit('error', { message });
    this.emitClose(1006, message);
  }
}

import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import tls from 'node:tls';
import { generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';

// 只编码本地测试证书的短字段。密钥生成、签名和证书解析交给 Node 内置的 OpenSSL。
function der(tag: number, ...parts: Buffer[]): Buffer {
  const content = Buffer.concat(parts);
  const n = content.length;
  if (n > 0xffff) throw new RangeError('测试证书字段过长');
  const length = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >>> 8, n & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), content]);
}

function validity(time: number) {
  const date = new Date(time);
  const utc = date.toISOString().slice(0, 19).replace(/[-T:]/g, '') + 'Z';
  return date.getUTCFullYear() < 2050
    ? der(0x17, Buffer.from(utc.slice(2)))
    : der(0x18, Buffer.from(utc));
}

/** 每次调用都生成独立的回环证书。无需下载、系统证书库或外部 openssl 命令。 */
export function createLoopbackCertificate() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const seq = (...parts: Buffer[]) => der(0x30, ...parts);
  const algorithm = seq(Buffer.from('06082a8648ce3d040302', 'hex')); // ecdsa-with-SHA256
  const host = Buffer.from('localhost');
  const name = seq(der(0x31, seq(Buffer.from('0603550403', 'hex'), der(0x0c, host))));
  const names = seq(der(0x82, host), der(0x87, Buffer.from([127, 0, 0, 1])));
  const san = seq(Buffer.from('0603551d11', 'hex'), der(0x04, names));
  const now = Date.now();
  const body = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), // X.509 v3
    der(0x02, Buffer.from([1]), randomBytes(15)),
    algorithm, name,
    seq(validity(now - 60_000), validity(now + 24 * 60 * 60 * 1000)),
    name, publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(san)),
  );
  const signature = sign('sha256', body, privateKey);
  const cert = new X509Certificate(seq(body, algorithm, der(0x03, Buffer.from([0]), signature)));
  return { cert: cert.toString(), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

/** 客户端只信任本地夹具的证书，主机名验证保持开启。 */
export class LoopbackTLS {
  private readonly pair = createLoopbackCertificate();
  private readonly options = { host: '127.0.0.1', servername: 'localhost', ca: this.pair.cert, rejectUnauthorized: true };

  install(folder: string) {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'fullchain.pem'), this.pair.cert, { flag: 'wx' });
    fs.writeFileSync(path.join(folder, 'privkey.pem'), this.pair.key, { flag: 'wx', mode: 0o600 });
  }

  connect(port: number) {
    return tls.connect({ ...this.options, port });
  }

  probe(port: number): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
      const req = https.get({ ...this.options, port, path: '/probe', agent: false, signal: AbortSignal.timeout(3000) }, res => {
        res.on('error', reject);
        res.on('end', () => resolve(res.statusCode));
        res.resume();
      });
      req.on('error', reject);
    });
  }
}

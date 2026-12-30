type SharpFactory = typeof import('sharp').default;

let sharpFactory: SharpFactory | null = null;
let sharpLoad: Promise<SharpFactory> | null = null;

async function getSharp(): Promise<SharpFactory> {
  if (sharpFactory) return sharpFactory;
  if (!sharpLoad) {
    sharpLoad = import('sharp')
      .then((module) => {
        sharpFactory = module.default;
        return sharpFactory;
      })
      .catch((error) => {
        sharpLoad = null;
        throw error;
      });
  }
  return sharpLoad;
}

export interface DecodedImage {
  ext: 'png' | 'jpg' | 'webp';
  mime: 'image/png' | 'image/jpeg' | 'image/webp';
}

export async function decodeImage(buf: Buffer): Promise<DecodedImage | null> {
  try {
    const sharp = await getSharp();
    const input = sharp(buf, { failOn: 'truncated', limitInputPixels: 40_000_000 });
    const { format } = await input.metadata();
    if (format !== 'png' && format !== 'jpeg' && format !== 'webp') return null;
    const complete = format === 'png'
      ? buf.length >= 20 && buf.subarray(-12).equals(Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]))
      : format === 'jpeg'
        ? buf.length >= 4 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9
        : buf.length >= 20 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP' && buf.readUInt32LE(4) + 8 === buf.length;
    if (!complete) return null;
    await input.raw().toBuffer();
    if (format === 'png') return { ext: 'png', mime: 'image/png' };
    if (format === 'jpeg') return { ext: 'jpg', mime: 'image/jpeg' };
    return { ext: 'webp', mime: 'image/webp' };
  } catch {
    return null;
  }
}

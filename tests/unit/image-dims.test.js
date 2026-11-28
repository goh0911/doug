// tests/unit/image-dims.test.js
// 画像寸法の読み取り（PNG / JPEG / WebP）と、先読みの「小さすぎる画像」足切り。
// WebP のヘッダは cwebp（libwebp）で実際に生成した先頭 60 バイト:
//   LOSSY    = cwebp -q 60 -resize 334 513（サイトの ?type=b513_q60_webp 相当・VP8）
//   LOSSLESS = cwebp -lossless -resize 200 300（VP8L）
//   ALPHA    = アルファ付き PNG 280x320 を cwebp -q 60（VP8X + ALPH + VP8）
import { describe, it, expect } from 'vitest';
import {
  parseImageDims, getImageDimsFromDataUrl, isTooSmallForPrefetch, PREFETCH_MIN_LONG_SIDE,
} from '../../utils/image-dims.js';

const WEBP_LOSSY = 'UklGRjCOAABXRUJQVlA4ICSOAADQ4QGdASpOAQECPrVGm0mnI6IxsVbdyjAWiWURQAQ/6M88pJv3LPj6';
const WEBP_LOSSLESS = 'UklGRuRHAQBXRUJQVlA4TNhHAQAvx8BKAE1AbNtGkBRrdja3p0n/Be/91xDR/wm42/ctec9MOnVNOKLQ';
const WEBP_ALPHA = 'UklGRn4EAABXRUJQVlA4WAoAAAAQAAAAFwEAPwEAQUxQSBQAAAABB1DkiAgISJL+/ycj+p/xn/8DD1ZQ';

const dataUrl = (mime, bytes) => `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;

function pngHeader(w, h) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

function jpegHeader(w, h) {
  // SOI + APP0（長さ 16）+ SOF0
  const b = Buffer.alloc(2 + 18 + 19);
  b[0] = 0xff; b[1] = 0xd8;
  b[2] = 0xff; b[3] = 0xe0; b.writeUInt16BE(16, 4);
  b[20] = 0xff; b[21] = 0xc0; b.writeUInt16BE(17, 22);
  b[24] = 8; b.writeUInt16BE(h, 25); b.writeUInt16BE(w, 27);
  return b;
}

describe('parseImageDims', () => {
  it('PNG', () => {
    expect(parseImageDims(dataUrl('image/png', pngHeader(1665, 2560)))).toEqual({ width: 1665, height: 2560 });
  });
  it('JPEG', () => {
    expect(parseImageDims(dataUrl('image/jpeg', jpegHeader(1024, 1536)))).toEqual({ width: 1024, height: 1536 });
  });
  it('WebP lossy（VP8）: サイトの縮小版 334x513', () => {
    expect(parseImageDims(`data:image/webp;base64,${WEBP_LOSSY}`)).toEqual({ width: 334, height: 513 });
  });
  it('WebP lossless（VP8L）', () => {
    expect(parseImageDims(`data:image/webp;base64,${WEBP_LOSSLESS}`)).toEqual({ width: 200, height: 300 });
  });
  it('WebP 拡張（VP8X）', () => {
    expect(parseImageDims(`data:image/webp;base64,${WEBP_ALPHA}`)).toEqual({ width: 280, height: 320 });
  });
  it('読めないものは null（パース不能・空・非画像）', () => {
    expect(parseImageDims('')).toBeNull();
    expect(parseImageDims('data:image/gif;base64,')).toBeNull();
    expect(parseImageDims(dataUrl('image/gif', Buffer.from('GIF89a'.padEnd(40, '\0'))))).toBeNull();
    expect(parseImageDims(undefined)).toBeNull();
  });
});

describe('getImageDimsFromDataUrl（従来の呼び出し元向け）', () => {
  it('読めれば実寸、読めなければ既定の 1024x1536', () => {
    expect(getImageDimsFromDataUrl(`data:image/webp;base64,${WEBP_LOSSY}`)).toEqual({ width: 334, height: 513 });
    expect(getImageDimsFromDataUrl('data:image/gif;base64,')).toEqual({ width: 1024, height: 1536 });
  });
});

describe('isTooSmallForPrefetch', () => {
  it('縮小版（長辺 513）は小さすぎる、原寸（長辺 2560）は通す', () => {
    expect(isTooSmallForPrefetch({ width: 334, height: 513 })).toBe(true);
    expect(isTooSmallForPrefetch({ width: 1665, height: 2560 })).toBe(false);
  });
  it('境界: 長辺が下限ちょうどなら通す、1 足りなければ止める', () => {
    expect(isTooSmallForPrefetch({ width: 500, height: PREFETCH_MIN_LONG_SIDE })).toBe(false);
    expect(isTooSmallForPrefetch({ width: 500, height: PREFETCH_MIN_LONG_SIDE - 1 })).toBe(true);
  });
  it('横長（見開き）も長辺で判定する', () => {
    expect(isTooSmallForPrefetch({ width: 2400, height: 1200 })).toBe(false);
  });
  it('寸法が読めない（null）ときは止めない（従来どおり通す）', () => {
    expect(isTooSmallForPrefetch(null)).toBe(false);
  });
});

describe('preload.js の配線', () => {
  it('取得後に足切りしてから翻訳に渡す（静的検査）', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { join, dirname } = await import('node:path');
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'preload.js'), 'utf8');
    const guard = src.indexOf('isTooSmallForPrefetch(realDims)');
    const call = src.indexOf('handleImageTranslation(imageData, url, dims');
    expect(guard).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(guard);
  });
});

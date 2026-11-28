// 画像データ URL から寸法を読む（pure 関数。atob は Service Worker / Node どちらにもある）

/** 先読みで翻訳する画像の長辺の下限（px）。縮小版（513px など）を翻訳してキャッシュを汚さないための足切り */
export const PREFETCH_MIN_LONG_SIDE = 800;

const DEFAULT_DIMS = { width: 1024, height: 1536 };

/**
 * base64 画像データから寸法を取得する。PNG IHDR / JPEG SOF / WebP（VP8・VP8L・VP8X）を
 * ヘッダのバイナリ解析で読む。読めなければ null。
 * @param {string} dataUrl
 * @returns {{ width: number, height: number } | null}
 */
export function parseImageDims(dataUrl) {
  try {
    const base64 = String(dataUrl).split(',')[1];
    if (!base64) return null;
    // 最初の 4096 base64 文字（≈3KB）のみデコード
    const binStr = atob(base64.substring(0, 4096));
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);

    // PNG: シグネチャ後の IHDR チャンクから幅・高さを読み取る
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes.length >= 24) {
      const w = (bytes[16] << 24 | bytes[17] << 16 | bytes[18] << 8 | bytes[19]) >>> 0;
      const h = (bytes[20] << 24 | bytes[21] << 16 | bytes[22] << 8 | bytes[23]) >>> 0;
      if (w > 0 && h > 0) return { width: w, height: h };
    }

    // JPEG: SOF マーカー（FF C0〜FF CF、ただし C4/C8/CC を除く）を走査
    if (bytes[0] === 0xFF && bytes[1] === 0xD8) {
      let i = 2;
      while (i + 8 < bytes.length) {
        if (bytes[i] !== 0xFF) break;
        const marker = bytes[i + 1];
        const segLen = (bytes[i + 2] << 8) | bytes[i + 3];
        if (segLen < 2) break; // 不正なセグメント長（無限ループ防止）
        if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
          const h = (bytes[i + 5] << 8) | bytes[i + 6];
          const w = (bytes[i + 7] << 8) | bytes[i + 8];
          if (w > 0 && h > 0) return { width: w, height: h };
        }
        i += 2 + segLen;
      }
    }

    // WebP: "RIFF"????"WEBP" の後に最初のチャンク（VP8 / VP8L / VP8X）
    if (bytes.length >= 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
      const fourcc = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
      if (fourcc === 'VP8 ') {
        // フレームタグ 3 バイト + 開始コード 9D 01 2A の後に 14bit の幅・高さ（リトルエンディアン）
        if (bytes[23] === 0x9D && bytes[24] === 0x01 && bytes[25] === 0x2A) {
          const w = (bytes[26] | bytes[27] << 8) & 0x3FFF;
          const h = (bytes[28] | bytes[29] << 8) & 0x3FFF;
          if (w > 0 && h > 0) return { width: w, height: h };
        }
      } else if (fourcc === 'VP8L') {
        // シグネチャ 0x2F の後に (幅-1) 14bit・(高さ-1) 14bit
        if (bytes[20] === 0x2F) {
          const bits = (bytes[21] | bytes[22] << 8 | bytes[23] << 16 | bytes[24] << 24) >>> 0;
          return { width: (bits & 0x3FFF) + 1, height: ((bits >>> 14) & 0x3FFF) + 1 };
        }
      } else if (fourcc === 'VP8X') {
        // フラグ 4 バイトの後に (キャンバス幅-1)・(高さ-1) を各 24bit
        const w = (bytes[24] | bytes[25] << 8 | bytes[26] << 16) + 1;
        const h = (bytes[27] | bytes[28] << 8 | bytes[29] << 16) + 1;
        return { width: w, height: h };
      }
    }
  } catch { /* パース失敗は null */ }
  return null;
}

/**
 * 従来の呼び出し元向け: 読めなければ既定値（1024×1536）にフォールバックする。
 * @param {string} dataUrl
 * @returns {{ width: number, height: number }}
 */
export function getImageDimsFromDataUrl(dataUrl) {
  return parseImageDims(dataUrl) || { ...DEFAULT_DIMS };
}

/**
 * 先読みで翻訳するには小さすぎる画像か。寸法が読めない（null）ときは false（従来どおり通す）。
 * @param {{ width: number, height: number } | null} dims
 * @param {number} [minLongSide]
 * @returns {boolean}
 */
export function isTooSmallForPrefetch(dims, minLongSide = PREFETCH_MIN_LONG_SIDE) {
  if (!dims) return false;
  return Math.max(dims.width, dims.height) < minLongSide;
}

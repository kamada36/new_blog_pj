// アイキャッチ画像の後処理: 紙のようなごく細かい粒子(グレイン)と、ブランドの暖色へのごく弱い色合わせ。
//
// AI画像の「つるっとした均一さ」を壊し、記事ごとに画材が違っても全体の仕上がりを少しそろえるための処理。
// AI記事生成はNetlifyのバックグラウンド関数(esbuildで1ファイルにまとめる)で動くため、ネイティブ部品を使う sharp ではなく、
// 純JSの jpeg-js で処理する(どの実行環境でも同じに動く)。JPEG以外(PNG等)の画像や、処理に失敗した場合は、元の画像をそのまま返す。

import jpeg from "jpeg-js";

/** 粒子の強さ(輝度のゆらぎの振れ幅。0〜255のうち±この値程度)。強すぎるとJPEGの圧縮ノイズのように見える。 */
const GRAIN_AMPLITUDE = 11;
/** 暖色へのごく弱い寄せ(各色の倍率)。画材ごとの色味の差を、少しだけそろえる。 */
const WARM_TINT = { r: 1.0, g: 0.995, b: 0.975 };
/** 処理後のJPEG品質 */
const OUTPUT_QUALITY = 90;
/** これより大きい画像は処理しない(メモリ・時間の保護。16:9で2K程度までを想定) */
const MAX_PIXELS = 4_000_000;

/** 再現できる乱数(同じ種なら同じ粒子。検証しやすくするため) */
function createRandom(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    // xorshift32
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0xffffffff;
  };
}

export interface PostProcessOptions {
  grain?: number;
  seed?: number;
}

export interface ProcessedImage {
  bytes: Uint8Array<ArrayBuffer>;
  mimeType: string;
  /** 実際に後処理をかけたか */
  processed: boolean;
}

/** 画像に粒子と色合わせをかける。対象外・失敗時は元のまま返す(画像生成そのものは失敗させない)。 */
export function applyPaperGrain(
  bytes: Uint8Array<ArrayBuffer>,
  mimeType: string,
  options: PostProcessOptions = {}
): ProcessedImage {
  const original: ProcessedImage = { bytes, mimeType, processed: false };
  if (!/jpe?g/i.test(mimeType)) return original;

  try {
    const decoded = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 512 });
    if (decoded.width * decoded.height > MAX_PIXELS) return original;

    const amplitude = options.grain ?? GRAIN_AMPLITUDE;
    const random = createRandom(options.seed ?? Math.floor(Math.random() * 0xffffffff));
    const data = decoded.data;
    for (let i = 0; i < data.length; i += 4) {
      // 暗部・明部は粒子を弱め(階調がつぶれる・白飛びを防ぐ)、中間調で強くする。粒子は輝度のみ(色ムラにしない)
      const luma = (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) / 255;
      const weight = 1 - Math.abs(luma - 0.5) * 1.2;
      // 2つの一様乱数の和で、中心に寄った(三角分布の)ゆらぎにする
      const noise = (random() + random() - 1) * amplitude * weight;
      data[i] = clamp(data[i] * WARM_TINT.r + noise);
      data[i + 1] = clamp(data[i + 1] * WARM_TINT.g + noise);
      data[i + 2] = clamp(data[i + 2] * WARM_TINT.b + noise);
    }

    const encoded = jpeg.encode({ data, width: decoded.width, height: decoded.height }, OUTPUT_QUALITY);
    return {
      bytes: new Uint8Array(encoded.data.buffer.slice(encoded.data.byteOffset, encoded.data.byteOffset + encoded.data.byteLength) as ArrayBuffer),
      mimeType: "image/jpeg",
      processed: true,
    };
  } catch (error) {
    console.error("[eyecatch] 画像の後処理に失敗したため、元の画像をそのまま使います:", error);
    return original;
  }
}

function clamp(value: number): number {
  return value < 0 ? 0 : value > 255 ? 255 : value;
}

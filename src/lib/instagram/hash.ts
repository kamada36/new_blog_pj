import { createHash } from "node:crypto";
import type { InstagramScript } from "./script";

/**
 * スライド画像のデザインの版。render.tsx のデザインを変えたら、この数字を増やす
 * (増やさないと、描き済みの古い画像が「最新」とみなされ、描き直されない)。
 * 画像処理のライブラリを読み込まずに参照できるよう、render.tsx から分けている。
 */
export const DESIGN_VERSION = 2;

/** 台本から画像の再利用を判定するためのハッシュ。台本かデザインが変われば、値が変わる。 */
export function scriptRenderHash(script: InstagramScript): string {
  return createHash("sha256").update(JSON.stringify([DESIGN_VERSION, script])).digest("hex").slice(0, 16);
}

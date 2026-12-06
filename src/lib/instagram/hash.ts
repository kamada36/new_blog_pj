import { createHash } from "node:crypto";
import type { RenderOptions } from "./options";
import type { InstagramScript } from "./script";

/**
 * スライド画像のデザインの版。render.tsx のデザインを変えたら、この数字を増やす
 * (増やさないと、描き済みの古い画像が「最新」とみなされ、描き直されない)。
 * 画像処理のライブラリを読み込まずに参照できるよう、render.tsx から分けている。
 */
export const DESIGN_VERSION = 4;

/**
 * 台本・見た目の設定(表紙のフォント・SNSのアカウント名)から、画像の再利用を判定するためのハッシュ。
 * どれか(またはデザイン)が変われば、値が変わり、画像は「最新ではない」と判定される。
 */
export function scriptRenderHash(script: InstagramScript, options: Pick<RenderOptions, "coverFont" | "socials" | "texts">): string {
  const key = [DESIGN_VERSION, script, options.coverFont, options.socials.x ?? "", options.socials.threads ?? "", options.texts];
  return createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 16);
}

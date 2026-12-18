import { createHash } from "node:crypto";
import { REEL_BADGE_MAIN, REEL_BADGE_SUB, REEL_HINT_TEXT } from "./format";

// 告知リール(フィード投稿の表紙に、「NEW!」のポップアップが動く、約6秒の縦型の動画)の、長さ・部品・ハッシュ。
// 画面(クライアント)から使う定数・文言は format.ts に分けてある。ここは node:crypto を使うため、サーバー専用。

/**
 * 動画のデザイン・組み立ての版。画面のデザイン(ポップアップの絵・動き・位置)や、動画の組み立て方を変えたら、この数字を増やす
 * (増やさないと、作成済みの動画が「最新」とみなされ、作り直されない)。
 * 1: 台本のスライドを、1枚ずつ見せるスライドショー(廃止)。 2: 表紙1枚+ポップアップの告知リール。
 */
export const REEL_DESIGN_VERSION = 2;

/** 動画の長さ(秒)。Instagramのリールは3秒から投稿できる。短く、繰り返し再生される長さにする */
export const REEL_SECONDS = 6;

/**
 * 動画の部品(画面側が、1つずつ描いてR2へ置く。動画の組み立ては、これらの画像を、ffmpegで動かして重ねるだけ)。
 *   base  = 表紙を、縦長(1080×1920)に置いたもの(上下はぼかした背景)
 *   badge = 「NEW!」「アップしました!」のポップアップ(透明なPNG)
 *   hint  = 下に出す「↓ フィードをチェック」(透明なPNG)
 *   star  = キラキラ(透明なPNG)
 */
export const REEL_PARTS = ["base", "badge", "hint", "star"] as const;
export type ReelPart = (typeof REEL_PARTS)[number];
export const REEL_PART_COUNT = REEL_PARTS.length;

/**
 * 部品・動画の再利用を判定するためのハッシュ。renderHash は、元の投稿のスライド画像のハッシュ(台本・表紙のフォント・文言・画像デザインの版)。
 * 表紙の中身が変われば、値が変わる。ポップアップの文言・動画のデザインの版が変わっても、値が変わる。
 */
export function reelHash(renderHash: string): string {
  const key = [REEL_DESIGN_VERSION, REEL_SECONDS, renderHash, REEL_BADGE_MAIN, REEL_BADGE_SUB, REEL_HINT_TEXT];
  return createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 16);
}

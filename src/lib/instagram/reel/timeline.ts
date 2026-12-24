import { createHash } from "node:crypto";
import { COVER_SCALE, COVER_TOP } from "./patterns";
import type { SummaryLayout } from "./summary";

// ストーリー(告知動画: フィード投稿の表紙に、文字やステッカーなどの飾りが付く、約6秒の縦型の動画)と、リール(投稿の内容を1枚のページにまとめた動画)の、長さ・ハッシュ。
// 画面(クライアント)から使う定数・文言は format.ts に分けてある。ここは node:crypto を使うため、サーバー専用。

/**
 * 動画のデザイン・組み立ての版。画面のデザイン(ポップアップの絵・動き・位置)や、動画の組み立て方を変えたら、この数字を増やす
 * (増やさないと、作成済みの動画が「最新」とみなされ、作り直されない)。
 * 1: 台本のスライドを、1枚ずつ見せるスライドショー(廃止)。 2: 表紙1枚+「NEW!」のポップアップ(廃止)。
 * 3: 表紙を少し小さくして、上の余白に、文字入れ・手書き・ステッカー・スクラップブックの4パターンからランダムに(リールのIDで決まる)。
 * 4: 「文字入れ風」を外して3パターンに。スクラップブック風の付箋・ラベルの動きを増やした。
 */
export const REEL_DESIGN_VERSION = 4;

/** ストーリー(告知動画)の長さ(秒)。短く、繰り返し再生される長さにする(リールの長さは、項目の数で決まる。summary.ts) */
export const REEL_SECONDS = 6;

/**
 * 部品・動画の再利用を判定するためのハッシュ。renderHash は、元の投稿のスライド画像のハッシュ(台本・表紙のフォント・文言・画像デザインの版)、
 * lookKey は、リールの見せ方と文言(patterns.ts の lookFor の key)。どれかが変われば、値が変わる。
 */
export function reelHash(renderHash: string, lookKey: string): string {
  const key = [REEL_DESIGN_VERSION, REEL_SECONDS, renderHash, lookKey, COVER_SCALE, COVER_TOP];
  return createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 16);
}

/**
 * リール(投稿の内容を1枚のページにまとめた動画)のデザイン・組み立ての版。summary.ts・summaryAssets.tsx(色・文言・位置・大きさ・動き)や、video.ts の summaryFilter を変えたら、増やす。
 * 1: 見出しのブロック+項目が1つずつ現れる+最後の一言(キャラクター2人)。
 */
export const SUMMARY_DESIGN_VERSION = 1;

/** リールの部品・動画の再利用を判定するハッシュ。renderHash は、元の投稿のスライド画像のハッシュ(台本・表紙のフォント・文言・画像デザインの版)。配置が変わっても、値が変わる */
export function summaryHash(renderHash: string, layout: SummaryLayout): string {
  const geometry = layout.items.map((i) => [i.heading, i.detail, i.headingSize, i.detailSize, i.y, i.height, i.startSec]);
  const key = [SUMMARY_DESIGN_VERSION, renderHash, layout.durationSec, layout.outro.textSize, geometry];
  return createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 16);
}

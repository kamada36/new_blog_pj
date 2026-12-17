import { createHash } from "node:crypto";
import type { InstagramScript } from "../script";

// リール(縦型の動画)の「時間割」: 台本から、各シーン(表紙→本編→まとめ)を何秒見せるかを決める。
// 画面(クライアント)から使う定数は format.ts に分けてある。ここは node:crypto を使うため、サーバー専用。

/**
 * 動画のデザイン・組み立ての版。シーン画像の作り方や、動画の組み立て方(切り替え・画質)を変えたら、この数字を増やす
 * (増やさないと、作成済みの動画が「最新」とみなされ、作り直されない)。
 */
export const REEL_DESIGN_VERSION = 1;

/** 画面が切り替わる(クロスフェード)時間(秒) */
export const FADE_SECONDS = 0.4;
/** 表紙・まとめの最短の長さ(秒) */
const COVER_SECONDS = 3.5;
const CTA_MIN_SECONDS = 5;
/** 本編のシーンの長さ: 基本の長さ + 文字数に応じた読む時間(1秒あたりの文字数)。上下の限度の中に収める */
const BASE_SECONDS = 2.5;
const CHARS_PER_SECOND = 16;
const SLIDE_MIN_SECONDS = 4.5;
const SLIDE_MAX_SECONDS = 8;
/** リールの長さの上限(Instagram APIは長いものも受け付けるが、短い動画のほうが最後まで見てもらえる) */
export const REEL_MAX_SECONDS = 90;

function chars(...parts: string[]): number {
  return parts.reduce((sum, part) => sum + [...part].length, 0);
}

function readingSeconds(textLength: number): number {
  return Math.min(SLIDE_MAX_SECONDS, Math.max(SLIDE_MIN_SECONDS, BASE_SECONDS + textLength / CHARS_PER_SECOND));
}

/** シーンごとの長さ(秒)。表紙→本編→まとめの順で、スライド画像の枚数と同じ数になる。 */
export function sceneSeconds(script: InstagramScript): number[] {
  const body = script.slides.map((slide) => {
    if (slide.type === "point") return readingSeconds(chars(slide.heading, ...slide.bullets, slide.aiko.line, slide.resilient.line));
    if (slide.type === "compare") return readingSeconds(chars(slide.heading, slide.ng, slide.ok, slide.aiko.line, slide.resilient.line));
    return readingSeconds(chars(slide.question, slide.answer));
  });
  const recap = script.cta.recap ?? [];
  const cta = Math.max(CTA_MIN_SECONDS, readingSeconds(chars(script.cta.line, ...recap)));
  const seconds = [COVER_SECONDS, ...body, cta].map((s) => Math.round(s * 10) / 10);
  // 長すぎるときは、全体を縮める(読む時間が短くなるので、最後の手段)
  const total = totalSeconds(seconds);
  if (total <= REEL_MAX_SECONDS) return seconds;
  const scale = (REEL_MAX_SECONDS - FADE_SECONDS) / (total - FADE_SECONDS);
  return seconds.map((s) => Math.round(s * scale * 10) / 10);
}

/** 動画全体の長さ(秒)。シーンは、前後と少し重ねて(クロスフェード)つなぐため、最後に切り替えの時間が1回ぶん足される。 */
export function totalSeconds(seconds: number[]): number {
  return Math.round((seconds.reduce((sum, s) => sum + s, 0) + FADE_SECONDS) * 10) / 10;
}

/**
 * シーン画像・動画の再利用を判定するためのハッシュ。元のスライド画像(slideRenderHash)・各シーンの長さ・デザインの版が変われば、値が変わる。
 * 元のスライド画像が変わったら、シーンも動画も、作り直しが必要になる。
 */
export function reelHash(slideRenderHash: string, seconds: number[]): string {
  return createHash("sha256")
    .update(JSON.stringify([REEL_DESIGN_VERSION, slideRenderHash, seconds]))
    .digest("hex")
    .slice(0, 16);
}

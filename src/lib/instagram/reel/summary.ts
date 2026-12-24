import type { InstagramScript, InstagramSlide } from "../script";
import type { ReelPartSpec } from "./patterns";

// リール(フィード投稿の内容を、1枚のページにまとめた動画)の、配置・文字の大きさ・出てくる順番とタイミング。
// 画像を描く処理(summaryAssets.tsx)と、動画を組み立てる処理(video.ts)が、同じ配置を使うよう、ここに1つだけ置く(Node固有APIには依存しない)。
//
// 画面(1080×1920)の上の約14%(〜270px)・下の約22%(1500px〜)は、Instagramのアカウント名・ボタン・キャプションが重なる。右の端にも、いいね・コメントのボタンが並ぶ。
// そのため、内容は x=80〜920、y=276〜1496 の中に置く。
//   上から: 見出しのブロック(誰向けか・大見出し・小見出し) → 本編の項目(スライド1枚につき1つ。1つずつ現れる) → 最後の一言(キャラクターの吹き出し)

export const SUMMARY_X = 80;
export const SUMMARY_WIDTH = 840;
export const TITLE_TOP = 276;
export const TITLE_HEIGHT = 430;
export const ITEMS_TOP = 724;
export const ITEMS_BOTTOM = 1346;
export const ITEM_GAP = 14;
export const ITEM_MAX_HEIGHT = 190;
export const OUTRO_TOP = 1356;
export const OUTRO_HEIGHT = 140;

/** 項目の中の余白・番号の丸(px) */
export const ITEM_PAD_X = 28;
export const ITEM_PAD_Y = 10;
export const ITEM_BADGE_GAP = 22;

/** 見出しのブロックが現れる時刻(秒)・最初の項目が現れる時刻・項目どうしの間隔・最後の一言が現れるまでの余白・最後に止めておく時間 */
export const TITLE_START_SEC = 0.2;
export const ITEM_FIRST_SEC = 1.3;
export const ITEM_STEP_SEC = 1.1;
export const OUTRO_GAP_SEC = 0.4;
export const HOLD_SEC = 3.4;
export const MIN_DURATION_SEC = 9;

export type ItemMode = "compact" | "normal" | "rich";

export interface SummaryItem {
  /** 0始まり */
  index: number;
  /** 部品の名前(item1, item2, …) */
  name: string;
  heading: string;
  /** 見出しの下の一文(スペースが足りないときは、空) */
  detail: string;
  mode: ItemMode;
  headingSize: number;
  detailSize: number;
  badgeSize: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** 現れる時刻(秒) */
  startSec: number;
}

export interface SummaryLayout {
  items: SummaryItem[];
  outro: { x: number; y: number; width: number; height: number; textSize: number; startSec: number };
  durationSec: number;
  /** 描く部品(先頭の cover は、リールの表紙になる、すべてが揃ったページ全体) */
  parts: ReelPartSpec[];
  /** 動画に使う部品の名前(入力の順) */
  videoPartNames: string[];
}

// ─── 文字の大きさの見積もり ─────────────────────────────────────────────

/** 文字列の幅の目安(全角=1、半角=0.55 の文字数) */
export function em(text: string): number {
  return [...text].reduce((sum, c) => sum + (c.charCodeAt(0) < 0x300 ? 0.55 : 1), 0);
}

/** 長い文を、n文字で切って「…」を付ける */
export function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, Math.max(1, max - 1)).join("")}…`;
}

/** 文字の大きさ size で、幅 width(px)に何行になるか(文節ごとの折り返しの無駄を見込んで、幅の9割で数える) */
function linesOf(text: string, size: number, width: number): number {
  return Math.max(1, Math.ceil((em(text) * size) / (width * 0.9)));
}

interface FittedText {
  text: string;
  size: number;
  lines: number;
}

/** maxSize から minSize まで小さくしながら、maxLines 行に収まる大きさを探す。最小でも収まらなければ、最小の大きさで、収まる長さに切る */
function fitText(text: string, width: number, maxSize: number, minSize: number, maxLines: number): FittedText {
  for (let size = maxSize; size >= minSize; size -= 2) {
    const lines = linesOf(text, size, width);
    if (lines <= maxLines) return { text, size, lines };
  }
  const capacity = Math.floor((width * 0.9 * maxLines) / minSize) - 1;
  const clipped = clip(text, Math.max(4, capacity));
  return { text: clipped, size: minSize, lines: Math.min(maxLines, linesOf(clipped, minSize, width)) };
}

/** 文の最初の1文(「。」「!」「?」まで)。1文が見つからなければ、全体 */
export function firstSentence(text: string): string {
  const m = /^[^。\uFF01\uFF1F!?]+[。\uFF01\uFF1F!?]?/.exec(text.trim());
  return (m?.[0] ?? text).trim();
}

function headingOf(slide: InstagramSlide): string {
  return slide.type === "qa" ? slide.question : slide.heading;
}

function detailOf(slide: InstagramSlide): string {
  if (slide.type === "point") return slide.bullets[0] ?? "";
  if (slide.type === "compare") return `OK:${slide.ok}`;
  return firstSentence(slide.answer);
}

const LINE_HEIGHT_HEADING = 1.25;
const LINE_HEIGHT_DETAIL = 1.3;
const HEADING_DETAIL_GAP = 6;

/** 見出し・詳細の文字の大きさの下限(px)。スマホで読める大きさ。これより小さくなる詳細は、出さない */
const DETAIL_MIN = 28;
const HEADING_MIN_WITH_DETAIL = 34;

/** 1つの項目の中の、見出し・詳細の文字の大きさを決める(高さに収まる、いちばん大きい組み合わせ) */
function fitItem(slide: InstagramSlide, height: number, badge: number): Pick<SummaryItem, "heading" | "detail" | "headingSize" | "detailSize" | "mode"> {
  const textWidth = SUMMARY_WIDTH - ITEM_PAD_X * 2 - badge - ITEM_BADGE_GAP;
  const avail = height - ITEM_PAD_Y * 2;
  const heading = headingOf(slide);
  const detail = detailOf(slide);
  const mode: ItemMode = height >= 150 ? "rich" : height >= 100 ? "normal" : "compact";

  // ① 見出し+詳細(読める大きさで収まるときだけ)。見出しは切らず、詳細は最後が切れてもよい
  if (mode !== "compact" && detail) {
    const headingLines = mode === "rich" ? 2 : 1;
    const detailLines = mode === "rich" ? 2 : 1;
    const headingMax = mode === "rich" ? 46 : 42;
    const detailMax = mode === "rich" ? 32 : 30;
    for (let hs = headingMax; hs >= HEADING_MIN_WITH_DETAIL; hs -= 2) {
      const h = fitText(heading, textWidth, hs, hs, headingLines);
      if (h.text !== heading) continue;
      for (let ds = detailMax; ds >= DETAIL_MIN; ds -= 2) {
        const d = fitText(detail, textWidth, ds, ds, detailLines);
        const total = h.lines * hs * LINE_HEIGHT_HEADING + HEADING_DETAIL_GAP + d.lines * ds * LINE_HEIGHT_DETAIL;
        if (total <= avail) return { heading, detail: d.text, headingSize: hs, detailSize: ds, mode };
      }
    }
  }
  // ② 見出しだけ。高さの許す範囲(最大2行)で、できるだけ大きく。長い見出し(Q&Aの質問)は、小さく2行にする
  const maxLines = avail >= 2 * 28 * LINE_HEIGHT_HEADING ? 2 : 1;
  for (let size = 52; size >= 28; size -= 2) {
    const lines = linesOf(heading, size, textWidth);
    if (lines <= maxLines && lines * size * LINE_HEIGHT_HEADING <= avail) return { heading, detail: "", headingSize: size, detailSize: 0, mode };
  }
  const fitted = fitText(heading, textWidth, 28, 28, maxLines);
  return { heading: fitted.text, detail: "", headingSize: fitted.size, detailSize: 0, mode };
}

/** 台本から、リールのページの配置を決める */
export function summaryLayoutOf(script: InstagramScript): SummaryLayout {
  const n = script.slides.length;
  const area = ITEMS_BOTTOM - ITEMS_TOP;
  const height = Math.min(ITEM_MAX_HEIGHT, Math.floor((area - ITEM_GAP * (n - 1)) / n));
  const used = height * n + ITEM_GAP * (n - 1);
  const top = ITEMS_TOP + Math.floor((area - used) / 2);
  const badge = Math.min(72, Math.round(height * 0.62));

  const items: SummaryItem[] = script.slides.map((slide, index) => ({
    index,
    name: `item${index + 1}`,
    ...fitItem(slide, height, badge),
    badgeSize: badge,
    x: SUMMARY_X,
    y: top + index * (height + ITEM_GAP),
    width: SUMMARY_WIDTH,
    height,
    startSec: round2(ITEM_FIRST_SEC + index * ITEM_STEP_SEC),
  }));

  const outroStart = round2(ITEM_FIRST_SEC + n * ITEM_STEP_SEC + OUTRO_GAP_SEC);
  const line = script.cta.line;
  const outro = { x: SUMMARY_X, y: OUTRO_TOP, width: SUMMARY_WIDTH, height: OUTRO_HEIGHT, textSize: fitText(line, OUTRO_TEXT_WIDTH, 34, 24, 3).size, startSec: outroStart };

  const videoPartNames = ["bg", "title", ...items.map((i) => i.name), "outro"];
  return {
    items,
    outro,
    durationSec: Math.max(MIN_DURATION_SEC, round2(outroStart + HOLD_SEC)),
    parts: [{ name: "cover", ext: "jpg" }, { name: "bg", ext: "jpg" }, { name: "title", ext: "png" }, ...items.map((i): ReelPartSpec => ({ name: i.name, ext: "png" })), { name: "outro", ext: "png" }],
    videoPartNames,
  };
}

/** 最後の一言の吹き出しの、文字の幅(キャラクター2人と余白を除く) */
export const OUTRO_AVATAR = 112;
export const OUTRO_TEXT_WIDTH = SUMMARY_WIDTH - OUTRO_AVATAR * 2 - 16 * 2 - 40 * 2;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

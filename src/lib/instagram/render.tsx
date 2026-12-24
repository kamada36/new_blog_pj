import type { ReactNode } from "react";
import { ImageResponse } from "next/og";
import sharp from "sharp";
import { loadDefaultJapaneseParser } from "budoux";
import { resolveEmotionImageUrl, type BalloonCharacter, type Emotion } from "@/lib/ai/emotions";
import { withJfifHeader } from "@/lib/ogp/render";
import { SLIDE_HEIGHT, SLIDE_WIDTH } from "./format";
import { getCoverFont, type CoverFont, type CtaTexts, type RenderOptions, type SocialHandles } from "./options";
import type { CompareSlide, InstagramScript, PointSlide, QaSlide, Speaker } from "./script";

/**
 * Instagramのスライド画像(1080×1350のJPEG)を、台本から描く。
 * サイトの雰囲気(ラテ色の地・筆記体のロゴ・レジサンとアイコ)に合わせる。ブラウザのスクリーンショットはサーバーでは撮れないため、
 * OGP画像(ogp/render.tsx)と同じく、next/og(satori)で組み立てる。
 *
 * このファイルは画像を描くだけ。R2への保存・描き直しの判定は store.ts が行う。
 * **デザインを変えたら hash.ts の DESIGN_VERSION を増やす**(増やさないと、描き済みの古い画像が「最新」とみなされる)。
 */

export const COLOR = {
  base: "#fbefe5",
  surface: "#ffffff",
  foreground: "#2e2220",
  muted: "#6f5c58",
  border: "#ecdcd8",
  accent: "#c07f2c",
  accentDark: "#99631f",
  accentSoft: "#f5e1cc",
  coffee: "#6b4226",
  // 表紙の、エスプレッソ色の地と、琥珀色の差し色
  espresso: { top: "#4a2e1f", bottom: "#291811" },
  amber: "#f0bd83",
  amberSoft: "#e8cfae",
  ng: { bg: "#f6e1db", line: "#dcaea3", badge: "#b5564a" },
  ok: { bg: "#e6eed7", line: "#b3c78f", badge: "#5f8a3c" },
};

const BRAND_MAIN = "Resilient-cer";
const BRAND_SUB = "cafe";
const FETCH_TIMEOUT_MS = 8000;

// ─── 素材の取得(フォント・キャラクター画像) ────────────────────────────────

const fontCache = new Map<string, ArrayBuffer>();

/** Googleフォントから、必要な文字だけを含む小さなフォントを取る。取れなければ例外(文字化けした画像を作らないため)。 */
export async function loadGoogleFont(family: string, weight: number, text: string): Promise<ArrayBuffer> {
  const key = `${family}:${weight}:${text}`;
  const hit = fontCache.get(key);
  if (hit) return hit;
  const cssUrl = `https://fonts.googleapis.com/css2?family=${family.replace(/ /g, "+")}:wght@${weight}&text=${encodeURIComponent(text)}`;
  // User-Agentを付けないと、Googleは、satoriが読めるTrueType形式で返す(woff2は読めない)
  const css = await (await fetch(cssUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })).text();
  const fontUrl = css.match(/src:\s*url\(([^)]+)\)\s*format\('(?:opentype|truetype)'\)/)?.[1];
  if (!fontUrl) throw new Error(`フォント(${family})を取得できませんでした。`);
  const res = await fetch(fontUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`フォント(${family})を取得できませんでした。`);
  const data = await res.arrayBuffer();
  fontCache.set(key, data);
  return data;
}

/** 重複を除いた文字の並び(空白・改行は除く)。 */
function uniqueChars(text: string): string {
  return [...new Set([...text])].filter((c) => c.trim() !== "").join("");
}

export type SatoriFont = { name: string; data: ArrayBuffer; weight: 400 | 500 | 700 | 800 | 900; style: "normal" };

/**
 * 使う文字だけを含むフォントを、太さごとに1つずつ取る。
 * 文字を何回かに分けて取り、同じ名前のフォントを複数渡すと、足りない文字の探し方で太さがばらつく(同じ行の文字の太さが違って見える)ため、
 * 必ず1つにまとめる。台本の上限(約1200字・重複を除けば数百字)なら、Googleは小さな1ファイルで返す。
 */
export async function loadFonts(allText: string, title: { text: string; font: CoverFont }): Promise<SatoriFont[]> {
  const chars = uniqueChars(allText + "0123456789/:.-→@_");
  const [body700, body900, brand, titleFont] = await Promise.all([
    loadGoogleFont("Noto Sans JP", 700, chars),
    loadGoogleFont("Noto Sans JP", 900, chars),
    loadGoogleFont("Dancing Script", 700, BRAND_MAIN + BRAND_SUB),
    // 表紙の見出しだけ、選んだフォントで描く(見出しに使う文字だけを含む、小さなフォント)
    loadGoogleFont(title.font.family, title.font.weight, uniqueChars(title.text)),
  ]);
  return [
    { name: "Body", data: body700, weight: 700, style: "normal" },
    { name: "Body", data: body900, weight: 900, style: "normal" },
    { name: "Brand", data: brand, weight: 700, style: "normal" },
    { name: "Title", data: titleFont, weight: title.font.weight, style: "normal" },
  ];
}

const CHARACTER_OF: Record<Speaker, BalloonCharacter> = { resilient: "hukidasi1", aiko: "hukidasi2" };

/** キャラクター画像(元は500×500の透過PNG)を、使う大きさに縮めてデータURIにする。 */
export async function loadCharacterImage(speaker: Speaker, emotion: Emotion, size: number): Promise<string> {
  const url = resolveEmotionImageUrl(CHARACTER_OF[speaker], emotion);
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`キャラクター画像を取得できませんでした: ${url}`);
  const png = await sharp(Buffer.from(await res.arrayBuffer()))
    .resize({ width: size, height: size, fit: "inside" })
    .png()
    .toBuffer();
  return `data:image/png;base64,${png.toString("base64")}`;
}

// ─── 部品 ───────────────────────────────────────────────────────────────

const PAD = 64;

/** 文字数に応じた文字の大きさ。satoriは自動で縮めないため、長い文は小さく描く。 */
function sizeFor(length: number, steps: [number, number][], min: number): number {
  for (const [maxLength, size] of steps) if (length <= maxLength) return size;
  return min;
}

const phraseParser = loadDefaultJapaneseParser();

/** 数字に続く単位(「3か|月」「5|分」など)が文節の先頭に来て、行の頭で切れるのを防ぐ: 前の文節とつなげる。 */
const UNIT_START = /^(か月|ヶ月|カ月|月|日|年|円|回|個|件|人|枚|本|分|秒|時間|週間|週|倍|割|%|％)/;
function splitPhrases(text: string): string[] {
  const merged: string[] = [];
  for (const phrase of phraseParser.parse(text)) {
    const previous = merged[merged.length - 1];
    if (previous !== undefined && /[0-9０-９]か?$/.test(previous) && UNIT_START.test(phrase)) merged[merged.length - 1] = previous + phrase;
    else merged.push(phrase);
  }
  return merged;
}

/**
 * 文節を、行の長さがそろうように、行に分ける(最少の行数のまま、いちばん長い行をなるべく短くする)。
 * 「SaaSの死の / 正体」のように、最後の行が数文字だけになるのを防ぐ。1つの文節が幅を超えるときは null(通常の折り返しにする)。
 */
function balancedRows(phrases: string[], size: number, width: number): string[][] | null {
  const w = phrases.map((phrase) => textWidth(phrase, size));
  if (w.some((x) => x > width)) return null;
  // 最少の行数(行に入らなくなったら次の行へ)
  let n = 1;
  let used = 0;
  for (const x of w) {
    if (used > 0 && used + x > width) {
      n++;
      used = 0;
    }
    used += x;
  }
  const prefix = [0];
  for (const x of w) prefix.push(prefix[prefix.length - 1] + x);
  const rowWidth = (from: number, to: number) => prefix[to] - prefix[from];
  // best[k][i]: 先頭の i 個の文節を k 行に分けたときの、各行の幅の2乗の合計の最小値(合計が一定なら、そろうほど小さい)
  const best: number[][] = Array.from({ length: n + 1 }, () => Array(phrases.length + 1).fill(Infinity));
  const cut: number[][] = Array.from({ length: n + 1 }, () => Array(phrases.length + 1).fill(0));
  best[0][0] = 0;
  for (let k = 1; k <= n; k++) {
    for (let i = k; i <= phrases.length; i++) {
      for (let j = k - 1; j < i; j++) {
        const width_ = rowWidth(j, i);
        if (width_ > width || best[k - 1][j] === Infinity) continue;
        const cost = best[k - 1][j] + width_ * width_;
        if (cost < best[k][i]) {
          best[k][i] = cost;
          cut[k][i] = j;
        }
      }
    }
  }
  if (best[n][phrases.length] === Infinity) return null;
  const rows: string[][] = [];
  for (let k = n, i = phrases.length; k >= 1; k--) {
    const j = cut[k][i];
    rows.unshift(phrases.slice(j, i));
    i = j;
  }
  return rows;
}

/**
 * 文字を、文節(BudouX)のまとまりごとに折り返して描く。satoriは文字の途中でも折り返すため、「IT転|職」のような不自然な改行を防ぐ。
 * highlight を渡すと、文字の下に蛍光ペン風の帯を引く(折り返した行ごとに引かれる)。
 */
export function Phrases({
  text,
  fontSize,
  weight = 700,
  family,
  scaleX,
  lineHeight = 1.4,
  color,
  highlight,
  center,
  mark,
  balanceWidth,
}: {
  text: string;
  fontSize: number;
  weight?: 400 | 500 | 700 | 800 | 900;
  /** 文字のフォント(未指定なら、ページ全体のもの) */
  family?: string;
  /** 横幅の倍率(1より小さいと縦長になる)。折り返しの幅は、倍率で広げて計算する */
  scaleX?: number;
  lineHeight?: number;
  color?: string;
  highlight?: number;
  center?: boolean;
  /** 文字の中の一部分(text に含まれる言葉)を、色と蛍光ペン風の帯で目立たせる */
  mark?: { text?: string; color: string; band: string };
  /** 指定すると、折り返しの幅(文字の大きさに合わせた見積もり、px)に収まる範囲で、行の長さをそろえて分ける */
  balanceWidth?: number;
}) {
  // 文節は、文全体で区切る(強調の部分を境に分けると、「死の|正体」が「死|の|正体」になり、「の」だけが行末に残る)。
  // 強調は、文節の中の、その範囲の文字だけに色をつける。
  const at = mark?.text ? text.indexOf(mark.text) : -1;
  const markRange = mark && mark.text && at >= 0 ? { from: at, to: at + mark.text.length } : null;
  // 幅に収まらない長い文節は、文字ごとに分ける(1つの塊のままだと、枠からはみ出す)
  const split = splitPhrases(text).flatMap((phrase) => (balanceWidth && textWidth(phrase, fontSize) > balanceWidth ? [...phrase] : [phrase]));
  const phrases = split.map((phrase, i) => {
    const start = split.slice(0, i).reduce((sum, x) => sum + x.length, 0);
    const end = start + phrase.length;
    if (!markRange || markRange.to <= start || markRange.from >= end) return { phrase, pieces: [{ text: phrase, marked: false }] };
    const from = Math.max(markRange.from, start) - start;
    const to = Math.min(markRange.to, end) - start;
    return {
      phrase,
      pieces: [
        { text: phrase.slice(0, from), marked: false },
        { text: phrase.slice(from, to), marked: true },
        { text: phrase.slice(to), marked: false },
      ].filter((piece) => piece.text),
    };
  });
  const renderPhrase = ({ pieces }: (typeof phrases)[number], i: number) => (
    <span key={i} style={{ display: "flex", ...(highlight ? { background: `linear-gradient(transparent ${highlight}%, ${COLOR.accentSoft} ${highlight}%)` } : {}) }}>
      {pieces.map((piece, j) => (
        <span key={j} style={piece.marked && mark ? { display: "flex", color: mark.color, background: `linear-gradient(transparent 70%, ${mark.band} 70%)` } : { display: "flex" }}>
          {piece.text}
        </span>
      ))}
    </span>
  );
  // balanceWidth があれば、行の長さがそろうように、こちらで行を分ける(文字の大きさに合わせた見積もりの幅を超えない範囲で)
  const rows = balanceWidth ? balancedRows(phrases.map((x) => x.phrase), fontSize, balanceWidth) : null;
  const textStyle = { fontSize, fontWeight: weight, lineHeight, color, ...(family ? { fontFamily: family } : {}) };
  const body = rows ? (
    <div style={{ display: "flex", flex: 1, flexDirection: "column", alignItems: "flex-start", ...textStyle }}>
      {rows.map((row, r) => {
        const first = rows.slice(0, r).reduce((sum, x) => sum + x.length, 0);
        return (
          <div key={r} style={{ display: "flex", flexWrap: "nowrap" }}>
            {row.map((_, i) => renderPhrase(phrases[first + i], first + i))}
          </div>
        );
      })}
    </div>
  ) : (
    <div style={{ display: "flex", flex: 1, flexWrap: "wrap", justifyContent: center ? "center" : "flex-start", ...textStyle }}>{phrases.map(renderPhrase)}</div>
  );
  if (!scaleX || scaleX === 1) return body;
  // 広い幅で折り返してから、横に縮めて、縦長にする
  return (
    <div style={{ display: "flex", flex: 1, width: "100%" }}>
      <div style={{ display: "flex", width: `${100 / scaleX}%`, transform: `scaleX(${scaleX})`, transformOrigin: "left top" }}>{body}</div>
    </div>
  );
}

/** 丸く切り抜いた、白い縁つきのキャラクター画像。元の画像は四角い色つきの背景を持つため、丸くして見栄えをそろえる。 */
export function Avatar({ src, size }: { src: string; size: number }) {
  const border = 10;
  return (
    <div style={{ display: "flex", width: size, height: size, borderRadius: 9999, overflow: "hidden", border: `${border}px solid ${COLOR.surface}`, boxShadow: "0 8px 24px rgba(46, 34, 32, 0.2)", flexShrink: 0, background: COLOR.accentSoft }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} width={size - border * 2} height={size - border * 2} alt="" style={{ width: size - border * 2, height: size - border * 2 }} />
    </div>
  );
}

function Frame({ page, total, children, dark }: { page: number; total: number; children: ReactNode; dark?: boolean }) {
  return (
    <div
      style={{
        width: SLIDE_WIDTH,
        height: SLIDE_HEIGHT,
        display: "flex",
        position: "relative",
        overflow: "hidden",
        background: dark ? `linear-gradient(160deg, ${COLOR.espresso.top} 0%, ${COLOR.espresso.bottom} 100%)` : COLOR.base,
        fontFamily: "Body",
        color: dark ? COLOR.base : COLOR.foreground,
      }}
    >
      {/* 地のかざり(コーヒーカップの跡のような円) */}
      {dark ? (
        <>
          <div style={{ position: "absolute", left: 600, top: -260, width: 820, height: 820, borderRadius: 9999, background: COLOR.amber, opacity: 0.1, display: "flex" }} />
          <div style={{ position: "absolute", left: 640, top: -220, width: 740, height: 740, borderRadius: 9999, border: `4px solid ${COLOR.amber}`, opacity: 0.22, display: "flex" }} />
          <div style={{ position: "absolute", left: -240, top: 640, width: 640, height: 640, borderRadius: 9999, border: `4px solid ${COLOR.amber}`, opacity: 0.14, display: "flex" }} />
        </>
      ) : (
        <>
          <div style={{ position: "absolute", left: 640, top: -230, width: 760, height: 760, borderRadius: 9999, background: COLOR.accentSoft, opacity: 0.7, display: "flex" }} />
          <div style={{ position: "absolute", left: -260, top: 900, width: 700, height: 700, borderRadius: 9999, background: COLOR.accentSoft, opacity: 0.55, display: "flex" }} />
        </>
      )}
      {children}
      {/* ヘッダー: サイト名とページ番号 */}
      <div style={{ position: "absolute", left: PAD, top: 50, right: PAD, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 10, fontFamily: "Brand", fontSize: 44, lineHeight: 1 }}>
          <span style={{ color: dark ? COLOR.base : COLOR.foreground }}>{BRAND_MAIN}</span>
          <span style={{ color: dark ? COLOR.amber : COLOR.accentDark }}>{BRAND_SUB}</span>
        </div>
        <div style={{ display: "flex", fontSize: 30, fontWeight: 700, color: dark ? COLOR.amberSoft : COLOR.muted }}>
          {page} / {total}
        </div>
      </div>
    </div>
  );
}

/** 吹き出し。しっぽは、キャラクターのいる側(左右)に付く。 */
function Bubble({ children, tail, fill = COLOR.surface, compact }: { children: ReactNode; tail: "left" | "right"; fill?: string; compact?: boolean }) {
  return (
    <div style={{ display: "flex", flex: 1, position: "relative" }}>
      <div style={{ display: "flex", flex: 1, alignItems: "center", padding: compact ? "16px 30px" : "30px 38px", background: fill, border: `4px solid ${COLOR.border}`, borderRadius: compact ? 34 : 40, boxShadow: "0 6px 18px rgba(46, 34, 32, 0.08)" }}>
        {children}
      </div>
      <div
        style={{
          position: "absolute",
          top: compact ? 30 : 62,
          ...(tail === "left" ? { left: -17 } : { right: -17 }),
          width: 30,
          height: 30,
          background: fill,
          borderLeft: tail === "left" ? `4px solid ${COLOR.border}` : "none",
          borderBottom: tail === "left" ? `4px solid ${COLOR.border}` : "none",
          borderRight: tail === "right" ? `4px solid ${COLOR.border}` : "none",
          borderTop: tail === "right" ? `4px solid ${COLOR.border}` : "none",
          transform: "rotate(45deg)",
          display: "flex",
        }}
      />
    </div>
  );
}

/**
 * 本編のスライドの下に置く、掛け合い: アイコ(疑問・本音・つまずき)→ レジサン(整理・判断基準・次の一歩)。
 * アイコは右、レジサンは左に立つ。2人ぶんの高さを、スライドの下の約400pxに収める(文字数の上限は台本のスキーマと、生成のプロンプトで決める)。
 */
function Dialogue({ aiko, resilient }: { aiko: { image: string; line: string }; resilient: { image: string; line: string } }) {
  const aikoSize = sizeFor([...aiko.line].length, [[14, 42], [22, 38]], 34);
  const resilientSize = sizeFor([...resilient.line].length, [[16, 42], [26, 38], [36, 34]], 31);
  return (
    <div style={{ position: "absolute", left: PAD, right: PAD, bottom: 44, display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", flexDirection: "row-reverse", alignItems: "center", gap: 24 }}>
        <Avatar src={aiko.image} size={176} />
        <Bubble tail="right" compact>
          <Phrases text={aiko.line} fontSize={aikoSize} lineHeight={1.35} />
        </Bubble>
      </div>
      <div style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 24 }}>
        <Avatar src={resilient.image} size={176} />
        <Bubble tail="left" fill={COLOR.accentSoft} compact>
          <Phrases text={resilient.line} fontSize={resilientSize} lineHeight={1.35} />
        </Bubble>
      </div>
    </div>
  );
}

function NumberBadge({ n }: { n: number }) {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 96, height: 96, borderRadius: 9999, background: COLOR.accent, color: COLOR.surface, fontSize: 56, fontWeight: 900, flexShrink: 0 }}>
      {n}
    </div>
  );
}

function Heading({ n, text }: { n: number; text: string }) {
  const fontSize = sizeFor([...text].length, [[10, 76], [14, 66], [18, 58]], 50);
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 28 }}>
      <NumberBadge n={n} />
      <Phrases text={text} fontSize={fontSize} weight={900} lineHeight={1.3} highlight={62} />
    </div>
  );
}

// ─── ページ ─────────────────────────────────────────────────────────────

type Images = {
  coverResilient: string;
  coverAiko: string;
  ctaResilient: string;
  ctaAiko: string;
  /** 本編スライドごとの画像(point・compare は1枚、qa は[アイコ, レジサン]) */
  slide: string[][];
};

/** 文字の幅の見積もり(全角は1文字=1em、半角の英数字は約0.6em) */
function textWidth(text: string, size: number): number {
  let em = 0;
  for (const ch of text) em += /[\x20-\x7e]/.test(ch) ? 0.68 : 1;
  return em * size;
}

/** 文節ごとに折り返したとき、何行になるか(satoriと同じく、行に入らなくなったら次の行へ)。 */
function countLines(text: string, size: number, width: number): number {
  let lines = 1;
  let used = 0;
  for (const phrase of splitPhrases(text)) {
    const w = textWidth(phrase, size);
    if (used > 0 && used + w > width) {
      lines++;
      used = 0;
    }
    used += w;
    // 1つの文節が1行に収まらないときは、文字の途中で折り返される
    while (used > width) {
      lines++;
      used -= width;
    }
  }
  return lines;
}

/**
 * 表紙の大見出しの文字の大きさ。2行に収まる最大の大きさ(あまり小さくなるなら、3行に収まる最大の大きさ)にする。
 * 見出しが長くても、下のキャラクターにかからない。
 * maxHeight: 見出しに使える高さ(キャラクターの上端までの残り)。見出しが短いと、文字がとても大きくなり、
 * 小見出しがキャラクターと重なるため、行数×文字の大きさ×行の高さがこの高さに収まる大きさにする。
 */
/** 表紙の大見出しを折り返す幅(縦長のフォントは、横に縮めるので、そのぶん広く取る。見積もりの誤差に備えて、少し余裕を見る) */
export function titleWidth(scaleX = 1, baseWidth = 940): number {
  return (baseWidth / scaleX) * 0.95;
}

export function fitTitleSize(title: string, scaleX = 1, maxHeight = Infinity, baseWidth = 940): number {
  const heightOf = (lines: number, size: number) => lines * size * TITLE_LINE_HEIGHT;
  const phrases = splitPhrases(title);
  // 1つの文節(「マイナンバーカードの」など)が幅を超える大きさは、行の途中で文字を切ることになるので、避ける
  const wide = (size: number) => phrases.some((phrase) => textWidth(phrase, size) > width);
  // 縦長にするフォントは、折り返しの幅が広がるぶん、文字を大きくできる
  // 見積もりの誤差(フォントごとの文字幅の違い)で、はみ出して行が増えないよう、少し余裕を見る
  const width = titleWidth(scaleX, baseWidth);
  const MIN = 80;
  const MAX = scaleX < 1 ? 210 : 168;
  for (let size = MAX; size >= 100; size -= 4) {
    const lines = countLines(title, size, width);
    if (lines <= 2 && heightOf(lines, size) <= maxHeight && !wide(size)) return size;
  }
  for (let size = 124; size >= MIN; size -= 4) {
    const lines = countLines(title, size, width);
    if (lines <= 3 && heightOf(lines, size) <= maxHeight && !wide(size)) return size;
  }
  return MIN;
}

export const TITLE_LINE_HEIGHT = 1.25;
/** 表紙の縦の配置(px。画像は 1080×1350)。文字の塊は上から、キャラクターは下から置く */
const COVER_TEXT_TOP = 168;
const COVER_TEXT_WIDTH = 940;
const COVER_BADGE_HEIGHT = 72;
const COVER_TITLE_MARGIN = 38;
const COVER_SUB_MARGIN = 34;
/** キャラクターの絵の上端(= 高さ 1350 − 下からの位置 104 − 絵の大きさ 390) */
const COVER_AVATAR_TOP = 1350 - 104 - 390;
/** 見積もりの誤差と、キャラクターの頭との間に空ける余裕 */
const COVER_SAFETY = 28;

function CoverPage({ script, kindLabel, images, total, font, reel }: { script: InstagramScript; kindLabel: string; images: Images; total: number; font: CoverFont; reel?: boolean }) {
  const { hook } = script;
  const subSize = sizeFor([...hook.sub].length, [[20, 44], [28, 40]], 36);
  // 見出しに使える高さ = キャラクターの上端 − (上の余白 + 見出しの前後 + バッジ + 小見出し + 余裕)。小見出しが2行になるときも、ここで引く
  const subHeight = countLines(hook.sub, subSize, COVER_TEXT_WIDTH) * subSize * 1.4;
  const titleSize = fitTitleSize(hook.title, font.scaleX, COVER_AVATAR_TOP - COVER_TEXT_TOP - COVER_BADGE_HEIGHT - COVER_TITLE_MARGIN - COVER_SUB_MARGIN - subHeight - COVER_SAFETY);
  return (
    <Frame page={1} total={total} dark>
      <div style={{ position: "absolute", left: PAD, right: PAD, top: COVER_TEXT_TOP, display: "flex", flexDirection: "column", alignItems: "flex-start" }}>
        {/* 誰に向けた話か(無ければ、切り口の名前) */}
        <div style={{ display: "flex", padding: "10px 32px", borderRadius: 9999, background: COLOR.amber, color: COLOR.espresso.bottom, fontSize: 38, fontWeight: 900 }}>{hook.kicker ?? kindLabel}</div>
        <div style={{ display: "flex", width: "100%", marginTop: COVER_TITLE_MARGIN }}>
          <Phrases text={hook.title} fontSize={titleSize} weight={font.weight} family="Title" scaleX={font.scaleX} lineHeight={TITLE_LINE_HEIGHT} color={COLOR.base} balanceWidth={titleWidth(font.scaleX)} mark={{ text: hook.highlight, color: COLOR.amber, band: "rgba(240, 189, 131, 0.3)" }} />
        </div>
        <div style={{ display: "flex", width: "100%", marginTop: COVER_SUB_MARGIN }}>
          <Phrases text={hook.sub} fontSize={subSize} lineHeight={1.4} color={COLOR.amberSoft} />
        </div>
      </div>
      {/* カフェのカウンターのような帯の上に、2人が並ぶ */}
      <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 128, background: COLOR.base, display: "flex" }} />
      <div style={{ position: "absolute", left: 96, bottom: 104, display: "flex" }}>
        <Avatar src={images.coverResilient} size={390} />
      </div>
      <div style={{ position: "absolute", right: 96, bottom: 104, display: "flex" }}>
        <Avatar src={images.coverAiko} size={390} />
      </div>
      <div style={{ position: "absolute", left: 0, right: 0, bottom: 34, display: "flex", justifyContent: "center", fontSize: 36, fontWeight: 900, color: COLOR.coffee }}>
        {reel ? kindLabel : `${hook.kicker ? `${kindLabel}  |  ` : ""}スワイプして続きを見る →`}
      </div>
    </Frame>
  );
}

function PointPage({ slide, n, page, total, images }: { slide: PointSlide; n: number; page: number; total: number; images: string[] }) {
  const longest = Math.max(...slide.bullets.map((b) => [...b].length));
  // 項目が2つのときは、余白が目立たないよう、文字を大きく・カードを高くして、空いた場所いっぱいに広げる
  const two = slide.bullets.length <= 2;
  const bulletSize = sizeFor(longest, two ? [[12, 62], [18, 56], [24, 50], [30, 46]] : [[14, 52], [20, 46], [26, 42]], two ? 42 : 38);
  return (
    <Frame page={page} total={total}>
      {/* 見出しの下から、掛け合いの段の手前まで。項目のカードが、この高さを均等に分ける */}
      <div style={{ position: "absolute", left: PAD, right: PAD, top: 150, bottom: 470, display: "flex", flexDirection: "column", gap: 36 }}>
        <Heading n={n} text={slide.heading} />
        <div style={{ display: "flex", flex: 1, flexDirection: "column", justifyContent: "center", gap: two ? 28 : 22 }}>
          {slide.bullets.map((bullet, i) => (
            <div
              key={i}
              style={{
                display: "flex",
                flex: 1,
                maxHeight: two ? 250 : 190,
                alignItems: "center",
                gap: 28,
                padding: two ? "26px 44px" : "22px 38px",
                background: COLOR.surface,
                border: `4px solid ${COLOR.border}`,
                borderRadius: 36,
                boxShadow: "0 6px 18px rgba(46, 34, 32, 0.06)",
              }}
            >
              <div style={{ display: "flex", width: two ? 34 : 26, height: two ? 34 : 26, borderRadius: 9999, background: COLOR.accent, flexShrink: 0 }} />
              <Phrases text={bullet} fontSize={bulletSize} lineHeight={1.35} />
            </div>
          ))}
        </div>
      </div>
      <Dialogue aiko={{ image: images[0], line: slide.aiko.line }} resilient={{ image: images[1], line: slide.resilient.line }} />
    </Frame>
  );
}

function CompareCard({ kind, text }: { kind: "ng" | "ok"; text: string }) {
  const c = COLOR[kind];
  const fontSize = sizeFor([...text].length, [[18, 50], [28, 44], [38, 40]], 36);
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 28, padding: "30px 34px", background: c.bg, border: `4px solid ${c.line}`, borderRadius: 32 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 108, height: 108, borderRadius: 9999, background: c.badge, color: COLOR.surface, fontSize: 44, fontWeight: 900, flexShrink: 0 }}>
        {kind === "ng" ? "NG" : "OK"}
      </div>
      <Phrases text={text} fontSize={fontSize} />
    </div>
  );
}

function ComparePage({ slide, n, page, total, images }: { slide: CompareSlide; n: number; page: number; total: number; images: string[] }) {
  return (
    <Frame page={page} total={total}>
      <div style={{ position: "absolute", left: PAD, right: PAD, top: 150, bottom: 470, display: "flex", flexDirection: "column", gap: 36 }}>
        <Heading n={n} text={slide.heading} />
        <div style={{ display: "flex", flex: 1, flexDirection: "column", justifyContent: "center", gap: 18 }}>
          <CompareCard kind="ng" text={slide.ng} />
          <div style={{ display: "flex", justifyContent: "center", fontSize: 40, fontWeight: 900, color: COLOR.accentDark }}>↓</div>
          <CompareCard kind="ok" text={slide.ok} />
        </div>
      </div>
      <Dialogue aiko={{ image: images[0], line: slide.aiko.line }} resilient={{ image: images[1], line: slide.resilient.line }} />
    </Frame>
  );
}

function QaRow({ speaker, label, text, image, fill }: { speaker: Speaker; label: string; text: string; image: string; fill: string }) {
  const left = speaker === "aiko";
  const fontSize = label === "Q" ? sizeFor([...text].length, [[16, 56], [24, 50], [34, 44]], 40) : sizeFor([...text].length, [[24, 50], [36, 46], [52, 42], [68, 38]], 34);
  return (
    <div style={{ display: "flex", flexDirection: left ? "row" : "row-reverse", alignItems: "center", gap: 22 }}>
      <Avatar src={image} size={210} />
      <Bubble tail={left ? "left" : "right"} fill={fill}>
        <div style={{ display: "flex", alignItems: "flex-start", gap: 14, width: "100%", padding: "8px 0" }}>
          <div style={{ display: "flex", fontFamily: "Brand", fontSize: 60, lineHeight: 1, color: COLOR.accentDark, flexShrink: 0 }}>{label}.</div>
          <Phrases text={text} fontSize={fontSize} lineHeight={1.45} />
        </div>
      </Bubble>
    </div>
  );
}

function QaPage({ slide, n, page, total, images }: { slide: QaSlide; n: number; page: number; total: number; images: string[] }) {
  return (
    <Frame page={page} total={total}>
      <div style={{ position: "absolute", left: PAD, right: PAD, top: 150, bottom: 110, display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 24 }}>
          <NumberBadge n={n} />
          <div style={{ display: "flex", fontSize: 56, fontWeight: 900, background: `linear-gradient(transparent 62%, ${COLOR.accentSoft} 62%)` }}>アイコの素朴な疑問</div>
        </div>
        <QaRow speaker="aiko" label="Q" text={slide.question} image={images[0]} fill={COLOR.surface} />
        <QaRow speaker="resilient" label="A" text={slide.answer} image={images[1]} fill={COLOR.accentSoft} />
      </div>
    </Frame>
  );
}

function CtaPage({ script, page, total, images, socials, texts }: { script: InstagramScript; page: number; total: number; images: Images; socials: SocialHandles; texts: CtaTexts }) {
  const accounts = [
    { label: "X", handle: socials.x },
    { label: "Threads", handle: socials.threads },
  ].filter((a): a is { label: string; handle: string } => Boolean(a.handle));
  const recap = script.cta.recap ?? [];
  const lineSize = sizeFor([...script.cta.line].length, [[16, 44], [24, 40]], 34);
  const recapSize = sizeFor(Math.max(...recap.map((r) => [...r].length), 0), [[20, 40], [26, 36]], 32);
  // まとめがあるときは、画面の上から詰めて、キャラクターを小さくする。まとめが無いとき(古い台本)は、従来の配置にする
  const compact = recap.length > 0;
  const avatar = compact ? 270 : accounts.length > 0 ? 360 : 400;
  return (
    <Frame page={page} total={total}>
      <div style={{ position: "absolute", left: PAD, right: PAD, top: compact ? 138 : accounts.length > 0 ? 150 : 190, display: "flex", flexDirection: "column", alignItems: "center" }}>
        {/* 本編の要点の振り返り(あとで見返す・保存したくなる1枚にする) */}
        {compact && (
          <div style={{ display: "flex", flexDirection: "column", width: "100%", padding: "24px 36px 26px", gap: 14, background: COLOR.surface, border: `4px solid ${COLOR.border}`, borderRadius: 36, boxShadow: "0 6px 18px rgba(46, 34, 32, 0.06)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <div style={{ display: "flex", padding: "4px 20px", borderRadius: 9999, background: COLOR.coffee, color: COLOR.surface, fontSize: 30, fontWeight: 900 }}>{texts.recapTitle}</div>
              <div style={{ display: "flex", fontSize: 28, fontWeight: 700, color: COLOR.muted }}>{texts.recapNote}</div>
            </div>
            {recap.map((item, i) => (
              <div key={i} style={{ display: "flex", alignItems: "center", gap: 20 }}>
                <div style={{ display: "flex", width: 30, height: 30, borderRadius: 9999, background: COLOR.accent, flexShrink: 0 }} />
                <Phrases text={item} fontSize={recapSize} weight={900} lineHeight={1.3} />
              </div>
            ))}
          </div>
        )}
        <div style={{ display: "flex", marginTop: compact ? 26 : 0, fontSize: compact ? 62 : 84, fontWeight: 900, lineHeight: 1.25, background: `linear-gradient(transparent 64%, ${COLOR.accentSoft} 64%)` }}>{texts.headline}</div>
        <div style={{ display: "flex", marginTop: compact ? 10 : accounts.length > 0 ? 26 : 34, padding: compact ? "14px 40px" : "20px 44px", borderRadius: 9999, background: COLOR.accent, color: COLOR.surface, fontSize: compact ? 40 : 48, fontWeight: 900 }}>{texts.pill}</div>
        <div style={{ display: "flex", marginTop: compact ? 8 : accounts.length > 0 ? 18 : 32, fontSize: compact ? 32 : 40, fontWeight: 700, color: COLOR.muted }}>{texts.host}</div>
        {/* X・Threadsのアカウント名(文字だけ。画像のリンクは押せないため、検索してもらう。他社のロゴは使わない) */}
        {accounts.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", marginTop: compact ? 12 : 16, gap: 10 }}>
            {!compact && <div style={{ display: "flex", fontSize: 30, fontWeight: 700, color: COLOR.muted }}>ほかのSNSでも発信中</div>}
            <div style={{ display: "flex", gap: 18 }}>
              {accounts.map((a) => (
                <div key={a.label} style={{ display: "flex", alignItems: "center", gap: 12, padding: compact ? "6px 24px 6px 8px" : "8px 26px 8px 10px", borderRadius: 9999, background: COLOR.surface, border: `3px solid ${COLOR.border}` }}>
                  <div style={{ display: "flex", padding: "4px 16px", borderRadius: 9999, background: COLOR.coffee, color: COLOR.surface, fontSize: 26, fontWeight: 900 }}>{a.label}</div>
                  <div style={{ display: "flex", fontSize: compact ? 30 : 34, fontWeight: 900 }}>{a.handle}</div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      <div style={{ position: "absolute", left: PAD, right: PAD, display: "flex", ...(compact ? { bottom: 396 } : { top: accounts.length > 0 ? 672 : 640 }) }}>
        <Bubble tail="left" compact={compact}>
          <Phrases text={script.cta.line} fontSize={lineSize} center />
        </Bubble>
      </div>
      <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: compact ? 128 : 150, background: COLOR.coffee, display: "flex" }} />
      <div style={{ position: "absolute", left: compact ? 150 : 100, bottom: compact ? 88 : 120, display: "flex" }}>
        <Avatar src={images.ctaResilient} size={avatar} />
      </div>
      <div style={{ position: "absolute", right: compact ? 150 : 100, bottom: compact ? 88 : 120, display: "flex" }}>
        <Avatar src={images.ctaAiko} size={avatar} />
      </div>
      <div style={{ position: "absolute", left: 0, right: 0, bottom: compact ? 30 : 52, display: "flex", justifyContent: "center", fontSize: compact ? 36 : 38, fontWeight: 900, color: COLOR.accentSoft }}>
        {texts.footer}
      </div>
    </Frame>
  );
}

// ─── 描画 ───────────────────────────────────────────────────────────────

const KIND_LABEL = { point: "要点まとめ", compare: "NG → OK", qa: "Q & A" } as const;

/** 台本に出てくる文字すべて(フォントに入れる文字の洗い出し用)。固定の文言も含める。 */
export function allText(script: InstagramScript, socials: SocialHandles, texts: CtaTexts): string {
  const parts: string[] = [
    script.hook.title,
    script.hook.sub,
    script.hook.kicker ?? "",
    script.cta.line,
    ...(script.cta.recap ?? []),
    "要点まとめNG → OKQ & A |",
    "スワイプして続きを見る",
    "アイコの素朴な疑問",
    ...Object.values(texts),
    "ほかのSNSでも発信中XThreads",
    socials.x ?? "",
    socials.threads ?? "",
  ];
  for (const s of script.slides) {
    if (s.type === "point") parts.push(s.heading, ...s.bullets, s.aiko.line, s.resilient.line);
    else if (s.type === "compare") parts.push(s.heading, s.ng, s.ok, s.aiko.line, s.resilient.line);
    else parts.push(s.question, s.answer);
  }
  return parts.join("");
}

async function toJpeg(page: ReactNode, fonts: SatoriFont[]): Promise<Buffer> {
  const image = new ImageResponse(page as never, { width: SLIDE_WIDTH, height: SLIDE_HEIGHT, fonts });
  // ImageResponse はPNGなので、Instagram APIが受け付けるJPEG(sRGB・ベースライン形式)にする。透過は地の色で埋める
  const jpeg = await sharp(Buffer.from(await image.arrayBuffer()))
    .flatten({ background: COLOR.base })
    .toColorspace("srgb")
    .jpeg({ quality: 90 })
    .toBuffer();
  return withJfifHeader(jpeg);
}

/** 台本から、スライド画像(表紙→本編→まとめ)をJPEGで描く。素材(フォント・キャラクター画像)が取れなければ例外にする。 */
/** スライドの総枚数(表紙+本編+最後のまとめ) */
export function pageCountOf(script: InstagramScript): number {
  return script.slides.length + 2;
}

/**
 * range を指定すると、その範囲のページ(0始まり。0=表紙、最後=まとめ)だけを描く。
 * Netlifyの関数は約60秒で打ち切られ、画像を描く処理は本番では遅い(1枚あたり数秒)ため、数枚ずつ別々の呼び出しで描くのに使う。
 */
export async function renderSlides(script: InstagramScript, options: RenderOptions, range?: { from: number; count: number }): Promise<Buffer[]> {
  const total = script.slides.length + 2;
  const kind = script.slides[0]?.type ?? "point";

  const coverFont = getCoverFont(options.coverFont);
  const fonts = await loadFonts(allText(script, options.socials, options.texts), { text: script.hook.title, font: coverFont });

  // 画像は、同じものを何度も取らないよう、使う組み合わせごとに1回だけ取る
  const cache = new Map<string, Promise<string>>();
  const character = (speaker: Speaker, emotion: Emotion, size: number) => {
    const key = `${speaker}:${emotion}:${size}`;
    let hit = cache.get(key);
    if (!hit) {
      hit = loadCharacterImage(speaker, emotion, size);
      cache.set(key, hit);
    }
    return hit;
  };

  const [coverResilient, coverAiko, ctaResilient, ctaAiko, slideImages] = await Promise.all([
    character("resilient", script.hook.resilientEmotion as Emotion, 390),
    character("aiko", script.hook.aikoEmotion as Emotion, 390),
    character("resilient", "wink", 400),
    character("aiko", "happy", 400),
    Promise.all(
      script.slides.map((s) =>
        s.type === "qa"
          ? Promise.all([character("aiko", s.questionEmotion as Emotion, 210), character("resilient", s.answerEmotion as Emotion, 210)])
          : Promise.all([character("aiko", s.aiko.emotion as Emotion, 176), character("resilient", s.resilient.emotion as Emotion, 176)])
      )
    ),
  ]);
  const images: Images = { coverResilient, coverAiko, ctaResilient, ctaAiko, slide: slideImages };

  const pages: ReactNode[] = [<CoverPage key="cover" script={script} kindLabel={KIND_LABEL[kind]} images={images} total={total} font={coverFont} reel={options.reel} />];
  if (!options.onlyCover) script.slides.forEach((slide, i) => {
    const props = { n: i + 1, page: i + 2, total, images: images.slide[i] };
    if (slide.type === "point") pages.push(<PointPage key={i} slide={slide} {...props} />);
    else if (slide.type === "compare") pages.push(<ComparePage key={i} slide={slide} {...props} />);
    else pages.push(<QaPage key={i} slide={slide} {...props} />);
  });
  if (!options.onlyCover) pages.push(<CtaPage key="cta" script={script} page={total} total={total} images={images} socials={options.socials} texts={options.texts} />);

  const selected = range ? pages.slice(range.from, range.from + range.count) : pages;
  const out: Buffer[] = [];
  for (const page of selected) out.push(await toJpeg(page, fonts));
  return out;
}

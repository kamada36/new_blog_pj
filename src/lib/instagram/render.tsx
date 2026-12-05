import type { ReactNode } from "react";
import { ImageResponse } from "next/og";
import sharp from "sharp";
import { loadDefaultJapaneseParser } from "budoux";
import { resolveEmotionImageUrl, type BalloonCharacter, type Emotion } from "@/lib/ai/emotions";
import { withJfifHeader } from "@/lib/ogp/render";
import { SLIDE_HEIGHT, SLIDE_WIDTH } from "./format";
import type { CompareSlide, InstagramScript, PointSlide, QaSlide, Speaker } from "./script";

/**
 * Instagramのスライド画像(1080×1350のJPEG)を、台本から描く。
 * サイトの雰囲気(ラテ色の地・筆記体のロゴ・レジサンとアイコ)に合わせる。ブラウザのスクリーンショットはサーバーでは撮れないため、
 * OGP画像(ogp/render.tsx)と同じく、next/og(satori)で組み立てる。
 *
 * このファイルは画像を描くだけ。R2への保存・描き直しの判定は store.ts が行う。
 * **デザインを変えたら hash.ts の DESIGN_VERSION を増やす**(増やさないと、描き済みの古い画像が「最新」とみなされる)。
 */

const COLOR = {
  base: "#fbefe5",
  surface: "#ffffff",
  foreground: "#2e2220",
  muted: "#6f5c58",
  border: "#ecdcd8",
  accent: "#c07f2c",
  accentDark: "#99631f",
  accentSoft: "#f5e1cc",
  coffee: "#6b4226",
  ng: { bg: "#f6e1db", line: "#dcaea3", badge: "#b5564a" },
  ok: { bg: "#e6eed7", line: "#b3c78f", badge: "#5f8a3c" },
};

const BRAND_MAIN = "Resilient-cer";
const BRAND_SUB = "cafe";
const SITE_HOST = "resilient-cer.com";
const FETCH_TIMEOUT_MS = 8000;

// ─── 素材の取得(フォント・キャラクター画像) ────────────────────────────────

const fontCache = new Map<string, ArrayBuffer>();

/** Googleフォントから、必要な文字だけを含む小さなフォントを取る。取れなければ例外(文字化けした画像を作らないため)。 */
async function loadGoogleFont(family: string, weight: number, text: string): Promise<ArrayBuffer> {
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

/** 文字を、URLが長くなりすぎないよう、一定の数ずつに分ける(同じ名前のフォントを複数渡すと、足りない文字を順に探してくれる)。 */
function chunkChars(text: string, size: number): string[] {
  const unique = [...new Set([...text])].filter((c) => c.trim() !== "" && c !== "\n");
  const chunks: string[] = [];
  for (let i = 0; i < unique.length; i += size) chunks.push(unique.slice(i, i + size).join(""));
  return chunks;
}

type SatoriFont = { name: string; data: ArrayBuffer; weight: 700 | 900; style: "normal" };

async function loadFonts(allText: string): Promise<SatoriFont[]> {
  const chunks = chunkChars(allText + "0123456789/:.-→", 140);
  const jobs: Promise<SatoriFont>[] = [];
  for (const weight of [700, 900] as const) {
    for (const chunk of chunks) {
      jobs.push(loadGoogleFont("Noto Sans JP", weight, chunk).then((data) => ({ name: "Body", data, weight, style: "normal" as const })));
    }
  }
  jobs.push(loadGoogleFont("Dancing Script", 700, BRAND_MAIN + BRAND_SUB).then((data) => ({ name: "Brand", data, weight: 700 as const, style: "normal" as const })));
  return Promise.all(jobs);
}

const CHARACTER_OF: Record<Speaker, BalloonCharacter> = { resilient: "hukidasi1", aiko: "hukidasi2" };

/** キャラクター画像(元は500×500の透過PNG)を、使う大きさに縮めてデータURIにする。 */
async function loadCharacterImage(speaker: Speaker, emotion: Emotion, size: number): Promise<string> {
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
 * 文字を、文節(BudouX)のまとまりごとに折り返して描く。satoriは文字の途中でも折り返すため、「IT転|職」のような不自然な改行を防ぐ。
 * highlight を渡すと、文字の下に蛍光ペン風の帯を引く(折り返した行ごとに引かれる)。
 */
function Phrases({ text, fontSize, weight = 700, lineHeight = 1.4, color, highlight, center }: { text: string; fontSize: number; weight?: 700 | 900; lineHeight?: number; color?: string; highlight?: number; center?: boolean }) {
  return (
    <div style={{ display: "flex", flex: 1, flexWrap: "wrap", justifyContent: center ? "center" : "flex-start", fontSize, fontWeight: weight, lineHeight, color }}>
      {splitPhrases(text).map((phrase, i) => (
        <span key={i} style={{ display: "flex", ...(highlight ? { background: `linear-gradient(transparent ${highlight}%, ${COLOR.accentSoft} ${highlight}%)` } : {}) }}>
          {phrase}
        </span>
      ))}
    </div>
  );
}

/** 丸く切り抜いた、白い縁つきのキャラクター画像。元の画像は四角い色つきの背景を持つため、丸くして見栄えをそろえる。 */
function Avatar({ src, size }: { src: string; size: number }) {
  const border = 10;
  return (
    <div style={{ display: "flex", width: size, height: size, borderRadius: 9999, overflow: "hidden", border: `${border}px solid ${COLOR.surface}`, boxShadow: "0 8px 24px rgba(46, 34, 32, 0.2)", flexShrink: 0, background: COLOR.accentSoft }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} width={size - border * 2} height={size - border * 2} alt="" style={{ width: size - border * 2, height: size - border * 2 }} />
    </div>
  );
}

function Frame({ page, total, children }: { page: number; total: number; children: ReactNode }) {
  return (
    <div style={{ width: SLIDE_WIDTH, height: SLIDE_HEIGHT, display: "flex", position: "relative", overflow: "hidden", background: COLOR.base, fontFamily: "Body", color: COLOR.foreground }}>
      {/* 地のかざり(コーヒーの輪のような円) */}
      <div style={{ position: "absolute", left: 640, top: -230, width: 760, height: 760, borderRadius: 9999, background: COLOR.accentSoft, opacity: 0.7, display: "flex" }} />
      <div style={{ position: "absolute", left: -260, top: 900, width: 700, height: 700, borderRadius: 9999, background: COLOR.accentSoft, opacity: 0.55, display: "flex" }} />
      {children}
      {/* ヘッダー: サイト名とページ番号 */}
      <div style={{ position: "absolute", left: PAD, top: 50, right: PAD, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 10, fontFamily: "Brand", fontSize: 44, lineHeight: 1 }}>
          <span style={{ color: COLOR.foreground }}>{BRAND_MAIN}</span>
          <span style={{ color: COLOR.accentDark }}>{BRAND_SUB}</span>
        </div>
        <div style={{ display: "flex", fontSize: 30, fontWeight: 700, color: COLOR.muted }}>
          {page} / {total}
        </div>
      </div>
    </div>
  );
}

/** 吹き出し。しっぽは、キャラクターのいる側(左右)に付く。 */
function Bubble({ children, tail, fill = COLOR.surface }: { children: ReactNode; tail: "left" | "right"; fill?: string }) {
  return (
    <div style={{ display: "flex", flex: 1, position: "relative" }}>
      <div style={{ display: "flex", flex: 1, alignItems: "center", padding: "30px 38px", background: fill, border: `4px solid ${COLOR.border}`, borderRadius: 40, boxShadow: "0 6px 18px rgba(46, 34, 32, 0.08)" }}>
        {children}
      </div>
      <div
        style={{
          position: "absolute",
          top: 62,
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

/** 画面の下に置く、キャラクター+セリフ。レジサンは左、アイコは右に立つ。 */
function SayRow({ speaker, image, line, size }: { speaker: Speaker; image: string; line: string; size: number }) {
  const fontSize = sizeFor([...line].length, [[18, 46], [26, 42], [36, 38]], 34);
  const left = speaker === "resilient";
  return (
    <div style={{ position: "absolute", left: PAD, right: PAD, bottom: 56, display: "flex", flexDirection: left ? "row" : "row-reverse", alignItems: "flex-end", gap: 28 }}>
      <Avatar src={image} size={size} />
      <div style={{ display: "flex", flex: 1, paddingBottom: 60 }}>
        <Bubble tail={left ? "left" : "right"}>
          <Phrases text={line} fontSize={fontSize} />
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

function CoverPage({ script, kindLabel, images, total }: { script: InstagramScript; kindLabel: string; images: Images; total: number }) {
  const titleSize = sizeFor([...script.hook.title].length, [[8, 150], [12, 124], [16, 104], [20, 90]], 76);
  const subSize = sizeFor([...script.hook.sub].length, [[18, 44], [26, 38]], 34);
  return (
    <Frame page={1} total={total}>
      <div style={{ position: "absolute", left: PAD, right: PAD, top: 170, display: "flex", flexDirection: "column", alignItems: "flex-start" }}>
        <div style={{ display: "flex", padding: "10px 30px", borderRadius: 9999, background: COLOR.coffee, color: COLOR.surface, fontSize: 32, fontWeight: 700 }}>{kindLabel}</div>
        <div style={{ display: "flex", width: "100%", marginTop: 40 }}>
          <Phrases text={script.hook.title} fontSize={titleSize} weight={900} lineHeight={1.25} highlight={66} />
        </div>
        <div style={{ display: "flex", width: "100%", marginTop: 40 }}>
          <Phrases text={script.hook.sub} fontSize={subSize} lineHeight={1.4} color={COLOR.accentDark} />
        </div>
      </div>
      {/* 机のように見える帯と、並んだキャラクター */}
      <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 150, background: COLOR.coffee, display: "flex" }} />
      <div style={{ position: "absolute", left: 100, bottom: 120, display: "flex" }}>
        <Avatar src={images.coverResilient} size={400} />
      </div>
      <div style={{ position: "absolute", right: 100, bottom: 120, display: "flex" }}>
        <Avatar src={images.coverAiko} size={400} />
      </div>
      <div style={{ position: "absolute", left: 0, right: 0, bottom: 52, display: "flex", justifyContent: "center", fontSize: 34, fontWeight: 700, color: COLOR.accentSoft }}>
        スワイプして続きを見る →
      </div>
    </Frame>
  );
}

function PointPage({ slide, n, page, total, images }: { slide: PointSlide; n: number; page: number; total: number; images: string[] }) {
  const longest = Math.max(...slide.bullets.map((b) => [...b].length));
  const bulletSize = sizeFor(longest, [[14, 52], [20, 46], [26, 42]], 38);
  return (
    <Frame page={page} total={total}>
      <div style={{ position: "absolute", left: PAD, right: PAD, top: 150, display: "flex", flexDirection: "column", gap: 44 }}>
        <Heading n={n} text={slide.heading} />
        <div style={{ display: "flex", flexDirection: "column", gap: 26 }}>
          {slide.bullets.map((bullet, i) => (
            <div key={i} style={{ display: "flex", alignItems: "center", gap: 24, padding: "34px 38px", background: COLOR.surface, border: `4px solid ${COLOR.border}`, borderRadius: 32, boxShadow: "0 6px 18px rgba(46, 34, 32, 0.06)" }}>
              <div style={{ display: "flex", width: 26, height: 26, borderRadius: 9999, background: COLOR.accent, flexShrink: 0 }} />
              <Phrases text={bullet} fontSize={bulletSize} />
            </div>
          ))}
        </div>
      </div>
      <SayRow speaker={slide.speaker} image={images[0]} line={slide.line} size={310} />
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
      <div style={{ position: "absolute", left: PAD, right: PAD, top: 150, display: "flex", flexDirection: "column", gap: 44 }}>
        <Heading n={n} text={slide.heading} />
        <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
          <CompareCard kind="ng" text={slide.ng} />
          <div style={{ display: "flex", justifyContent: "center", fontSize: 44, fontWeight: 900, color: COLOR.accentDark }}>↓</div>
          <CompareCard kind="ok" text={slide.ok} />
        </div>
      </div>
      <SayRow speaker={slide.speaker} image={images[0]} line={slide.line} size={310} />
    </Frame>
  );
}

function QaRow({ speaker, label, text, image, fill }: { speaker: Speaker; label: string; text: string; image: string; fill: string }) {
  const left = speaker === "aiko";
  const fontSize = label === "Q" ? sizeFor([...text].length, [[16, 56], [24, 50], [34, 44]], 40) : sizeFor([...text].length, [[26, 52], [40, 48], [56, 44], [72, 40]], 36);
  return (
    <div style={{ display: "flex", flexDirection: left ? "row" : "row-reverse", alignItems: "center", gap: 30 }}>
      <Avatar src={image} size={270} />
      <Bubble tail={left ? "left" : "right"} fill={fill}>
        <div style={{ display: "flex", alignItems: "flex-start", gap: 20, width: "100%", padding: "10px 0" }}>
          <div style={{ display: "flex", fontFamily: "Brand", fontSize: 76, lineHeight: 1, color: COLOR.accentDark, flexShrink: 0 }}>{label}.</div>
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

function CtaPage({ script, page, total, images }: { script: InstagramScript; page: number; total: number; images: Images }) {
  const lineSize = sizeFor([...script.cta.line].length, [[16, 46], [24, 42]], 36);
  return (
    <Frame page={page} total={total}>
      <div style={{ position: "absolute", left: PAD, right: PAD, top: 190, display: "flex", flexDirection: "column", alignItems: "center" }}>
        <div style={{ display: "flex", fontSize: 84, fontWeight: 900, lineHeight: 1.25, background: `linear-gradient(transparent 64%, ${COLOR.accentSoft} 64%)` }}>続きはブログで</div>
        <div style={{ display: "flex", marginTop: 34, padding: "20px 44px", borderRadius: 9999, background: COLOR.accent, color: COLOR.surface, fontSize: 48, fontWeight: 900 }}>プロフィールのリンクから</div>
        <div style={{ display: "flex", marginTop: 32, fontSize: 40, fontWeight: 700, color: COLOR.muted }}>{SITE_HOST}</div>
      </div>
      <div style={{ position: "absolute", left: PAD, right: PAD, top: 640, display: "flex" }}>
        <Bubble tail="left">
          <Phrases text={script.cta.line} fontSize={lineSize} center />
        </Bubble>
      </div>
      <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 150, background: COLOR.coffee, display: "flex" }} />
      <div style={{ position: "absolute", left: 100, bottom: 120, display: "flex" }}>
        <Avatar src={images.ctaResilient} size={400} />
      </div>
      <div style={{ position: "absolute", right: 100, bottom: 120, display: "flex" }}>
        <Avatar src={images.ctaAiko} size={400} />
      </div>
      <div style={{ position: "absolute", left: 0, right: 0, bottom: 52, display: "flex", justifyContent: "center", fontSize: 38, fontWeight: 900, color: COLOR.accentSoft }}>
        フォロー・保存もおねがいします
      </div>
    </Frame>
  );
}

// ─── 描画 ───────────────────────────────────────────────────────────────

const KIND_LABEL = { point: "要点まとめ", compare: "NG → OK", qa: "Q & A" } as const;

/** 台本に出てくる文字すべて(フォントに入れる文字の洗い出し用)。固定の文言も含める。 */
function allText(script: InstagramScript): string {
  const parts: string[] = [
    script.hook.title,
    script.hook.sub,
    script.cta.line,
    "要点まとめNG → OKQ & A",
    "スワイプして続きを見る",
    "続きはブログでプロフィールのリンクからフォロー・保存もおねがいします",
    "アイコの素朴な疑問",
    SITE_HOST,
  ];
  for (const s of script.slides) {
    if (s.type === "point") parts.push(s.heading, ...s.bullets, s.line);
    else if (s.type === "compare") parts.push(s.heading, s.ng, s.ok, s.line);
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
export async function renderSlides(script: InstagramScript): Promise<Buffer[]> {
  const total = script.slides.length + 2;
  const kind = script.slides[0]?.type ?? "point";

  const fonts = await loadFonts(allText(script));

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
    character("resilient", "happy", 400),
    character("aiko", "surprised", 400),
    character("resilient", "wink", 400),
    character("aiko", "happy", 400),
    Promise.all(
      script.slides.map((s) =>
        s.type === "qa"
          ? Promise.all([character("aiko", s.questionEmotion as Emotion, 270), character("resilient", s.answerEmotion as Emotion, 270)])
          : Promise.all([character(s.speaker, s.emotion as Emotion, 310)])
      )
    ),
  ]);
  const images: Images = { coverResilient, coverAiko, ctaResilient, ctaAiko, slide: slideImages };

  const pages: ReactNode[] = [<CoverPage key="cover" script={script} kindLabel={KIND_LABEL[kind]} images={images} total={total} />];
  script.slides.forEach((slide, i) => {
    const props = { n: i + 1, page: i + 2, total, images: images.slide[i] };
    if (slide.type === "point") pages.push(<PointPage key={i} slide={slide} {...props} />);
    else if (slide.type === "compare") pages.push(<ComparePage key={i} slide={slide} {...props} />);
    else pages.push(<QaPage key={i} slide={slide} {...props} />);
  });
  pages.push(<CtaPage key="cta" script={script} page={total} total={total} images={images} />);

  const out: Buffer[] = [];
  for (const page of pages) out.push(await toJpeg(page, fonts));
  return out;
}

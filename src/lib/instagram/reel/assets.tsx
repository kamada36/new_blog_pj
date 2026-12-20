import type { ReactNode } from "react";
import { ImageResponse } from "next/og";
import sharp from "sharp";
import { loadGoogleFont } from "../render";
import { REEL_HEIGHT, REEL_WIDTH } from "./format";
import { composeScene } from "./compose";
import type { ReelLook } from "./patterns";

/**
 * 告知リールの、動かす部品の絵を描く(透明なPNGなど)。パターン(patterns.ts)ごとに、部品が違う。
 * 動画の組み立て(video.ts)は、これらの画像を、ffmpegで動かして重ねるだけ(文字を描く処理は、動画の組み立ての側には持たない)。
 * 文字は、背景の色に負けないよう、白い背景・黒い縁取り・黒い帯のどれかで読みやすくしてある。
 * 置く場所は、キャラクターの顔に被らないよう、表紙の上の余白(video.ts の位置を参照)。
 * **デザイン(色・形・文言・大きさ)を変えたら timeline.ts の REEL_DESIGN_VERSION を増やす**(増やさないと、作成済みの動画が「最新」のままになる)。
 */

type Font = { name: string; data: ArrayBuffer; weight: 400 | 700 | 900; style: "normal" };

async function png(node: ReactNode, width: number, height: number, fonts: Font[]): Promise<Buffer> {
  const image = new ImageResponse(node as never, { width, height, fonts });
  return Buffer.from(await image.arrayBuffer());
}

const font = async (family: string, weight: 400 | 700 | 900, text: string, name: string): Promise<Font> => ({ name, data: await loadGoogleFont(family, weight, text), weight, style: "normal" });

/** 文字列の幅の目安(全角=1、半角=0.55 の文字数) */
function em(text: string): number {
  return [...text].reduce((sum, c) => sum + (c.charCodeAt(0) < 0x300 ? 0.55 : 1), 0);
}
/** 幅 maxWidth(px) に収まる文字の大きさ(最大 maxSize) */
function fit(text: string, maxSize: number, maxWidth: number): number {
  return Math.max(24, Math.min(maxSize, Math.floor(maxWidth / Math.max(1, em(text)))));
}
/** 縁取り(黒)。背景の色に負けない読みやすさにする */
function outline(width: number, color = "#2b1a12"): string {
  const w = width;
  return [`${w}px ${w}px 0 ${color}`, `-${w}px ${w}px 0 ${color}`, `${w}px -${w}px 0 ${color}`, `-${w}px -${w}px 0 ${color}`, `0 ${w * 1.4}px 0 ${color}`, `0 -${w * 1.4}px 0 ${color}`].join(", ");
}

const DownArrow = ({ size, color }: { size: number; color: string }) => (
  <svg width={size} height={size} viewBox="0 0 24 24">
    <path d="M12 3 V19 M5 12 L12 19 L19 12" fill="none" stroke={color} strokeWidth="3.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

// ─── A: インスタの文字入れ風 ───────────────────────────────────────
async function textMain({ copy }: ReelLook): Promise<Buffer> {
  const f = await font("Noto Sans JP", 700, copy.main, "B");
  const size = fit(copy.main, 72, 860);
  return png(
    <div style={{ width: 1000, height: 170, display: "flex", alignItems: "center", justifyContent: "center", transform: "rotate(-2deg)" }}>
      <div style={{ display: "flex", padding: "6px 32px 12px", background: "#ffffff", color: "#111111", borderRadius: 28, fontFamily: "B", fontWeight: 700, fontSize: size, lineHeight: 1.25, boxShadow: "0 8px 20px rgba(0,0,0,0.35)" }}>{copy.main}</div>
    </div>,
    1000,
    170,
    [f]
  );
}
async function textSub({ copy }: ReelLook): Promise<Buffer> {
  const f = await font("Noto Sans JP", 700, copy.sub, "B");
  return png(
    <div style={{ width: 1000, height: 120, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 14, padding: "8px 34px 12px", background: "rgba(17,17,17,0.88)", color: "#ffffff", borderRadius: 24, fontFamily: "B", fontWeight: 700, fontSize: 46, lineHeight: 1.25, border: "3px solid rgba(255,255,255,0.9)" }}>
        <div style={{ display: "flex" }}>{copy.sub}</div>
        <DownArrow size={42} color="#ffffff" />
      </div>
    </div>,
    1000,
    120,
    [f]
  );
}

// ─── B: 手書きマーカー風 ───────────────────────────────────────────
async function markerHead({ copy }: ReelLook): Promise<Buffer> {
  const f = await font("Yusei Magic", 400, copy.main, "H");
  const size = fit(copy.main, 150, 900);
  const underline = Math.min(820, Math.round(em(copy.main) * size * 0.9));
  return png(
    <div style={{ width: 1000, height: 260, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", transform: "rotate(-4deg)" }}>
      <div style={{ display: "flex", fontFamily: "H", fontSize: size, color: "#ffe44d", lineHeight: 1.1, textShadow: outline(5) }}>{copy.main}</div>
      <svg width={underline} height="40" viewBox="0 0 760 60" preserveAspectRatio="none">
        <path d="M10 38 C120 10 200 52 320 28 C440 6 560 50 750 22" fill="none" stroke="#2b1a12" strokeWidth="22" strokeLinecap="round" />
        <path d="M10 38 C120 10 200 52 320 28 C440 6 560 50 750 22" fill="none" stroke="#ffffff" strokeWidth="11" strokeLinecap="round" />
      </svg>
    </div>,
    1000,
    260,
    [f]
  );
}
async function markerNote({ copy }: ReelLook): Promise<Buffer> {
  const f = await font("Yusei Magic", 400, copy.sub, "H");
  const size = fit(copy.sub, 66, 620);
  return png(
    <div style={{ width: 900, height: 160, display: "flex", alignItems: "center", justifyContent: "center", gap: 10 }}>
      <div style={{ display: "flex", fontFamily: "H", fontSize: size, color: "#ffffff", textShadow: outline(4), transform: "rotate(2deg)" }}>{copy.sub}</div>
      <svg width="120" height="120" viewBox="0 0 120 120">
        <path d="M14 22 C50 8 100 30 92 68 C90 80 86 90 82 98" fill="none" stroke="#2b1a12" strokeWidth="18" strokeLinecap="round" />
        <path d="M54 92 C66 98 76 102 84 108 C90 98 98 90 108 84" fill="none" stroke="#2b1a12" strokeWidth="18" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M14 22 C50 8 100 30 92 68 C90 80 86 90 82 98" fill="none" stroke="#ffe44d" strokeWidth="10" strokeLinecap="round" />
        <path d="M54 92 C66 98 76 102 84 108 C90 98 98 90 108 84" fill="none" stroke="#ffe44d" strokeWidth="10" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>,
    900,
    160,
    [f]
  );
}

// ─── C: インスタのステッカー風 ─────────────────────────────────────
const STICKER_COLOR = "#c13584";
async function stickerMain({ copy }: ReelLook): Promise<Buffer> {
  const f = await font("Noto Sans JP", 900, `${copy.main}NEW`, "S");
  const size = fit(copy.main, 96, 640);
  return png(
    <div style={{ width: 1000, height: 240, display: "flex", alignItems: "center", justifyContent: "center", transform: "rotate(-3deg)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 20, padding: "16px 40px 20px", background: "#ffffff", borderRadius: 40, boxShadow: "0 10px 26px rgba(0,0,0,0.4)" }}>
        <div style={{ display: "flex", padding: "2px 16px 6px", background: "#1d8de0", color: "#ffffff", borderRadius: 14, fontFamily: "S", fontWeight: 900, fontSize: Math.round(size * 0.55) }}>NEW</div>
        <div style={{ display: "flex", fontFamily: "S", fontWeight: 900, fontSize: size, color: STICKER_COLOR }}>{copy.main}</div>
      </div>
    </div>,
    1000,
    240,
    [f]
  );
}
async function stickerSub({ copy }: ReelLook): Promise<Buffer> {
  const f = await font("Noto Sans JP", 900, copy.sub, "S");
  const size = fit(copy.sub, 62, 640);
  return png(
    <div style={{ width: 1000, height: 170, display: "flex", alignItems: "center", justifyContent: "center", transform: "rotate(2deg)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 16, padding: "12px 40px 16px", background: "#ffffff", borderRadius: 36, boxShadow: "0 8px 22px rgba(0,0,0,0.4)" }}>
        <div style={{ display: "flex", fontFamily: "S", fontWeight: 900, fontSize: size, color: STICKER_COLOR }}>{copy.sub}</div>
        <DownArrow size={Math.round(size * 0.85)} color={STICKER_COLOR} />
      </div>
    </div>,
    1000,
    170,
    [f]
  );
}

// ─── D: スクラップブック風 ─────────────────────────────────────────
const CARD_COVER_WIDTH = 760;

async function scrapPaper(): Promise<Buffer> {
  // クラフト紙: 茶色の地に、細かいムラ
  const noise = Buffer.alloc(REEL_WIDTH * REEL_HEIGHT * 3);
  let seed = 20261219;
  for (let i = 0; i < noise.length; i += 3) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const n = (seed >>> 24) % 26;
    noise[i] = 205 + n;
    noise[i + 1] = 176 + n;
    noise[i + 2] = 132 + n;
  }
  return sharp(noise, { raw: { width: REEL_WIDTH, height: REEL_HEIGHT, channels: 3 } }).blur(0.6).jpeg({ quality: 92 }).toBuffer();
}

/** 表紙を、白い縁の写真のようにして、テープで留めたカード(少し傾ける。影つき) */
async function scrapCard(slide: Buffer): Promise<Buffer> {
  const cover = await sharp(slide).resize(CARD_COVER_WIDTH).extend({ top: 22, bottom: 70, left: 22, right: 22, background: "#fdfaf3" }).png().toBuffer();
  const meta = await sharp(cover).metadata();
  const cw = meta.width ?? 0;
  const ch = meta.height ?? 0;
  const W = cw + 160;
  const H = ch + 160;
  const shadow = await sharp({ create: { width: cw, height: ch, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.4 } } }).png().toBuffer();
  const shadowLayer = await sharp({ create: { width: W, height: H, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([{ input: shadow, left: 86, top: 96 }]).blur(14).png().toBuffer();
  const tape = (w: number, h: number, deg: number) =>
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w + 80}" height="${h + 80}"><g transform="rotate(${deg} ${(w + 80) / 2} ${(h + 80) / 2})"><rect x="40" y="40" width="${w}" height="${h}" fill="#f4d56b" fill-opacity="0.8"/><path d="M40 40 l8 8 l-8 8 l8 8 l-8 8 l8 8 l-8 8 M${40 + w} 40 l-8 8 l8 8 l-8 8 l8 8 l-8 8 l8 8" stroke="#e0b94a" fill="none" stroke-opacity="0.7"/></g></svg>`
    );
  return sharp(shadowLayer)
    .composite([
      { input: cover, left: 80, top: 80 },
      { input: tape(210, 58, -32), left: 40, top: 20 },
      { input: tape(210, 58, 28), left: W - 300, top: 20 },
    ])
    .rotate(-3, { background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();
}

async function scrapNote({ copy }: ReelLook): Promise<Buffer> {
  const f = await font("Yusei Magic", 400, copy.lines.join(""), "H");
  const size = Math.min(fit(copy.lines[0], 92, 290), fit(copy.lines[1], 92, 290));
  return png(
    <div style={{ width: 440, height: 440, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div style={{ width: 340, height: 340, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", background: "linear-gradient(170deg, #fff08a, #ffe35c)", boxShadow: "0 12px 22px rgba(60,40,10,0.4)", transform: "rotate(-5deg)", fontFamily: "H", fontSize: size, lineHeight: 1.2, color: "#3b2a1a" }}>
        <div style={{ display: "flex" }}>{copy.lines[0]}</div>
        <div style={{ display: "flex" }}>{copy.lines[1]}</div>
      </div>
    </div>,
    440,
    440,
    [f]
  );
}
async function scrapLabel({ copy }: ReelLook): Promise<Buffer> {
  const f = await font("Yusei Magic", 400, copy.sub, "H");
  const size = fit(copy.sub, 60, 470);
  return png(
    <div style={{ width: 640, height: 180, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div style={{ display: "flex", position: "relative", padding: "20px 44px 24px", background: "#fffdf5", boxShadow: "0 10px 20px rgba(60,40,10,0.4)", transform: "rotate(3deg)", fontFamily: "H", fontSize: size, color: "#3b2a1a" }}>
        <div style={{ display: "flex", position: "absolute", top: -16, left: 230, width: 120, height: 34, background: "rgba(244,213,107,0.85)", transform: "rotate(-4deg)" }} />
        <div style={{ display: "flex" }}>{copy.sub}</div>
      </div>
    </div>,
    640,
    180,
    [f]
  );
}

/**
 * 部品を1つ描く。slide は、元の投稿の表紙のスライド画像(1080×1350)を返す関数(表紙を使う部品だけが呼ぶ。呼び出しの中で1回だけ描く)。
 */
export async function renderPart(look: ReelLook, name: string, slide: () => Promise<Buffer>): Promise<{ body: Buffer; contentType: string }> {
  const asPng = (body: Buffer) => ({ body, contentType: "image/png" });
  const asJpeg = (body: Buffer) => ({ body, contentType: "image/jpeg" });
  if (name === "cover") return asJpeg(await composeScene(await slide()));
  switch (`${look.pattern.id}:${name}`) {
    case "text:main": return asPng(await textMain(look));
    case "text:sub": return asPng(await textSub(look));
    case "marker:head": return asPng(await markerHead(look));
    case "marker:note": return asPng(await markerNote(look));
    case "sticker:main": return asPng(await stickerMain(look));
    case "sticker:sub": return asPng(await stickerSub(look));
    case "scrap:paper": return asJpeg(await scrapPaper());
    case "scrap:card": return asPng(await scrapCard(await slide()));
    case "scrap:note": return asPng(await scrapNote(look));
    case "scrap:label": return asPng(await scrapLabel(look));
    default: throw new Error(`部品「${look.pattern.id}:${name}」は、ありません。`);
  }
}

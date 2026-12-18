import type { ReactNode } from "react";
import { ImageResponse } from "next/og";
import { COLOR, loadGoogleFont } from "../render";
import { REEL_BADGE_MAIN, REEL_BADGE_SUB, REEL_HINT_TEXT } from "./format";

/**
 * 告知リールの、動かす部品の絵(透明なPNG)を描く: ポップアップ(「NEW!」「アップしました!」)・案内(「↓ フィードをチェック」)・キラキラ。
 * 動画の組み立て(video.ts)は、これらの画像を、ffmpegで動かして重ねるだけ(文字を描く処理は、動画の組み立ての側には持たない)。
 * **デザイン(色・形・文言)を変えたら timeline.ts の REEL_DESIGN_VERSION を増やす**(増やさないと、作成済みの動画が「最新」のままになる)。
 */

/** 各部品の大きさ(px)。動画の組み立て(video.ts)も、この大きさを前提にする */
export const BADGE_SIZE = { width: 1000, height: 560 };
export const HINT_SIZE = { width: 760, height: 130 };
export const STAR_SIZE = { width: 200, height: 200 };

const TITLE_FONT = "Dela Gothic One";

type Font = { name: string; data: ArrayBuffer; weight: 400 | 700 | 900; style: "normal" };

async function png(node: ReactNode, size: { width: number; height: number }, fonts: Font[]): Promise<Buffer> {
  const image = new ImageResponse(node as never, { ...size, fonts });
  return Buffer.from(await image.arrayBuffer());
}

/** 「NEW!」と「アップしました!」のポップアップ。少し傾けた、明るい色の帯。動きは、動画の組み立ての側でつける。 */
async function renderBadge(): Promise<Buffer> {
  const [title, body] = await Promise.all([loadGoogleFont(TITLE_FONT, 400, REEL_BADGE_MAIN), loadGoogleFont("Noto Sans JP", 900, REEL_BADGE_SUB)]);
  return png(
    <div style={{ width: BADGE_SIZE.width, height: BADGE_SIZE.height, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          padding: "20px 70px 34px",
          background: `linear-gradient(160deg, #ffd25e 0%, ${COLOR.amber} 55%, #ee9b45 100%)`,
          border: "14px solid #ffffff",
          borderRadius: 120,
          boxShadow: "0 18px 36px rgba(41, 24, 17, 0.45)",
          transform: "rotate(-7deg)",
        }}
      >
        <div style={{ display: "flex", fontFamily: "Title", fontSize: 220, lineHeight: 1.05, color: COLOR.coffee }}>{REEL_BADGE_MAIN}</div>
        <div style={{ display: "flex", marginTop: -6, fontFamily: "Body", fontWeight: 900, fontSize: 64, lineHeight: 1.1, color: "#291811" }}>{REEL_BADGE_SUB}</div>
      </div>
    </div>,
    BADGE_SIZE,
    [
      { name: "Title", data: title, weight: 400, style: "normal" },
      { name: "Body", data: body, weight: 900, style: "normal" },
    ]
  );
}

/** 下に出す案内。濃い色の帯に、白い文字 */
async function renderHint(): Promise<Buffer> {
  const body = await loadGoogleFont("Noto Sans JP", 900, REEL_HINT_TEXT);
  return png(
    <div style={{ width: HINT_SIZE.width, height: HINT_SIZE.height, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div style={{ display: "flex", padding: "14px 56px", borderRadius: 9999, background: COLOR.coffee, border: "8px solid #ffffff", boxShadow: "0 10px 24px rgba(41, 24, 17, 0.4)" }}>
        <div style={{ display: "flex", fontFamily: "Body", fontWeight: 900, fontSize: 56, lineHeight: 1.2, color: "#ffffff" }}>{REEL_HINT_TEXT}</div>
      </div>
    </div>,
    HINT_SIZE,
    [{ name: "Body", data: body, weight: 900, style: "normal" }]
  );
}

/** キラキラ(4つの角の星)。大きさ・位置・瞬きは、動画の組み立ての側でつける。 */
async function renderStar(): Promise<Buffer> {
  return png(
    <div style={{ width: STAR_SIZE.width, height: STAR_SIZE.height, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <svg width={STAR_SIZE.width} height={STAR_SIZE.height} viewBox="-8 -8 116 116">
        <path d="M50 0 C54 34 66 46 100 50 C66 54 54 66 50 100 C46 66 34 54 0 50 C34 46 46 34 50 0 Z" fill="#fff3c4" stroke="#ffd25e" strokeWidth="3" />
      </svg>
    </div>,
    STAR_SIZE,
    []
  );
}

export type ReelAsset = "badge" | "hint" | "star";

export async function renderReelAsset(kind: ReelAsset): Promise<Buffer> {
  if (kind === "badge") return renderBadge();
  if (kind === "hint") return renderHint();
  return renderStar();
}

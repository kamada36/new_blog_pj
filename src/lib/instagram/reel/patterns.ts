// 告知リールの見せ方(パターン)と文言。リールごとに、リールのIDから決まる(同じリールは、作り直しても同じパターン・同じ文言になる)。
// 画面の上の約14%・下の約22%は、Instagramのボタンや説明文が重なる。文字は、キャラクターの顔(表紙の下の方)に被らないよう、表紙の上の余白に置く。
// ここには、パターンの名前と部品の一覧だけを置く(画像を描く処理は assets.tsx、動かす処理は video.ts)。

/** リールの中での、表紙の大きさ(元の画像に対する倍率)と、上端の位置(px)。表紙を少し小さくして、上に文字を置く余白をつくる */
export const COVER_SCALE = 0.8;
export const COVER_TOP = 540;

export interface ReelPartSpec {
  /** 部品の名前(ファイル名・R2のキーに使う) */
  name: string;
  ext: "jpg" | "png";
}

export type PatternId = "text" | "marker" | "sticker" | "scrap";

export interface ReelPattern {
  id: PatternId;
  label: string;
  /** 部品の一覧。先頭は、必ず「cover」(Instagramの表紙画像にも使う) */
  parts: ReelPartSpec[];
}

const cover: ReelPartSpec = { name: "cover", ext: "jpg" };

export const REEL_PATTERNS: ReelPattern[] = [
  { id: "text", label: "文字入れ風", parts: [cover, { name: "main", ext: "png" }, { name: "sub", ext: "png" }] },
  { id: "marker", label: "手書きマーカー風", parts: [cover, { name: "head", ext: "png" }, { name: "note", ext: "png" }] },
  { id: "sticker", label: "ステッカー風", parts: [cover, { name: "main", ext: "png" }, { name: "sub", ext: "png" }] },
  {
    id: "scrap",
    label: "スクラップブック風",
    parts: [cover, { name: "paper", ext: "jpg" }, { name: "card", ext: "png" }, { name: "note", ext: "png" }, { name: "label", ext: "png" }],
  },
];

export interface ReelCopy {
  /** 大きな文字(1行) */
  main: string;
  /** 付箋などに、2行に分けて入れるときの分け方 */
  lines: [string, string];
  /** 小さな文字(フィードへの案内) */
  sub: string;
}

/** 文言の候補。長さは、全角11文字まで(ステッカー・付箋に収まる長さ) */
export const REEL_COPIES: ReelCopy[] = [
  { main: "更新したよ!", lines: ["更新", "したよ!"], sub: "フィードをチェック" },
  { main: "新しい投稿をアップ!", lines: ["新しい投稿を", "アップ!"], sub: "フィードを見てね" },
  { main: "フィードを更新したよ!", lines: ["フィードを", "更新したよ!"], sub: "チェックしてね" },
];

/** 文字列から、安定した整数をつくる(FNV-1a) */
function stableNumber(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export interface ReelLook {
  pattern: ReelPattern;
  copy: ReelCopy;
  /** ハッシュ・表示用の識別子(例: marker-2) */
  key: string;
}

/** リールのIDから、見せ方と文言を決める(ばらつきは、IDの値による。同じIDなら、いつも同じ) */
export function lookFor(reelId: string): ReelLook {
  const n = stableNumber(reelId);
  const pattern = REEL_PATTERNS[n % REEL_PATTERNS.length];
  const copyIndex = Math.floor(n / REEL_PATTERNS.length) % REEL_COPIES.length;
  return { pattern, copy: REEL_COPIES[copyIndex], key: `${pattern.id}-${copyIndex}` };
}

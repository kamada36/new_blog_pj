// 縦型の動画の種別。画面(クライアント)とサーバーの両方から使うため、Node固有APIには依存しない。
//   story: 投稿の表紙に、文字・ステッカーが動く約6秒の告知動画。Instagramの「ストーリー」として投稿する(24時間で消える。キャプション・表紙の指定はできない)
//   reel : フィード投稿(カルーセル)の内容を、1枚のページにまとめた動画。項目が順に出てくる。Instagramの「リール」として投稿する(キャプション・表紙・フィード表示あり)

export const REEL_KINDS = ["story", "reel"] as const;
export type ReelKind = (typeof REEL_KINDS)[number];

export const REEL_KIND_LABELS: Record<ReelKind, string> = { story: "ストーリー", reel: "リール" };

/** 画面の説明用(1行) */
export const REEL_KIND_SUMMARIES: Record<ReelKind, string> = {
  story: "投稿の表紙に「更新したよ!」などの文字やステッカーが動く、約6秒の告知動画。ストーリーとして投稿します(24時間で消えます)。",
  reel: "フィード投稿の内容(見出し・要点・まとめ)を、1枚のページにまとめた動画。要点が1つずつ出てきます。リールとして投稿します。",
};

export function isReelKind(value: unknown): value is ReelKind {
  return typeof value === "string" && (REEL_KINDS as readonly string[]).includes(value);
}

/** DBの値から種別を読む(想定外の値は、リール) */
export function reelKindOf(value: unknown): ReelKind {
  return isReelKind(value) ? value : "reel";
}

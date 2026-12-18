// リールの定数と文言。画面(クライアント)とサーバーの両方から使うため、Node固有APIには依存しない。

/** リールの画面の大きさ(縦長 9:16) */
export const REEL_WIDTH = 1080;
export const REEL_HEIGHT = 1920;

/** 動画の作成の状態 */
export const VIDEO_STATUSES = ["none", "building", "ready", "error"] as const;
export type VideoStatus = (typeof VIDEO_STATUSES)[number];

export const VIDEO_STATUS_LABELS: Record<VideoStatus, string> = {
  none: "動画は未作成",
  building: "動画を作成中",
  ready: "動画ができています",
  error: "動画の作成に失敗",
};

/** 「作成中」のまま、これより長く動きが無ければ、処理が止まったとみなす(バックグラウンド関数の上限は15分) */
export const VIDEO_BUILD_STALE_MS = 17 * 60 * 1000;

export function isVideoStatus(value: unknown): value is VideoStatus {
  return typeof value === "string" && (VIDEO_STATUSES as readonly string[]).includes(value);
}

// ─── 告知リールの文言 ────────────────────────────────────────────────────

/** ポップアップの大きな文字・小さな文字、下に出す案内の文 */
export const REEL_BADGE_MAIN = "NEW!";
export const REEL_BADGE_SUB = "アップしました!";
export const REEL_HINT_TEXT = "↓ フィードをチェック";

/**
 * リールのキャプションの初期値。フィード投稿の告知であることと、記事のタイトル、ハッシュタグ。
 * リールには、投稿へのリンクを付けられないため、「フィードを見てもらう」文言にする。
 */
export function buildReelCaption(articleTitle: string, hashtags: string[]): string {
  return [`📣 新しい投稿をアップしました!`, `『${articleTitle}』`, "詳しくは、フィードの投稿をチェックしてね👀", hashtags.join(" ")].filter(Boolean).join("\n\n");
}

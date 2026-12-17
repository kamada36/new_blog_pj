import { createJobToken } from "@/lib/ai/jobs/token";

// リールの重い処理(動画の組み立て・Instagramの動画処理を待つ投稿)を、Netlifyのバックグラウンド関数(最大15分)へ依頼する。
// 通常の関数は60秒、定期実行の関数は約30秒で打ち切られるため。呼び出し元の確認用トークンは、AIジョブと同じ仕組み(AUTH_SECRET からの署名)を使う。
// ローカルでは(AI_JOB_MODE が netlify でないとき)、呼び出し側が、このプロセスの中で直接実行する。

export const REEL_BACKGROUND_FUNCTION = "instagram-reel-background";

export type ReelTask = "build" | "publish";

export function isReelTask(value: unknown): value is ReelTask {
  return value === "build" || value === "publish";
}

/** 処理の種類とリールのIDごとの、呼び出し元の確認用トークン */
export function reelToken(task: ReelTask, reelId: string): string {
  return createJobToken(`instagram-reel:${task}:${reelId}`);
}

/** 本番(AI_JOB_MODE=netlify)かどうか。AIジョブと同じ環境変数で切り替える。 */
export function isNetlifyMode(): boolean {
  return process.env.AI_JOB_MODE === "netlify";
}

/** バックグラウンド関数を起動する。関数は即座に202を返し、本体は最大15分まで動く。 */
export async function triggerReelBackground(reelId: string, task: ReelTask, origin: string): Promise<void> {
  const response = await fetch(`${origin}/.netlify/functions/${REEL_BACKGROUND_FUNCTION}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-reel-token": reelToken(task, reelId) },
    body: JSON.stringify({ reelId, task }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`バックグラウンド関数を起動できませんでした(HTTP ${response.status})。`);
}

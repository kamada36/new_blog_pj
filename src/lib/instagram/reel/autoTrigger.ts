import "server-only";
import { createJobToken } from "@/lib/ai/jobs/token";
import { hasAutoReelWork } from "./autoWork";

// 定期実行の関数から、リールの自動作成を、サイトのAPI(/api/instagram/reel-auto)へ依頼する。
// 画像を描く処理は、サイト(Next.js)でしか動かないため。確認用のトークンは、AUTH_SECRET から計算する(他のバックグラウンド関数と同じ仕組み)。
// このファイルは、定期実行の関数に入るため、画像を描く処理(assets.tsx など)は読み込まない。

export const REEL_AUTO_PATH = "/api/instagram/reel-auto/"; // サイトは末尾にスラッシュを付ける設定(trailingSlash)。付けないと、転送(308)を1回挟む
const REEL_AUTO_TOKEN_ID = "instagram-reel:auto";

export function reelAutoToken(): string {
  return createJobToken(REEL_AUTO_TOKEN_ID);
}
export { REEL_AUTO_TOKEN_ID };

export type TriggerOutcome = { kind: "idle" } | { kind: "called"; status: number; body: string } | { kind: "error"; message: string };

/** 取りかかる仕事があれば、サイトのAPIを呼ぶ(応答を待つ。描画に数秒かかる)。 */
export async function triggerReelAuto(timeoutMs: number): Promise<TriggerOutcome> {
  if (!(await hasAutoReelWork())) return { kind: "idle" };
  const origin = (process.env.URL || process.env.NEXT_PUBLIC_SITE_URL || "").replace(/\/+$/, "");
  if (!origin) return { kind: "error", message: "サイトのURLが分からないため、リールの自動作成を依頼できませんでした(環境変数 URL)。" };
  try {
    const res = await fetch(`${origin}${REEL_AUTO_PATH}`, { method: "POST", headers: { "x-reel-auto-token": reelAutoToken() }, signal: AbortSignal.timeout(timeoutMs) });
    return { kind: "called", status: res.status, body: (await res.text()).slice(0, 300) };
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : "リールの自動作成を依頼できませんでした。" };
  }
}

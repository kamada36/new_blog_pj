import { createJobToken } from "@/lib/ai/jobs/token";
import { executeCollectRun } from "./collect";

// 取り込みの実行を、Netlifyのバックグラウンド関数(最大15分。通常の関数は60秒、定期実行の関数は約30秒で打ち切られる)へ依頼する。
// 呼び出し元の確認用トークンは、AIジョブと同じ仕組み(AUTH_SECRET からの署名)を、実行IDに別の接頭辞を付けて使う。

export const OPS_BACKGROUND_FUNCTION = "ops-run-background";

export function opsRunToken(runId: string): string {
  return createJobToken(`ops-run:${runId}`);
}

/** バックグラウンド関数を起動する。関数は即座に202を返し、本体は最大15分まで動く。 */
export async function triggerOpsBackground(runId: string, origin: string): Promise<void> {
  const response = await fetch(`${origin}/.netlify/functions/${OPS_BACKGROUND_FUNCTION}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-ops-token": opsRunToken(runId) },
    body: JSON.stringify({ runId }),
  });
  if (!response.ok) throw new Error(`バックグラウンド関数を起動できませんでした(HTTP ${response.status})。`);
}

/** 本番(AI_JOB_MODE=netlify)かどうか。AIジョブと同じ環境変数で切り替える。 */
export function isNetlifyMode(): boolean {
  return process.env.AI_JOB_MODE === "netlify";
}

/** 実行を始める。本番ではバックグラウンド関数へ、ローカルではこのプロセスの中で実行する(runLocal が実行を担う)。 */
export async function dispatchCollectRun(runId: string, options: { origin: string; runLocal: (task: () => Promise<void>) => void }): Promise<void> {
  if (isNetlifyMode()) {
    await triggerOpsBackground(runId, options.origin);
  } else {
    options.runLocal(() => executeCollectRun(runId));
  }
}

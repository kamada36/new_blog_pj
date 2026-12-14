import { createJobToken } from "@/lib/ai/jobs/token";
import { isNetlifyMode } from "../start";
import { completeDeferred, type DeferredWork } from "./interactions";

// 「処理中」と返したコマンドの続きを、Netlifyのバックグラウンド関数(最大15分)で実行する。
// 呼び出し元の確認は、依頼の本文そのものに、AUTH_SECRET から計算した署名を付けて行う。

export const DISCORD_BACKGROUND_FUNCTION = "ops-discord-background";

export function signDiscordWork(rawBody: string): string {
  return createJobToken(`ops-discord:${rawBody}`);
}

export async function dispatchDeferred(work: DeferredWork, options: { origin: string; runLocal: (task: () => Promise<void>) => void }): Promise<void> {
  if (!isNetlifyMode()) {
    options.runLocal(() => completeDeferred(work));
    return;
  }
  const rawBody = JSON.stringify(work);
  const response = await fetch(`${options.origin}/.netlify/functions/${DISCORD_BACKGROUND_FUNCTION}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-ops-signature": signDiscordWork(rawBody) },
    body: rawBody,
  });
  if (!response.ok) throw new Error(`バックグラウンド関数を起動できませんでした(HTTP ${response.status})。`);
}

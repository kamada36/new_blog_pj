import { startDailyCollectIfDue } from "../../src/lib/ops/collect";
import { triggerOpsBackground } from "../../src/lib/ops/start";

// Netlifyの定期実行の関数。運用の自動化の「起動役」で、時刻を見て、その時にやるべき仕事を始める。
// 定期実行の関数は約30秒で打ち切られるため、重い処理はここでは行わず、バックグラウンド関数(最大15分)へ依頼する。
// 何回呼ばれても、1日1回の取り込みは重複しない(startDailyCollectIfDue が、今日の分があるかを見る)。
// 実体は scripts/build-netlify-functions.mjs が netlify/functions/ops-tick-scheduled.mjs へ出力する(Gitには入れない)。
// 定期実行は、本番(公開中)のデプロイだけで動く。

/** バックグラウンド関数を呼ぶ先。Cloudflareを通さない、このデプロイのURLを優先する。 */
function functionOrigin(): string | null {
  return process.env.DEPLOY_URL || process.env.URL || process.env.NEXT_PUBLIC_SITE_URL || null;
}

export default async function handler(): Promise<Response> {
  try {
    const started = await startDailyCollectIfDue();
    if (started) {
      const origin = functionOrigin();
      if (!origin) throw new Error("バックグラウンド関数の呼び出し先(DEPLOY_URL / URL)が分かりません。");
      await triggerOpsBackground(started.runId, origin.replace(/\/+$/, ""));
      console.log("[ops] 日次の取り込みを開始しました:", started.runId);
    }
    return new Response(JSON.stringify({ started: started?.runId ?? null }), { headers: { "content-type": "application/json" } });
  } catch (error) {
    console.error("[ops] 定期実行に失敗しました:", error);
    return new Response("error", { status: 500 });
  }
}

// 日本時間の午前8時に、1日1回の取り込みを始める(UTC 23:00 = JST 8:00)。月曜は、取り込みが終わったあとに、週次レポートがDiscordへ届く。
// 頻度を上げても1日1回に保たれるが、
// Netlifyの利用量(クレジット)が増えるため、今は1日1回にしている。
export const config = { schedule: "0 23 * * *" };

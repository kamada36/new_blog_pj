import { publishDuePosts } from "../../src/lib/instagram/publish";

// Netlifyの定期実行の関数(1時間おき)。投稿予定の時刻を過ぎた、承認済みのInstagram投稿を、1件だけ投稿する。
// 実体は scripts/build-netlify-functions.mjs が、このファイルを依存ごと1つのファイルにまとめて
// netlify/functions/instagram-publish-scheduled.mjs へ出力する(Gitには入れない)。
// 定期実行の関数は約30秒で打ち切られるため、1回の処理は24秒までにして、終わらなかった分は次の実行が続きから再開する。
// 定期実行は、本番(公開中)のデプロイだけで動く。

const BUDGET_MS = 24_000;

export default async function handler(): Promise<Response> {
  try {
    const outcome = await publishDuePosts(BUDGET_MS);
    if (outcome.kind !== "none") console.log("[instagram] 定期実行の結果:", JSON.stringify(outcome));
    return new Response(JSON.stringify(outcome), { headers: { "content-type": "application/json" } });
  } catch (error) {
    console.error("[instagram] 定期実行に失敗しました:", error);
    return new Response("error", { status: 500 });
  }
}

// 頻度を上げるほど、Netlifyの利用量(クレジット)が増える。投稿は1日1件までで、予定の時刻から1時間以内に出れば十分なため、1時間おき(毎時0分)にしている。
export const config = { schedule: "0 * * * *" };

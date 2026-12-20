import { triggerReelAuto } from "../../src/lib/instagram/reel/autoTrigger";

// Netlifyの定期実行の関数(1時間おき・毎時30分)。リールの自動作成(フィード投稿の告知リール)を、サイトのAPIへ依頼する。
// 設定がオフ・対象の投稿が無いときは、サイトを呼ばずに終わる(何もすることが無い回の実行時間を短くするため)。
// 画像を描く処理は、サイト側で行う。動画の組み立ては、サイトが、バックグラウンド関数 instagram-reel-background へ依頼する。
// 定期実行の関数は約30秒で打ち切られるため、サイトの応答は、25秒まで待つ。
// 定期実行は、本番(公開中)のデプロイだけで動く。

export default async function handler(): Promise<Response> {
  try {
    const outcome = await triggerReelAuto(25_000);
    if (outcome.kind !== "idle") console.log("[instagram-reel] 自動作成の定期実行の結果:", JSON.stringify(outcome));
    return new Response(JSON.stringify(outcome), { headers: { "content-type": "application/json" } });
  } catch (error) {
    console.error("[instagram-reel] 自動作成の定期実行に失敗しました:", error);
    return new Response("error", { status: 500 });
  }
}

// 投稿の関数(毎時0分)と、動きをずらす。1日1件のペースなので、1時間おきで足りる。
export const config = { schedule: "30 * * * *" };

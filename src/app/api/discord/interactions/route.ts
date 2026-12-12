import { after } from "next/server";
import { dispatchDeferred } from "@/lib/ops/discord/dispatch";
import { handleInteraction } from "@/lib/ops/discord/interactions";
import { FLAG_EPHEMERAL } from "@/lib/ops/discord/messages";

// Discordのスラッシュコマンドの受け口(Developer Portal の「Interactions Endpoint URL」に、末尾の / まで含めて登録する)。
// サイトは末尾に / を付ける設定のため、/ なしで登録すると転送(308)になり、Discordは転送に従わない。
// 署名を確認できない呼び出しは401。ここでは3秒以内に「処理中」を返し、続きはバックグラウンドで行う(lib/ops/discord/interactions.ts)。

export async function POST(req: Request) {
  const rawBody = await req.text();
  const outcome = handleInteraction({
    rawBody,
    signature: req.headers.get("x-signature-ed25519"),
    timestamp: req.headers.get("x-signature-timestamp"),
  });

  if (outcome.work) {
    const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
    const proto = req.headers.get("x-forwarded-proto") ?? "https";
    try {
      await dispatchDeferred(outcome.work, { origin: `${proto}://${host}`, runLocal: (task) => after(task) });
    } catch (error) {
      console.error("[ops] Discordコマンドの続きを起動できませんでした:", error);
      return Response.json({ type: 4, data: { content: "処理を開始できませんでした。しばらくしてから、もう一度お試しください。", flags: FLAG_EPHEMERAL } });
    }
  }
  return Response.json(outcome.body, { status: outcome.status, headers: { "Cache-Control": "no-store" } });
}

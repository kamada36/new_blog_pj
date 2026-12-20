import { after } from "next/server";
import { verifyJobToken } from "@/lib/ai/jobs/token";
import { runReelAutoTick } from "@/lib/instagram/reel/auto";
import { executeVideoBuild } from "@/lib/instagram/reel/build";
import { isNetlifyMode, triggerReelBackground } from "@/lib/instagram/reel/dispatch";
import { REEL_AUTO_TOKEN_ID } from "@/lib/instagram/reel/autoTrigger";

// リールの自動作成を、1件だけ進める(定期実行の関数 instagram-reel-auto-scheduled が、1時間おきに呼ぶ)。
// 画像を描く処理は、Netlifyの関数の外のサイト(Next.js)でしか動かないため、ここで行う。確認用のトークン(AUTH_SECRET から計算)のない呼び出しには、このAPIがあることも見せない。

export async function POST(req: Request) {
  if (!verifyJobToken(REEL_AUTO_TOKEN_ID, req.headers.get("x-reel-auto-token"))) return new Response(null, { status: 404 });
  const origin = (process.env.URL || process.env.NEXT_PUBLIC_SITE_URL || new URL(req.url).origin).replace(/\/+$/, "");
  const result = await runReelAutoTick({
    dispatchBuild: async (reelId) => {
      if (isNetlifyMode()) await triggerReelBackground(reelId, "build", origin);
      else after(() => executeVideoBuild(reelId));
    },
  });
  return Response.json(result, { headers: { "Cache-Control": "no-store" } });
}

import { ingestSocialMetrics, metricsPayloadSchema } from "@/lib/ops/social/ingest";
import { isQueueAuthorized } from "@/lib/sns/queueAuth";

// スプレッドシート側のGASが、X・Threadsの投稿ごとの反応(閲覧・いいね・返信・リポスト)を送ってくるAPI。
// 認証は /api/sns-queue/ と同じ(環境変数 SNS_QUEUE_TOKEN と同じ値を Authorization: Bearer で送る。未設定・不一致は404)。
// 本文: { posts: [{ siteId, platform: "x" | "threads", externalId, postedAt?, metrics: { views?, likes?, replies?, reposts?, quotes?, saves?, shares? } }] }
// 同じ投稿の同じ日の数字は上書きされる(何度送っても結果が同じ)。1回に送れるのは300件まで。

export async function POST(req: Request) {
  if (!isQueueAuthorized(req)) return new Response(null, { status: 404 });

  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return Response.json({ error: "JSONの形式が正しくありません。" }, { status: 400 });
  }
  const parsed = metricsPayloadSchema.safeParse(json);
  if (!parsed.success) {
    return Response.json({ error: parsed.error.issues[0]?.message ?? "送られた内容が正しくありません。" }, { status: 400 });
  }
  const result = await ingestSocialMetrics(parsed.data);
  return Response.json(result, { headers: { "Cache-Control": "no-store" } });
}

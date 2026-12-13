import { isQueueAuthorized } from "@/lib/sns/queueAuth";
import { buildQueueResponse } from "@/lib/sns/queueResponse";

// スプレッドシート側のGASが、投稿予定を取りに来るAPI。環境変数 SNS_QUEUE_TOKEN と同じ値を
// `Authorization: Bearer <トークン>` で送った呼び出しだけを受け付ける。
// 未設定の環境や、トークンの合わない呼び出しには、このAPIがあることも見せない(404)。
// パラメーターは lib/sns/queueResponse.ts を参照(GASは format=json で、投稿IDを使って重複登録を避ける)。
export async function GET(req: Request) {
  if (!isQueueAuthorized(req)) return new Response(null, { status: 404 });
  return buildQueueResponse(new URL(req.url).searchParams, { download: false });
}

import { timingSafeEqual } from "node:crypto";

// スプレッドシート側のGASが、サイトのAPI(投稿予定を取りに来る /api/sns-queue/、投稿結果の数字を送る /api/sns-metrics/)を
// 呼ぶときの確認。環境変数 SNS_QUEUE_TOKEN と同じ値を `Authorization: Bearer <トークン>` で送った呼び出しだけを受け付ける。
// 未設定の環境や、トークンの合わない呼び出しには、APIがあることも見せない(呼び出し側で404を返す)。
export function isQueueAuthorized(req: Request, env: Record<string, string | undefined> = process.env): boolean {
  const expected = env.SNS_QUEUE_TOKEN?.trim();
  if (!expected) return false;
  const header = req.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

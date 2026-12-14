import { timingSafeEqual } from "node:crypto";
import { executeCollectRun } from "../../src/lib/ops/collect";
import { opsRunToken } from "../../src/lib/ops/start";

// Netlifyのバックグラウンド関数(ファイル名が -background で終わる)。呼び出し元には即座に202が返り、
// この関数の本体は最大15分まで動く。Search Console・GA4の取り込みを、記録済みの実行(OpsRun)に従って行う。
// 実体は scripts/build-netlify-functions.mjs が、このファイルを依存ごと1つのファイルにまとめて
// netlify/functions/ops-run-background.mjs へ出力する(Gitには入れない)。
// 呼び出し元(定期実行の関数・管理画面)だけが計算できるトークンを確認し、第三者の呼び出しは何もせず終える。

function tokenMatches(runId: string, given: string | null): boolean {
  if (!given) return false;
  const expected = Buffer.from(opsRunToken(runId));
  const actual = Buffer.from(given);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export default async function handler(req: Request): Promise<void> {
  const body = (await req.json().catch(() => null)) as { runId?: unknown } | null;
  const runId = typeof body?.runId === "string" ? body.runId : "";
  if (!runId || !tokenMatches(runId, req.headers.get("x-ops-token"))) {
    console.warn("[ops] 認証できない呼び出しを無視しました。");
    return;
  }
  await executeCollectRun(runId);
}

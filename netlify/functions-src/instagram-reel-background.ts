import { timingSafeEqual } from "node:crypto";
import { executeVideoBuild } from "../../src/lib/instagram/reel/build";
import { isReelTask, reelToken } from "../../src/lib/instagram/reel/dispatch";
import { publishReel } from "../../src/lib/instagram/reel/publish";

// Netlifyのバックグラウンド関数(ファイル名が -background で終わる)。呼び出し元には即座に202が返り、
// この関数の本体は最大15分まで動く(通常の関数は60秒、定期実行の関数は約30秒で打ち切られる)。
// リールの重い処理を行う:
//   build   = シーン画像から、ffmpegで動画(MP4)を組み立てる
//   publish = Instagramへ、リールを投稿する(動画の処理が終わるのを数分待つことがある)
// 実体は scripts/build-netlify-functions.mjs が、このファイルを依存ごと1つのファイルにまとめて
// netlify/functions/instagram-reel-background.mjs へ出力する(Gitには入れない)。
// ffmpeg の実行ファイルは、netlify.toml の included_files で、この関数に同梱する。
// 呼び出し元(管理画面・定期実行の関数)だけが計算できるトークンを確認し、第三者の呼び出しは何もせず終える。

/** 投稿で、Instagramの動画の処理を待つ時間(関数の上限15分のうち、余裕を残す) */
const PUBLISH_BUDGET_MS = 12 * 60 * 1000;

function tokenMatches(expected: string, given: string | null): boolean {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

export default async function handler(req: Request): Promise<void> {
  const body = (await req.json().catch(() => null)) as { reelId?: unknown; task?: unknown } | null;
  const reelId = typeof body?.reelId === "string" ? body.reelId : "";
  const task = body?.task;
  if (!reelId || !isReelTask(task) || !tokenMatches(reelToken(task, reelId), req.headers.get("x-reel-token"))) {
    console.warn("[instagram-reel] 認証できない呼び出しを無視しました。");
    return;
  }
  if (task === "build") await executeVideoBuild(reelId);
  else console.log("[instagram-reel] 投稿の結果:", JSON.stringify(await publishReel(reelId, PUBLISH_BUDGET_MS)));
}

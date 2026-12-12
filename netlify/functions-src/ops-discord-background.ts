import { timingSafeEqual } from "node:crypto";
import { signDiscordWork } from "../../src/lib/ops/discord/dispatch";
import { completeDeferred, type DeferredWork } from "../../src/lib/ops/discord/interactions";
import { isCommandName } from "../../src/lib/ops/discord/commands";

// Netlifyのバックグラウンド関数(ファイル名が -background で終わる)。Discordのスラッシュコマンドの続き
// (「処理中」と返した後の実行と、応答の書き換え)を行う。呼び出し元(サイトの受け口)だけが計算できる署名を確認する。
// 実体は scripts/build-netlify-functions.mjs が netlify/functions/ops-discord-background.mjs へ出力する(Gitには入れない)。

export default async function handler(req: Request): Promise<void> {
  const rawBody = await req.text();
  const given = req.headers.get("x-ops-signature");
  const expected = Buffer.from(signDiscordWork(rawBody));
  const actual = Buffer.from(given ?? "");
  if (!given || expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    console.warn("[ops] 認証できない呼び出しを無視しました(discord)。");
    return;
  }
  const work = JSON.parse(rawBody) as Partial<DeferredWork>;
  if (typeof work.appId !== "string" || typeof work.token !== "string" || !isCommandName(work.command)) return;
  await completeDeferred({ appId: work.appId, token: work.token, command: work.command });
}

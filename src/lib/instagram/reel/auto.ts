import "server-only";
import { prisma } from "@/lib/prisma";
import { AUTO_LOOKBACK_MS, hasAutoReelWork } from "./autoWork";
import { createReel, renderReelPages, startVideoBuild } from "./store";
import { loadReelTarget } from "./target";

// リールの自動作成。フィード(カルーセル)の投稿のあと、その投稿の告知リールを、自動で作る。
// 1回の実行(1時間おき。定期実行の関数が、サイトのAPIを呼ぶ)で、1件だけ進める。
//   ① 投稿済み(直近の一定時間)で、まだリールのない投稿 → リールを作る → 部品の画像を描く → 動画の組み立てを始める
//   ② 動画ができたら、自動で承認する(build.ts の最後。投稿の予定は、フィード投稿の約3時間後)
// 画像を描く処理(satori・sharp)は、Netlifyのバックグラウンド・定期実行の関数の中では動かせないため、サイト(Next.js)の側で行う。

export type AutoTickResult =
  | { kind: "disabled" }
  | { kind: "none" }
  | { kind: "started"; reelId: string; resumed: boolean }
  | { kind: "error"; message: string };

export interface AutoTickOptions {
  now?: Date;
  /** 動画の組み立てを始める(本番: バックグラウンド関数へ依頼。手元: このサーバーの中で実行) */
  dispatchBuild: (reelId: string) => Promise<void>;
}

/** 自動作成を、1件だけ進める。 */
export async function runReelAutoTick(options: AutoTickOptions): Promise<AutoTickResult> {
  const now = options.now ?? new Date();
  if (!(await hasAutoReelWork(now))) {
    const setting = await prisma.instagramSetting.findUnique({ where: { id: "default" }, select: { reelAuto: true } });
    return setting?.reelAuto ? { kind: "none" } : { kind: "disabled" };
  }
  const since = new Date(now.getTime() - AUTO_LOOKBACK_MS);

  // 途中で止まった(リールはあるが、部品が描かれていない)ものが先。なければ、新しい投稿
  let reelId: string | null = null;
  let resumed = false;
  const interrupted = await prisma.instagramReel.findFirst({
    where: { auto: true, status: "draft", videoStatus: "none", createdAt: { gte: since } },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  try {
    if (interrupted) {
      reelId = interrupted.id;
      resumed = true;
    } else {
      const post = await prisma.instagramPost.findFirst({
        where: { status: "posted", postedAt: { gte: since }, reel: null },
        orderBy: { postedAt: "asc" },
        select: { id: true },
      });
      if (!post) return { kind: "none" };
      reelId = (await createReel(post.id, { auto: true })).id;
    }
    const target = await loadReelTarget(reelId);
    await renderReelPages(reelId, 0, target.sceneCount);
    await startVideoBuild(reelId);
    await options.dispatchBuild(reelId);
    return { kind: "started", reelId, resumed };
  } catch (error) {
    const message = error instanceof Error ? error.message : "不明なエラーが発生しました。";
    console.error("[instagram-reel] 自動作成に失敗しました:", error);
    // 作りかけは、動画の作成の失敗として残す(画面に理由が出る。「動画を作り直す」で、手動でやり直せる)
    if (reelId) {
      await prisma.instagramReel
        .updateMany({ where: { id: reelId, videoStatus: { in: ["none", "building"] } }, data: { videoStatus: "error", videoError: `自動作成に失敗しました: ${message}`.slice(0, 500) } })
        .catch(() => undefined);
    }
    return { kind: "error", message };
  }
}

import "server-only";
import { prisma } from "@/lib/prisma";
import { createReelContainer, createStoryContainer, fetchPermalink, InstagramApiError, publishContainer, waitForContainer } from "../api";
import type { PublishOutcome } from "../publish";
import { requireConnection } from "../settings";
import { loadReelTarget } from "./target";

// 承認済みのリール(kind="reel")・ストーリー(kind="story")を、Instagramへ投稿する(ストーリーは、キャプション・表紙・フィード表示なしの動画)。カルーセル(../publish.ts)と同じ流れで、動画の処理を待つ時間が長い。
// 動画の処理はInstagram側で数十秒〜数分かかるため、Netlifyのバックグラウンド関数(最大15分)から呼ぶ。
// 時間内に終わらなければ、コンテナのIDを残して「投稿待ち」へ戻し、次の定期実行が続きから再開する(同じコンテナは2度投稿できないので、二重投稿にはならない)。

export const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 60 * 60 * 1000;
/** 「投稿中」のまま、これより長く動きが無ければ、関数が途中で打ち切られたとみなして、続きから再開する(バックグラウンド関数の上限は15分) */
export const STALE_REEL_PUBLISHING_MS = 20 * 60 * 1000;
const POLL_MS = 5000;
const SAFETY_MARGIN_MS = 30_000;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "不明なエラーが発生しました。";
}

async function recordFailure(reelId: string, attempts: number, error: unknown): Promise<PublishOutcome> {
  const message = messageOf(error);
  const transient = error instanceof InstagramApiError && error.transient;
  const next = attempts + 1;
  if (transient && next < MAX_ATTEMPTS) {
    await prisma.instagramReel.update({
      where: { id: reelId },
      data: { status: "approved", attempts: next, errorMessage: message, scheduledAt: new Date(Date.now() + RETRY_DELAY_MS) },
    });
    return { kind: "retry", postId: reelId, message };
  }
  const shown = error instanceof InstagramApiError && error.tokenInvalid ? `${message}(アクセストークンが無効です。Instagramページで登録し直してください)` : message;
  await prisma.instagramReel.update({ where: { id: reelId }, data: { status: "error", attempts: next, errorMessage: shown } });
  return { kind: "error", postId: reelId, message: shown };
}

/** 承認済みの1件のリールを投稿する(「投稿中」にして確保できたときだけ進む)。budgetMs は、この処理に使える時間の目安。 */
export async function publishReel(reelId: string, budgetMs: number): Promise<PublishOutcome> {
  const startedAt = Date.now();
  const claimed = await prisma.instagramReel.updateMany({ where: { id: reelId, status: "approved" }, data: { status: "publishing" } });
  if (claimed.count === 0) return { kind: "none" };

  const reel = await prisma.instagramReel.findUnique({
    where: { id: reelId },
    select: { kind: true, caption: true, creationId: true, attempts: true, videoStatus: true, videoHash: true, videoUrl: true, coverUrl: true },
  });
  if (!reel) return { kind: "none" };

  try {
    const { userId, token } = await requireConnection();

    // 台本・設定が変わって、動画が古くなっていないか(古い動画を投稿しない)
    const target = await loadReelTarget(reelId);
    if (reel.videoStatus !== "ready" || !reel.videoUrl || reel.videoHash !== target.hash) {
      throw new Error("動画が最新ではありません。「動画を作り直す」を実行してから、もう一度承認してください。");
    }

    // 1. コンテナを作る(すでにあれば、続きから)
    let creationId = reel.creationId;
    if (!creationId) {
      if (reel.kind === "story") {
        creationId = await createStoryContainer(userId, token, { videoUrl: reel.videoUrl });
      } else {
        const setting = await prisma.instagramSetting.findUnique({ where: { id: "default" }, select: { reelShareToFeed: true } });
        creationId = await createReelContainer(userId, token, { videoUrl: reel.videoUrl, caption: reel.caption, coverUrl: reel.coverUrl ?? undefined, shareToFeed: setting?.reelShareToFeed ?? true });
      }
      await prisma.instagramReel.update({ where: { id: reelId }, data: { creationId } });
    }

    // 2. Instagram側の動画の処理が終わるのを待つ(時間内に終わらなければ、次の実行に任せる)
    const remaining = budgetMs - (Date.now() - startedAt) - SAFETY_MARGIN_MS;
    const ready = remaining > POLL_MS && (await waitForContainer(creationId, token, remaining, { pollMs: POLL_MS, kind: "video" }));
    if (!ready) {
      await prisma.instagramReel.update({ where: { id: reelId }, data: { status: "approved" } });
      return { kind: "pending", postId: reelId };
    }

    // 3. 投稿する
    const mediaId = await publishContainer(userId, token, creationId);
    const permalink = await fetchPermalink(mediaId, token);
    await prisma.instagramReel.update({
      where: { id: reelId },
      data: { status: "posted", mediaId, permalink, postedAt: new Date(), errorMessage: null },
    });
    return { kind: "posted", postId: reelId, permalink };
  } catch (error) {
    console.error(`[instagram-reel] ${reelId} の投稿に失敗しました:`, error);
    return recordFailure(reelId, reel.attempts, error);
  }
}

import "server-only";
import { prisma } from "@/lib/prisma";
import {
  createCarousel,
  createCarouselChild,
  fetchPermalink,
  InstagramApiError,
  publishContainer,
  waitForContainer,
} from "./api";
import { triggerReelBackground } from "./reel/dispatch";
import { MAX_ATTEMPTS as REEL_MAX_ATTEMPTS, STALE_REEL_PUBLISHING_MS } from "./reel/publish";
import { parseScript } from "./script";
import { requireConnection } from "./settings";

// 承認済みの投稿を、Instagramへ投稿する。Netlifyの定期実行(1時間おき)と、管理画面の「今すぐ投稿」から呼ぶ。
//
// 定期実行の関数は約30秒で打ち切られるため、1回の実行で投稿するのは1件までとし、途中の状態(creationId)をDBに残して、
// 時間切れなら次の実行が続きから再開する。同じコンテナは2度投稿できないので、再開・再試行で二重投稿にはならない。

/** 失敗しても、この回数までは自動で再試行する(通信の不調など、一時的な失敗だけ) */
const MAX_ATTEMPTS = 3;
// 定期実行の間隔(1時間)に合わせる。短くしても、次の実行まで待つことになる
const RETRY_DELAY_MS = 60 * 60 * 1000;
/** 「投稿中」のまま、これより長く動きが無ければ、関数が途中で打ち切られたとみなして、続きから再開する */
const STALE_PUBLISHING_MS = 5 * 60 * 1000;
/** コンテナの処理を待つ時間の上限。残りの時間と合わせて決める */
const MAX_WAIT_MS = 15_000;
const SAFETY_MARGIN_MS = 6_000;

export type PublishOutcome =
  | { kind: "posted"; postId: string; permalink: string | null }
  | { kind: "pending"; postId: string }
  | { kind: "retry"; postId: string; message: string }
  | { kind: "error"; postId: string; message: string }
  | { kind: "none" };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "不明なエラーが発生しました。";
}

async function recordFailure(postId: string, attempts: number, error: unknown): Promise<PublishOutcome> {
  const message = messageOf(error);
  const transient = error instanceof InstagramApiError && error.transient;
  const next = attempts + 1;
  if (transient && next < MAX_ATTEMPTS) {
    await prisma.instagramPost.update({
      where: { id: postId },
      data: { status: "approved", attempts: next, errorMessage: message, scheduledAt: new Date(Date.now() + RETRY_DELAY_MS) },
    });
    return { kind: "retry", postId, message };
  }
  const shown = error instanceof InstagramApiError && error.tokenInvalid ? `${message}(アクセストークンが無効です。Instagramページで登録し直してください)` : message;
  await prisma.instagramPost.update({ where: { id: postId }, data: { status: "error", attempts: next, errorMessage: shown } });
  return { kind: "error", postId, message: shown };
}

/** 承認済みの1件を投稿する(「投稿中」にして確保できたときだけ進む)。budgetMs は、この処理に使える時間の目安。 */
export async function publishPost(postId: string, budgetMs: number): Promise<PublishOutcome> {
  const startedAt = Date.now();
  const claimed = await prisma.instagramPost.updateMany({ where: { id: postId, status: "approved" }, data: { status: "publishing" } });
  if (claimed.count === 0) return { kind: "none" };

  const post = await prisma.instagramPost.findUnique({ where: { id: postId } });
  if (!post) return { kind: "none" };

  try {
    const { userId, token } = await requireConnection();

    const urls = Array.isArray(post.slideUrls) ? (post.slideUrls as unknown[]).filter((u): u is string => typeof u === "string") : [];
    const script = parseScript(post.script);
    if (!script || urls.length < 2) throw new Error("スライド画像が作られていません。画像を作り直してから、もう一度承認してください。");
    if (urls.length > 10) throw new Error("スライドが10枚を超えています(Instagramのカルーセルの上限)。");

    // 1. カルーセルのコンテナを作る(すでにあれば、続きから)
    let creationId = post.creationId;
    if (!creationId) {
      const children = await Promise.all(urls.map((url) => createCarouselChild(userId, token, url)));
      creationId = await createCarousel(userId, token, children, post.caption);
      await prisma.instagramPost.update({ where: { id: postId }, data: { creationId } });
    }

    // 2. Instagram側の処理が終わるのを待つ(時間内に終わらなければ、次の実行に任せる)
    const remaining = budgetMs - (Date.now() - startedAt) - SAFETY_MARGIN_MS;
    const ready = remaining > 2000 && (await waitForContainer(creationId, token, Math.min(MAX_WAIT_MS, remaining)));
    if (!ready) {
      await prisma.instagramPost.update({ where: { id: postId }, data: { status: "approved" } });
      return { kind: "pending", postId };
    }

    // 3. 投稿する
    const mediaId = await publishContainer(userId, token, creationId);
    const permalink = await fetchPermalink(mediaId, token);
    await prisma.instagramPost.update({
      where: { id: postId },
      data: { status: "posted", mediaId, permalink, postedAt: new Date(), errorMessage: null },
    });
    return { kind: "posted", postId, permalink };
  } catch (error) {
    console.error(`[instagram] 投稿 ${postId} の投稿に失敗しました:`, error);
    return recordFailure(postId, post.attempts, error);
  }
}

/** 定期実行の関数が、リールの投稿を依頼する先のサイトのURL(Netlifyが、公開中のサイトのURLを環境変数 URL に入れる) */
function siteOrigin(): string | null {
  const url = process.env.URL || process.env.NEXT_PUBLIC_SITE_URL;
  return url ? url.replace(/\/+$/, "") : null;
}

/**
 * 投稿予定の時刻を過ぎた承認済みの投稿(カルーセル・リール)を、1件だけ投稿する。定期実行から呼ぶ。
 * カルーセルは、この関数の中で投稿する。リールは、動画の処理の待ち時間が長い(数分)ため、バックグラウンド関数へ依頼して、すぐに戻る。
 */
export async function publishDuePosts(budgetMs: number): Promise<PublishOutcome> {
  const now = new Date();

  // 何もすることが無い回が大半なので、その回の実行時間(=Netlifyの利用量)を短くするため、確認は並行して行う
  // (Netlifyの関数と、DBの間は遠く、1回の問い合わせに時間がかかる)。
  const [stale, due, staleReels, dueReel] = await Promise.all([
    // 途中で打ち切られて「投稿中」のまま残ったものを、再開できる状態へ戻すための確認
    prisma.instagramPost.findMany({
      where: { status: "publishing", updatedAt: { lt: new Date(now.getTime() - STALE_PUBLISHING_MS) } },
      select: { id: true, attempts: true },
    }),
    prisma.instagramPost.findFirst({
      where: { status: "approved", scheduledAt: { lte: now } },
      orderBy: { scheduledAt: "asc" },
      select: { id: true, scheduledAt: true },
    }),
    prisma.instagramReel.findMany({
      where: { status: "publishing", updatedAt: { lt: new Date(now.getTime() - STALE_REEL_PUBLISHING_MS) } },
      select: { id: true, attempts: true },
    }),
    prisma.instagramReel.findFirst({
      where: { status: "approved", scheduledAt: { lte: now } },
      orderBy: { scheduledAt: "asc" },
      select: { id: true, scheduledAt: true },
    }),
  ]);
  for (const s of staleReels) {
    if (s.attempts + 1 >= REEL_MAX_ATTEMPTS) {
      await prisma.instagramReel.update({ where: { id: s.id }, data: { status: "error", attempts: s.attempts + 1, errorMessage: "投稿の途中で処理が止まりました。Instagramに投稿されていないか確認してから、再試行してください。" } });
    } else {
      await prisma.instagramReel.update({ where: { id: s.id }, data: { status: "approved", attempts: s.attempts + 1 } });
    }
  }
  for (const s of stale) {
    if (s.attempts + 1 >= MAX_ATTEMPTS) {
      await prisma.instagramPost.update({ where: { id: s.id }, data: { status: "error", attempts: s.attempts + 1, errorMessage: "投稿の途中で処理が止まりました。Instagramに投稿されていないか確認してから、再試行してください。" } });
    } else {
      await prisma.instagramPost.update({ where: { id: s.id }, data: { status: "approved", attempts: s.attempts + 1 } });
    }
  }

  // 予定が早いほうから、1件だけ
  if (dueReel && (!due || (dueReel.scheduledAt && due.scheduledAt && dueReel.scheduledAt <= due.scheduledAt))) {
    const origin = siteOrigin();
    if (!origin) return { kind: "error", postId: dueReel.id, message: "サイトのURLが分からないため、リールの投稿を依頼できませんでした(環境変数 URL)。" };
    try {
      await triggerReelBackground(dueReel.id, "publish", origin);
      return { kind: "pending", postId: dueReel.id };
    } catch (error) {
      // 依頼できなかったときは、投稿待ちのまま残す(次の定期実行で、もう一度依頼する)
      console.error(`[instagram] リール ${dueReel.id} の投稿を依頼できませんでした:`, error);
      return { kind: "retry", postId: dueReel.id, message: messageOf(error) };
    }
  }
  if (!due) return { kind: "none" };
  return publishPost(due.id, budgetMs);
}

import { graphGet, InstagramApiError } from "@/lib/instagram/api";
import { prisma } from "@/lib/prisma";
import type { SourceSummary } from "../collect";
import { jstTodayKey } from "../dates";
import { upsertAccountDaily, upsertSocialMetrics, type SocialMetricRow } from "./store";

// Instagramの投稿(カルーセル・リール)ごとの反応(いいね・コメント・閲覧・リーチ・保存・シェア、リールは平均視聴時間も)と、フォロワー数を取り込む。
//   - いいね・コメント数・フォロワー数は、投稿に使っている権限(instagram_basic)だけで取れる。
//   - 閲覧・リーチ・保存・シェアは、インサイトの権限(instagram_manage_insights)が要る。無いときは、取れた分だけを保存して、その旨を知らせる。
// 追跡するのは、投稿から30日以内の投稿だけ(それより古い投稿の数字は、ほぼ動かないため)。

export const TRACK_DAYS = 30;
const CONCURRENCY = 3;
/** インサイトで取るメトリクス(カルーセル)。リールは、平均視聴時間(ミリ秒)も取る */
const INSIGHT_METRICS = ["views", "reach", "saved", "shares"] as const;
const REEL_INSIGHT_METRICS = [...INSIGHT_METRICS, "ig_reels_avg_watch_time"] as const;
export type MediaKind = "carousel" | "reel";
type InsightsResponse = { data?: { name?: string; values?: { value?: number }[]; total_value?: { value?: number } }[] };

function insightValue(entry: NonNullable<InsightsResponse["data"]>[number]): number {
  const value = entry.total_value?.value ?? entry.values?.[0]?.value ?? 0;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** 権限が足りない失敗か(連携のやり直しではなく、権限の追加が必要) */
function isPermissionError(error: unknown): boolean {
  return error instanceof InstagramApiError && (error.code === 10 || error.code === 200 || /permission/i.test(error.message));
}

/** Instagram側で削除された投稿か(存在しないIDへの問い合わせ: code 100 / subcode 33) */
function isDeletedMediaError(error: unknown): boolean {
  return error instanceof InstagramApiError && error.code === 100 && (error.subcode === 33 || /does not exist/i.test(error.message));
}

export interface MediaSnapshot {
  likes: number;
  replies: number;
  views: number;
  reach: number;
  saves: number;
  shares: number;
  /** リールの平均視聴時間(ミリ秒)。リール以外は0 */
  avgWatchMs: number;
  insights: "ok" | "no-permission" | "unavailable";
}

/** 1つの投稿(カルーセル・リール)の、いまの数字を取る。インサイトが取れなくても、いいね・コメント数は返す。 */
export async function fetchMediaSnapshot(mediaId: string, token: string, kind: MediaKind = "carousel"): Promise<MediaSnapshot> {
  const metrics: readonly string[] = kind === "reel" ? REEL_INSIGHT_METRICS : INSIGHT_METRICS;
  const basics = await graphGet<{ like_count?: number; comments_count?: number }>(mediaId, token, { fields: "like_count,comments_count" });
  const snapshot: MediaSnapshot = { likes: basics.like_count ?? 0, replies: basics.comments_count ?? 0, views: 0, reach: 0, saves: 0, shares: 0, avgWatchMs: 0, insights: "ok" };

  const apply = (name: string | undefined, value: number) => {
    if (name === "views") snapshot.views = value;
    else if (name === "reach") snapshot.reach = value;
    else if (name === "saved") snapshot.saves = value;
    else if (name === "shares") snapshot.shares = value;
    else if (name === "ig_reels_avg_watch_time") snapshot.avgWatchMs = Math.round(value);
  };

  try {
    const res = await graphGet<InsightsResponse>(`${mediaId}/insights`, token, { metric: metrics.join(",") });
    for (const entry of res.data ?? []) apply(entry.name, insightValue(entry));
  } catch (error) {
    if (isPermissionError(error)) {
      snapshot.insights = "no-permission";
    } else if (error instanceof InstagramApiError && error.code === 100) {
      // その投稿が対応していないメトリクスが混ざっている: 1つずつ試して、取れたものだけを使う
      let got = 0;
      for (const metric of metrics) {
        try {
          const res = await graphGet<InsightsResponse>(`${mediaId}/insights`, token, { metric });
          for (const entry of res.data ?? []) apply(entry.name, insightValue(entry));
          got++;
        } catch {
          // この項目は取れない(0のまま)
        }
      }
      if (got === 0) snapshot.insights = "unavailable";
    } else {
      throw error;
    }
  }
  return snapshot;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

interface TrackedMedia {
  kind: MediaKind;
  /** サイト側の id(InstagramPost / InstagramReel) */
  id: string;
  articleId: string | null;
  mediaId: string;
  postedAt: Date | null;
}

/** 連携済みなら、投稿から30日以内の投稿(カルーセル・リール)の数字と、フォロワー数を取り込む。失敗しても例外にはしない。 */
export async function collectInstagram(now: Date = new Date()): Promise<SourceSummary> {
  const setting = await prisma.instagramSetting.findUnique({ where: { id: "default" } });
  if (!setting?.accessToken || !setting.igUserId) {
    return { status: "skipped", reason: "Instagramが連携されていないため、スキップしました。", counts: {} };
  }
  if (setting.tokenExpiresAt && setting.tokenExpiresAt.getTime() < now.getTime()) {
    return { status: "error", reason: "Instagramのアクセストークンの期限が切れています。", counts: {} };
  }
  const token = setting.accessToken;
  const date = jstTodayKey(now);
  const counts: Record<string, number> = {};
  let note: string | undefined;

  try {
    // フォロワー数(失敗しても、投稿の数字の取り込みは続ける)
    try {
      const account = await graphGet<{ followers_count?: number }>(setting.igUserId, token, { fields: "followers_count" });
      if (typeof account.followers_count === "number") {
        await upsertAccountDaily([{ platform: "instagram", date, followers: account.followers_count }]);
        counts.followers = account.followers_count;
      }
    } catch (error) {
      if (error instanceof InstagramApiError && error.tokenInvalid) throw error;
      note = `フォロワー数を取得できませんでした(${error instanceof Error ? error.message : "原因不明"})。`;
    }

    const since = new Date(now.getTime() - TRACK_DAYS * 24 * 60 * 60 * 1000);
    const [carousels, reels] = await Promise.all([
      prisma.instagramPost.findMany({
        where: { status: "posted", mediaId: { not: null }, postedAt: { gte: since } },
        select: { id: true, articleId: true, mediaId: true, postedAt: true },
      }),
      // リールだけ追う(ストーリーは、24時間で消え、指標も、その間しか取れないため、対象外)
      prisma.instagramReel.findMany({
        where: { kind: "reel", status: "posted", mediaId: { not: null }, postedAt: { gte: since } },
        select: { id: true, mediaId: true, postedAt: true, post: { select: { articleId: true } } },
      }),
    ]);
    const posts: TrackedMedia[] = [
      ...carousels.map((c) => ({ kind: "carousel" as const, id: c.id, articleId: c.articleId, mediaId: c.mediaId!, postedAt: c.postedAt })),
      ...reels.map((r) => ({ kind: "reel" as const, id: r.id, articleId: r.post.articleId, mediaId: r.mediaId!, postedAt: r.postedAt })),
    ];
    if (posts.length === 0) {
      return { status: counts.followers !== undefined ? "ok" : "empty", reason: note ?? "追跡する投稿(30日以内)がありません。", counts };
    }

    let noPermission = 0;
    let unavailable = 0;
    let failed = 0;
    let deleted = 0;
    let firstFailure: string | undefined;
    const rows: SocialMetricRow[] = [];
    await mapLimit(posts, CONCURRENCY, async (post) => {
      try {
        const snap = await fetchMediaSnapshot(post.mediaId, token, post.kind);
        if (snap.insights === "no-permission") noPermission++;
        if (snap.insights === "unavailable") unavailable++;
        rows.push({
          platform: "instagram",
          externalId: post.mediaId,
          date,
          postRef: post.id,
          articleId: post.articleId,
          kind: post.kind,
          postedAt: post.postedAt,
          views: snap.views,
          reach: snap.reach,
          likes: snap.likes,
          replies: snap.replies,
          reposts: 0,
          saves: snap.saves,
          shares: snap.shares,
          avgWatchMs: snap.avgWatchMs,
        });
      } catch (error) {
        if (error instanceof InstagramApiError && error.tokenInvalid) throw error;
        if (isDeletedMediaError(error)) {
          deleted++;
        } else {
          failed++;
          firstFailure ??= error instanceof Error ? error.message : String(error);
        }
      }
    });
    counts.posts = await upsertSocialMetrics(rows);
    const reelCount = rows.filter((r) => r.kind === "reel").length;
    if (reelCount > 0) counts.reels = reelCount;

    const notes: string[] = [];
    if (note) notes.push(note);
    if (noPermission > 0) notes.push("閲覧・リーチ・保存・シェアは、インサイトの権限(instagram_manage_insights)が無いため取得できていません(いいね・コメント数だけ保存しました)。");
    if (unavailable > 0) notes.push(`${unavailable}件の投稿で、インサイトが取得できませんでした。`);
    if (deleted > 0) notes.push(`${deleted}件の投稿は、Instagram側で削除されているため、数字を取っていません。`);
    if (failed > 0) notes.push(`${failed}件の投稿の取得に失敗しました(${firstFailure ?? "原因不明"})。`);
    // 取れた投稿が無くても、削除済みの投稿だけなら失敗ではない
    const status = rows.length > 0 ? "ok" : failed > 0 ? "error" : counts.followers !== undefined ? "ok" : "empty";
    return { status, reason: notes.length ? notes.join(" ") : undefined, counts };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const invalid = error instanceof InstagramApiError && error.tokenInvalid;
    return { status: "error", reason: `Instagramの数字を取得できませんでした(${message})${invalid ? "。アクセストークンを登録し直してください" : ""}。`, counts };
  }
}

import "server-only";
import { REEL_SECONDS } from "@/lib/instagram/reel/timeline";
import { prisma } from "@/lib/prisma";
import { addDays, jstTodayKey } from "../dates";

// SNSの投稿ごとの反応の集計(管理画面「運用」と週次レポート用)。数字は、投稿ごとの「最新の累計」(取り込んだ最後の日の値)。

const DAY_MS = 24 * 60 * 60 * 1000;
export const SOCIAL_PLATFORMS = ["instagram", "threads", "x"] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

export const PLATFORM_LABEL: Record<SocialPlatform, string> = { instagram: "Instagram", threads: "Threads", x: "X" };

export interface SocialPostRow {
  platform: SocialPlatform;
  kind: string;
  externalId: string;
  articleId: string | null;
  title: string;
  slug: string;
  postedAt: Date | null;
  snapshotDate: string;
  views: number;
  reach: number;
  likes: number;
  replies: number;
  reposts: number;
  saves: number;
  shares: number;
  /** リールの平均視聴時間(ミリ秒)。リール以外は0 */
  avgWatchMs: number;
}

export interface SocialPlatformSummary {
  platform: SocialPlatform;
  /** 直近7日・28日に投稿した件数(メイン投稿・カルーセルだけ。リンクを載せた返信は含めない) */
  posts7: number;
  posts28: number;
  views7: number;
  views28: number;
  /** いいね・返信・リポスト・保存・シェアの合計 */
  engagement7: number;
  engagement28: number;
  followers: number | null;
  /** 7日前(以前で一番近い日)からのフォロワーの増減。比べる日が無ければ null */
  followersDelta7: number | null;
}

/** Instagramのリールの集計(リールは、フィード・カルーセルと閲覧の意味が違うため、SNSごとの集計には混ぜず、別に出す) */
export interface ReelSummary {
  /** 直近7日・28日に投稿したリールの本数 */
  count7: number;
  count28: number;
  views7: number;
  views28: number;
  /** いいね・コメント・保存・シェアの合計(28日) */
  engagement28: number;
  /** 1本あたりの閲覧数(28日) */
  avgViews28: number;
  /** 同じ期間のフィード(カルーセル)の、1投稿あたりの閲覧数。比べるための数字で、フィードの投稿が無ければ null */
  feedAvgViews28: number | null;
  /** 平均視聴時間(秒)。閲覧数で重みを付けた平均(28日)。インサイトが取れていなければ null */
  avgWatchSec: number | null;
  /** 平均視聴時間が、動画の長さに対して何%か(繰り返し再生されると、100%を超えることがある) */
  watchRatePercent: number | null;
  /** 直近28日のリール(投稿の新しい順) */
  recent: SocialPostRow[];
}

export interface SocialReport {
  hasData: boolean;
  platforms: SocialPlatformSummary[];
  /** リールの集計。直近28日に投稿したリールが無ければ null */
  reels: ReelSummary | null;
  /** 直近28日に投稿したメイン投稿・カルーセルの、閲覧数の多い順 */
  topPosts: SocialPostRow[];
}

export const engagementOf = (r: Pick<SocialPostRow, "likes" | "replies" | "reposts" | "saves" | "shares">): number =>
  r.likes + r.replies + r.reposts + r.saves + r.shares;

type SnapshotRow = {
  platform: string;
  externalId: string;
  date: string;
  articleId: string | null;
  kind: string;
  postedAt: Date | null;
  views: number;
  reach: number;
  likes: number;
  replies: number;
  reposts: number;
  saves: number;
  shares: number;
  avgWatchMs: number;
};

export async function loadSocialReport(now: Date = new Date(), topLimit = 10): Promise<SocialReport> {
  const today = jstTodayKey(now);
  const since = addDays(today, -35);
  const cut7 = new Date(now.getTime() - 7 * DAY_MS);
  const cut28 = new Date(now.getTime() - 28 * DAY_MS);

  const [snapshots, accounts] = await Promise.all([
    prisma.$queryRaw<SnapshotRow[]>`
      SELECT DISTINCT ON ("platform", "externalId") "platform", "externalId", "date", "articleId", "kind", "postedAt",
             "views", "reach", "likes", "replies", "reposts", "saves", "shares", "avgWatchMs"
      FROM "OpsSocialMetricDaily" WHERE "date" >= ${since}
      ORDER BY "platform", "externalId", "date" DESC`,
    prisma.opsAccountDaily.findMany({ where: { date: { gte: addDays(today, -40) } }, orderBy: { date: "asc" } }),
  ]);

  // 投稿した日が分からない行(postedAt なし)は、最後に取り込んだ日を投稿日の代わりにする
  const postedOf = (r: SnapshotRow) => r.postedAt ?? new Date(`${r.date}T00:00:00+09:00`);
  const inWindow = snapshots.filter((r) => postedOf(r).getTime() >= cut28.getTime());

  const articleIds = [...new Set(inWindow.map((r) => r.articleId).filter((id): id is string => Boolean(id)))];
  const articles = await prisma.article.findMany({ where: { id: { in: articleIds } }, select: { id: true, title: true, slug: true } });
  const articleById = new Map(articles.map((a) => [a.id, a]));

  const toPost = (r: SnapshotRow): SocialPostRow => ({
    platform: r.platform as SocialPlatform,
    kind: r.kind,
    externalId: r.externalId,
    articleId: r.articleId,
    title: (r.articleId && articleById.get(r.articleId)?.title) || "(記事が見つかりません)",
    slug: (r.articleId && articleById.get(r.articleId)?.slug) || "",
    postedAt: r.postedAt,
    snapshotDate: r.date,
    views: r.views,
    reach: r.reach,
    likes: r.likes,
    replies: r.replies,
    reposts: r.reposts,
    saves: r.saves,
    shares: r.shares,
    avgWatchMs: r.avgWatchMs,
  });

  const platforms: SocialPlatformSummary[] = [];
  for (const platform of SOCIAL_PLATFORMS) {
    // 件数・合計は、メイン投稿・カルーセルだけで数える(返信は、リンクを載せるための投稿で、反応の比較に混ぜると二重になるため)
    const mine = inWindow.filter((r) => r.platform === platform && r.kind !== "reply" && r.kind !== "reel").map(toPost);
    const rows = accounts.filter((a) => a.platform === platform);
    const latest = rows.at(-1) ?? null;
    const baseDate = latest ? addDays(latest.date, -7) : null;
    const base = baseDate ? [...rows].reverse().find((a) => a.date <= baseDate) ?? null : null;
    if (mine.length === 0 && !latest) continue;

    const recent = mine.filter((r) => (r.postedAt ?? new Date(`${r.snapshotDate}T00:00:00+09:00`)).getTime() >= cut7.getTime());
    platforms.push({
      platform,
      posts7: recent.length,
      posts28: mine.length,
      views7: recent.reduce((s, r) => s + r.views, 0),
      views28: mine.reduce((s, r) => s + r.views, 0),
      engagement7: recent.reduce((s, r) => s + engagementOf(r), 0),
      engagement28: mine.reduce((s, r) => s + engagementOf(r), 0),
      followers: latest?.followers ?? null,
      followersDelta7: latest && base ? latest.followers - base.followers : null,
    });
  }

  const topPosts = inWindow
    .filter((r) => r.kind !== "reply" && r.kind !== "reel")
    .map(toPost)
    .sort((a, b) => b.views - a.views || engagementOf(b) - engagementOf(a))
    .slice(0, topLimit);

  const reels = summarizeReels(inWindow.map(toPost), cut7, platforms.find((p) => p.platform === "instagram"));
  return { hasData: platforms.length > 0 || reels !== null, platforms, reels, topPosts };
}

const postedAtOf = (r: Pick<SocialPostRow, "postedAt" | "snapshotDate">) => r.postedAt ?? new Date(`${r.snapshotDate}T00:00:00+09:00`);

/** リールの集計。リールが1本も無ければ null。feedViews28 のために、Instagramの集計(カルーセルの閲覧・本数)を受け取る。 */
function summarizeReels(rows: SocialPostRow[], cut7: Date, instagram: SocialPlatformSummary | undefined): ReelSummary | null {
  const reels = rows.filter((r) => r.platform === "instagram" && r.kind === "reel").sort((a, b) => postedAtOf(b).getTime() - postedAtOf(a).getTime());
  if (reels.length === 0) return null;
  const recent7 = reels.filter((r) => postedAtOf(r).getTime() >= cut7.getTime());
  const views28 = reels.reduce((s, r) => s + r.views, 0);
  // 平均視聴時間は、取れた(0より大きい)リールだけを、閲覧数で重みを付けて平均する(閲覧0の本は、閲覧数が同じ重みの1として数える)
  const watched = reels.filter((r) => r.avgWatchMs > 0);
  const weight = (r: SocialPostRow) => Math.max(r.views, 1);
  const weightSum = watched.reduce((s, r) => s + weight(r), 0);
  const avgWatchSec = watched.length ? watched.reduce((s, r) => s + (r.avgWatchMs / 1000) * weight(r), 0) / weightSum : null;
  return {
    count7: recent7.length,
    count28: reels.length,
    views7: recent7.reduce((s, r) => s + r.views, 0),
    views28,
    engagement28: reels.reduce((s, r) => s + r.likes + r.replies + r.saves + r.shares, 0),
    avgViews28: Math.round(views28 / reels.length),
    feedAvgViews28: instagram && instagram.posts28 > 0 ? Math.round(instagram.views28 / instagram.posts28) : null,
    avgWatchSec: avgWatchSec === null ? null : Math.round(avgWatchSec * 10) / 10,
    watchRatePercent: avgWatchSec === null ? null : Math.round((avgWatchSec / REEL_SECONDS) * 100),
    recent: reels.slice(0, 10),
  };
}

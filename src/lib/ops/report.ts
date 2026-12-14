import "server-only";
import { prisma } from "@/lib/prisma";
import { SEO_CONFIG } from "@/lib/seo/config";
import { addDays, dateRange } from "./dates";

// 管理画面「運用」の集計。取り込み済みの数字(OpsMetricDaily など)を、直近28日と、その前の28日で比べる。
// 28日は、Search Consoleの標準の比較期間と同じで、曜日による増減を4周分ならせる長さ。

export const WINDOW_DAYS = 28;

export interface Totals {
  impressions: number;
  clicks: number;
  /** 表示回数で重みづけした平均順位。表示が無ければ null */
  position: number | null;
  views: number;
  sessions: number;
  users: number;
}

export interface ArticleRow {
  articleId: string;
  title: string;
  slug: string;
  current: Totals;
  previous: Totals;
}

export interface QueryRow {
  query: string;
  impressions: number;
  clicks: number;
  position: number | null;
}

export interface TrafficGroup {
  label: string;
  sessions: number;
  previous: number;
}

export interface DailyPoint {
  date: string;
  impressions: number;
  clicks: number;
  views: number;
}

export interface OpsReport {
  /** データのある最新の日付(無ければ null) */
  latest: string | null;
  currentRange: { start: string; end: string } | null;
  previousRange: { start: string; end: string } | null;
  site: { current: Totals; previous: Totals };
  daily: DailyPoint[];
  articles: ArticleRow[];
  queries: QueryRow[];
  traffic: TrafficGroup[];
}

const emptyTotals = (): Totals => ({ impressions: 0, clicks: 0, position: null, views: 0, sessions: 0, users: 0 });

type TotalsRow = {
  impressions: bigint | number | null;
  clicks: bigint | number | null;
  position_sum: number | null;
  views: bigint | number | null;
  sessions: bigint | number | null;
  users: bigint | number | null;
};

const num = (value: bigint | number | null | undefined): number => Number(value ?? 0);

function toTotals(row: TotalsRow | undefined): Totals {
  if (!row) return emptyTotals();
  const impressions = num(row.impressions);
  return {
    impressions,
    clicks: num(row.clicks),
    position: impressions > 0 && row.position_sum !== null ? row.position_sum / impressions : null,
    views: num(row.views),
    sessions: num(row.sessions),
    users: num(row.users),
  };
}

/** 流入元(GA4の source / medium)を、サイト運営で見たい区分にまとめる。 */
export function classifyTraffic(source: string, medium: string): string {
  const s = source.toLowerCase();
  const m = medium.toLowerCase();
  if (m === "organic") return "検索(Googleなど)";
  if (/(^|\.)t\.co$|^x\.com$|twitter/.test(s)) return "X";
  if (s.includes("instagram") || s === "ig") return "Instagram";
  if (s.includes("threads")) return "Threads";
  if (s === "(direct)" || m === "(none)") return "直接・ブックマーク";
  if (m === "referral") return "その他のサイト";
  return "その他";
}

export async function loadOpsReport(options: { articleLimit?: number; queryLimit?: number; windowDays?: number } = {}): Promise<OpsReport> {
  const windowDays = Math.min(Math.max(1, Math.floor(options.windowDays ?? WINDOW_DAYS)), 90);
  const articleLimit = options.articleLimit ?? 50;
  const queryLimit = options.queryLimit ?? 30;

  const latestRow = await prisma.opsMetricDaily.aggregate({ _max: { date: true } });
  const latest = latestRow._max.date ?? null;
  const empty: OpsReport = {
    latest: null,
    currentRange: null,
    previousRange: null,
    site: { current: emptyTotals(), previous: emptyTotals() },
    daily: [],
    articles: [],
    queries: [],
    traffic: [],
  };
  if (!latest) return empty;

  const currentRange = { start: addDays(latest, -(windowDays - 1)), end: latest };
  const previousRange = { start: addDays(currentRange.start, -windowDays), end: addDays(currentRange.start, -1) };

  const siteTotals = (range: { start: string; end: string }) =>
    prisma.$queryRaw<TotalsRow[]>`
      SELECT SUM("gscImpressions") AS impressions, SUM("gscClicks") AS clicks, SUM("gscPositionSum")::float8 AS position_sum,
             SUM("ga4Views") AS views, SUM("ga4Sessions") AS sessions, SUM("ga4Users") AS users
      FROM "OpsMetricDaily" WHERE "date" >= ${range.start} AND "date" <= ${range.end}`;

  const articleTotals = (range: { start: string; end: string }) =>
    prisma.$queryRaw<(TotalsRow & { articleId: string })[]>`
      SELECT "articleId", SUM("gscImpressions") AS impressions, SUM("gscClicks") AS clicks, SUM("gscPositionSum")::float8 AS position_sum,
             SUM("ga4Views") AS views, SUM("ga4Sessions") AS sessions, SUM("ga4Users") AS users
      FROM "OpsMetricDaily" WHERE "articleId" IS NOT NULL AND "date" >= ${range.start} AND "date" <= ${range.end}
      GROUP BY "articleId"`;

  const trafficTotals = (range: { start: string; end: string }) =>
    prisma.$queryRaw<{ source: string; medium: string; sessions: bigint | null }[]>`
      SELECT "source", "medium", SUM("sessions") AS sessions
      FROM "OpsTrafficDaily" WHERE "date" >= ${range.start} AND "date" <= ${range.end}
      GROUP BY "source", "medium"`;

  const [siteCur, sitePrev, dailyRows, articleCur, articlePrev, queryRows, trafficCur, trafficPrev] = await Promise.all([
    siteTotals(currentRange),
    siteTotals(previousRange),
    prisma.opsMetricDaily.groupBy({
      by: ["date"],
      where: { date: { gte: currentRange.start, lte: currentRange.end } },
      _sum: { gscImpressions: true, gscClicks: true, ga4Views: true },
    }),
    articleTotals(currentRange),
    articleTotals(previousRange),
    prisma.$queryRaw<{ query: string; impressions: bigint | null; clicks: bigint | null; position_sum: number | null }[]>`
      SELECT "query", SUM("impressions") AS impressions, SUM("clicks") AS clicks, SUM("position" * "impressions")::float8 AS position_sum
      FROM "OpsQueryDaily" WHERE "date" >= ${currentRange.start} AND "date" <= ${currentRange.end}
      GROUP BY "query" ORDER BY SUM("impressions") DESC, SUM("clicks") DESC LIMIT ${queryLimit}`,
    trafficTotals(currentRange),
    trafficTotals(previousRange),
  ]);

  // 日別: 取り込めていない日も0として並べる(グラフの横軸を欠けさせない)
  const byDate = new Map(dailyRows.map((r) => [r.date, r._sum]));
  const daily = dateRange(currentRange.start, currentRange.end).map((date) => {
    const sum = byDate.get(date);
    return { date, impressions: sum?.gscImpressions ?? 0, clicks: sum?.gscClicks ?? 0, views: sum?.ga4Views ?? 0 };
  });

  // 記事: 直近28日のクリック(なければ表示回数・GA4の閲覧数)の多い順
  const prevByArticle = new Map(articlePrev.map((r) => [r.articleId, toTotals(r)]));
  const merged = articleCur.map((r) => ({ articleId: r.articleId, current: toTotals(r), previous: prevByArticle.get(r.articleId) ?? emptyTotals() }));
  merged.sort(
    (a, b) =>
      b.current.clicks - a.current.clicks || b.current.impressions - a.current.impressions || b.current.views - a.current.views
  );
  const top = merged.slice(0, articleLimit);
  const titles = await prisma.article.findMany({ where: { id: { in: top.map((r) => r.articleId) } }, select: { id: true, title: true, slug: true } });
  const titleById = new Map(titles.map((a) => [a.id, a]));
  const articles: ArticleRow[] = top.flatMap((row) => {
    const article = titleById.get(row.articleId);
    return article ? [{ ...row, title: article.title, slug: article.slug }] : [];
  });

  const queries: QueryRow[] = queryRows.map((r) => {
    const impressions = num(r.impressions);
    return { query: r.query, impressions, clicks: num(r.clicks), position: impressions > 0 && r.position_sum !== null ? r.position_sum / impressions : null };
  });

  const groups = new Map<string, TrafficGroup>();
  const addTraffic = (rows: { source: string; medium: string; sessions: bigint | null }[], field: "sessions" | "previous") => {
    for (const row of rows) {
      const label = classifyTraffic(row.source, row.medium);
      const group = groups.get(label) ?? { label, sessions: 0, previous: 0 };
      group[field] += num(row.sessions);
      groups.set(label, group);
    }
  };
  addTraffic(trafficCur, "sessions");
  addTraffic(trafficPrev, "previous");
  const traffic = [...groups.values()].sort((a, b) => b.sessions - a.sessions);

  return {
    latest,
    currentRange,
    previousRange,
    site: { current: toTotals(siteCur[0]), previous: toTotals(sitePrev[0]) },
    daily,
    articles,
    queries,
    traffic,
  };
}

export async function loadRecentRuns(limit = 10) {
  return prisma.opsRun.findMany({ orderBy: { startedAt: "desc" }, take: limit });
}

export interface NearMissQuery {
  query: string;
  articleId: string;
  title: string;
  slug: string;
  impressions: number;
  clicks: number;
  position: number;
}

/**
 * 「惜しいクエリ」: 掲載順位が5〜20位で、表示回数がある程度あるクエリ(あと少しの改善で上位に入りやすい)。
 * 閾値は、リライト機能のSEO設定(SEO_CONFIG.gsc)と同じ。記事に紐づくクエリだけを、表示回数の多い順に返す。
 */
export async function loadNearMissQueries(range: { start: string; end: string }, limit = 5): Promise<NearMissQuery[]> {
  const rows = await prisma.$queryRaw<
    { query: string; articleId: string; impressions: bigint; clicks: bigint; position: number }[]
  >`
    SELECT "query", "articleId", SUM("impressions") AS impressions, SUM("clicks") AS clicks,
           (SUM("position" * "impressions") / NULLIF(SUM("impressions"), 0))::float8 AS position
    FROM "OpsQueryDaily"
    WHERE "date" >= ${range.start} AND "date" <= ${range.end} AND "articleId" IS NOT NULL
    GROUP BY "query", "articleId"
    HAVING SUM("impressions") >= ${SEO_CONFIG.gsc.nearMissMinImpressions}
       AND (SUM("position" * "impressions") / NULLIF(SUM("impressions"), 0)) BETWEEN ${SEO_CONFIG.gsc.positionMin} AND ${SEO_CONFIG.gsc.positionMax}
    ORDER BY SUM("impressions") DESC, SUM("clicks") DESC
    LIMIT ${limit}`;
  const articles = await prisma.article.findMany({
    where: { id: { in: [...new Set(rows.map((r) => r.articleId))] } },
    select: { id: true, title: true, slug: true },
  });
  const byId = new Map(articles.map((a) => [a.id, a]));
  return rows.flatMap((row) => {
    const article = byId.get(row.articleId);
    return article
      ? [{ query: row.query, articleId: row.articleId, title: article.title, slug: article.slug, impressions: Number(row.impressions), clicks: Number(row.clicks), position: row.position }]
      : [];
  });
}

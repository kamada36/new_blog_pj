import { prisma } from "@/lib/prisma";
import type { WindowStats } from "./stats";

/** 記事の、期間(両端を含む)の実績。表示・クリック・順位はSearch Console、閲覧はGA4。 */
export async function windowStats(articleId: string, start: string, end: string): Promise<WindowStats> {
  const rows = await prisma.$queryRaw<{ impressions: bigint | null; clicks: bigint | null; positionSum: number | null; views: bigint | null }[]>`
    SELECT SUM("gscImpressions") AS impressions, SUM("gscClicks") AS clicks, SUM("gscPositionSum")::float8 AS "positionSum", SUM("ga4Views") AS views
    FROM "OpsMetricDaily" WHERE "articleId" = ${articleId} AND "date" >= ${start} AND "date" <= ${end}`;
  const row = rows[0];
  const impressions = Number(row?.impressions ?? 0);
  const clicks = Number(row?.clicks ?? 0);
  return {
    start,
    end,
    impressions,
    clicks,
    ctr: impressions > 0 ? clicks / impressions : 0,
    position: impressions > 0 && row?.positionSum != null ? Math.round((row.positionSum / impressions) * 100) / 100 : null,
    views: Number(row?.views ?? 0),
  };
}

/** 取り込み済みの、最新の日付(まだ何も取り込んでいなければ null)。 */
export async function latestDataDate(): Promise<string | null> {
  return (await prisma.opsMetricDaily.aggregate({ _max: { date: true } }))._max.date ?? null;
}

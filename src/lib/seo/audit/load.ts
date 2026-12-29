// SEO診断の画面に出すデータを、DB(運用の自動化が毎日取り込んでいる Search Console の実績)から集める。
// 読み取り専用。Search Console のAPIは、ここでは呼ばない(インデックス確認だけが別に呼ぶ)。
import { prisma } from "@/lib/prisma";
import { addDays, jstTodayKey } from "@/lib/ops/dates";
import { latestDataDate } from "@/lib/ops/optimize/metrics";
import { touchedArticleIds, appliedDateOf } from "@/lib/ops/growth/effect";
import type { GrowthPlan } from "@/lib/ops/growth/generate";
import { contentPath } from "@/lib/slug";
import { articlePathKey } from "@/lib/ops/paths";
import { articleInspectionUrl } from "./inspect";
import {
  findCannibalization,
  findQueryOpportunities,
  type CannibalGroup,
  type QueryOpportunity,
  type QueryPageRow,
} from "./rules";
import { effectiveRewrites, groupDaily, measureRewrite, type DailyMetric, type RewriteEffect } from "./rewriteEffect";

/** 検索実績を見る日数 */
export const AUDIT_DAYS = 90;
const RECENT_DAYS = 28;

export interface AuditArticle {
  id: string;
  slug: string;
  title: string;
  path: string;
  editPath: string;
  affiliate: boolean;
  publishedAt: string | null;
  /** URL検査に使うURL(サイトのURLが未設定のとき null) */
  inspectionUrl: string | null;
  impressions28: number;
  impressions90: number;
  clicks90: number;
  position90: number | null;
  /** この記事が関わる競合クエリの数 */
  cannibalCount: number;
  rewrite: {
    /** いま有効なリライトの日(日本時間)。なければ null */
    appliedDate: string | null;
    /** 元の本文を退避したままで、確定していない */
    unconfirmed: boolean;
    effect: RewriteEffect | null;
  };
}

export interface NamedCannibalGroup extends CannibalGroup {
  pages: (CannibalGroup["pages"][number] & { title: string })[];
}

export interface NamedOpportunity extends QueryOpportunity {
  title: string;
}

export interface SiteAudit {
  /** 取り込み済みの実績の最新日。何も取り込んでいなければ null */
  latestDate: string | null;
  windowStart: string | null;
  articles: AuditArticle[];
  cannibal: NamedCannibalGroup[];
  opportunities: NamedOpportunity[];
}

export async function loadSiteAudit(): Promise<SiteAudit> {
  const latest = await latestDataDate();
  const articleRows = await prisma.article.findMany({
    where: { status: "published" },
    select: { id: true, slug: true, title: true, metaTitle: true, publishedAt: true, affiliateStatus: true, tags: { select: { name: true } } },
    orderBy: { publishedAt: "desc" },
  });
  if (!latest) return { latestDate: null, windowStart: null, articles: [], cannibal: [], opportunities: [] };

  const windowStart = addDays(latest, -(AUDIT_DAYS - 1));
  const recentStart = addDays(latest, -(RECENT_DAYS - 1));

  const [queryRows, dailyRows, logs, backups, growthPlans, proposals, earliest, touchedByGrowth] = await Promise.all([
    prisma.$queryRaw<{ query: string; path: string; impressions: bigint; clicks: bigint; positionSum: number }[]>`
      SELECT "query", "path", SUM("impressions") AS impressions, SUM("clicks") AS clicks, SUM("position" * "impressions")::float8 AS "positionSum"
      FROM "OpsQueryDaily" WHERE "date" >= ${windowStart} AND "date" <= ${latest}
      GROUP BY "query", "path" HAVING SUM("impressions") > 0`,
    prisma.opsMetricDaily.findMany({
      where: { articleId: { not: null } },
      select: { articleId: true, date: true, gscImpressions: true, gscClicks: true, gscPositionSum: true },
    }),
    prisma.articleRewriteLog.findMany({ select: { articleId: true, status: true, createdAt: true } }),
    prisma.articleRewriteBackup.findMany({ select: { articleId: true } }),
    prisma.opsGrowthPlan.findMany({ select: { articleId: true, plan: true } }),
    prisma.opsProposal.findMany({ where: { appliedAt: { not: null } }, select: { articleId: true, appliedAt: true } }),
    prisma.opsMetricDaily.aggregate({ _min: { date: true } }).then((r) => r._min.date ?? null),
    touchedArticleIds(),
  ]);

  const daily: DailyMetric[] = dailyRows.map((r) => ({ articleId: r.articleId as string, date: r.date, impressions: r.gscImpressions, clicks: r.gscClicks, positionSum: r.gscPositionSum }));
  const byArticle = groupDaily(daily);

  // 競合・機会は、記事のページだけで見る(タグ・カテゴリー・固定ページは、リライトの対象ではないため)
  const articlePaths = new Set(articleRows.map((a) => articlePathKey(a.slug)));
  const queryData: QueryPageRow[] = queryRows
    .filter((r) => articlePaths.has(r.path))
    .map((r) => ({ query: r.query, path: r.path, impressions: Number(r.impressions), clicks: Number(r.clicks), positionSum: r.positionSum }));
  const pathInfo = new Map(articleRows.map((a) => [articlePathKey(a.slug), a]));
  const titleOf = (path: string) => pathInfo.get(path)?.title ?? path;

  const cannibalGroups = findCannibalization(queryData);
  const cannibal: NamedCannibalGroup[] = cannibalGroups.map((g) => ({ ...g, pages: g.pages.map((p) => ({ ...p, title: titleOf(p.path) })) }));
  const cannibalCountByPath = new Map<string, number>();
  for (const g of cannibalGroups) for (const p of g.pages) cannibalCountByPath.set(p.path, (cannibalCountByPath.get(p.path) ?? 0) + 1);

  const opportunities: NamedOpportunity[] = findQueryOpportunities(
    queryData,
    articleRows.map((a) => ({ path: articlePathKey(a.slug), text: `${a.title} ${a.metaTitle} ${a.tags.map((t) => t.name).join(" ")}` }))
  ).map((o) => ({ ...o, title: titleOf(o.path) }));

  // リライトの効果測定の準備
  const toDateKey = (d: Date) => jstTodayKey(d);
  const rewrites = effectiveRewrites(logs, toDateKey);
  const touched = new Set([...touchedByGrowth, ...rewrites.keys()]);
  const unconfirmed = new Set(backups.map((b) => b.articleId));
  const otherChanges = new Map<string, string[]>();
  const pushChange = (articleId: string, date: string) => otherChanges.set(articleId, [...(otherChanges.get(articleId) ?? []), date]);
  for (const p of proposals) if (p.appliedAt) pushChange(p.articleId, toDateKey(p.appliedAt));
  for (const p of growthPlans) {
    const date = appliedDateOf(p.plan as unknown as GrowthPlan);
    if (date) pushChange(p.articleId, date);
  }

  const siteBase = process.env.NEXT_PUBLIC_SITE_URL?.replace(/[\s'"`‘’“”「」]/g, "");
  const articles: AuditArticle[] = articleRows.map((a) => {
    const rows = byArticle.get(a.id) ?? [];
    let impressions28 = 0;
    let impressions90 = 0;
    let clicks90 = 0;
    let positionSum = 0;
    for (const r of rows) {
      if (r.date < windowStart || r.date > latest) continue;
      impressions90 += r.impressions;
      clicks90 += r.clicks;
      positionSum += r.positionSum;
      if (r.date >= recentStart) impressions28 += r.impressions;
    }
    const rewrite = rewrites.get(a.id);
    const effect = rewrite
      ? measureRewrite({
          articleId: a.id,
          appliedDate: rewrite.appliedDate,
          byArticle,
          touched,
          latest,
          earliest,
          otherChangeDates: [...rewrite.earlier, ...(otherChanges.get(a.id) ?? [])],
        })
      : null;
    return {
      id: a.id,
      slug: a.slug,
      title: a.title,
      path: contentPath(a.slug),
      editPath: `/admin/articles/${a.id}`,
      affiliate: a.affiliateStatus === "has",
      publishedAt: a.publishedAt ? toDateKey(a.publishedAt) : null,
      inspectionUrl: articleInspectionUrl(a.slug, siteBase),
      impressions28,
      impressions90,
      clicks90,
      position90: impressions90 > 0 ? Math.round((positionSum / impressions90) * 10) / 10 : null,
      cannibalCount: cannibalCountByPath.get(articlePathKey(a.slug)) ?? 0,
      rewrite: { appliedDate: rewrite?.appliedDate ?? null, unconfirmed: unconfirmed.has(a.id), effect },
    };
  });

  return { latestDate: latest, windowStart, articles, cannibal, opportunities };
}

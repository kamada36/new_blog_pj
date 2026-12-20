import { prisma } from "@/lib/prisma";
import { addDays } from "../dates";
import { latestDataDate, windowStats } from "../optimize/metrics";
import { WINDOW_DAYS, type CandidateQuery } from "../optimize/candidates";

// 「成長フェーズ」: 表示回数そのものを増やすための、改善プランを作る記事(候補)を探す。
// タイトル・メタの最適化(optimize)は「表示されているのにクリックされない」記事向けで、表示が少ないサイトでは対象が出ない。
// ここでは、次の2種類を対象にする(どちらも、記事は変えず、人が確認して対応する)。
//   position: 検索で表示されていて、順位が10〜40位あたり(2〜4ページ目)の記事 = 本文の充実・内部リンクで、上位に上がる余地がある
//   orphan:   ほかの記事からのリンクが1本も無い記事 = 検索エンジンにも読者にも見つけられにくい

/** position の候補にする、最低の表示回数(28日) */
export const MIN_GROWTH_IMPRESSIONS = 5;
/** position の候補にする平均順位の範囲 */
export const GROWTH_POSITION_MIN = 8;
export const GROWTH_POSITION_MAX = 40;
/** 同じ記事のプランを作り直さない日数 */
export const GROWTH_COOLDOWN_DAYS = 56;

export type GrowthKind = "position" | "orphan";

export interface GrowthCandidate {
  articleId: string;
  kind: GrowthKind;
  title: string;
  slug: string;
  impressions: number;
  clicks: number;
  position: number | null;
  queries: CandidateQuery[];
  /** 並べ替え用の点数(大きいほど先) */
  score: number;
}

/** 本文のリンクの形(日本語のスラッグは、そのままと %xx の両方がありうる)で、その記事へのリンクを含むか。 */
export function linksToSlug(markdown: string, slug: string): boolean {
  return markdown.includes(`/${slug}/`) || markdown.includes(`/${encodeURIComponent(slug)}/`);
}

/** 記事ごとの、ほかの記事から受けているリンクの数。 */
export function inboundLinkCounts(articles: { id: string; slug: string; contentMarkdown: string }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const target of articles) {
    counts.set(target.id, articles.filter((a) => a.id !== target.id && linksToSlug(a.contentMarkdown, target.slug)).length);
  }
  return counts;
}

/** position の候補の点数。順位が10位台前半ほど、表示が多いほど大きい(上位に上がる見込みが高い)。 */
export function positionScore(impressions: number, position: number): number {
  const weight = position <= 20 ? 1 : position <= 30 ? 0.6 : 0.3;
  return impressions * weight;
}

export function isPositionCandidate(stats: { impressions: number; position: number | null }): boolean {
  return stats.position !== null && stats.impressions >= MIN_GROWTH_IMPRESSIONS && stats.position >= GROWTH_POSITION_MIN && stats.position <= GROWTH_POSITION_MAX;
}

/** 記事ごとの、期間内の検索クエリ(表示回数の多い順に最大6件)。 */
async function loadQueries(articleId: string, start: string, end: string): Promise<CandidateQuery[]> {
  const rows = await prisma.$queryRaw<{ query: string; impressions: bigint; clicks: bigint; positionSum: number }[]>`
    SELECT "query", SUM("impressions") AS impressions, SUM("clicks") AS clicks, SUM("position" * "impressions")::float8 AS "positionSum"
    FROM "OpsQueryDaily"
    WHERE "articleId" = ${articleId} AND "date" >= ${start} AND "date" <= ${end}
    GROUP BY "query" HAVING SUM("impressions") > 0`;
  return rows
    .map((q) => {
      const impressions = Number(q.impressions);
      const clicks = Number(q.clicks);
      return { query: q.query, impressions, clicks, ctr: impressions > 0 ? clicks / impressions : 0, position: Math.round((q.positionSum / impressions) * 10) / 10 };
    })
    .sort((a, b) => b.impressions - a.impressions)
    .slice(0, 6);
}

/** プランを作る候補を、最大 limit 件返す。position を先に、残りを orphan で埋める。 */
export async function findGrowthCandidates(options: { limit: number; now?: Date }): Promise<GrowthCandidate[]> {
  const end = await latestDataDate();
  if (!end || options.limit <= 0) return [];
  const start = addDays(end, -(WINDOW_DAYS - 1));
  const cooldownSince = new Date((options.now ?? new Date()).getTime() - GROWTH_COOLDOWN_DAYS * 24 * 60 * 60 * 1000);

  const [articles, metrics, busyPlans, rewriting] = await Promise.all([
    prisma.article.findMany({ where: { status: "published" }, select: { id: true, title: true, slug: true, contentMarkdown: true } }),
    prisma.$queryRaw<{ articleId: string; impressions: bigint; clicks: bigint; positionSum: number }[]>`
      SELECT m."articleId" AS "articleId", SUM(m."gscImpressions") AS impressions, SUM(m."gscClicks") AS clicks, SUM(m."gscPositionSum")::float8 AS "positionSum"
      FROM "OpsMetricDaily" m WHERE m."date" >= ${start} AND m."date" <= ${end} AND m."articleId" IS NOT NULL GROUP BY m."articleId"`,
    prisma.opsGrowthPlan.findMany({ where: { OR: [{ status: "open" }, { createdAt: { gte: cooldownSince } }] }, select: { articleId: true } }),
    prisma.articleRewriteBackup.findMany({ select: { articleId: true } }),
  ]);
  const excluded = new Set([...busyPlans, ...rewriting].map((r) => r.articleId));
  const statsById = new Map(
    metrics.map((m) => {
      const impressions = Number(m.impressions);
      return [m.articleId, { impressions, clicks: Number(m.clicks), position: impressions > 0 ? Math.round((m.positionSum / impressions) * 10) / 10 : null }] as const;
    })
  );

  const positionPicks = articles
    .filter((a) => !excluded.has(a.id))
    .map((a) => ({ a, stats: statsById.get(a.id) ?? { impressions: 0, clicks: 0, position: null } }))
    .filter(({ stats }) => isPositionCandidate(stats))
    .sort((x, y) => positionScore(y.stats.impressions, y.stats.position as number) - positionScore(x.stats.impressions, x.stats.position as number))
    .slice(0, options.limit);

  const picked = new Set(positionPicks.map((p) => p.a.id));
  const inbound = inboundLinkCounts(articles);
  const orphanPicks = articles
    .filter((a) => !excluded.has(a.id) && !picked.has(a.id) && (inbound.get(a.id) ?? 0) === 0)
    // 表示が多い記事、新しいスラッグ順ではなく、表示のある記事を先に(見つけてもらえると効果が出やすい)
    .map((a) => ({ a, stats: statsById.get(a.id) ?? { impressions: 0, clicks: 0, position: null } }))
    .sort((x, y) => y.stats.impressions - x.stats.impressions)
    .slice(0, Math.max(0, options.limit - positionPicks.length));

  const toCandidate = async (item: { a: { id: string; title: string; slug: string }; stats: { impressions: number; clicks: number; position: number | null } }, kind: GrowthKind, score: number): Promise<GrowthCandidate> => ({
    articleId: item.a.id,
    kind,
    title: item.a.title,
    slug: item.a.slug,
    impressions: item.stats.impressions,
    clicks: item.stats.clicks,
    position: item.stats.position,
    queries: await loadQueries(item.a.id, start, end),
    score,
  });
  const result: GrowthCandidate[] = [];
  for (const p of positionPicks) result.push(await toCandidate(p, "position", positionScore(p.stats.impressions, p.stats.position as number)));
  for (const p of orphanPicks) result.push(await toCandidate(p, "orphan", p.stats.impressions));
  return result;
}

/** 管理画面で、プランの作成時と今の実績を比べるための、直近28日の実績。 */
export async function currentStats(articleId: string): Promise<{ impressions: number; clicks: number; position: number | null } | null> {
  const end = await latestDataDate();
  if (!end) return null;
  const s = await windowStats(articleId, addDays(end, -(WINDOW_DAYS - 1)), end);
  return { impressions: s.impressions, clicks: s.clicks, position: s.position };
}

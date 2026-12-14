import { prisma } from "@/lib/prisma";
import { addDays } from "../dates";
import { latestDataDate, windowStats } from "./metrics";
import { expectedCtr } from "./stats";

// 変更案を作る記事(候補)を探して、見込みの大きい順に並べる。
// 狙うのは「検索結果に出ているのに、順位のわりにクリックされていない」記事 = タイトル・説明文の改善で、クリックを取り戻せる可能性が高いもの。
//   見込みのクリック数 = 表示回数 × (その順位の期待CTR − 実際のCTR) × 0.5(取り戻せるのは、差の半分と見積もる)

export const WINDOW_DAYS = 28;
/** 候補にする最低の表示回数(28日) */
export const MIN_IMPRESSIONS = 200;
/** 実際のCTRが、期待CTRのこの割合に届いていない記事だけ候補にする */
export const UNDERPERFORM_RATIO = 0.7;
/** 見込みのクリック数(28日)がこれ未満なら、手間に見合わないので候補にしない */
export const MIN_OPPORTUNITY = 3;
/** 平均順位がこれより下の記事は、タイトルより先に中身の問題なので対象外 */
export const MAX_POSITION = 20;
/** 案を作ってから、同じ記事の案を作り直さない日数 */
export const COOLDOWN_DAYS = 28;
const RECOVERABLE_SHARE = 0.5;

export interface CandidateQuery {
  query: string;
  impressions: number;
  clicks: number;
  ctr: number;
  position: number;
}

export interface Candidate {
  articleId: string;
  title: string;
  slug: string;
  metaTitle: string;
  metaDescription: string;
  excerpt: string;
  impressions: number;
  clicks: number;
  ctr: number;
  position: number;
  expectedCtr: number;
  /** 見込みのクリック数(28日) */
  opportunity: number;
  queries: CandidateQuery[];
}

/** 順位・表示・クリックから、見込みを計算する(候補にならなければ null)。 */
export function scoreCandidate(stats: { impressions: number; clicks: number; position: number }): { ctr: number; expected: number; opportunity: number } | null {
  if (stats.impressions < MIN_IMPRESSIONS || stats.position > MAX_POSITION) return null;
  const ctr = stats.clicks / stats.impressions;
  const expected = expectedCtr(stats.position);
  if (ctr >= expected * UNDERPERFORM_RATIO) return null;
  const opportunity = stats.impressions * (expected - ctr) * RECOVERABLE_SHARE;
  return opportunity >= MIN_OPPORTUNITY ? { ctr, expected, opportunity: Math.round(opportunity * 10) / 10 } : null;
}

/** 見込みの大きい順に、案を作る候補を最大 limit 件返す。取り込み済みのデータが無ければ空。 */
export async function findCandidates(options: { limit: number; now?: Date }): Promise<Candidate[]> {
  const end = await latestDataDate();
  if (!end) return [];
  const start = addDays(end, -(WINDOW_DAYS - 1));
  const cooldownSince = new Date((options.now ?? new Date()).getTime() - COOLDOWN_DAYS * 24 * 60 * 60 * 1000);

  const rows = await prisma.$queryRaw<{ articleId: string; impressions: bigint; clicks: bigint; positionSum: number }[]>`
    SELECT m."articleId" AS "articleId", SUM(m."gscImpressions") AS impressions, SUM(m."gscClicks") AS clicks, SUM(m."gscPositionSum")::float8 AS "positionSum"
    FROM "OpsMetricDaily" m JOIN "Article" a ON a."id" = m."articleId"
    WHERE m."date" >= ${start} AND m."date" <= ${end} AND a."status" = 'published'
    GROUP BY m."articleId" HAVING SUM(m."gscImpressions") >= ${MIN_IMPRESSIONS}`;

  const scored = rows
    .map((r) => {
      const impressions = Number(r.impressions);
      const clicks = Number(r.clicks);
      const position = impressions > 0 ? r.positionSum / impressions : 0;
      const score = scoreCandidate({ impressions, clicks, position });
      return score ? { articleId: r.articleId, impressions, clicks, position, ...score } : null;
    })
    .filter((r): r is NonNullable<typeof r> => r !== null)
    .sort((a, b) => b.opportunity - a.opportunity);
  if (scored.length === 0) return [];

  // すでに処理中の案(承認待ち・変更済みで評価中・シャドーで記録済み)がある記事と、最近案を作った記事、未確定のリライトがある記事は除く
  const ids = scored.map((s) => s.articleId);
  const [busy, recent, rewriting, articles] = await Promise.all([
    prisma.opsProposal.findMany({ where: { articleId: { in: ids }, status: { in: ["shadow", "pending", "applied"] } }, select: { articleId: true } }),
    prisma.opsProposal.findMany({ where: { articleId: { in: ids }, createdAt: { gte: cooldownSince } }, select: { articleId: true } }),
    prisma.articleRewriteBackup.findMany({ where: { articleId: { in: ids } }, select: { articleId: true } }),
    prisma.article.findMany({ where: { id: { in: ids } }, select: { id: true, title: true, slug: true, metaTitle: true, metaDescription: true, excerpt: true } }),
  ]);
  const excluded = new Set([...busy, ...recent, ...rewriting].map((r) => r.articleId));
  const articleById = new Map(articles.map((a) => [a.id, a]));
  const picked = scored.filter((s) => !excluded.has(s.articleId) && articleById.has(s.articleId)).slice(0, options.limit);
  if (picked.length === 0) return [];

  const queriesByArticle = await loadQueries(picked.map((p) => p.articleId), start, end);

  return picked.map((p) => {
    const a = articleById.get(p.articleId)!;
    const queries = queriesByArticle.get(p.articleId) ?? [];
    return {
      articleId: p.articleId,
      title: a.title,
      slug: a.slug,
      metaTitle: a.metaTitle,
      metaDescription: a.metaDescription,
      excerpt: a.excerpt,
      impressions: p.impressions,
      clicks: p.clicks,
      ctr: p.ctr,
      position: Math.round(p.position * 10) / 10,
      expectedCtr: p.expected,
      opportunity: p.opportunity,
      queries,
    };
  });
}

/** 記事ごとの、期間内の検索クエリ(表示回数の多い順に最大8件)。 */
async function loadQueries(articleIds: string[], start: string, end: string): Promise<Map<string, CandidateQuery[]>> {
  const queryRows = await prisma.$queryRaw<{ articleId: string; query: string; impressions: bigint; clicks: bigint; positionSum: number }[]>`
    SELECT "articleId", "query", SUM("impressions") AS impressions, SUM("clicks") AS clicks, SUM("position" * "impressions")::float8 AS "positionSum"
    FROM "OpsQueryDaily"
    WHERE "articleId" = ANY(${articleIds}) AND "date" >= ${start} AND "date" <= ${end}
    GROUP BY "articleId", "query" HAVING SUM("impressions") > 0`;
  const queriesByArticle = new Map<string, CandidateQuery[]>();
  for (const q of queryRows) {
    const impressions = Number(q.impressions);
    const clicks = Number(q.clicks);
    const list = queriesByArticle.get(q.articleId) ?? [];
    list.push({ query: q.query, impressions, clicks, ctr: impressions > 0 ? clicks / impressions : 0, position: q.positionSum / impressions });
    queriesByArticle.set(q.articleId, list);
  }
  for (const [id, list] of queriesByArticle) queriesByArticle.set(id, list.sort((x, y) => y.impressions - x.impressions).slice(0, 8));
  return queriesByArticle;
}

/**
 * 1つの記事の、直近28日の実績から候補の形を作る(チャットなどから、記事を指定して案を作るとき用)。
 * 候補の条件(表示回数・CTRなど)は見ない。実績が無ければ、表示・クリックは0、クエリは空。
 */
export async function candidateForArticle(articleId: string): Promise<Candidate | null> {
  const article = await prisma.article.findUnique({ where: { id: articleId }, select: { id: true, title: true, slug: true, metaTitle: true, metaDescription: true, excerpt: true } });
  if (!article) return null;
  const end = await latestDataDate();
  const start = end ? addDays(end, -(WINDOW_DAYS - 1)) : null;
  const stats = end && start ? await windowStats(articleId, start, end) : null;
  const position = stats?.position ?? 0;
  const queries = end && start ? ((await loadQueries([articleId], start, end)).get(articleId) ?? []) : [];
  const impressions = stats?.impressions ?? 0;
  const clicks = stats?.clicks ?? 0;
  const expected = position > 0 ? expectedCtr(position) : 0;
  return {
    articleId,
    title: article.title,
    slug: article.slug,
    metaTitle: article.metaTitle,
    metaDescription: article.metaDescription,
    excerpt: article.excerpt,
    impressions,
    clicks,
    ctr: impressions > 0 ? clicks / impressions : 0,
    position: Math.round(position * 10) / 10,
    expectedCtr: expected,
    opportunity: Math.max(0, Math.round(impressions * (expected - (impressions > 0 ? clicks / impressions : 0)) * RECOVERABLE_SHARE * 10) / 10),
    queries,
  };
}

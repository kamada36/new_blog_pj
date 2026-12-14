import { prisma } from "@/lib/prisma";
import { loadOptimizeSettings, type OptimizeSettings } from "./settings";

// 管理画面の「運用」ページと、Discordの週次レポートに出す、最適化の状況。

export interface ProposalRow {
  id: string;
  articleId: string;
  title: string;
  slug: string;
  status: string;
  changesTitle: boolean;
  changesDescription: boolean;
  beforeMetaTitle: string;
  afterMetaTitle: string;
  beforeMetaDescription: string;
  afterMetaDescription: string;
  appliedBy: string | null;
  createdAt: Date;
  appliedAt: Date | null;
  evaluateAfter: string | null;
  extensions: number;
  /** 見込みのクリック数(28日)・主なクエリなどの根拠 */
  opportunity: number | null;
  queries: { query: string; impressions: number; position: number }[];
  evaluation: { verdict?: string; reason?: string; before?: { impressions: number; clicks: number; ctr: number; position: number | null }; after?: { impressions: number; clicks: number; ctr: number; position: number | null }; note?: string } | null;
}

export interface OptimizeOverview {
  settings: OptimizeSettings;
  /** シャドーモードの開始から何日目か(1から) */
  shadowDay: number;
  usedThisWeek: number;
  proposals: ProposalRow[];
  /** 直近7日の動き(週次レポート用) */
  week: { created: number; applied: number; pending: number; shadow: number; evaluated: number; improved: number; worse: number; reverted: number };
}

const DAY_MS = 24 * 60 * 60 * 1000;

export async function loadOptimizeOverview(now: Date = new Date(), limit = 30): Promise<OptimizeOverview> {
  const settings = await loadOptimizeSettings();
  const since = new Date(now.getTime() - 7 * DAY_MS);
  const [rows, usedThisWeek, weekRows, pending, shadow] = await Promise.all([
    prisma.opsProposal.findMany({ where: { status: { not: "nochange" } }, orderBy: { createdAt: "desc" }, take: limit, include: { article: { select: { title: true, slug: true } } } }),
    prisma.opsProposal.count({ where: { createdAt: { gte: since }, status: { not: "nochange" } } }),
    prisma.opsProposal.findMany({ where: { OR: [{ createdAt: { gte: since } }, { evaluatedAt: { gte: since } }, { appliedAt: { gte: since } }] }, select: { status: true, createdAt: true, appliedAt: true, evaluatedAt: true, evaluation: true } }),
    prisma.opsProposal.count({ where: { status: "pending" } }),
    prisma.opsProposal.count({ where: { status: "shadow" } }),
  ]);

  const proposals: ProposalRow[] = rows.map((r) => {
    const reason = (r.reason ?? {}) as { opportunity?: number; queries?: { query: string; impressions: number; position: number }[] };
    return {
      id: r.id,
      articleId: r.articleId,
      title: r.article.title,
      slug: r.article.slug,
      status: r.status,
      changesTitle: r.changesTitle,
      changesDescription: r.changesDescription,
      beforeMetaTitle: r.beforeMetaTitle,
      afterMetaTitle: r.afterMetaTitle,
      beforeMetaDescription: r.beforeMetaDescription,
      afterMetaDescription: r.afterMetaDescription,
      appliedBy: r.appliedBy,
      createdAt: r.createdAt,
      appliedAt: r.appliedAt,
      evaluateAfter: r.evaluateAfter,
      extensions: r.extensions,
      opportunity: typeof reason.opportunity === "number" ? reason.opportunity : null,
      queries: Array.isArray(reason.queries) ? reason.queries.slice(0, 3) : [],
      evaluation: (r.evaluation ?? null) as ProposalRow["evaluation"],
    };
  });

  const evaluatedThisWeek = weekRows.filter((r) => r.evaluatedAt && r.evaluatedAt >= since && (r.status === "kept" || r.status === "reverted"));
  const verdictOf = (e: unknown) => (e as { verdict?: string } | null)?.verdict;
  const week = {
    created: weekRows.filter((r) => r.createdAt >= since && r.status !== "nochange").length,
    applied: weekRows.filter((r) => r.appliedAt && r.appliedAt >= since).length,
    pending,
    shadow,
    evaluated: evaluatedThisWeek.length,
    improved: evaluatedThisWeek.filter((r) => verdictOf(r.evaluation) === "improved").length,
    worse: evaluatedThisWeek.filter((r) => verdictOf(r.evaluation) === "worse").length,
    reverted: evaluatedThisWeek.filter((r) => r.status === "reverted").length,
  };

  const shadowDay = Math.max(1, Math.floor((now.getTime() - settings.shadowStartedAt.getTime()) / DAY_MS) + 1);
  return { settings, shadowDay, usedThisWeek, proposals, week };
}

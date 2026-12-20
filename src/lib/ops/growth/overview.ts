import { prisma } from "@/lib/prisma";
import { currentStats, type GrowthKind } from "./candidates";
import type { GrowthPlan } from "./generate";
import { loadEffectContext, measurePlan, summarizeEffects, type EffectResult, type EffectSummary } from "./effect";
import { getGrowthWeeklyCount } from "./run";

// 管理画面の「運用」ページに出す、成長のための改善プランの一覧。

export interface GrowthRow {
  id: string;
  articleId: string;
  title: string;
  slug: string;
  kind: GrowthKind;
  status: string;
  plan: GrowthPlan;
  createdAt: Date;
  resolvedAt: Date | null;
  /** 作成時の直前28日の実績と、狙うクエリ */
  baseline: { impressions: number; clicks: number; position: number | null; queries: { query: string; impressions: number; position: number }[] };
  /** 今(直近28日)の実績(取り込み済みのデータが無ければ null) */
  current: { impressions: number; clicks: number; position: number | null } | null;
  /** 効果測定(反映した編集が無ければ null) */
  effect: EffectResult | null;
}

export interface GrowthOverview {
  weeklyCount: number;
  usedThisWeek: number;
  open: number;
  rows: GrowthRow[];
  /** 効果測定のまとめ(反映したプランが対象) */
  effects: EffectSummary;
}

function parseBaseline(value: unknown): GrowthRow["baseline"] {
  const v = (value ?? {}) as Partial<GrowthRow["baseline"]>;
  return { impressions: Number(v.impressions ?? 0), clicks: Number(v.clicks ?? 0), position: typeof v.position === "number" ? v.position : null, queries: Array.isArray(v.queries) ? v.queries : [] };
}

export async function loadGrowthOverview(now: Date = new Date(), limit = 30): Promise<GrowthOverview> {
  const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const [weeklyCount, usedThisWeek, open, plans] = await Promise.all([
    getGrowthWeeklyCount(),
    prisma.opsGrowthPlan.count({ where: { createdAt: { gte: since } } }),
    prisma.opsGrowthPlan.count({ where: { status: "open" } }),
    // 対応待ちを先に、そのあとは新しい順
    prisma.opsGrowthPlan.findMany({ orderBy: [{ createdAt: "desc" }], take: limit, include: { article: { select: { title: true, slug: true } } } }),
  ]);
  const sorted = [...plans].sort((a, b) => (a.status === "open" ? 0 : 1) - (b.status === "open" ? 0 : 1));
  const effectContext = await loadEffectContext();
  const rows: GrowthRow[] = [];
  for (const p of sorted) {
    rows.push({
      id: p.id,
      articleId: p.articleId,
      title: p.article.title,
      slug: p.article.slug,
      kind: p.kind === "orphan" ? "orphan" : "position",
      status: p.status,
      plan: p.plan as unknown as GrowthPlan,
      createdAt: p.createdAt,
      resolvedAt: p.resolvedAt,
      baseline: parseBaseline(p.baseline),
      current: await currentStats(p.articleId),
      effect: await measurePlan({ articleId: p.articleId, plan: p.plan as unknown as GrowthPlan }, effectContext),
    });
  }
  return { weeklyCount, usedThisWeek, open, rows, effects: summarizeEffects(rows.map((r) => r.effect)) };
}

/** プランを「見送り」にする。対応待ちのものだけ(反映した編集は、そのまま残る。戻すときは、先に「元に戻す」)。 */
export async function dismissGrowthPlan(id: string): Promise<boolean> {
  const res = await prisma.opsGrowthPlan.updateMany({ where: { id, status: "open" }, data: { status: "dismissed", resolvedAt: new Date() } });
  return res.count > 0;
}

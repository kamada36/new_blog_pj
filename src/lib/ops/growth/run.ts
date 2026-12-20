import type { Prisma } from "@/generated/prisma/client";
import { AiConfigError, describeAiError } from "@/lib/ai/provider";
import { prisma } from "@/lib/prisma";
import { addDays, jstTodayKey } from "../dates";
import { latestDataDate } from "../optimize/metrics";
import type { GenerateText } from "../optimize/generate";
import { defaultGenerate } from "../optimize/propose";
import { MAX_DATA_AGE_DAYS } from "../optimize/run";
import { findGrowthCandidates, type GrowthKind } from "./candidates";
import { generateGrowthPlan, pickSiblings } from "./generate";

// 取り込みのあとに行う、成長のための改善プランの作成。記事は変えない(プランを記録するだけ)ので、動作モードに関わらず動く。
// 1週間(直近7日)に作る数の上限(growthWeeklyCount。0なら作らない)の残りの範囲で、候補を作る。
// 一時停止中、または取り込み済みのデータが古いときは、何もしない。

export const MIN_GROWTH_COUNT = 0;
export const MAX_GROWTH_COUNT = 10;
/** 1回の実行で、AIを呼ぶ最大の回数 */
export const MAX_GROWTH_PER_RUN = 3;

export async function getGrowthWeeklyCount(): Promise<number> {
  const row = await prisma.opsSetting.findUnique({ where: { id: "default" }, select: { growthWeeklyCount: true } });
  return row?.growthWeeklyCount ?? 3;
}

export function validateGrowthWeeklyCount(count: number): string | null {
  return Number.isInteger(count) && count >= MIN_GROWTH_COUNT && count <= MAX_GROWTH_COUNT ? null : `1週間に作る数は、${MIN_GROWTH_COUNT}〜${MAX_GROWTH_COUNT}で指定してください(0なら作りません)。`;
}

export async function saveGrowthWeeklyCount(count: number): Promise<void> {
  await prisma.opsSetting.upsert({ where: { id: "default" }, update: { growthWeeklyCount: count }, create: { id: "default", growthWeeklyCount: count } });
}

export interface GrowthBrief {
  id: string;
  articleId: string;
  title: string;
  kind: GrowthKind;
}

export interface GrowthSummary {
  status: "ok" | "skipped" | "error";
  reason?: string;
  created: GrowthBrief[];
  errors: string[];
}

export async function runGrowthStep(options: { now?: Date; generate?: GenerateText; heartbeat?: () => Promise<unknown> } = {}): Promise<GrowthSummary> {
  const now = options.now ?? new Date();
  const summary: GrowthSummary = { status: "ok", created: [], errors: [] };

  const setting = await prisma.opsSetting.findUnique({ where: { id: "default" }, select: { paused: true, growthWeeklyCount: true } });
  if (setting?.paused) return { ...summary, status: "skipped", reason: "一時停止中のため、作成しませんでした。" };
  const weekly = setting?.growthWeeklyCount ?? 3;
  if (weekly <= 0) return { ...summary, status: "skipped", reason: "成長のための改善プランの作成は、オフです。" };
  const latest = await latestDataDate();
  if (!latest) return { ...summary, status: "skipped", reason: "取り込み済みのデータがありません。" };
  if (latest < addDays(jstTodayKey(now), -MAX_DATA_AGE_DAYS)) return { ...summary, status: "skipped", reason: `最新のデータが古い(${latest})ため、作成しませんでした。` };

  const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const used = await prisma.opsGrowthPlan.count({ where: { createdAt: { gte: since } } });
  const remaining = Math.min(weekly - used, MAX_GROWTH_PER_RUN);
  if (remaining <= 0) return { ...summary, reason: `直近7日の上限(${weekly}件)に達しているため、新しいプランは作っていません。` };

  const candidates = await findGrowthCandidates({ limit: remaining, now });
  if (candidates.length === 0) return { ...summary, reason: "プランを作る対象の記事はありませんでした。" };

  const injected = options.generate;
  const defaults = injected ? null : defaultGenerate();
  const generate = injected ?? defaults!.generate;
  const modelId = defaults?.modelId ?? "test";

  const articles = await prisma.article.findMany({
    where: { status: "published" },
    select: { id: true, slug: true, title: true, contentMarkdown: true, categoryId: true, tags: { select: { id: true } } },
  });
  const all = articles.map((a) => ({ id: a.id, slug: a.slug, title: a.title, contentMarkdown: a.contentMarkdown, categoryId: a.categoryId, tagIds: a.tags.map((t) => t.id) }));

  for (const candidate of candidates) {
    await options.heartbeat?.();
    try {
      const article = all.find((a) => a.id === candidate.articleId);
      if (!article) continue;
      const plan = await generateGrowthPlan(candidate, article.contentMarkdown, pickSiblings(article, all), generate);
      const row = await prisma.opsGrowthPlan.create({
        data: {
          articleId: candidate.articleId,
          kind: candidate.kind,
          plan: plan as unknown as Prisma.InputJsonValue,
          baseline: { impressions: candidate.impressions, clicks: candidate.clicks, position: candidate.position, queries: candidate.queries.slice(0, 5) } as unknown as Prisma.InputJsonValue,
          model: modelId,
        },
        select: { id: true },
      });
      summary.created.push({ id: row.id, articleId: candidate.articleId, title: candidate.title, kind: candidate.kind });
    } catch (error) {
      if (error instanceof AiConfigError) {
        summary.errors.push(error.message);
        break;
      }
      summary.errors.push(`「${candidate.title}」のプランを作れませんでした(${describeAiError(error, modelId)})。`);
    }
  }
  if (summary.errors.length > 0 && summary.created.length === 0) summary.status = "error";
  return summary;
}

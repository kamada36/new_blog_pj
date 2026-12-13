import type { Prisma } from "@/generated/prisma/client";
import { AiConfigError, describeAiError, generateShortText } from "@/lib/ai/provider";
import { DEFAULT_REWRITE_MODEL } from "@/lib/ai/models";
import { prisma } from "@/lib/prisma";
import { addDays, jstTodayKey } from "../dates";
import { applyProposal } from "./apply";
import { findCandidates, type Candidate } from "./candidates";
import { evaluateDueProposals, type EvaluationBrief } from "./evaluate";
import { generateProposal, type GenerateText } from "./generate";
import { latestDataDate } from "./metrics";
import { loadOptimizeSettings, type OptimizeMode } from "./settings";

// 取り込みのあとに行う、タイトル・メタディスクリプションの最適化の1回分。
//   1. 評価の時期が来た変更を評価する(はっきり悪化していれば、元に戻す)
//   2. 1週間の上限の残りの範囲で、見込みの大きい記事に、変更案を作る
//        シャドー: 案を記録するだけ / 承認制: 承認待ちにする / 自動: そのまま変更する
// 一時停止中、または取り込み済みのデータが古いときは、何も変えない。

/** 1回の実行で、AIを呼ぶ最大の回数(候補の数) */
export const MAX_GENERATIONS_PER_RUN = 4;
/** 取り込み済みの最新データが、これより古い日数なら、判断の材料にしない */
export const MAX_DATA_AGE_DAYS = 5;

export interface ProposalBrief {
  id: string;
  articleId: string;
  title: string;
  slug: string;
  /** shadow | pending | applied | nochange */
  status: string;
  changesTitle: boolean;
  changesDescription: boolean;
  beforeTitle: string;
  afterTitle: string;
  opportunity: number;
}

export interface OptimizeSummary {
  status: "ok" | "skipped" | "error";
  reason?: string;
  mode: OptimizeMode;
  evaluated: EvaluationBrief[];
  /** 今回作った案(自動モードで変更したものは、status が applied) */
  created: ProposalBrief[];
  /** 途中で起きた失敗(1つの記事の失敗では、全体を止めない) */
  errors: string[];
}

export interface OptimizeOptions {
  now?: Date;
  /** AIの呼び出し(テストでは差し替える) */
  generate?: GenerateText;
  /** 長い処理の途中で、実行が生きていることを記録する */
  heartbeat?: () => Promise<unknown>;
}

function defaultGenerate(): { generate: GenerateText; modelId: string } {
  const modelId = process.env.OPS_OPTIMIZE_MODEL?.trim() || DEFAULT_REWRITE_MODEL;
  return { modelId, generate: (system, prompt) => generateShortText(modelId, system, prompt) };
}

function brief(candidate: Candidate, row: { id: string; status: string; changesTitle: boolean; changesDescription: boolean; afterMetaTitle: string }): ProposalBrief {
  return {
    id: row.id,
    articleId: candidate.articleId,
    title: candidate.title,
    slug: candidate.slug,
    status: row.status,
    changesTitle: row.changesTitle,
    changesDescription: row.changesDescription,
    beforeTitle: candidate.metaTitle || candidate.title,
    afterTitle: row.afterMetaTitle || candidate.metaTitle || candidate.title,
    opportunity: candidate.opportunity,
  };
}

export async function runOptimizeStep(options: OptimizeOptions = {}): Promise<OptimizeSummary> {
  const now = options.now ?? new Date();
  const settings = await loadOptimizeSettings();
  const summary: OptimizeSummary = { status: "ok", mode: settings.mode, evaluated: [], created: [], errors: [] };

  if (settings.paused) return { ...summary, status: "skipped", reason: "一時停止中のため、何も変更していません。" };
  const latest = await latestDataDate();
  if (!latest) return { ...summary, status: "skipped", reason: "取り込み済みのデータがありません。" };
  if (latest < addDays(jstTodayKey(now), -MAX_DATA_AGE_DAYS)) return { ...summary, status: "skipped", reason: `最新のデータが古い(${latest})ため、何も変更していません。` };

  // 1. 評価
  try {
    summary.evaluated = await evaluateDueProposals({ now, revertEnabled: true });
  } catch (error) {
    summary.errors.push(`評価に失敗しました(${error instanceof Error ? error.message : String(error)})。`);
  }
  await options.heartbeat?.();

  // 2. 変更案の作成
  const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const usedThisWeek = await prisma.opsProposal.count({ where: { createdAt: { gte: since }, status: { not: "nochange" } } });
  const remaining = settings.weeklyCap - usedThisWeek;
  if (remaining <= 0) return { ...summary, reason: `直近7日の上限(${settings.weeklyCap}件)に達しているため、新しい案は作っていません。` };

  const candidates = await findCandidates({ limit: MAX_GENERATIONS_PER_RUN, now });
  if (candidates.length === 0) return { ...summary, reason: "案を作る対象の記事はありませんでした。" };

  const injected = options.generate;
  const defaults = injected ? null : defaultGenerate();
  const generate = injected ?? defaults!.generate;
  const modelId = defaults?.modelId ?? "test";

  let made = 0;
  for (const candidate of candidates) {
    if (made >= remaining) break;
    await options.heartbeat?.();
    try {
      const article = await prisma.article.findUnique({ where: { id: candidate.articleId }, select: { contentMarkdown: true } });
      if (!article) continue;
      const { decision, suggestions } = await generateProposal(candidate, article.contentMarkdown, generate);
      const changesTitle = decision.title?.applied === true;
      const changesDescription = decision.description?.applied === true;
      const changed = changesTitle || changesDescription;
      const status = !changed ? "nochange" : settings.mode === "shadow" ? "shadow" : "pending";

      const row = await prisma.opsProposal.create({
        data: {
          articleId: candidate.articleId,
          status,
          beforeMetaTitle: candidate.metaTitle,
          beforeMetaDescription: candidate.metaDescription,
          afterMetaTitle: decision.title?.after ?? candidate.metaTitle,
          afterMetaDescription: decision.description?.after ?? candidate.metaDescription,
          changesTitle,
          changesDescription,
          model: modelId,
          reason: {
            opportunity: candidate.opportunity,
            impressions: candidate.impressions,
            clicks: candidate.clicks,
            ctr: candidate.ctr,
            expectedCtr: candidate.expectedCtr,
            position: candidate.position,
            queries: candidate.queries.slice(0, 5),
            title: decision.title ? { reason: decision.title.reason, candidates: decision.title.candidates.slice(0, 5) } : null,
            description: decision.description ? { reason: decision.description.reason, candidates: decision.description.candidates.slice(0, 5) } : null,
            suggestions,
          } as unknown as Prisma.InputJsonValue,
        },
      });
      if (changed) made++;

      let finalStatus = status;
      if (changed && settings.mode === "auto") {
        const applied = await applyProposal(row.id, "auto", now);
        if (applied.ok) finalStatus = "applied";
        else summary.errors.push(`「${candidate.title}」を自動で変更できませんでした(${applied.error})。`);
      }
      summary.created.push(brief(candidate, { ...row, status: finalStatus }));
    } catch (error) {
      if (error instanceof AiConfigError) {
        summary.errors.push(error.message);
        break; // APIキーが無ければ、他の候補でも失敗する
      }
      summary.errors.push(`「${candidate.title}」の案を作れませんでした(${describeAiError(error, modelId)})。`);
    }
  }
  if (summary.errors.length > 0 && summary.created.length === 0) summary.status = "error";
  return summary;
}

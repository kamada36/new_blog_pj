import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { addDays, jstTodayKey } from "../dates";
import { revertProposal } from "./apply";
import { latestDataDate, windowStats } from "./metrics";
import { judge, type Verdict } from "./stats";

// 変更した案の評価。変更前の28日と、変更後(4日目から、変更の約1か月後まで)を比べる。
//   - 変更の直後は、Googleが新しいタイトルを表示に取り込むまでの時間があるため、変更後の最初の3日は、比べる期間に入れない。
//   - 表示回数が足りなければ、14日だけ待って、もう一度見る(1回だけ)。それでも足りなければ、そのまま残す。
//   - はっきり悪化したとき(stats.ts の judge)だけ、変更前の値へ自動で戻す。

export const BEFORE_DAYS = 28;
export const AFTER_START_OFFSET = 4;
export const EXTENSION_DAYS = 14;
export const MAX_EXTENSIONS = 1;

export interface EvaluationBrief {
  id: string;
  articleId: string;
  title: string;
  slug: string;
  verdict: Verdict;
  reason: string;
  /** 元に戻した */
  reverted: boolean;
  /** 表示回数が足りず、評価を延ばした */
  extended: boolean;
}

/** 評価の時期が来た「変更済み」の案を評価する。 */
export async function evaluateDueProposals(options: { now?: Date; revertEnabled: boolean }): Promise<EvaluationBrief[]> {
  const latest = await latestDataDate();
  if (!latest) return [];
  const due = await prisma.opsProposal.findMany({
    where: { status: "applied", evaluateAfter: { not: null, lte: latest } },
    include: { article: { select: { title: true, slug: true } } },
    orderBy: { appliedAt: "asc" },
  });

  const results: EvaluationBrief[] = [];
  for (const p of due) {
    if (!p.appliedAt || !p.evaluateAfter) continue;
    const applied = jstTodayKey(p.appliedAt);
    const before = await windowStats(p.articleId, addDays(applied, -BEFORE_DAYS), addDays(applied, -1));
    const after = await windowStats(p.articleId, addDays(applied, AFTER_START_OFFSET), p.evaluateAfter);
    const j = judge(before, after);
    const brief = { id: p.id, articleId: p.articleId, title: p.article.title, slug: p.article.slug, verdict: j.verdict, reason: j.reason };
    const evaluation = { ...j, before, after, evaluatedOn: jstTodayKey(options.now ?? new Date()) };

    if (j.verdict === "inconclusive" && p.extensions < MAX_EXTENSIONS) {
      await prisma.opsProposal.update({ where: { id: p.id }, data: { extensions: p.extensions + 1, evaluateAfter: addDays(p.evaluateAfter, EXTENSION_DAYS), evaluation: evaluation as unknown as Prisma.InputJsonValue } });
      results.push({ ...brief, reverted: false, extended: true });
      continue;
    }

    if (j.verdict === "worse" && options.revertEnabled) {
      const reverted = await revertProposal(p.id, { ...evaluation, reverted: true } as unknown as Prisma.InputJsonValue, options.now);
      if (reverted.ok) {
        results.push({ ...brief, reverted: true, extended: false });
        continue;
      }
      // 変更後に記事が編集されていて、戻せない: 残して、理由を記録する
      const note = { ...evaluation, reverted: false, note: reverted.error };
      await prisma.opsProposal.update({ where: { id: p.id }, data: { status: "kept", evaluatedAt: options.now ?? new Date(), evaluation: note as unknown as Prisma.InputJsonValue } });
      results.push({ ...brief, reason: `${j.reason}(ただし、${reverted.error})`, reverted: false, extended: false });
      continue;
    }

    await prisma.opsProposal.update({ where: { id: p.id }, data: { status: "kept", evaluatedAt: options.now ?? new Date(), evaluation: { ...evaluation, reverted: false } as unknown as Prisma.InputJsonValue } });
    results.push({ ...brief, reverted: false, extended: false });
  }
  return results;
}

import { revalidatePath } from "next/cache";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { contentPath } from "@/lib/slug";
import { applyOp, undoOp, type GrowthOp } from "./edits";
import type { GrowthPlan } from "./generate";

// 改善プランの編集案を、記事の本文へ反映する・元に戻す。
// 反映は、いまの本文に対して、1件ずつやり直して行う(プランを作ったあとに本文が変わっていても、場所が見つかれば反映できる)。
// 見つからないとき・同じ内容がすでにあるときは、その編集だけ「反映できなかった」にして、ほかは続ける。
// 元に戻すのは、反映した内容が本文にそのまま残っているときだけ(その後の編集を消さない)。

export interface GrowthApplyResult {
  applied: number;
  skipped: { id: string; reason: string }[];
  /** 本文を変えた記事のスラッグ(公開ページのキャッシュ更新用) */
  changedSlugs: string[];
}

export function refreshPages(slugs: string[]): void {
  for (const slug of slugs) {
    try {
      revalidatePath(contentPath(slug));
    } catch {
      // スクリプトなど、Next.jsのリクエストの外では更新できない(その場合は、最長5分後に反映される)
    }
  }
}

async function loadPlan(planId: string): Promise<{ plan: GrowthPlan; status: string } | null> {
  const row = await prisma.opsGrowthPlan.findUnique({ where: { id: planId }, select: { plan: true, status: true } });
  return row ? { plan: row.plan as unknown as GrowthPlan, status: row.status } : null;
}

async function savePlan(planId: string, plan: GrowthPlan): Promise<void> {
  const open = plan.ops.some((o) => o.state === "pending");
  const anyApplied = plan.ops.some((o) => o.state === "applied");
  await prisma.opsGrowthPlan.update({
    where: { id: planId },
    data: { plan: plan as unknown as Prisma.InputJsonValue, ...(open ? {} : { status: anyApplied ? "done" : "dismissed", resolvedAt: new Date() }) },
  });
}

/** 記事の本文を、読んだ時点の内容と同じときだけ書き換える(読んだあとに、ほかで編集されていたら、書かない)。 */
async function writeBody(articleId: string, before: string, after: string): Promise<boolean> {
  const res = await prisma.article.updateMany({ where: { id: articleId, contentMarkdown: before }, data: { contentMarkdown: after } });
  return res.count === 1;
}

export async function applyGrowthOps(planId: string, opIds: string[], now: Date = new Date()): Promise<GrowthApplyResult | { error: string }> {
  const loaded = await loadPlan(planId);
  if (!loaded) return { error: "プランが見つかりません。" };
  if (loaded.status === "dismissed") return { error: "見送りにしたプランは、反映できません。" };
  const { plan } = loaded;
  const result: GrowthApplyResult = { applied: 0, skipped: [], changedSlugs: [] };

  for (const op of plan.ops) {
    if (!opIds.includes(op.id) || op.state !== "pending") continue;
    const article = await prisma.article.findUnique({ where: { id: op.articleId }, select: { contentMarkdown: true, slug: true } });
    if (!article) {
      op.state = "skipped";
      op.note = "記事が見つかりません。";
      result.skipped.push({ id: op.id, reason: op.note });
      continue;
    }
    const edited = applyOp(article.contentMarkdown, op);
    if (!edited.ok) {
      op.state = "skipped";
      op.note = edited.reason;
      result.skipped.push({ id: op.id, reason: edited.reason });
      continue;
    }
    if (!(await writeBody(op.articleId, article.contentMarkdown, edited.markdown))) {
      op.note = "反映の直前に、記事が編集されたため、反映しませんでした(もう一度お試しください)。";
      result.skipped.push({ id: op.id, reason: op.note });
      continue;
    }
    op.state = "applied";
    op.appliedAt = now.toISOString();
    delete op.note;
    result.applied++;
    if (!result.changedSlugs.includes(article.slug)) result.changedSlugs.push(article.slug);
  }
  await savePlan(planId, plan);
  refreshPages(result.changedSlugs);
  return result;
}

export async function revertGrowthOps(planId: string, opIds: string[]): Promise<GrowthApplyResult | { error: string }> {
  const loaded = await loadPlan(planId);
  if (!loaded) return { error: "プランが見つかりません。" };
  const { plan } = loaded;
  const result: GrowthApplyResult = { applied: 0, skipped: [], changedSlugs: [] };

  for (const op of plan.ops) {
    if (!opIds.includes(op.id) || op.state !== "applied") continue;
    const article = await prisma.article.findUnique({ where: { id: op.articleId }, select: { contentMarkdown: true, slug: true } });
    const undone = article ? undoOp(article.contentMarkdown, op) : ({ ok: false, reason: "記事が見つかりません。" } as const);
    if (!article || !undone.ok) {
      const reason = undone.ok ? "記事が見つかりません。" : undone.reason;
      op.note = reason;
      result.skipped.push({ id: op.id, reason });
      continue;
    }
    if (!(await writeBody(op.articleId, article.contentMarkdown, undone.markdown))) {
      op.note = "元に戻す直前に、記事が編集されたため、戻しませんでした(もう一度お試しください)。";
      result.skipped.push({ id: op.id, reason: op.note });
      continue;
    }
    op.state = "reverted";
    delete op.note;
    result.applied++;
    if (!result.changedSlugs.includes(article.slug)) result.changedSlugs.push(article.slug);
  }
  await prisma.opsGrowthPlan.update({ where: { id: planId }, data: { plan: plan as unknown as Prisma.InputJsonValue } });
  refreshPages(result.changedSlugs);
  return result;
}

export type { GrowthOp };

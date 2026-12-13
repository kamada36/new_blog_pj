import { revalidatePath } from "next/cache";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { contentPath } from "@/lib/slug";
import { addDays, jstTodayKey } from "../dates";
import { latestDataDate, windowStats } from "./metrics";

// 変更案の適用・却下・元に戻す。記事に書き込むのは metaTitle と metaDescription だけ(本文・タイトル・URLは変えない)。
// 変更・復元の前に、いまの値が「案を作ったときの値」「変更した後の値」のままかを確かめる。人の編集やリライトで変わっていたら、上書きしない。

export type ActionResult = { ok: true } | { ok: false; error: string };

/** 変更から、評価に使う変更後の期間の終わりまでの日数(変更後4日目から28日間) */
export const EVALUATION_DAYS = 31;

/** 公開ページのキャッシュを更新する。リクエストの文脈が無い場所では何もしない(その場合は、最長5分後に反映される)。 */
export function revalidateArticlePage(slug: string): void {
  try {
    revalidatePath(contentPath(slug));
  } catch {
    // スクリプトなど、Next.jsのリクエストの外では更新できない
  }
}

/** 案を適用する(シャドーの案も、管理画面から手動で適用できる)。 */
export async function applyProposal(id: string, by: "auto" | "admin", now: Date = new Date()): Promise<ActionResult> {
  const p = await prisma.opsProposal.findUnique({ where: { id }, include: { article: { select: { slug: true, metaTitle: true, metaDescription: true, status: true } } } });
  if (!p) return { ok: false, error: "案が見つかりません。" };
  if (p.status !== "pending" && p.status !== "shadow") return { ok: false, error: "この案は、すでに処理済みです。" };
  if (!p.changesTitle && !p.changesDescription) return { ok: false, error: "この案には、変更する項目がありません。" };
  if (p.article.status !== "published") return { ok: false, error: "公開中の記事ではないため、適用しません。" };

  if (p.article.metaTitle !== p.beforeMetaTitle || p.article.metaDescription !== p.beforeMetaDescription) {
    await prisma.opsProposal.update({ where: { id }, data: { status: "superseded" } });
    return { ok: false, error: "案を作ったあとに、記事のタイトル・説明が変更されているため、適用しませんでした。" };
  }

  const today = jstTodayKey(now);
  const end = (await latestDataDate()) ?? addDays(today, -3);
  const baseline = await windowStats(p.articleId, addDays(end, -27), end);

  await prisma.$transaction([
    prisma.opsProposal.update({
      where: { id },
      data: {
        status: "applied",
        appliedAt: now,
        appliedBy: by,
        evaluateAfter: addDays(today, EVALUATION_DAYS),
        baseline: baseline as unknown as Prisma.InputJsonValue,
      },
    }),
    prisma.article.update({
      where: { id: p.articleId },
      data: {
        ...(p.changesTitle ? { metaTitle: p.afterMetaTitle } : {}),
        ...(p.changesDescription ? { metaDescription: p.afterMetaDescription } : {}),
      },
    }),
  ]);
  revalidateArticlePage(p.article.slug);
  return { ok: true };
}

export async function rejectProposal(id: string): Promise<ActionResult> {
  const result = await prisma.opsProposal.updateMany({ where: { id, status: { in: ["pending", "shadow"] } }, data: { status: "rejected" } });
  return result.count === 1 ? { ok: true } : { ok: false, error: "この案は、すでに処理済みです。" };
}

/**
 * 変更を、変更前の値に戻す(変更済み・評価後に残したものが対象)。
 * 変更後に記事が編集されていたら、戻さない(その編集を消してしまうため)。
 */
export async function revertProposal(id: string, evaluation?: Prisma.InputJsonValue, now: Date = new Date()): Promise<ActionResult> {
  const p = await prisma.opsProposal.findUnique({ where: { id }, include: { article: { select: { slug: true, metaTitle: true, metaDescription: true } } } });
  if (!p) return { ok: false, error: "案が見つかりません。" };
  if (p.status !== "applied" && p.status !== "kept") return { ok: false, error: "変更済みの案だけ、元に戻せます。" };

  const titleEdited = p.changesTitle && p.article.metaTitle !== p.afterMetaTitle;
  const descriptionEdited = p.changesDescription && p.article.metaDescription !== p.afterMetaDescription;
  if (titleEdited || descriptionEdited) return { ok: false, error: "変更したあとに、記事のタイトル・説明が編集されているため、元に戻しませんでした(その編集を消さないため)。" };

  await prisma.$transaction([
    prisma.article.update({
      where: { id: p.articleId },
      data: {
        ...(p.changesTitle ? { metaTitle: p.beforeMetaTitle } : {}),
        ...(p.changesDescription ? { metaDescription: p.beforeMetaDescription } : {}),
      },
    }),
    prisma.opsProposal.update({ where: { id }, data: { status: "reverted", revertedAt: now, ...(evaluation ? { evaluation, evaluatedAt: now } : {}) } }),
  ]);
  revalidateArticlePage(p.article.slug);
  return { ok: true };
}

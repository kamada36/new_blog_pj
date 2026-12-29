"use server";

import { getSessionUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { articleInspectionUrl, inspectUrls, type IndexCategory } from "@/lib/seo/audit/inspect";

export interface InspectedArticle {
  slug: string;
  category: IndexCategory;
  coverageState: string | null;
  lastCrawlTime: string | null;
  googleCanonical: string | null;
  error: string | null;
}

export type InspectActionResult = { ok: true; results: InspectedArticle[] } | { ok: false; error: string };

/** 1回に調べる最大件数(Netlifyの関数は60秒で打ち切られるため、画面側で数件ずつに分けて呼ぶ) */
const MAX_PER_CALL = 8;

/** 記事のインデックス状況(Googleに登録されているか)を、Search ConsoleのURL検査APIで調べる。URLは、記事のスラッグからサーバー側で作る。 */
export async function inspectArticlesAction(slugs: string[]): Promise<InspectActionResult> {
  if (!(await getSessionUser())) return { ok: false, error: "セッションが切れました。ログインし直してください。" };
  const unique = [...new Set(slugs)].slice(0, MAX_PER_CALL);
  if (unique.length === 0) return { ok: true, results: [] };

  const siteBase = process.env.NEXT_PUBLIC_SITE_URL?.replace(/[\s'"`‘’“”「」]/g, "");
  if (!siteBase) return { ok: false, error: "NEXT_PUBLIC_SITE_URL が未設定のため、記事のURLを作れません。" };

  const articles = await prisma.article.findMany({ where: { slug: { in: unique }, status: "published" }, select: { slug: true } });
  const targets = articles.flatMap((a) => {
    const url = articleInspectionUrl(a.slug, siteBase);
    return url ? [{ slug: a.slug, url }] : [];
  });
  if (targets.length === 0) return { ok: true, results: [] };

  const batch = await inspectUrls(targets.map((t) => t.url));
  if (batch.status !== "ok") return { ok: false, error: batch.reason ?? "インデックス確認を実行できませんでした。" };

  return {
    ok: true,
    results: batch.results.map((r, i) => ({
      slug: targets[i].slug,
      category: r.category,
      coverageState: r.coverageState ?? null,
      lastCrawlTime: r.lastCrawlTime ?? null,
      googleCanonical: r.googleCanonical ?? null,
      error: r.error ?? null,
    })),
  };
}

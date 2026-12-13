import type { Prisma } from "@/generated/prisma/client";
import { DEFAULT_REWRITE_MODEL } from "@/lib/ai/models";
import { generateShortText } from "@/lib/ai/provider";
import { prisma } from "@/lib/prisma";
import { candidateForArticle, type Candidate } from "./candidates";
import { generateProposal, type GenerateText } from "./generate";
import type { OptimizeMode } from "./settings";

// 変更案(OpsProposal)を1件作る処理。毎日の実行(run.ts)と、チャットなどでの記事の指定(proposeForArticleQuery)が共通で使う。

export interface CreatedProposal {
  id: string;
  /** shadow | pending | nochange(いまの値のほうが良いと判断した) */
  status: string;
  changesTitle: boolean;
  changesDescription: boolean;
  afterMetaTitle: string;
}

/** 案に使うAIの設定。環境変数 OPS_OPTIMIZE_MODEL があればそのモデル、なければAIリライトと同じ。 */
export function defaultGenerate(): { generate: GenerateText; modelId: string } {
  const modelId = process.env.OPS_OPTIMIZE_MODEL?.trim() || DEFAULT_REWRITE_MODEL;
  return { modelId, generate: (system, prompt) => generateShortText(modelId, system, prompt) };
}

/** 候補の記事について、AIの案を作り、最良の案を選んで、記録する。自動モードの適用は、呼び出し側で行う。 */
export async function createProposalFor(candidate: Candidate, contentMarkdown: string, options: { mode: OptimizeMode; generate: GenerateText; modelId: string }): Promise<CreatedProposal> {
  const { decision, suggestions } = await generateProposal(candidate, contentMarkdown, options.generate);
  const changesTitle = decision.title?.applied === true;
  const changesDescription = decision.description?.applied === true;
  const status = !(changesTitle || changesDescription) ? "nochange" : options.mode === "shadow" ? "shadow" : "pending";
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
      model: options.modelId,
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
  return { id: row.id, status, changesTitle, changesDescription, afterMetaTitle: row.afterMetaTitle };
}

export type ResolvedArticle = { ok: true; id: string; title: string; slug: string } | { ok: false; error: string };

/** 「スラッグ」「記事のURL」「タイトルの一部」から、公開中の記事を1つに絞る。 */
export async function resolveArticle(query: string): Promise<ResolvedArticle> {
  let q = query.trim();
  if (!q) return { ok: false, error: "記事を指定してください(スラッグ・URL・タイトルの一部)。" };
  const fromUrl = q.match(/^https?:\/\/[^/]+\/([^/?#]+)\/?/);
  if (fromUrl) q = decodeURIComponent(fromUrl[1]);
  q = q.replace(/^\/+|\/+$/g, "");
  const exact = await prisma.article.findFirst({ where: { slug: q, status: "published" }, select: { id: true, title: true, slug: true } });
  if (exact) return { ok: true, ...exact };
  const found = await prisma.article.findMany({
    where: { status: "published", OR: [{ slug: { contains: q, mode: "insensitive" } }, { title: { contains: q, mode: "insensitive" } }] },
    select: { id: true, title: true, slug: true },
    take: 6,
  });
  if (found.length === 0) return { ok: false, error: `「${q}」に当てはまる公開中の記事が見つかりません。` };
  if (found.length > 1) return { ok: false, error: `「${q}」に当てはまる記事が複数あります。もう少し絞ってください: ${found.map((a) => `「${a.title}」`).join("、")}` };
  return { ok: true, ...found[0] };
}

export type ProposeResult = { ok: true; message: string; proposalId?: string } | { ok: false; error: string };

/** 記事を指定して、案を作る(上限・候補の条件は見ない)。シャドーモードならシャドー、それ以外は承認待ちにする。 */
export async function proposeForArticleQuery(query: string, options: { mode: OptimizeMode; generate?: GenerateText; modelId?: string }): Promise<ProposeResult> {
  const article = await resolveArticle(query);
  if (!article.ok) return article;

  const [busy, rewriting] = await Promise.all([
    prisma.opsProposal.findFirst({ where: { articleId: article.id, status: { in: ["shadow", "pending", "applied"] } }, select: { status: true } }),
    prisma.articleRewriteBackup.findUnique({ where: { articleId: article.id }, select: { articleId: true } }),
  ]);
  if (busy) return { ok: false, error: `「${article.title}」には、すでに処理中の案があります(${busy.status === "applied" ? "変更済みで評価待ち" : busy.status === "pending" ? "承認待ち" : "シャドー"})。` };
  if (rewriting) return { ok: false, error: `「${article.title}」には、未確定のAIリライトがあります。確定してから、もう一度お試しください。` };

  const candidate = await candidateForArticle(article.id);
  const content = await prisma.article.findUnique({ where: { id: article.id }, select: { contentMarkdown: true } });
  if (!candidate || !content) return { ok: false, error: "記事を読み込めませんでした。" };

  const defaults = options.generate ? null : defaultGenerate();
  const created = await createProposalFor(candidate, content.contentMarkdown, { mode: options.mode, generate: options.generate ?? defaults!.generate, modelId: options.modelId ?? defaults?.modelId ?? "test" });
  if (created.status === "nochange") return { ok: true, message: `「${article.title}」は、いまのタイトル・説明のほうが良いと判断したため、案は作りませんでした。`, proposalId: created.id };
  const where = created.status === "shadow" ? "シャドーの案として記録しました(記事は変更していません)" : "承認待ちの案を作りました";
  return { ok: true, message: `「${article.title}」の案を作りました。${where}。「運用」ページで確認・適用できます。`, proposalId: created.id };
}

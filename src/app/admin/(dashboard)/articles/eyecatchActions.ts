"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { getSessionUser } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { revalidateSite } from "@/lib/revalidateSite";
import { planEyecatch } from "@/lib/ai/eyecatch";
import { buildEyecatchSourceFromArticle } from "@/lib/ai/eyecatchSource";
import { DEFAULT_OUTLINE_MODEL } from "@/lib/ai/models";
import { describeAiError } from "@/lib/ai/provider";

// 作成済みの記事のアイキャッチ画像を作り直す(記事の編集画面から使う)。
// Netlifyの通常の関数は60秒で打ち切られるため、「プロンプトの作成(文章生成)」と「画像の生成」は別の操作に分けてある:
//   1. planArticleEyecatchAction … 記事の内容からプロンプトを作る(文章生成のみ。数円)
//   2. regenerateEyecatchAction(generate/actions.ts) … プロンプトから画像を作って保存する(articleIdは渡さず、記事はまだ変えない)
//   3. adoptArticleEyecatchAction … 気に入った画像を、記事のアイキャッチとして採用する

type ActionResult<T> = ({ ok: true } & T) | { ok: false; error: string };

const SESSION_EXPIRED = "セッションが切れました。ログインし直してください。";

/** プロンプトを作る際のキャラクターの扱い */
export type EyecatchCharacterMode = "auto" | "with" | "without";

export interface PlannedEyecatch {
  prompt: string;
  /** この記事固有の核(日本語) */
  hook: string;
  compositionId: string;
  mediumId: string;
  /** 登場させるキャラクターのid(なしなら空) */
  characterIds: string[];
}

const planSchema = z.object({
  articleId: z.string().min(1).max(100),
  characters: z.enum(["auto", "with", "without"]),
});

export async function planArticleEyecatchAction(input: {
  articleId: string;
  characters: EyecatchCharacterMode;
}): Promise<ActionResult<{ plan: PlannedEyecatch }>> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const parsed = planSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "入力内容をご確認ください。" };

  const article = await prisma.article.findUnique({
    where: { id: parsed.data.articleId },
    select: { title: true, excerpt: true, contentMarkdown: true },
  });
  if (!article) return { ok: false, error: "記事が見つかりません。" };

  try {
    const plan = await planEyecatch(buildEyecatchSourceFromArticle(article), undefined, DEFAULT_OUTLINE_MODEL, {
      withCharacters: parsed.data.characters === "auto" ? undefined : parsed.data.characters === "with",
    });
    if (!plan) return { ok: false, error: "プロンプトを作成できませんでした。もう一度お試しください。" };
    return {
      ok: true,
      plan: {
        prompt: plan.prompt,
        hook: plan.hook,
        compositionId: plan.compositionId,
        mediumId: plan.mediumId,
        characterIds: plan.characterIds,
      },
    };
  } catch (error) {
    console.error("[eyecatch] 作成済みの記事のプロンプト作成に失敗しました:", error);
    return { ok: false, error: describeAiError(error) };
  }
}

const adoptSchema = z.object({
  articleId: z.string().min(1).max(100),
  imageUrl: z.string().url().max(2000),
});

/** 生成した画像を、記事のアイキャッチに採用する。メディアライブラリにある画像だけを受け付ける。 */
export async function adoptArticleEyecatchAction(input: { articleId: string; imageUrl: string }): Promise<ActionResult<{ imageUrl: string }>> {
  if (!(await getSessionUser())) return { ok: false, error: SESSION_EXPIRED };
  const parsed = adoptSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "入力内容をご確認ください。" };

  const media = await prisma.media.findFirst({ where: { url: parsed.data.imageUrl }, select: { id: true } });
  if (!media) return { ok: false, error: "この画像はメディアライブラリに見つかりません。" };

  const updated = await prisma.article.updateMany({
    where: { id: parsed.data.articleId },
    data: { coverImageUrl: parsed.data.imageUrl },
  });
  if (updated.count === 0) return { ok: false, error: "記事が見つかりません。" };

  // 公開ページはキャッシュ(ISR)されている。アイキャッチは記事・一覧・OGPなど複数の場所に出るため、サイト全体を更新する。
  revalidateSite();
  revalidatePath("/admin/articles");
  return { ok: true, imageUrl: parsed.data.imageUrl };
}

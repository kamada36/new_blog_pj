import { prisma } from "@/lib/prisma";
import { contentPath } from "@/lib/slug";
import {
  bannerLinkPlaceholder,
  extractAffiliateCode,
  restoreAffiliateLinks,
  textLinkPlaceholder,
} from "@/lib/ai/affiliate";
import {
  applyRewrite,
  finalizeRewrite,
  getResidentPersona,
  logRewrite,
  recordOriginalMetaIfAbsent,
  saveRewriteBackupIfAbsent,
} from "@/lib/ai/articleStore";
import { collectLinkedSlugs, loadReasons } from "@/lib/ai/linkIndex";
import { normalizeArticleMarkdown } from "@/lib/ai/markdown";
import { applyArticleSpacing, hasSpacers, stripSpacers } from "@/lib/ai/spacing";
import { getMaxOutputTokensForModel, isVerbosityRiskModel } from "@/lib/ai/models";
import { describeAiError, generateWithContinuation } from "@/lib/ai/provider";
import {
  buildRewriteContinuationPrompt,
  buildRewritePrompt,
  splitContentAndSummary,
  type InternalLinkRequest,
} from "@/lib/ai/rewritePrompts";
import type { RewriteRequest } from "@/lib/ai/schemas";
import type { RewriteStreamEvent } from "@/lib/ai/stream";
import { collectSeoContext } from "@/lib/seo/collect";
import { SEO_CONFIG } from "@/lib/seo/config";
import {
  SEO_CONTINUATION_SUFFIX,
  buildSeoPromptSection,
  buildSeoRules,
  checkProtectedElements,
  splitSeoReport,
} from "@/lib/seo/prompt";
import { selectMeta, type MetaDecision } from "@/lib/seo/meta";
import { buildReportView, createFileSuggestCache, saveReportFiles } from "@/lib/seo/report";
import type { ProtectionCheck, SeoAiReport, SeoContext, SeoReportView } from "@/lib/seo/types";
import type { JobContext } from "./context";

// 既存記事のAIリライト。
//   記事をDBから読む → 初回のみ元の本文をバックアップ → AIでリライト(ストリーミング) →
//   Supabase(Articleテーブル)へ上書き保存 → 履歴を記録 の順に、1つのジョブで完結させる。
// 元ツールはWordPress REST APIから記事を取得・更新していた。「元に戻す」「確定」は server actions 側。
//
// body.seo があるときだけ「SEOデータ連携」を行う(src/lib/seo/)。リライトの前段でサジェスト・競合・Search Consoleのデータを集め、
// プロンプトに加える。出力には、変更点のレポートが付き、収益導線(URL・ショートコード)の欠落を保存前に検査する。
// seo が無いときの挙動は従来と同じ。

// 元の本文よりこれ以上短くなった場合は、(追加指示が無い限り)出力が崩れたとみなして保存しない
const MIN_LENGTH_RATIO = 0.4;

export interface RewriteJobOptions {
  /** true: 記事の読み取りとAI生成だけを行い、DB(本文・バックアップ・履歴)を一切変更しない(CLIの --dry-run) */
  dryRun?: boolean;
  /** SEOレポートのファイル保存先の目印(CLIの実行モード。レポートに記録する) */
  modeLabel?: string;
}

export interface RewriteJobOutput {
  rewritten: string;
  summary: string | null;
  seoReport?: SeoReportView;
}

export async function runRewriteJob(
  body: RewriteRequest,
  ctx: JobContext<RewriteStreamEvent>,
  options: RewriteJobOptions = {}
): Promise<RewriteJobOutput> {
  const { send } = ctx;
  const dryRun = options.dryRun === true;

  const article = await prisma.article.findUnique({
    where: { id: body.articleId },
    select: {
      id: true,
      title: true,
      slug: true,
      status: true,
      publishedAt: true,
      contentMarkdown: true,
      metaTitle: true,
      metaDescription: true,
      metaKeywords: true,
      tags: { select: { name: true } },
      category: { select: { name: true } },
    },
  });
  if (!article) throw new Error("記事が見つかりませんでした。");

  // 内部リンクのURLはクライアントの値を信用せず、IDからDBで引き直す。本文で既にリンク済みの記事は除く。
  const targets = body.internalLinkArticleIds.length
    ? await prisma.article.findMany({
        where: { id: { in: body.internalLinkArticleIds }, status: "published", NOT: { id: article.id } },
        select: { id: true, title: true, slug: true },
      })
    : [];
  // 候補選びのときにAIが書いた「紹介できる文脈」を、挿入位置の手がかりとして渡す
  const reasons = targets.length ? await loadReasons(article.id) : new Map<string, string>();
  const linkedSlugs = collectLinkedSlugs(article.contentMarkdown);
  const internalLinks: InternalLinkRequest[] = targets
    .filter((t) => !linkedSlugs.has(t.slug))
    .map((t) => ({ title: t.title, url: contentPath(t.slug), reason: reasons.get(t.id) }));

  const resident = await getResidentPersona();
  // AI生成記事は行間用のスペーサー(&nbsp;)を含む。AIには見せず、リライト後に付け直す(含まない記事には付けない)。
  const hadSpacers = hasSpacers(article.contentMarkdown);

  // SEOデータ連携: 本文の生成の前に、キーワード抽出・サジェスト・競合・GSCのデータを集める(失敗した段階は飛ばして続行する)。
  let seoContext: SeoContext | null = null;
  if (body.seo) {
    send({ type: "progress", message: "SEOデータを収集しています" });
    try {
      seoContext = await collectSeoContext(
        {
          title: article.title,
          slug: article.slug,
          metaTitle: article.metaTitle,
          metaKeywords: article.metaKeywords,
          tags: article.tags.map((t) => t.name),
          categoryName: article.category.name,
          contentMarkdown: article.contentMarkdown,
        },
        {
          keywords: body.seo.keywords,
          keywordMode: body.seo.keywordMode,
          competitorUrls: body.seo.competitorUrls,
          preset: body.seo.preset,
          useGsc: body.seo.useGsc,
        },
        {
          signal: ctx.signal,
          progress: (message) => send({ type: "progress", message }),
          cache: createFileSuggestCache(SEO_CONFIG.suggest.cacheDays),
        }
      );
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      console.error("[seo] SEOデータの収集に失敗しました。通常のリライトとして続行します:", error);
      send({ type: "progress", message: "SEOデータの収集に失敗したため、通常のリライトとして続行します" });
    }
    // 使えるデータが1つも無いときは、根拠の無い追記を避けるため、通常のリライトに戻す
    if (
      seoContext &&
      seoContext.suggest.merged.length === 0 &&
      !seoContext.competitors.pages.some((p) => p.ok) &&
      seoContext.gsc.status !== "ok"
    ) {
      send({ type: "progress", message: "使えるSEOデータが取得できなかったため、通常のリライトとして続行します" });
      seoContext.warnings.push("使えるSEOデータが1件も取得できなかったため、SEOデータ連携を使わず通常のリライトを行いました。");
      seoContext = null;
    }
  }

  // 追加指示にASPのコード(<a href=計測URL>…</a> と計測用の <img>)が貼られていたら、AIに見せる前に目印文字列へ置き換え、
  // リライト後にプログラムが元のまま差し込む。コードをそのまま見せると、AIがURLを書き換えたり、Markdownにできない <img> を
  // 生HTMLのまま本文に残したりする(このブログは生HTMLを描画せず、文字としてそのまま表示される)。
  const affiliate = extractAffiliateCode(body.instruction ?? "");
  const affiliateTokens = [
    ...affiliate.textLinks.map((_, i) => ({ token: textLinkPlaceholder(i), kind: "text" as const })),
    ...affiliate.bannerLinks.map((_, i) => ({ token: bannerLinkPlaceholder(i), kind: "banner" as const })),
  ];

  const promptInput = {
    title: article.title,
    contentMarkdown: hadSpacers ? stripSpacers(article.contentMarkdown) : article.contentMarkdown,
    instruction: body.instruction ? affiliate.text : undefined,
    internalLinks,
    internalLinkFormat: body.internalLinkFormat,
    insertUpdatedNote: body.insertUpdatedNote,
    resident,
    affiliateTokens,
    seo: seoContext
      ? { section: buildSeoPromptSection(seoContext), rules: buildSeoRules(seoContext.gsc.status === "ok") }
      : undefined,
  };
  const { system, prompt } = buildRewritePrompt(promptInput);

  // 元の本文は、最初のリライト実行時にだけ退避する(連続リライトしても最初の原文を保つ)。ドライランでは何も書かない。
  const createdBackup = dryRun ? false : await saveRewriteBackupIfAbsent(article);
  const logBase = {
    articleId: article.id,
    articleTitle: article.title,
    articleSlug: article.slug,
    model: body.modelId,
    instruction: body.instruction,
  };

  // 失敗したときも、生成済みのテキストとSEOレポートをローカルに残す(原因の確認用)
  let generatedText = "";
  let reportSaved = false;
  const persistReport = (extra: {
    ai: SeoAiReport | null;
    rawAiReport: string | null;
    protection: ProtectionCheck | null;
    summary: string | null;
    rewritten?: string;
    meta?: MetaDecision | null;
    metaApplied?: boolean;
  }): string | null => {
    if (!seoContext) return null;
    reportSaved = true;
    return saveReportFiles({
      slug: article.slug,
      title: article.title,
      mode: options.modeLabel ?? (dryRun ? "dry-run" : "apply"),
      model: body.modelId,
      ctx: seoContext,
      original: article.contentMarkdown,
      prompt: { system, prompt },
      ...extra,
    });
  };

  try {
    const originalLength = article.contentMarkdown.length;
    // SEOの収集に時間を使っても、継続生成の「残り時間」の判定には影響させない(生成の開始時点から数える)
    const generationStartedAt = seoContext ? Date.now() : ctx.startedAt;
    const generation = await generateWithContinuation({
      modelId: body.modelId,
      system,
      prompt,
      // 日本語1文字≒1〜2トークン。出力は元記事とほぼ同じ長さになる前提で、余裕を持たせた上限にする。
      // SEO連携では、追記ぶんとレポート(JSON)の余裕を加える。
      maxOutputTokens: Math.min(
        getMaxOutputTokensForModel(body.modelId),
        Math.max(8192, originalLength * 2 + 2048 + (seoContext ? 4096 : 0))
      ),
      buildContinuationPrompt: seoContext
        ? (tail) => buildRewriteContinuationPrompt(tail) + SEO_CONTINUATION_SUFFIX
        : buildRewriteContinuationPrompt,
      onDelta: (text) => send({ type: "delta", text }),
      signal: ctx.signal,
      hardCharCeiling: isVerbosityRiskModel(body.modelId)
        ? Math.round(originalLength * (seoContext ? 3 : 2.5)) + 2000
        : null,
      startedAt: generationStartedAt,
    });
    generatedText = generation.text;

    // SEOレポート(===SEO_REPORT=== 以降のJSON)は、本文・変更概要より先に切り離す
    const split = seoContext ? splitSeoReport(generation.text) : { rest: generation.text, report: null, raw: null };
    const { content, summary } = splitContentAndSummary(split.rest);
    const normalized = normalizeArticleMarkdown(content, { fillMissingIcon: false, normalizeHeadings: false });
    const spaced = hadSpacers ? applyArticleSpacing(normalized) : normalized;

    if (!spaced.trim()) throw new Error("AIの応答が空でした。別のモデルで再度お試しください。");
    // 指示に貼られたアフィリエイトのリンクが、AIの出力から落ちていたら、保存しない(リンクの無いまま公開するのを避ける)
    const missingTokens = affiliateTokens.filter(({ token }) => !spaced.includes(token));
    if (missingTokens.length > 0) {
      throw new Error(
        "追加指示に貼られたアフィリエイトのリンクが、AIの出力に含まれていなかったため、保存しませんでした(元の記事はそのままです)。もう一度お試しいただくか、別のモデルをお試しください。"
      );
    }
    // 目印文字列は、整形・行間の付与の後で、ASPから提供された元のリンクへ戻す(ASPのURLを整形処理に通さない)。
    // リライトでは、セットは組まない(バナーは既に本文にあり、指示の目印は個別に置かれる)。
    const rewritten = restoreAffiliateLinks(spaced, affiliate.textLinks, affiliate.bannerLinks, 0);
    // 公開中の記事を壊さないための安全弁。出力が上限で途切れた/大幅に短くなった結果は保存しない。
    if (generation.truncated) {
      throw new Error("出力が上限に達して途中で終了したため、保存しませんでした(元の記事はそのままです)。別のモデルをお試しください。");
    }
    if (!body.instruction && originalLength > 0 && rewritten.length < originalLength * MIN_LENGTH_RATIO) {
      throw new Error("リライト結果が元の記事より極端に短かったため、保存しませんでした(元の記事はそのままです)。");
    }

    // SEO連携: 収益導線(URL・内部リンク・ショートコード)が1つでも欠けていたら保存しない。レポートは先にローカルへ残す。
    let seoReport: SeoReportView | undefined;
    let metaUpdate: { metaTitle?: string; metaDescription?: string } | undefined;
    if (seoContext) {
      const protection = checkProtectedElements(article.contentMarkdown, rewritten);
      if (!split.report) seoContext.warnings.push("AIのSEOレポート(変更点・タイトル案など)を読み取れませんでした。");
      // タイトル(metaTitle)・メタディスクリプションは、AIの案から最適なものをプログラムで選ぶ(現在の値のほうが良ければ変えない)
      const metaDecision =
        body.seo?.applyMeta !== false
          ? selectMeta(split.report, seoContext.keywords, seoContext.gsc.top, {
              title: article.title,
              metaTitle: article.metaTitle,
              metaDescription: article.metaDescription,
            })
          : null;
      if (metaDecision) {
        metaUpdate = {
          ...(metaDecision.title?.applied ? { metaTitle: metaDecision.title.after } : {}),
          ...(metaDecision.description?.applied ? { metaDescription: metaDecision.description.after } : {}),
        };
        if (Object.keys(metaUpdate).length === 0) metaUpdate = undefined;
      }
      const metaApplied = !dryRun && metaUpdate !== undefined && protection.ok;
      const reportDir = persistReport({ ai: split.report, rawAiReport: split.raw, protection, summary, rewritten, meta: metaDecision, metaApplied });
      seoReport = buildReportView(seoContext, split.report, protection, reportDir, metaDecision, metaApplied);
      if (!protection.ok) {
        const shown = protection.missing.slice(0, 5).join("、");
        throw new Error(
          `収益導線の保護チェックに失敗しました。元の記事にあったURL・ショートコードが、リライト後に欠けています(${shown}${protection.missing.length > 5 ? " ほか" : ""})。保存せず、元の記事のままにしました。もう一度お試しいただくか、別のモデルをお試しください。`
        );
      }
    }

    // ドライランでは、保存も履歴もしない(本文・バックアップ・ログのどれも変えない)
    // 「元に戻す」でタイトル・メタディスクリプションも戻せるよう、書き換える前に元の値を退避する
    if (!dryRun && metaUpdate) {
      await recordOriginalMetaIfAbsent(article.id, { metaTitle: article.metaTitle, metaDescription: article.metaDescription });
    }
    const { status } = dryRun ? { status: article.status } : await applyRewrite(article, rewritten, body.publishStatus, metaUpdate);
    if (!dryRun) await logRewrite({ ...logBase, status: "success", summary });

    const missingLinkUrls = internalLinks.filter((link) => !rewritten.includes(link.url)).map((link) => link.url);
    send({ type: "result", result: { summary, missingLinkUrls, status, seoReport } });
    send({ type: "done" });
    return { rewritten, summary, seoReport };
  } catch (error) {
    // 何も書き換えていないのに「未確定のリライトあり」状態だけが残らないよう、今回作ったバックアップは消す
    if (createdBackup) await finalizeRewrite(article.id);
    if (seoContext && !reportSaved) {
      persistReport({ ai: null, rawAiReport: null, protection: null, summary: null, rewritten: generatedText || undefined });
    }
    if (!dryRun) await logRewrite({ ...logBase, status: "failed", errorMessage: describeAiError(error, body.modelId) });
    throw error;
  }
}

import { z } from "zod";
import { MAX_LINKS_PER_TYPE, parseBannerHtml } from "./affiliate";
import { INTERNAL_LINK_FORMATS } from "./linkTypes";

// Route Handler / Server Actionが受け取る入力の検証。クライアントの値はそのままプロンプトに入るため、
// 型・長さ・件数をここで必ず絞る。

const textLinkSchema = z.object({
  url: z.string().trim().max(2000),
  anchorText: z.string().trim().max(300),
  info: z.string().max(6000).optional(),
  /** ASPのテキストリンクのコードに付く、計測用の1x1ピクセル画像のURL */
  pixelUrl: z.string().trim().max(2000).optional(),
});

const bannerLinkSchema = z.object({
  html: z.string().max(20000),
  note: z.string().trim().max(500).optional(),
});

const linksFields = {
  // 空行(未入力の入力欄)は取り除き、バナーは本文に埋め込める形式のものだけを通す
  textLinks: z
    .array(textLinkSchema)
    .max(MAX_LINKS_PER_TYPE)
    .default([])
    .transform((links) =>
      links
        .filter((link) => /^https?:\/\//i.test(link.url))
        .map((link) => ({ ...link, pixelUrl: link.pixelUrl && /^https?:\/\//i.test(link.pixelUrl) ? link.pixelUrl : undefined }))
    ),
  bannerLinks: z
    .array(bannerLinkSchema)
    .max(MAX_LINKS_PER_TYPE)
    .default([])
    .transform((links) => links.filter((link) => link.html.trim() && parseBannerHtml(link.html) !== null)),
};

const wordCountSchema = z.number().int().min(1000).max(20000);

export const outlineRequestSchema = z.object({
  source: z.string().trim().min(1, "ソース情報を入力してください。").max(20000),
  modelId: z.string().trim().min(1).max(100),
  wordCount: wordCountSchema,
  ...linksFields,
});

export const articleRequestSchema = z.object({
  source: z.string().trim().min(1, "ソース情報を入力してください。").max(20000),
  modelId: z.string().trim().min(1).max(100),
  wordCount: wordCountSchema,
  outlineJson: z.string().max(80000).optional(),
  additionalInstruction: z.string().trim().max(5000).optional(),
  currentArticle: z.string().max(200000).optional(),
  /** 保存済みの記事を更新する場合のID(追加指示での修正など)。無ければ新規の下書きを作る。 */
  articleId: z.string().max(100).optional(),
  categoryId: z.string().max(100).optional(),
  generateEyecatch: z.boolean().default(true),
  ...linksFields,
});

/**
 * SEOデータ連携(src/lib/seo/)の指定。リライトのリクエストに seo が付いたときだけ、サジェスト・競合・GSCのデータを集めて
 * プロンプトに加える(付いていなければ従来どおりのリライト)。
 */
export const seoOptionsSchema = z.object({
  /** 手動指定のキーワード。カンマ区切りの文字列でも配列でもよい(空なら記事のメタ情報から自動抽出) */
  keywords: z
    .preprocess(
      (value) => (typeof value === "string" ? value.split(/[,，、\n]/) : value),
      z.array(z.string().trim().max(60)).max(5)
    )
    .transform((list) => list.filter((k) => k.length > 0))
    .default([]),
  /** override: 手動指定だけを使う / merge: 自動抽出したキーワードに手動指定を足す */
  keywordMode: z.enum(["override", "merge"]).default("override"),
  /** 競合の記事URL。空なら(環境変数が設定されていれば)検索上位から取得し、未設定なら競合の分析を省く */
  competitorUrls: z
    .array(z.string().trim().max(2000))
    .max(5)
    .default([])
    .transform((urls) => urls.filter((u) => /^https?:\/\//i.test(u))),
  /** lite: 管理画面向け(取得が速い) / full: 50音まで広げる(時間がかかる) */
  preset: z.enum(["lite", "full"]).default("lite"),
  useGsc: z.boolean().default(true),
  /** AIのタイトル案・メタディスクリプション案から最適なものを選び、リライトと一緒に反映する(元に戻すで復元できる) */
  applyMeta: z.boolean().default(true),
});

export const rewriteRequestSchema = z.object({
  articleId: z.string().min(1).max(100),
  modelId: z.string().trim().min(1).max(100),
  instruction: z.string().trim().max(5000).optional(),
  /** 内部リンクとして挿入する自サイト記事のID(URLはサーバー側でDBから引く) */
  internalLinkArticleIds: z.array(z.string().max(100)).max(5).default([]),
  internalLinkFormat: z.enum(INTERNAL_LINK_FORMATS).default("card"),
  publishStatus: z.enum(["keep", "draft", "published"]).default("keep"),
  insertUpdatedNote: z.boolean().default(true),
  /** SEOデータ連携を有効にする場合の指定。未指定なら従来どおりのリライト */
  seo: seoOptionsSchema.optional(),
});

export type OutlineRequest = z.infer<typeof outlineRequestSchema>;
export type ArticleRequest = z.infer<typeof articleRequestSchema>;
export type SeoOptionsInput = z.input<typeof seoOptionsSchema>;
export type SeoOptions = z.infer<typeof seoOptionsSchema>;
export type RewriteRequest = z.infer<typeof rewriteRequestSchema>;

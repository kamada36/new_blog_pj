import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { deleteFileFromR2, getPublicUrl, objectExistsInR2, putObjectToR2 } from "@/lib/r2";
import { generateInstagramScript, type InstagramArticleSource } from "./generate";
import { CAPTION_MAX_CHARS, countChars, IG_VARIANT_NUMBERS, normalizeCaption, type IgStatus } from "./format";
import { scriptRenderHash } from "./hash";
import { getModel } from "@/lib/ai/models";
import { DEFAULT_AI_MODEL, resolveRenderOptions, type InstagramContentSettings, type RenderOptions } from "./options";
import { pickNextSlots } from "./schedule";
import { buildCaption, parseScript, scriptSchema, slideCount } from "./script";
import { getInstagramSettings, loadContentSettings } from "./settings";

// Instagram投稿の台本・画像・承認の保存まわり。投稿そのもの(Instagram APIの呼び出し)は publish.ts。

const SOURCE_SELECT = {
  title: true,
  metaDescription: true,
  excerpt: true,
  contentMarkdown: true,
  linkIndex: { select: { summary: true, keywords: true } },
} as const;

type SourceRow = {
  title: string;
  metaDescription: string;
  excerpt: string;
  contentMarkdown: string;
  linkIndex: { summary: string; keywords: string[] } | null;
};

function toSource(article: SourceRow): InstagramArticleSource {
  return {
    title: article.title,
    metaDescription: article.metaDescription,
    excerpt: article.excerpt,
    contentMarkdown: article.contentMarkdown,
    summary: article.linkIndex?.summary,
    keywords: article.linkIndex?.keywords,
  };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

// ─── 統計 ───────────────────────────────────────────────────────────────

export interface InstagramStats {
  publishedArticles: number;
  articlesWithPosts: number;
  byStatus: Record<IgStatus, number>;
}

export async function getInstagramStats(): Promise<InstagramStats> {
  const [publishedArticles, articlesWithPosts, grouped] = await Promise.all([
    prisma.article.count({ where: { status: "published" } }),
    prisma.article.count({ where: { status: "published", instagramPosts: { some: {} } } }),
    prisma.instagramPost.groupBy({ by: ["status"], _count: { _all: true } }),
  ]);
  const byStatus: InstagramStats["byStatus"] = { draft: 0, approved: 0, publishing: 0, posted: 0, error: 0, skipped: 0 };
  for (const g of grouped) if (g.status in byStatus) byStatus[g.status as IgStatus] = g._count._all;
  return { publishedArticles, articlesWithPosts, byStatus };
}

// ─── 作る記事の選び方 ───────────────────────────────────────────────────────

export interface InstagramCandidate {
  articleId: string;
  title: string;
  variant: number;
}

/**
 * 次に台本を作る記事と切り口を、count 件ぶん選ぶ(同じ記事は1回に1つだけ)。
 * 使った切り口が少ない記事から先に、同じなら、最後に使ってから長い記事から、それも同じなら新しい記事から選ぶ。
 * 切り口は、まだ作っていない中で番号が小さいもの。3つとも作った記事は選ばない。
 */
export async function pickCandidates(count: number, excludeArticleIds: string[] = []): Promise<InstagramCandidate[]> {
  const articles = await prisma.article.findMany({
    where: { status: "published", id: { notIn: excludeArticleIds } },
    select: { id: true, title: true, publishedAt: true, instagramPosts: { select: { variant: true, createdAt: true } } },
  });

  const eligible = articles
    .map((a) => {
      const used = new Set(a.instagramPosts.map((p) => p.variant));
      const variant = IG_VARIANT_NUMBERS.find((v) => !used.has(v));
      const lastUsed = a.instagramPosts.reduce((max, p) => Math.max(max, p.createdAt.getTime()), 0);
      return { id: a.id, title: a.title, variant, usedCount: used.size, lastUsed, publishedAt: a.publishedAt?.getTime() ?? 0 };
    })
    .filter((a): a is typeof a & { variant: number } => a.variant !== undefined);

  eligible.sort((a, b) => a.usedCount - b.usedCount || a.lastUsed - b.lastUsed || b.publishedAt - a.publishedAt);
  return eligible.slice(0, count).map((a) => ({ articleId: a.id, title: a.title, variant: a.variant }));
}

/** 指定した記事で、まだ作っていない切り口の番号(手動で作るときの選択肢) */
export async function listArticleOptions(): Promise<{ id: string; title: string; usedVariants: number[] }[]> {
  const articles = await prisma.article.findMany({
    where: { status: "published" },
    orderBy: { publishedAt: "desc" },
    select: { id: true, title: true, instagramPosts: { select: { variant: true } } },
  });
  return articles.map((a) => ({ id: a.id, title: a.title, usedVariants: a.instagramPosts.map((p) => p.variant) }));
}

// ─── 記事ごとの作成状況 ───────────────────────────────────────────────────

export interface CoverageCell {
  id: string;
  status: IgStatus;
}

export interface CoverageRow {
  articleId: string;
  title: string;
  publishedAt: Date | null;
  /** 切り口の番号 → その投稿(まだ作っていなければ null) */
  cells: Record<number, CoverageCell | null>;
  /** まだ作っていない切り口の数 */
  missing: number;
}

export interface CoverageResult {
  rows: CoverageRow[];
  /** 絞り込みに合う記事の数 */
  total: number;
  /** 公開記事の数 */
  totalArticles: number;
  /** 3つの切り口のうち、まだ作っていないものがある公開記事の数 */
  articlesWithMissing: number;
}

/**
 * 公開記事ごとに、3つの切り口のどれを作成済みか(と、その状態)を返す。新しい記事から。
 * q はタイトルの一部(大文字小文字は区別しない)、missingOnly は「まだ作っていない切り口がある記事だけ」。
 */
export async function listCoverage(options: { q: string; missingOnly: boolean; page: number; perPage: number }): Promise<CoverageResult> {
  const articles = await prisma.article.findMany({
    where: { status: "published" },
    orderBy: { publishedAt: "desc" },
    select: { id: true, title: true, publishedAt: true, instagramPosts: { select: { id: true, variant: true, status: true } } },
  });

  const all: CoverageRow[] = articles.map((a) => {
    const cells: CoverageRow["cells"] = {};
    for (const v of IG_VARIANT_NUMBERS) {
      const post = a.instagramPosts.find((p) => p.variant === v);
      cells[v] = post ? { id: post.id, status: post.status as IgStatus } : null;
    }
    return { articleId: a.id, title: a.title, publishedAt: a.publishedAt, cells, missing: IG_VARIANT_NUMBERS.filter((v) => !cells[v]).length };
  });

  const needle = options.q.trim().toLowerCase();
  const filtered = all.filter((r) => (!needle || r.title.toLowerCase().includes(needle)) && (!options.missingOnly || r.missing > 0));
  const start = (Math.max(1, options.page) - 1) * options.perPage;
  return {
    rows: filtered.slice(start, start + options.perPage),
    total: filtered.length,
    totalArticles: all.length,
    articlesWithMissing: all.filter((r) => r.missing > 0).length,
  };
}

// ─── 台本の作成・画像の描画 ───────────────────────────────────────────────

const AUTHOR_SELECT = { select: { snsX: true, snsThreads: true } } as const;

/** 管理画面の設定と、記事の筆者のプロフィール(XとThreadsのリンク)から、画像の見た目の設定を作る。 */
export function renderOptionsFor(settings: InstagramContentSettings, author: { snsX: string | null; snsThreads: string | null }): RenderOptions {
  return resolveRenderOptions(settings, author);
}

/** 台本を作るAIモデル: 指定があればそれ、無ければ設定、それも無ければ標準。カタログに無いIDは使わない。 */
function chooseModel(requested: string | undefined, settings: InstagramContentSettings): string {
  for (const id of [requested, settings.aiModel]) if (id && getModel(id)) return id;
  return DEFAULT_AI_MODEL;
}

// 画像のR2のキー。台本・見た目の設定が同じなら同じキーになる(同じ内容の画像を、何度描いても、上書きになるだけ)。
function slideKey(postId: string, hash: string, page: number): string {
  return `instagram/${postId}/${hash}-${page}.jpg`;
}

/** 画像を描くために必要なもの(台本・見た目の設定・ハッシュ・総枚数)を、投稿から読み取る。 */
async function loadRenderTarget(postId: string) {
  const post = await prisma.instagramPost.findUnique({ where: { id: postId }, select: { script: true, article: { select: { author: AUTHOR_SELECT } } } });
  if (!post) throw new Error("投稿が見つかりませんでした。");
  const script = parseScript(post.script);
  if (!script) throw new Error("台本の形式が正しくありません。台本から作り直してください。");
  const options = renderOptionsFor(await loadContentSettings(), post.article.author);
  return { script, options, hash: scriptRenderHash(script, options), pageCount: slideCount(script) };
}

/**
 * 画像の一部(from から count 枚。0始まりで、0=表紙)を描いて、R2へ置く。
 * Netlifyの関数は約60秒で打ち切られ、画像を描く処理は本番では1枚あたり数秒かかる。全部をまとめて1回で描くと間に合わないため、
 * 画面が、数枚ずつの呼び出しに分けて(並行して)依頼し、最後に renderFinish で仕上げる。
 */
export async function renderPostPages(postId: string, from: number, count: number): Promise<void> {
  const { script, options, hash, pageCount } = await loadRenderTarget(postId);
  if (!Number.isInteger(from) || !Number.isInteger(count) || from < 0 || count < 1 || from >= pageCount) throw new Error("描くページの指定が正しくありません。");
  // 画像処理のライブラリは大きいので、実際に描くときだけ読み込む
  const { renderSlides } = await import("./render");
  const images = await renderSlides(script, options, { from, count: Math.min(count, pageCount - from) });
  await Promise.all(images.map((body, i) => putObjectToR2(slideKey(postId, hash, from + i + 1), body, "image/jpeg", "public, max-age=31536000, immutable")));
}

/** すべてのページがR2に揃っているのを確かめて、投稿に記録する(これで「画像が最新」になる)。以前の画像は(残っていれば)消す。 */
export async function renderFinish(postId: string): Promise<void> {
  const { hash, pageCount } = await loadRenderTarget(postId);
  const keys = Array.from({ length: pageCount }, (_, i) => slideKey(postId, hash, i + 1));
  const found = await Promise.all(keys.map((k) => objectExistsInR2(k).catch(() => false)));
  const missing = found.flatMap((ok, i) => (ok ? [] : [i + 1]));
  if (missing.length > 0) throw new Error(`画像の一部(${missing.join("・")}枚目)が作られていません。「画像を作り直す」を、もう一度押してください。`);

  const previous = await prisma.instagramPost.findUnique({ where: { id: postId }, select: { slideKeys: true } });
  await prisma.instagramPost.update({ where: { id: postId }, data: { slideKeys: keys, slideUrls: keys.map(getPublicUrl), renderHash: hash } });
  const stale = stringList(previous?.slideKeys).filter((k) => !keys.includes(k));
  await Promise.allSettled(stale.map((k) => deleteFileFromR2(k)));
}

/**
 * 記事から台本を作って、「承認待ち」の投稿として保存する(画像は、このあと別の呼び出しで描く)。
 * AIの処理だけで数十秒かかることがあるため、画像づくりとは、別の呼び出しにしている。
 */
export async function createDraftScript(
  articleId: string,
  variant: number,
  modelId?: string,
  deps: { generate?: typeof generateInstagramScript } = {}
): Promise<{ id: string; pageCount: number }> {
  const article = await prisma.article.findUnique({ where: { id: articleId }, select: { id: true, status: true, ...SOURCE_SELECT } });
  if (!article) throw new Error("記事が見つかりませんでした。");
  if (article.status !== "published") throw new Error("公開中の記事だけが対象です。");
  if (!IG_VARIANT_NUMBERS.includes(variant)) throw new Error("切り口の指定が正しくありません。");
  if (await prisma.instagramPost.findUnique({ where: { articleId_variant: { articleId, variant } }, select: { id: true } })) {
    throw new Error("この記事のこの切り口は、すでに作成済みです。");
  }

  const settings = await loadContentSettings();
  const model = chooseModel(modelId, settings);
  const script = await (deps.generate ?? generateInstagramScript)(toSource(article), variant, model);
  const post = await prisma.instagramPost.create({
    data: { articleId, variant, script: script as unknown as Prisma.InputJsonValue, caption: buildCaption(script, article.title, settings.captionGuide), aiModel: model },
    select: { id: true },
  });
  return { id: post.id, pageCount: slideCount(script) };
}

/** 同じ記事・同じ切り口で、台本をAIで作り直す(承認前の投稿だけ)。画像は、このあと別の呼び出しで描き直す。 */
export async function regenerateScript(postId: string, modelId?: string): Promise<{ pageCount: number }> {
  const post = await prisma.instagramPost.findUnique({
    where: { id: postId },
    select: { id: true, variant: true, status: true, article: { select: { ...SOURCE_SELECT } } },
  });
  if (!post) throw new Error("投稿が見つかりませんでした。");
  if (post.status !== "draft" && post.status !== "error" && post.status !== "skipped") throw new Error("承認前の投稿だけ、作り直せます。");

  const settings = await loadContentSettings();
  const model = chooseModel(modelId, settings);
  const script = await generateInstagramScript(toSource(post.article), post.variant, model);
  await prisma.instagramPost.update({
    where: { id: postId },
    data: { script: script as unknown as Prisma.InputJsonValue, caption: buildCaption(script, post.article.title, settings.captionGuide), aiModel: model, status: "draft", errorMessage: null, ...(post.status === "draft" ? {} : { scheduledAt: null }), creationId: null },
  });
  return { pageCount: slideCount(script) };
}

/** 台本とキャプションの編集を保存する。承認済みの投稿を編集したら、承認待ちに戻す(内容が変わるため)。画像は、このあと別の呼び出しで描き直す。 */
export async function saveEdit(postId: string, scriptInput: unknown, captionInput: string): Promise<{ pageCount: number }> {
  const parsed = scriptSchema.safeParse(scriptInput);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`入力内容が正しくありません(${issue.path.join(" › ") || "全体"}: ${issue.message})。`);
  }
  const caption = normalizeCaption(captionInput);
  if (!caption) throw new Error("キャプションを入力してください。");
  if (countChars(caption) > CAPTION_MAX_CHARS) throw new Error(`キャプションは${CAPTION_MAX_CHARS}文字以内にしてください(いま${countChars(caption)}文字)。`);

  const current = await prisma.instagramPost.findUnique({ where: { id: postId }, select: { status: true } });
  if (!current) throw new Error("投稿が見つかりませんでした。");
  if (current.status === "posted" || current.status === "publishing") throw new Error("投稿済み・投稿中の投稿は編集できません。");

  await prisma.instagramPost.update({
    where: { id: postId },
    data: {
      script: parsed.data as unknown as Prisma.InputJsonValue,
      caption,
      // 画像が変わるので、承認はやり直し。エラーの投稿は承認待ちに戻す
      status: "draft",
      scheduledAt: null,
      creationId: null,
      errorMessage: null,
      attempts: 0,
    },
  });
  return { pageCount: slideCount(parsed.data) };
}

// ─── 承認・投稿予定 ─────────────────────────────────────────────────────

export interface ApproveResult {
  approved: number;
  /** 承認できなかった投稿とその理由 */
  rejected: { id: string; reason: string }[];
}

/**
 * 投稿予定として、すでに日が埋まっている日時(まだ投稿されていない承認済み・投稿中と、今日以降に投稿したもの)。
 * カルーセルの枠(1日1投稿まで)。リールは別の枠(takenReelTimes)で、カルーセルとは数えない。excludeIds は、いま承認する投稿(自分自身は数えない)。
 */
export async function takenTimes(excludeIds: string[]): Promise<Date[]> {
  return occupiedTimes(prisma.instagramPost, excludeIds);
}

/** 縦型の動画(ストーリー・リール)の枠(1日1本まで。種別ごとに数える)で、すでに日が埋まっている日時。excludeIds は、いま承認する動画。 */
export async function takenReelTimes(excludeIds: string[], kind: string): Promise<Date[]> {
  return occupiedTimes(prisma.instagramReel, excludeIds, { kind });
}

async function occupiedTimes(
  model: { findMany: (args: never) => Promise<{ scheduledAt: Date | null; postedAt: Date | null; status: string }[]> },
  excludeIds: string[],
  extraWhere: Record<string, unknown> = {}
): Promise<Date[]> {
  const since = new Date(Date.now() - 36 * 60 * 60 * 1000);
  const where = {
    ...extraWhere,
    id: { notIn: excludeIds },
    OR: [{ status: { in: ["approved", "publishing", "draft"] }, scheduledAt: { not: null } }, { status: "posted", postedAt: { gte: since } }],
  };
  const rows = await model.findMany({ where, select: { scheduledAt: true, postedAt: true, status: true } } as never);
  return rows.flatMap((r) => (r.status === "posted" ? (r.postedAt ? [r.postedAt] : []) : r.scheduledAt ? [r.scheduledAt] : []));
}

/** 予約済みの投稿日時を使うには、これだけ先であること(承認してすぐ投稿されないように) */
const RESERVED_MIN_LEAD_MS = 10 * 60 * 1000;
/** 日本時間の日付キー(同じ日かどうかの比較用) */
function jstDayKey(date: Date): string {
  return new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** 承認する。連携済みで、画像が最新の投稿だけが対象。投稿日時は、設定の曜日・時間帯から、空いている日を順に自動で割り当てる。 */
export async function approvePosts(ids: string[]): Promise<ApproveResult> {
  const settings = await getInstagramSettings();
  const content = settings.content;
  if (!settings.connected) {
    return { approved: 0, rejected: ids.map((id) => ({ id, reason: "Instagramが未連携です。ページ上部の「Instagram連携」でアクセストークンを登録してください。" })) };
  }

  const posts = await prisma.instagramPost.findMany({
    where: { id: { in: ids } },
    orderBy: { createdAt: "asc" },
    select: { id: true, status: true, script: true, slideUrls: true, renderHash: true, caption: true, scheduledAt: true, article: { select: { author: AUTHOR_SELECT } } },
  });

  const rejected: ApproveResult["rejected"] = [];
  const ok: string[] = [];
  for (const post of posts) {
    const script = parseScript(post.script);
    const urls = stringList(post.slideUrls);
    if (post.status !== "draft" && post.status !== "skipped") rejected.push({ id: post.id, reason: "承認待ち・スキップの投稿だけ、承認できます。" });
    else if (!script || urls.length < 2 || post.renderHash !== scriptRenderHash(script, renderOptionsFor(content, post.article.author))) rejected.push({ id: post.id, reason: "画像が最新ではありません。「画像を作り直す」を実行してください。" });
    else if (countChars(post.caption) > CAPTION_MAX_CHARS) rejected.push({ id: post.id, reason: `キャプションが${CAPTION_MAX_CHARS}文字を超えています。` });
    else ok.push(post.id);
  }
  if (ok.length === 0) return { approved: 0, rejected };

  // 週次の自動作成で、投稿日を予約済み(承認待ちのまま)の投稿は、その日時を使う。まだ先の日時で、他の予定と日が重ならないものだけ
  const now = new Date();
  const reserved = new Map(posts.filter((p) => ok.includes(p.id) && p.scheduledAt && p.scheduledAt.getTime() > now.getTime() + RESERVED_MIN_LEAD_MS).map((p) => [p.id, p.scheduledAt as Date]));
  const taken = await takenTimes(ok);
  const keepDays = new Set<string>();
  const keep: string[] = [];
  for (const id of ok) {
    const at = reserved.get(id);
    if (!at) continue;
    const day = jstDayKey(at);
    const clash = taken.some((t) => jstDayKey(t) === day) || keepDays.has(day);
    if (!clash) {
      keep.push(id);
      keepDays.add(day);
    }
  }
  const needSlots = ok.filter((id) => !keep.includes(id));
  const slots = pickNextSlots(
    { weekdays: settings.weekdays, frame: settings.frame, taken: [...taken, ...keep.map((id) => reserved.get(id) as Date)], now },
    needSlots.length
  );
  if (slots.length < needSlots.length) {
    for (const id of needSlots.slice(slots.length)) rejected.push({ id, reason: "投稿できる日が見つかりませんでした(設定の曜日・時間帯を確認してください)。" });
  }
  const updates: { id: string; at: Date }[] = [...keep.map((id) => ({ id, at: reserved.get(id) as Date })), ...needSlots.slice(0, slots.length).map((id, i) => ({ id, at: slots[i] }))];
  await prisma.$transaction(
    updates.map(({ id, at }) =>
      prisma.instagramPost.update({ where: { id }, data: { status: "approved", scheduledAt: at, errorMessage: null, attempts: 0 } })
    ),
    { timeout: 20_000 }
  );
  return { approved: updates.length, rejected };
}

/** 承認を取り消して、承認待ちに戻す(投稿予定も外す)。 */
export async function unapprove(id: string): Promise<boolean> {
  const res = await prisma.instagramPost.updateMany({ where: { id, status: "approved" }, data: { status: "draft", scheduledAt: null } });
  return res.count > 0;
}

export async function skipPost(id: string): Promise<void> {
  await prisma.instagramPost.updateMany({ where: { id, status: { in: ["draft", "approved", "error"] } }, data: { status: "skipped", scheduledAt: null } });
}

/** 投稿予定の日時を変える(承認済みの投稿だけ)。 */
export async function reschedule(id: string, scheduledAt: Date): Promise<boolean> {
  const res = await prisma.instagramPost.updateMany({ where: { id, status: "approved" }, data: { scheduledAt } });
  return res.count > 0;
}

/** エラーの投稿を、もう一度投稿できる状態(承認済み・すぐ投稿)にする。 */
export async function retry(id: string): Promise<boolean> {
  const res = await prisma.instagramPost.updateMany({
    where: { id, status: "error" },
    data: { status: "approved", scheduledAt: new Date(), attempts: 0, errorMessage: null },
  });
  return res.count > 0;
}

/**
 * 投稿済みの投稿を、下書きに戻す(Instagram側で削除したあとに、もう一度使うため)。
 * 投稿の記録(投稿ID・URL・日時・コンテナ)は消す。台本・キャプション・画像はそのまま残す。
 * Instagramに残っているかどうかは、ここでは調べない(呼び出し側の確認に任せる)。
 */
export async function revertToDraft(id: string): Promise<boolean> {
  const res = await prisma.instagramPost.updateMany({
    where: { id, status: "posted" },
    data: { status: "draft", scheduledAt: null, creationId: null, mediaId: null, permalink: null, postedAt: null, attempts: 0, errorMessage: null },
  });
  return res.count > 0;
}

/** 投稿(画像も)を削除する。投稿済みのものは、履歴として残すため削除できない。 */
export async function deletePost(id: string): Promise<boolean> {
  const post = await prisma.instagramPost.findUnique({ where: { id }, select: { status: true, slideKeys: true, reels: { select: { id: true, status: true, sceneKeys: true, videoKey: true } } } });
  if (!post || post.status === "posted" || post.status === "publishing") return false;
  // ストーリー・リール(元の投稿と一緒に消える)が投稿済み・投稿中なら、履歴を残すため、消さない
  if (post.reels.some((r) => r.status === "posted" || r.status === "publishing")) return false;
  await prisma.instagramPost.delete({ where: { id } });
  const reelKeys = post.reels.flatMap((r) => [...stringList(r.sceneKeys), ...(r.videoKey ? [r.videoKey] : [])]);
  await Promise.allSettled([...stringList(post.slideKeys), ...reelKeys].map((k) => deleteFileFromR2(k)));
  return true;
}

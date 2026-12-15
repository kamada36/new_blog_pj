import "server-only";
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { jstDateKey } from "@/lib/viewAnalytics";
import { contentPath } from "@/lib/slug";
import { mapWithConcurrency } from "@/lib/ai/linkIndex";
import { describeAiError } from "@/lib/ai/provider";
import { generateSnsPosts, rephraseSnsPost, type SnsArticleSource } from "./generate";
import {
  DEFAULT_REPLY_DELAY,
  DEFAULT_TIME_FRAMES,
  isTimeKey,
  minutesToTime,
  parseTimeFrames,
  SNS_VARIANT_NUMBERS,
  stringifyTimeFrames,
  timeToMinutes,
  type SnsStatus,
  type TimeFrame,
} from "./format";
import { isUsedHistory, planRotation, summarizeRotation, type ArticleUsage, type RotationArticle, type WaitingArticle } from "./rotation";
import { addDaysToDateKey, pickTimes, type PickedTimes } from "./schedule";

/** 1回の呼び出し(Server Action)で文面を作る記事数。Netlifyの関数は60秒で打ち切られるため、画面側で繰り返し呼ぶ。 */
export const SNS_BATCH_SIZE = 6;
const AI_CONCURRENCY = 3;
/** 公開からこの日数以内の記事は「新記事」として、まだ使っていない記事の中で先に使う */
const NEW_ARTICLE_DAYS = 14;
/** 1回の呼び出しで言い回しを変える投稿の数(Netlifyの60秒の制限に収める) */
const REPHRASE_BATCH_SIZE = 6;
const DAY_MS = 24 * 60 * 60 * 1000;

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

function toSource(article: SourceRow): SnsArticleSource {
  return {
    title: article.title,
    metaDescription: article.metaDescription,
    excerpt: article.excerpt,
    contentMarkdown: article.contentMarkdown,
    summary: article.linkIndex?.summary,
    keywords: article.linkIndex?.keywords,
  };
}

export interface SnsStats {
  publishedArticles: number;
  articlesWithPosts: number;
  draft: number;
  approvedUnscheduled: number;
  scheduledUpcoming: number;
  /** 日付は決まっていて、承認を待っている投稿(言い回しを変えた版など) */
  scheduledAwaitingApproval: number;
  /** そのうち、言い回しの変更がまだの投稿 */
  pendingRephrase: number;
  skipped: number;
}

export async function getSnsStats(): Promise<SnsStats> {
  const today = jstDateKey(new Date());
  const [publishedArticles, articlesWithPosts, draft, approvedUnscheduled, scheduledUpcoming, scheduledAwaitingApproval, pendingRephrase, skipped] = await Promise.all([
    prisma.article.count({ where: { status: "published" } }),
    prisma.article.count({ where: { status: "published", snsPosts: { some: {} } } }),
    prisma.snsPost.count({ where: { status: "draft" } }),
    prisma.snsPost.count({ where: { status: "approved", scheduledDate: null } }),
    prisma.snsPost.count({ where: { status: "approved", scheduledDate: { gte: today } } }),
    prisma.snsPost.count({ where: { status: "draft", scheduledDate: { gte: today } } }),
    prisma.snsPost.count({ where: pendingRephraseWhere(today) }),
    prisma.snsPost.count({ where: { status: "skipped" } }),
  ]);
  return {
    publishedArticles,
    articlesWithPosts,
    draft,
    approvedUnscheduled,
    scheduledUpcoming,
    scheduledAwaitingApproval,
    pendingRephrase,
    skipped,
  };
}

export interface SnsBatchResult {
  /** 今回、文面を作れた記事の数 */
  generated: number;
  failed: { articleId: string; title: string; error: string }[];
  /** 文面がまだ無い公開記事の数(今回失敗した記事を除く) */
  remaining: number;
}

/** 文面のまだ無い公開記事を、新しい順に SNS_BATCH_SIZE 件ぶん処理する。 */
export async function generateNextBatch(excludeIds: string[], deps: { generate?: typeof generateSnsPosts } = {}): Promise<SnsBatchResult> {
  const generate = deps.generate ?? generateSnsPosts;
  const where = { status: "published", snsPosts: { none: {} }, id: { notIn: excludeIds } };
  const articles = await prisma.article.findMany({
    where,
    orderBy: { publishedAt: "desc" },
    take: SNS_BATCH_SIZE,
    select: { id: true, ...SOURCE_SELECT },
  });

  const failed: SnsBatchResult["failed"] = [];
  let generated = 0;
  await mapWithConcurrency(articles, AI_CONCURRENCY, async (article) => {
    try {
      const posts = await generate(toSource(article), SNS_VARIANT_NUMBERS);
      await prisma.snsPost.createMany({
        data: posts.map((p) => ({ articleId: article.id, variant: p.variant, mainText: p.mainText, replyBody: p.replyBody })),
        skipDuplicates: true,
      });
      generated++;
    } catch (error) {
      console.error(`[sns] 「${article.title}」の投稿文の生成に失敗しました:`, error);
      failed.push({ articleId: article.id, title: article.title, error: describeAiError(error) });
    }
  });

  const skipIds = [...excludeIds, ...failed.map((f) => f.articleId)];
  const remaining = await prisma.article.count({ where: { ...where, id: { notIn: skipIds } } });
  return { generated, failed, remaining };
}

/** 1件の文面を、同じ切り口で作り直す。 */
export async function regeneratePost(postId: string): Promise<void> {
  const post = await prisma.snsPost.findUnique({
    where: { id: postId },
    select: { id: true, variant: true, status: true, scheduledDate: true, article: { select: SOURCE_SELECT } },
  });
  if (!post) throw new Error("投稿が見つかりませんでした。");
  if (isUsedHistory(post, jstDateKey(new Date()))) throw new Error("使用済みの投稿は、履歴として残すため作り直せません。");

  const [generated] = await generateSnsPosts(toSource(post.article), [post.variant]);
  if (!generated) throw new Error("AIが投稿文を返しませんでした。");
  // 文面が変わるので、承認は取り消して確認し直してもらう(日付・枠はそのまま残す)
  await prisma.snsPost.update({
    where: { id: postId },
    data: { mainText: generated.mainText, replyBody: generated.replyBody, status: "draft", needsRephrase: false },
  });
}

// ─── 順番制の割り当て ─────────────────────────────────────────────────────

const CLEARED_SCHEDULE = { scheduledDate: null, slot: null, scheduledTime: null, replyTime: null };

function pendingRephraseWhere(today: string) {
  return { needsRephrase: true, status: "draft", scheduledDate: { gte: today }, article: { status: "published" } };
}

/**
 * 日付の無くなった「言い回しの変更前の写し」を削除する。中身は元の投稿と同じで、必要になれば割り当てで作り直せる。
 * 残すと、承認を待つ文面があるとみなされて、順番が止まってしまう。スキップした写しは、その切り口を使わない印なので残す。
 */
export async function deleteUnusedCopies(): Promise<void> {
  await prisma.snsPost.deleteMany({ where: { needsRephrase: true, scheduledDate: null, status: { not: "skipped" } } });
}

/** 承認されないまま投稿日を過ぎた割り当ては、投稿されていないので解除する(使用回数に数えない)。 */
async function releaseExpiredReservations(today: string): Promise<void> {
  await prisma.snsPost.updateMany({ where: { scheduledDate: { lt: today }, status: { not: "approved" } }, data: CLEARED_SCHEDULE });
  await deleteUnusedCopies();
}

async function loadRotationArticles(now: Date): Promise<RotationArticle[]> {
  const rows = await prisma.article.findMany({
    where: { status: "published" },
    select: {
      id: true,
      title: true,
      publishedAt: true,
      viewCount: true,
      snsPosts: {
        select: { id: true, variant: true, cycle: true, status: true, scheduledDate: true, slot: true, scheduledTime: true },
      },
    },
  });
  return rows.map((a) => ({
    id: a.id,
    title: a.title,
    isNew: a.publishedAt !== null && now.getTime() - a.publishedAt.getTime() <= NEW_ARTICLE_DAYS * DAY_MS,
    viewCount: a.viewCount,
    posts: a.snsPosts,
  }));
}

/** 公開中の記事の使用状況(次に使う順)。 */
export async function getRotationUsage(): Promise<ArticleUsage[]> {
  const now = new Date();
  return summarizeRotation(await loadRotationArticles(now), jstDateKey(now));
}

export interface ScheduleResult {
  scheduled: number;
  /** そのうち、同じ文面をもう一度使う分(言い回しを変えて、承認が必要) */
  reused: number;
  emptySlots: number;
  waiting: Pick<WaitingArticle, "title" | "reason">[];
}

/**
 * 明日以降の空いている枠に、順番制(rotation.ts)で投稿を割り当て、時刻も決める。
 * 使い切った文面をもう一度使う分は、写しの投稿を「承認待ち・言い回しの変更前」で作る(このあと rephraseNextBatch で言い回しを変える)。
 */
export async function scheduleApprovedPosts(options: {
  postsPerDay: number;
  days: number;
  /** 最初の日(明日以降)。省略すると明日 */
  startDate?: string;
  /** 承認前の文面にも、日付を予約する(承認待ちのまま。週次の自動作成用) */
  reserveDrafts?: boolean;
}): Promise<ScheduleResult> {
  const now = new Date();
  const today = jstDateKey(now);
  const startDate = options.startDate && options.startDate > today ? options.startDate : addDaysToDateKey(today, 1);
  const settings = await getSnsSettings();
  await releaseExpiredReservations(today);

  const [articles, occupied] = await Promise.all([
    loadRotationArticles(now),
    prisma.snsPost.findMany({ where: { scheduledDate: { gte: startDate } }, select: { scheduledDate: true, slot: true } }),
  ]);

  const plan = planRotation({
    articles,
    occupied: occupied.flatMap((o) => (o.scheduledDate && o.slot ? [{ date: o.scheduledDate, slot: o.slot }] : [])),
    today,
    startDate,
    days: options.days,
    postsPerDay: options.postsPerDay,
    slotCount: settings.frames.length,
    reserveDrafts: options.reserveDrafts,
  });

  const assignments = plan.assignments.map((a) => ({ ...a, id: a.kind === "fresh" ? a.postId : randomUUID() }));
  const reuses = assignments.flatMap((a) => (a.kind === "reuse" ? [a] : []));
  const sources = await prisma.snsPost.findMany({
    where: { id: { in: [...new Set(reuses.map((r) => r.sourcePostId))] } },
    select: { id: true, mainText: true, replyBody: true },
  });
  const sourceById = new Map(sources.map((s) => [s.id, s]));
  const copies = reuses.map((r) => {
    const source = sourceById.get(r.sourcePostId);
    if (!source) throw new Error("元の投稿が見つかりませんでした。画面を読み込み直して、もう一度割り当ててください。");
    return {
      id: r.id,
      articleId: r.articleId,
      variant: r.variant,
      cycle: r.cycle,
      mainText: source.mainText,
      replyBody: source.replyBody,
      status: "draft",
      needsRephrase: true,
    };
  });

  // 日付・枠と一緒に、メインと返信の時刻も決める(同じ日の他の投稿と、同じ分にならないようにする)
  const times = await pickTimesFor(assignments, settings);
  const timeById = new Map(times.map((t) => [t.id, t]));
  const updates = assignments.map((a) => ({
    id: a.id,
    date: a.date,
    slot: a.slot,
    time: timeById.get(a.id)?.time ?? null,
    replyTime: timeById.get(a.id)?.replyTime ?? null,
  }));
  // 写しの作成と日付の割り当ては、まとめて反映する(日付の無い写しが残らないように)
  await prisma.$transaction(
    async (tx) => {
      if (copies.length > 0) await tx.snsPost.createMany({ data: copies });
      await applyScheduleUpdates(updates, tx);
    },
    { timeout: 20_000 }
  );

  return {
    scheduled: assignments.length,
    reused: copies.length,
    emptySlots: plan.emptySlots,
    waiting: plan.waiting.map(({ title, reason }) => ({ title, reason })),
  };
}

export interface RephraseBatchResult {
  rephrased: number;
  failed: { postId: string; title: string; error: string }[];
  /** 言い回しの変更がまだの投稿の数(今回失敗したものを除く) */
  remaining: number;
}

/** もう一度使う投稿の言い回しを、投稿日の近い順に数件ぶん変える。変えた投稿は「承認待ち」のまま。 */
export async function rephraseNextBatch(excludeIds: string[], deps: { rephrase?: typeof rephraseSnsPost } = {}): Promise<RephraseBatchResult> {
  const rephrase = deps.rephrase ?? rephraseSnsPost;
  const today = jstDateKey(new Date());
  const pending = await prisma.snsPost.findMany({
    where: { ...pendingRephraseWhere(today), id: { notIn: excludeIds } },
    orderBy: [{ scheduledDate: "asc" }, { slot: "asc" }],
    select: { id: true, articleId: true, variant: true, cycle: true, mainText: true, replyBody: true, article: { select: { title: true } } },
  });
  // 同じ記事・切り口の分は、回の若いものから1件ずつ。前の回の文面ができてから次を作る(同じ言い回しにならないように)
  const keyOf = (p: { articleId: string; variant: number }) => `${p.articleId}#${p.variant}`;
  const firstCycle = new Map<string, number>();
  for (const p of pending) firstCycle.set(keyOf(p), Math.min(p.cycle, firstCycle.get(keyOf(p)) ?? p.cycle));
  const batch = pending.filter((p) => p.cycle === firstCycle.get(keyOf(p))).slice(0, REPHRASE_BATCH_SIZE);

  const failed: RephraseBatchResult["failed"] = [];
  let rephrased = 0;
  await mapWithConcurrency(batch, AI_CONCURRENCY, async (post) => {
    try {
      const previous = await prisma.snsPost.findMany({
        where: { articleId: post.articleId, variant: post.variant, cycle: { lt: post.cycle }, needsRephrase: false },
        orderBy: { cycle: "desc" },
        take: 3,
        select: { mainText: true, replyBody: true },
      });
      const text = await rephrase(previous[0] ?? post, previous);
      // 生成中に手で編集された投稿は、上書きしない
      const updated = await prisma.snsPost.updateMany({
        where: { id: post.id, needsRephrase: true },
        data: { mainText: text.mainText, replyBody: text.replyBody, needsRephrase: false },
      });
      rephrased += updated.count;
    } catch (error) {
      console.error(`[sns] 「${post.article.title}」の言い回しの変更に失敗しました:`, error);
      failed.push({ postId: post.id, title: post.article.title, error: describeAiError(error) });
    }
  });

  const skipIds = [...excludeIds, ...failed.map((f) => f.postId)];
  const remaining = await prisma.snsPost.count({ where: { ...pendingRephraseWhere(today), id: { notIn: skipIds } } });
  return { rephrased, failed, remaining };
}

export interface StatusChangeResult {
  count: number;
  /** 使用履歴のため、変えなかった数 */
  locked: number;
  /** 言い回しの変更がまだのため、承認しなかった数 */
  unrephrased: number;
}

/** 承認・スキップ・承認待ちへの戻し。承認済み以外にしたものは、日付・枠の割り当ても外す。使用履歴は変えない。 */
export async function changePostStatus(ids: string[], status: SnsStatus): Promise<StatusChangeResult> {
  const today = jstDateKey(new Date());
  await releaseExpiredReservations(today);
  const rows = await prisma.snsPost.findMany({
    where: { id: { in: ids } },
    select: { id: true, status: true, scheduledDate: true, needsRephrase: true },
  });

  const locked = status === "approved" ? [] : rows.filter((r) => isUsedHistory(r, today));
  const unrephrased = status === "approved" ? rows.filter((r) => r.needsRephrase) : [];
  const excluded = new Set([...locked, ...unrephrased].map((r) => r.id));
  const targets = rows.filter((r) => !excluded.has(r.id)).map((r) => r.id);

  const result = await prisma.snsPost.updateMany({
    where: { id: { in: targets } },
    data: status === "approved" ? { status } : { status, ...CLEARED_SCHEDULE },
  });
  await deleteUnusedCopies();
  return { count: result.count, locked: locked.length, unrephrased: unrephrased.length };
}

export interface ScheduleUpdate {
  id: string;
  date: string;
  slot: number;
  time: string | null;
  replyTime: string | null;
}

/**
 * 投稿の日付・枠・時刻を、1回のSQLでまとめて更新する(全件が一度に反映され、途中までの更新にはならない)。
 * 1件ずつの update を $transaction に並べると、本番(NetlifyからシンガポールのDBへの往復が遅い環境)では
 * Prismaのトランザクションの制限時間(5秒)を超えて失敗するため、件数によらず1往復で済ませる。
 */
export async function applyScheduleUpdates(updates: ScheduleUpdate[], db: Pick<typeof prisma, "$executeRaw"> = prisma): Promise<void> {
  if (updates.length === 0) return;
  await db.$executeRaw`
    UPDATE "SnsPost" AS p
    SET "scheduledDate" = v."date",
        "slot" = v."slot",
        "scheduledTime" = v."time",
        "replyTime" = v."replyTime",
        "updatedAt" = (NOW() AT TIME ZONE 'UTC')
    FROM unnest(
      ${updates.map((u) => u.id)}::text[],
      ${updates.map((u) => u.date)}::text[],
      ${updates.map((u) => u.slot)}::int[],
      ${updates.map((u) => u.time)}::text[],
      ${updates.map((u) => u.replyTime)}::text[]
    ) AS v("id", "date", "slot", "time", "replyTime")
    WHERE p."id" = v."id"`;
}

/** 明日以降に割り当てた日付・枠・時刻を解除する(今日以前の分は、すでにツールへ渡した可能性があるため残す)。 */
export async function clearUpcomingSchedule(): Promise<number> {
  const tomorrow = addDaysToDateKey(jstDateKey(new Date()), 1);
  const result = await prisma.snsPost.updateMany({
    where: { scheduledDate: { gte: tomorrow } },
    data: CLEARED_SCHEDULE,
  });
  await deleteUnusedCopies();
  return result.count;
}

// ─── 設定(時間枠・返信までの間隔) ─────────────────────────────────────────

const SETTING_ID = "default";

export interface SnsSettings {
  frames: TimeFrame[];
  replyDelayMin: number;
  replyDelayMax: number;
}

export async function getSnsSettings(): Promise<SnsSettings> {
  const row = await prisma.snsSetting.findUnique({ where: { id: SETTING_ID } });
  return {
    frames: parseTimeFrames(row?.timeFrames ?? DEFAULT_TIME_FRAMES) ?? parseTimeFrames(DEFAULT_TIME_FRAMES)!,
    replyDelayMin: row?.replyDelayMin ?? DEFAULT_REPLY_DELAY.min,
    replyDelayMax: row?.replyDelayMax ?? DEFAULT_REPLY_DELAY.max,
  };
}

export async function saveSnsSettings(settings: SnsSettings): Promise<void> {
  const data = {
    timeFrames: stringifyTimeFrames(settings.frames),
    replyDelayMin: settings.replyDelayMin,
    replyDelayMax: settings.replyDelayMax,
  };
  await prisma.snsSetting.upsert({ where: { id: SETTING_ID }, create: { id: SETTING_ID, ...data }, update: data });
}

// ─── 投稿時刻 ─────────────────────────────────────────────────────────────

/** 指定の日付に、すでに決まっている時刻(メイン・返信とも)を、分で表して集める。除外するIDの投稿は数えない。 */
async function loadUsedMinutes(dates: string[], excludeIds: string[]): Promise<Map<string, number[]>> {
  const used = new Map<string, number[]>();
  if (dates.length === 0) return used;
  const rows = await prisma.snsPost.findMany({
    where: { scheduledDate: { in: dates }, id: { notIn: excludeIds } },
    select: { scheduledDate: true, scheduledTime: true, replyTime: true },
  });
  for (const row of rows) {
    if (!row.scheduledDate) continue;
    const list = used.get(row.scheduledDate) ?? [];
    for (const time of [row.scheduledTime, row.replyTime]) if (time && isTimeKey(time)) list.push(timeToMinutes(time));
    used.set(row.scheduledDate, list);
  }
  return used;
}

/** 日付・枠の決まった投稿に、メインと返信の時刻を決める(DBには書かない)。 */
async function pickTimesFor(
  targets: { id: string; date: string; slot: number }[],
  settings: SnsSettings
): Promise<PickedTimes[]> {
  const usedByDate = await loadUsedMinutes([...new Set(targets.map((t) => t.date))], targets.map((t) => t.id));
  return pickTimes({
    targets,
    frames: settings.frames,
    usedByDate,
    delay: { min: settings.replyDelayMin, max: settings.replyDelayMax },
  });
}

/** 1件の投稿の、日付・枠から時刻を決める(管理画面で日付や枠を手で変えたとき、時刻が空のときに使う)。 */
export async function pickTimesForPost(id: string, date: string, slot: number): Promise<PickedTimes | null> {
  const settings = await getSnsSettings();
  const [picked] = await pickTimesFor([{ id, date, slot }], settings);
  return picked ?? null;
}

/** メインの時刻から、返信の時刻(数分後。同じ日に収める)を決める。メインを手で指定したとき用。 */
export async function pickReplyTime(mainTime: string): Promise<string> {
  const { replyDelayMin, replyDelayMax } = await getSnsSettings();
  const delay = replyDelayMin + Math.floor(Math.random() * (replyDelayMax - replyDelayMin + 1));
  return minutesToTime(Math.min(timeToMinutes(mainTime) + delay, 23 * 60 + 59));
}

/** 日付・枠はあるのに時刻が未設定の、承認済みの投稿(今日以降)に、時刻を決めて保存する。 */
export async function fillMissingTimes(): Promise<number> {
  const today = jstDateKey(new Date());
  const rows = await prisma.snsPost.findMany({
    where: {
      status: "approved",
      scheduledDate: { gte: today },
      slot: { not: null },
      OR: [{ scheduledTime: null }, { replyTime: null }],
    },
    select: { id: true, scheduledDate: true, slot: true },
  });
  const targets = rows.flatMap((r) => (r.scheduledDate && r.slot ? [{ id: r.id, date: r.scheduledDate, slot: r.slot }] : []));
  const picked = await pickTimesFor(targets, await getSnsSettings());
  const targetById = new Map(targets.map((t) => [t.id, t]));
  await applyScheduleUpdates(
    picked.flatMap((p) => {
      const target = targetById.get(p.id);
      return target ? [{ id: p.id, date: target.date, slot: target.slot, time: p.time, replyTime: p.replyTime }] : [];
    })
  );
  return picked.length;
}

export interface QueueRow {
  id: string;
  articleId: string;
  title: string;
  url: string;
  date: string;
  slot: number;
  /** メイン・返信の時刻(HH:mm)。未設定ならnull */
  time: string | null;
  replyTime: string | null;
  mainText: string;
  replyText: string;
}

function siteUrl(): string {
  return (process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
}

/** 承認済みで、期間内に日付・枠が割り当てられている投稿(公開中の記事のものだけ)。日付・枠の順。 */
export async function loadQueueRows(range: { from: string; to: string }): Promise<QueueRow[]> {
  const posts = await prisma.snsPost.findMany({
    where: {
      status: "approved",
      scheduledDate: { gte: range.from, lte: range.to },
      slot: { not: null },
      article: { status: "published" },
    },
    orderBy: [{ scheduledDate: "asc" }, { scheduledTime: "asc" }, { slot: "asc" }, { createdAt: "asc" }],
    select: {
      id: true,
      articleId: true,
      mainText: true,
      replyBody: true,
      scheduledDate: true,
      scheduledTime: true,
      replyTime: true,
      slot: true,
      article: { select: { title: true, slug: true } },
    },
  });

  const base = siteUrl();
  return posts.flatMap((p) => {
    if (!p.scheduledDate || !p.slot) return [];
    const url = `${base}${contentPath(p.article.slug)}`;
    return [
      {
        id: p.id,
        articleId: p.articleId,
        title: p.article.title,
        url,
        date: p.scheduledDate,
        slot: p.slot,
        time: p.scheduledTime,
        replyTime: p.replyTime,
        mainText: p.mainText,
        // 返信の本文の後に、空行を1つ空けてURLを置く
        replyText: `${p.replyBody}\n\n${url}`,
      },
    ];
  });
}

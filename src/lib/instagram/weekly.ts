import { prisma } from "@/lib/prisma";
import { addDaysToDateKey } from "@/lib/sns/schedule";
import { targetWeekStart, weekdayOf } from "@/lib/sns/weekly";
import { jstDateKey } from "@/lib/viewAnalytics";
import type { generateInstagramScript } from "./generate";
import { pickSlotsForDays } from "./schedule";
import { getInstagramSettings } from "./settings";
import { createDraftScript, pickCandidates } from "./store";

// 毎週日曜の、Instagram投稿案の自動作成(運用の自動化)。承認と画像づくりは人が行う。
//   1. 狙いの週(日曜に動かすと、来週の次の週の月〜日)に、設定した本数ぶんの投稿日を決める(1日1投稿まで)
//   2. 台本をまだ画像にしていない承認待ちの案(日付なし)があれば、先にそれへ日付を予約する
//   3. 足りない分は、使った切り口の少ない記事から、AIで台本を作って承認待ちにし、日付を予約する
// 画像は、サーバーの関数では描けない(画像処理のライブラリが重い)ので、管理画面の「画像をまとめて作る」で作る。
// 承認すると、予約した日時のまま自動投稿の対象になる(承認されないまま日時を過ぎた案は、投稿されない)。
// 何度動かしても、空いている日だけを埋めるので、結果は変わらない。

const SETTING_ID = "default";
export const IG_WEEKLY_LIMITS = { count: { min: 1, max: 7 }, weeksAhead: { min: 1, max: 4 } } as const;
const DEFAULT_BUDGET_MS = 6 * 60 * 1000;
/** 1回の実行で作る台本の最大数(1週間に1日1投稿まで) */
const MAX_PER_WEEK = 7;

export interface InstagramWeeklySettings {
  enabled: boolean;
  count: number;
  weeksAhead: number;
}

export async function getInstagramWeeklySettings(): Promise<InstagramWeeklySettings> {
  const row = await prisma.instagramSetting.findUnique({ where: { id: SETTING_ID }, select: { weeklyAuto: true, weeklyCount: true, weeklyWeeksAhead: true } });
  return { enabled: row?.weeklyAuto ?? false, count: row?.weeklyCount ?? 3, weeksAhead: row?.weeklyWeeksAhead ?? 2 };
}

export function validateInstagramWeeklySettings(input: InstagramWeeklySettings): string | null {
  const { count, weeksAhead } = IG_WEEKLY_LIMITS;
  if (!Number.isInteger(input.count) || input.count < count.min || input.count > count.max) return `1週間の本数は、${count.min}〜${count.max}の整数で指定してください。`;
  if (!Number.isInteger(input.weeksAhead) || input.weeksAhead < weeksAhead.min || input.weeksAhead > weeksAhead.max) return `何週先かは、${weeksAhead.min}〜${weeksAhead.max}の整数で指定してください。`;
  return null;
}

export async function saveInstagramWeeklySettings(input: InstagramWeeklySettings): Promise<void> {
  const data = { weeklyAuto: input.enabled, weeklyCount: input.count, weeklyWeeksAhead: input.weeksAhead };
  await prisma.instagramSetting.upsert({ where: { id: SETTING_ID }, create: { id: SETTING_ID, ...data }, update: data });
}

/** 日本時間の日付キー(yyyy-MM-dd) */
function dayKeyOf(date: Date): string {
  return new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * 空いている日(free)から、k 日を選ぶ。設定の曜日(preferred)の日を先に使い、k が少ないときは、間隔がなるべく均等になるよう選ぶ。
 * 結果は日付順。
 */
export function pickDays(week: string[], busy: Set<string>, preferred: number[], k: number): string[] {
  const free = week.filter((d) => !busy.has(d));
  if (k <= 0) return [];
  const first = free.filter((d) => preferred.includes(weekdayOf(d)));
  const rest = free.filter((d) => !preferred.includes(weekdayOf(d)));
  const chosen: string[] = [];
  if (first.length >= k) {
    // 設定の曜日のうち、k 日を均等に選ぶ(例: 月水金から2日なら、月と金)
    for (let i = 0; i < k; i++) chosen.push(first[k === 1 ? 0 : Math.round((i * (first.length - 1)) / (k - 1))]);
  } else {
    chosen.push(...first, ...rest.slice(0, k - first.length));
  }
  return [...new Set(chosen)].sort();
}

export interface InstagramWeeklySummary {
  status: "ok" | "skipped" | "error";
  reason?: string;
  start: string;
  end: string;
  /** 台本を新しく作った数 */
  created: number;
  /** すでにあった承認待ちの案に、日付を予約した数 */
  reservedExisting: number;
  /** 狙いの週の、承認待ちの案の数 */
  awaitingApproval: number;
  /** そのうち、画像がまだ最新でない案の数(管理画面の「画像をまとめて作る」が必要) */
  needImages: number;
  errors: string[];
}

export interface InstagramWeeklyDeps {
  generate?: typeof generateInstagramScript;
}

/** 画像がまだ無い(または描き直しが必要な)承認待ちの案のid。ページ数のわからない案も含めて返す。 */
export async function listDraftsNeedingImages(range?: { start: string; end: string }): Promise<string[]> {
  const rows = await prisma.instagramPost.findMany({
    where: { status: "draft", ...(range ? { scheduledAt: { gte: new Date(`${range.start}T00:00:00+09:00`), lt: new Date(`${addDaysToDateKey(range.end, 1)}T00:00:00+09:00`) } } : {}) },
    select: { id: true, slideUrls: true },
  });
  return rows.filter((r) => !Array.isArray(r.slideUrls) || r.slideUrls.length < 2).map((r) => r.id);
}

export async function runInstagramWeekly(
  options: { now?: Date; force?: boolean; heartbeat?: () => Promise<unknown>; budgetMs?: number; deps?: InstagramWeeklyDeps } = {}
): Promise<InstagramWeeklySummary | null> {
  const now = options.now ?? new Date();
  const settings = await getInstagramWeeklySettings();
  if (!settings.enabled) return null;
  const today = jstDateKey(now);
  if (!options.force && weekdayOf(today) !== 0) return null;

  const start = targetWeekStart(today, settings.weeksAhead);
  const end = addDaysToDateKey(start, 6);
  const summary: InstagramWeeklySummary = { status: "ok", start, end, created: 0, reservedExisting: 0, awaitingApproval: 0, needImages: 0, errors: [] };

  const ops = await prisma.opsSetting.findUnique({ where: { id: "default" }, select: { paused: true } });
  if (ops?.paused) return { ...summary, status: "skipped", reason: "一時停止中のため、作成しませんでした。" };
  const ig = await getInstagramSettings();
  if (!ig.connected) return { ...summary, status: "skipped", reason: "Instagramが連携されていないため、作成しませんでした。" };

  const deadline = Date.now() + (options.budgetMs ?? DEFAULT_BUDGET_MS);
  const beat = async () => {
    await options.heartbeat?.();
  };

  // 狙いの週の、すでに埋まっている日(承認待ち・承認済み・投稿中・投稿済みの日付)
  const week = Array.from({ length: 7 }, (_, i) => addDaysToDateKey(start, i));
  const lower = new Date(`${start}T00:00:00+09:00`);
  const upper = new Date(`${addDaysToDateKey(end, 1)}T00:00:00+09:00`);
  const existing = await prisma.instagramPost.findMany({
    where: { status: { in: ["draft", "approved", "publishing", "posted"] }, scheduledAt: { gte: lower, lt: upper } },
    select: { scheduledAt: true },
  });
  const busy = new Set(existing.flatMap((p) => (p.scheduledAt ? [dayKeyOf(p.scheduledAt)] : [])));
  const need = Math.min(settings.count, MAX_PER_WEEK) - busy.size;

  if (need > 0) {
    const days = pickDays(week, busy, ig.weekdays, need);
    const slots = pickSlotsForDays(days, ig.frame);
    let used = 0;

    // 1. 日付のまだ無い、承認待ちの案があれば、先に使う(新しく作る前に、溜まった案を消化する)
    const loose = await prisma.instagramPost.findMany({ where: { status: "draft", scheduledAt: null, article: { status: "published" } }, orderBy: { createdAt: "asc" }, take: days.length, select: { id: true } });
    for (const post of loose) {
      if (used >= days.length) break;
      await prisma.instagramPost.update({ where: { id: post.id }, data: { scheduledAt: slots[used] } });
      used++;
      summary.reservedExisting++;
    }

    // 2. 足りない分は、AIで台本を作る
    const exclude: string[] = [];
    while (used < days.length && Date.now() < deadline) {
      await beat();
      const [candidate] = await pickCandidates(1, exclude);
      if (!candidate) {
        summary.errors.push("台本を作れる記事が足りませんでした(すべての記事・切り口を作成済みです)。");
        break;
      }
      exclude.push(candidate.articleId);
      try {
        const draft = await createDraftScript(candidate.articleId, candidate.variant, undefined, { generate: options.deps?.generate });
        await prisma.instagramPost.update({ where: { id: draft.id }, data: { scheduledAt: slots[used] } });
        used++;
        summary.created++;
      } catch (error) {
        summary.errors.push(`「${candidate.title}」の台本を作れませんでした: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (used < days.length && Date.now() >= deadline) summary.errors.push("時間切れのため、一部を作れませんでした(次回の実行で続きを作ります)。");
  }

  summary.awaitingApproval = await prisma.instagramPost.count({ where: { status: "draft", scheduledAt: { gte: lower, lt: upper } } });
  summary.needImages = (await listDraftsNeedingImages({ start, end })).length;
  return summary;
}

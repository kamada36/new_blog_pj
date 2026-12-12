import { jstParts } from "@/lib/jst";

// 運用データ(Search Console・GA4)の日付キー("YYYY-MM-DD")の計算。純粋な関数だけで、DBやサーバー専用の機能には依存しない。

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

export function isDateKey(value: string): boolean {
  return DATE_KEY.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

/** 日本時間の「今日」の日付キー。 */
export function jstTodayKey(now: Date = new Date()): string {
  const { year, month, day } = jstParts(now);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** 日付キーに日数を足す(引くときは負の数)。 */
export function addDays(key: string, days: number): string {
  return new Date(Date.parse(`${key}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** start 〜 end(両端を含む)の日付キーを古い順に並べる。end が start より前なら空。 */
export function dateRange(start: string, end: string): string[] {
  const keys: string[] = [];
  for (let key = start; key <= end && keys.length < 800; key = addDays(key, 1)) keys.push(key);
  return keys;
}

/**
 * 取り込む期間。終了日は「昨日」(日本時間。今日の分はまだ途中のため)、開始日は days 日前。
 * Search Consoleは2日ほど遅れて確定するため、毎回直近の数日を取り直して、確定した値で上書きする。
 */
export function collectRange(days: number, now: Date = new Date()): { start: string; end: string; days: number } {
  const span = Math.min(Math.max(1, Math.floor(days)), 480);
  const end = addDays(jstTodayKey(now), -1);
  return { start: addDays(end, -(span - 1)), end, days: span };
}

/** 日付キーの曜日(0=日 〜 6=土)。 */
export function weekdayOfKey(key: string): number {
  return new Date(`${key}T00:00:00Z`).getUTCDay();
}

/** 日付キーの属するISO週("2026-W50")。週は月曜始まりで、年をまたぐ週は木曜の属する年に数える。 */
export function isoWeekKey(key: string): string {
  const date = new Date(`${key}T00:00:00Z`);
  const dayNumber = (date.getUTCDay() + 6) % 7; // 月曜=0
  date.setUTCDate(date.getUTCDate() - dayNumber + 3); // その週の木曜
  const year = date.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(year, 0, 4));
  const firstDayNumber = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDayNumber + 3);
  const week = 1 + Math.round((date.getTime() - firstThursday.getTime()) / (7 * DAY_MS));
  return `${year}-W${String(week).padStart(2, "0")}`;
}

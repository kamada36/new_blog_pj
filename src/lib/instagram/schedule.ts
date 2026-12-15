import { jstParts } from "@/lib/jst";
import { minutesToTime, timeToMinutes, type IgTimeFrame } from "./format";

// 投稿日時の自動割り当て。設定された曜日のうち、まだ投稿の無い日を、近い順に使う。時刻は、時間帯の範囲内でランダムに決める。
// 日付は日本時間で扱う(サーバーはUTCで動くため)。画面・サーバーのどちらからも使えるよう、Node固有APIには依存しない。

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** 割り当ての先頭は、いまからこの分数より後にする(承認してすぐ・準備中に投稿されないため) */
const MIN_LEAD_MINUTES = 10;
/** 何日先まで探すか */
const SEARCH_DAYS = 120;

/** 日本時間の日付(その日の0:00の瞬間をUTCで表した値)。同じ日かどうかの比較に使う。 */
function jstDayStart(date: Date): number {
  const { year, month, day } = jstParts(date);
  return Date.UTC(year, month - 1, day) - JST_OFFSET_MS;
}

/** 日本時間の「その日の HH:mm」の瞬間。 */
function atJstTime(dayStart: number, minutes: number): Date {
  return new Date(dayStart + minutes * 60 * 1000);
}

export interface SlotRequest {
  /** 投稿する曜日(0=日〜6=土) */
  weekdays: number[];
  frame: IgTimeFrame;
  /** すでに予定がある(または今日投稿した)日時。同じ日には、もう割り当てない */
  taken: Date[];
  now: Date;
  /** 乱数(0以上1未満)。テスト用に差し替えられる */
  random?: () => number;
}

/** 空いている次の投稿日時を、count 件ぶん決める。見つからなければ、見つかった分だけ返す。 */
export function pickNextSlots(request: SlotRequest, count: number): Date[] {
  const { weekdays, frame, now } = request;
  const random = request.random ?? Math.random;
  const usedDays = new Set(request.taken.map(jstDayStart));
  const start = timeToMinutes(frame.start);
  const end = timeToMinutes(frame.end);
  const result: Date[] = [];

  const today = jstDayStart(now);
  for (let offset = 0; offset < SEARCH_DAYS && result.length < count; offset++) {
    const dayStart = today + offset * DAY_MS;
    if (usedDays.has(dayStart)) continue;
    if (!weekdays.includes(jstParts(new Date(dayStart + DAY_MS / 2)).weekday)) continue;

    let from = start;
    if (offset === 0) {
      const nowMinutes = jstParts(now).hour * 60 + jstParts(now).minute;
      from = Math.max(start, nowMinutes + MIN_LEAD_MINUTES);
      if (from >= end) continue;
    }
    const minutes = from + Math.floor(random() * (end - from));
    result.push(atJstTime(dayStart, minutes));
    usedDays.add(dayStart);
  }
  return result;
}

/**
 * 日付(日本時間の yyyy-MM-dd)ごとに、時間帯の範囲内でランダムな投稿時刻を決める。日付と同じ順で返す。
 * 週次の自動作成が、狙いの週の投稿予定を、承認前に予約するために使う。
 */
export function pickSlotsForDays(dayKeys: string[], frame: IgTimeFrame, random: () => number = Math.random): Date[] {
  const start = timeToMinutes(frame.start);
  const end = timeToMinutes(frame.end);
  return dayKeys.map((key) => {
    const [year, month, day] = key.split("-").map(Number);
    const dayStart = Date.UTC(year, month - 1, day) - JST_OFFSET_MS;
    return atJstTime(dayStart, start + Math.floor(random() * Math.max(1, end - start)));
  });
}

/** 日本時間の「M/D(曜) HH:mm」。画面の表示用。 */
export function formatJst(date: Date): string {
  const p = jstParts(date);
  const weekday = ["日", "月", "火", "水", "木", "金", "土"][p.weekday];
  return `${p.month}/${p.day}(${weekday}) ${minutesToTime(p.hour * 60 + p.minute)}`;
}

/** `<input type="datetime-local">` 用の、日本時間の "yyyy-MM-ddTHH:mm"。 */
export function toJstInputValue(date: Date): string {
  const p = jstParts(date);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

/** `datetime-local` の値(日本時間)を、実際の瞬間にする。形式が正しくなければ null。 */
export function fromJstInputValue(value: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const [, y, mo, d, h, mi] = m.map(Number);
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi) - JST_OFFSET_MS);
  return Number.isNaN(date.getTime()) ? null : date;
}

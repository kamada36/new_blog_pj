import { jstParts } from "@/lib/jst";

// リールの自動作成: 投稿予定の日時の決め方。フィード投稿から一定時間(既定3時間)あとに投稿する。
// 夜中・早朝は避けたいので、投稿できる時間帯(日本時間 8:00〜22:00)を外れるときは、翌朝(8:00〜10:00のどこか)にずらす。
// 画面・サーバー・Netlifyの関数のどこからも使えるよう、Node固有APIには依存しない。

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
/** 投稿できる時間帯(日本時間の分)。これを外れたら、翌朝にずらす */
export const REEL_WINDOW_START = 8 * 60;
export const REEL_WINDOW_END = 22 * 60;
/** 翌朝にずらすときの、朝の幅(開始から何分の間でランダムに決めるか) */
const MORNING_SPREAD_MINUTES = 120;
/** 「いま」からこれより先にする(動画ができてすぐ・準備中に投稿されないため) */
const MIN_LEAD_MS = 10 * MINUTE_MS;
/**
 * 投稿する関数(instagram-publish-scheduled)は毎時0分にだけ動く。フィードも0分の回で投稿されるため、「投稿の1時間後」は0分を数十秒過ぎた時刻になり、
 * そのままでは、次の回(約1時間後)まで投稿されない。0分を過ぎてこの幅より手前なら、0分にそろえる。
 */
const HOUR_SNAP_MS = 15 * MINUTE_MS;

export const REEL_DELAY_HOURS_MIN = 1;
export const REEL_DELAY_HOURS_MAX = 12;

/** 日本時間のその日の0:00(UTC表現) */
function jstDayStart(date: Date): number {
  const { year, month, day } = jstParts(date);
  return Date.UTC(year, month - 1, day) - JST_OFFSET_MS;
}

/** 設定の「何時間後」を、範囲内の整数にする(壊れた値は既定の3時間) */
export function normalizeDelayHours(value: unknown): number {
  const n = typeof value === "number" ? Math.round(value) : NaN;
  if (!Number.isFinite(n)) return 3;
  return Math.min(REEL_DELAY_HOURS_MAX, Math.max(REEL_DELAY_HOURS_MIN, n));
}

/**
 * フィード投稿(postedAt)の delayHours 時間後を目安に、リールの投稿日時を決める。
 *  - 目安の時刻が0分の少し後なら、0分にそろえる(投稿する関数が毎時0分にだけ動くため)
 *  - 動画ができるのが遅れて、その時刻が過ぎそうなら、いまから10分後
 *  - 投稿できる時間帯(8:00〜22:00)を外れたら、翌朝(夜中・早朝なら、その日の朝)の8:00〜10:00のどこか。22:00ちょうどは、当日に投稿する
 */
export function pickAutoReelTime(input: { postedAt: Date; delayHours: number; now: Date; random?: () => number }): Date {
  const random = input.random ?? Math.random;
  let wanted = input.postedAt.getTime() + normalizeDelayHours(input.delayHours) * 60 * MINUTE_MS;
  const pastHour = wanted % (60 * MINUTE_MS); // 日本時間とUTCの差は、ちょうどの時間なので、このまま計算できる
  if (pastHour < HOUR_SNAP_MS) wanted -= pastHour;
  const at = new Date(Math.max(wanted, input.now.getTime() + MIN_LEAD_MS));
  const p = jstParts(at);
  const minutes = p.hour * 60 + p.minute;
  if (minutes >= REEL_WINDOW_START && minutes <= REEL_WINDOW_END) return at;
  // 時間帯の外: 早朝ならその日の朝、夜ならつぎの日の朝
  const dayStart = jstDayStart(at) + (minutes > REEL_WINDOW_END ? DAY_MS : 0);
  return new Date(dayStart + (REEL_WINDOW_START + Math.floor(random() * MORNING_SPREAD_MINUTES)) * MINUTE_MS);
}

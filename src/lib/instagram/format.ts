// Instagram投稿の定数と、文字列・曜日・時間帯まわりの整形。画面(クライアント)とサーバーの両方から使うため、Node固有APIには依存しない。

/** 切り口(variant)ごとの名前。同じ記事を日をおいて紹介するとき、内容が重ならないようにする。 */
export const IG_VARIANTS = [
  { variant: 1, label: "要点まとめ", slideType: "point", brief: "記事の要点を、見出し+箇条書きのスライドにして、レジサンが一言添える" },
  { variant: 2, label: "NG→OK", slideType: "compare", brief: "よくある勘違い・やりがちなこと(NG)と、記事が勧める考え方・行動(OK)を比べる" },
  { variant: 3, label: "Q&A", slideType: "qa", brief: "アイコの素朴な疑問に、レジサンが答える掛け合い形式にする" },
] as const;

export type IgSlideType = (typeof IG_VARIANTS)[number]["slideType"];

export const IG_VARIANT_NUMBERS: number[] = IG_VARIANTS.map((v) => v.variant);

export function igVariantLabel(variant: number): string {
  return IG_VARIANTS.find((v) => v.variant === variant)?.label ?? `パターン${variant}`;
}

export function igSlideTypeForVariant(variant: number): IgSlideType {
  return IG_VARIANTS.find((v) => v.variant === variant)?.slideType ?? "point";
}

export const IG_STATUSES = ["draft", "approved", "publishing", "posted", "error", "skipped"] as const;
export type IgStatus = (typeof IG_STATUSES)[number];

export function isIgStatus(value: unknown): value is IgStatus {
  return typeof value === "string" && (IG_STATUSES as readonly string[]).includes(value);
}

export const IG_STATUS_LABELS: Record<IgStatus, string> = {
  draft: "承認待ち",
  approved: "承認済み・投稿待ち",
  publishing: "投稿中",
  posted: "投稿済み",
  error: "エラー",
  skipped: "スキップ",
};

/** キャプションの上限(Instagram APIの上限は2200文字) */
export const CAPTION_MAX_CHARS = 2200;
/** 画像1枚の大きさ(縦長 4:5。Instagramが許す最も縦長の比率で、フィードで大きく表示される) */
export const SLIDE_WIDTH = 1080;
export const SLIDE_HEIGHT = 1350;

/** 絵文字なども1文字として数える。 */
export function countChars(text: string): number {
  return [...text].length;
}

/** 改行コードをLFに揃え、行末の空白と、3行以上の連続した空行を整える。 */
export function normalizeCaption(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t　]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ─── 投稿する曜日・時間帯 ──────────────────────────────────────────────────

export const WEEKDAY_LABELS = ["日", "月", "火", "水", "木", "金", "土"] as const;

export const DEFAULT_WEEKDAYS = "1,3,5";
export const DEFAULT_TIME_FRAME = "19:00-21:00";

/** "1,3,5" を曜日の番号(0=日〜6=土)の配列にする。形式が正しくなければ null(空・重複・範囲外も不可)。 */
export function parseWeekdays(raw: string): number[] | null {
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const days = parts.map((p) => (/^[0-6]$/.test(p) ? Number(p) : NaN));
  if (days.some(Number.isNaN) || new Set(days).size !== days.length) return null;
  return [...days].sort((a, b) => a - b);
}

export function stringifyWeekdays(days: number[]): string {
  return [...new Set(days)].sort((a, b) => a - b).join(",");
}

/** `HH:mm`(00:00〜23:59)の形か。 */
export function isTimeKey(value: unknown): value is string {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function timeToMinutes(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

export function minutesToTime(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

export interface IgTimeFrame {
  /** 日本時間の HH:mm */
  start: string;
  end: string;
}

/** "19:00-21:00" を時間帯にする。形式が正しくなければ null。 */
export function parseTimeFrame(raw: string): IgTimeFrame | null {
  const [start, end, ...rest] = raw.trim().split("-");
  if (rest.length > 0 || !isTimeKey(start) || !isTimeKey(end) || timeToMinutes(start) >= timeToMinutes(end)) return null;
  return { start, end };
}

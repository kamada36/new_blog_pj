// スライド画像の見た目を決める設定(表紙の見出しのフォント・最後のスライドに載せるSNSのアカウント名)。
// 画像が「最新かどうか」の判定(hash.ts)にも使うため、設定が変われば、画像は描き直しの対象になる。
// 画面(クライアント)とサーバーの両方から使うため、Node固有APIには依存しない。

// ─── 表紙の見出しのフォント ──────────────────────────────────────────────

export interface CoverFont {
  id: string;
  /** 画面に出す名前 */
  label: string;
  /** Googleフォントのファミリー名 */
  family: string;
  /** そのフォントにある太さ(satoriは、指定した太さのフォントしか使えない) */
  weight: 400 | 500 | 700 | 800 | 900;
  /** 横幅の倍率(1より小さいと、文字が縦長になる。未指定は1) */
  scaleX?: number;
  /** 雰囲気のメモ */
  note: string;
}

export const COVER_FONTS: CoverFont[] = [
  { id: "noto-sans", label: "ゴシック(標準)", family: "Noto Sans JP", weight: 900, note: "いまの表紙。読みやすく、クセがない" },
  { id: "zen-maru", label: "丸ゴシック", family: "Zen Maru Gothic", weight: 900, note: "角が丸く、やさしく親しみやすい" },
  { id: "mplus-rounded", label: "極太の丸ゴシック", family: "M PLUS Rounded 1c", weight: 900, note: "丸ゴシックの中でも太く、幅がやや狭い" },
  { id: "dela-gothic", label: "極太ゴシック(横幅そのまま)", family: "Dela Gothic One", weight: 400, note: "とても太いが、横に広い" },
  { id: "dela-tall", label: "極太ゴシック(縦長)", family: "Dela Gothic One", weight: 400, scaleX: 0.78, note: "極太ゴシックを横から細く詰めて、縦長にしたもの" },
  { id: "dela-semi-tall", label: "極太ゴシック(やや縦長)", family: "Dela Gothic One", weight: 400, scaleX: 0.88, note: "縦長の度合いを控えめにしたもの" },
  { id: "mochiy-tall", label: "ポップ体(縦長)", family: "Mochiy Pop One", weight: 400, scaleX: 0.84, note: "ぽってりした丸い極太を、縦長に詰めたもの" },
  { id: "mplus-black", label: "ブラック(コンパクト)", family: "M PLUS 1p", weight: 900, note: "太くて、横幅がコンパクトなゴシック" },
  { id: "zen-kaku", label: "角ゴシック(太字)", family: "Zen Kaku Gothic New", weight: 900, note: "きりっとした現代的な太字" },
  { id: "biz-ud", label: "UDゴシック(太字)", family: "BIZ UDPGothic", weight: 700, note: "細身で読みやすい。文字が詰まった印象" },
  { id: "rocknroll", label: "ロックンロール体", family: "RocknRoll One", weight: 400, note: "背が高く、どっしりしたポップな太字" },
  { id: "reggae-tall", label: "レゲエ体(縦長)", family: "Reggae One", weight: 400, scaleX: 0.86, note: "角のある力強い太字を、縦長に詰めたもの" },
];

export type CoverFontId = string;

/** 表紙の見出しに使う、標準のフォント */
export const DEFAULT_COVER_FONT: CoverFontId = "noto-sans";

export function getCoverFont(id: string | undefined): CoverFont {
  return COVER_FONTS.find((f) => f.id === id) ?? COVER_FONTS[0];
}

// ─── SNSのアカウント名 ─────────────────────────────────────────────────────

export interface SocialHandles {
  /** 例: "@resilient_cer" */
  x?: string;
  threads?: string;
}

const HANDLE_PATTERN = /^[A-Za-z0-9_.]{1,30}$/;
/** アカウント名ではないパス(例: https://x.com/home) */
const RESERVED_PATHS = new Set(["home", "i", "intent", "share", "search", "explore", "hashtag", "settings", "login"]);

/**
 * プロフィールに登録されたリンクやアカウント名から、表示用のアカウント名(「@」付き)を取り出す。
 * 「https://x.com/name」「https://www.threads.net/@name」「@name」「name」のどれも受け付ける。取り出せなければ undefined。
 */
export function handleFromLink(raw: string | null | undefined): string | undefined {
  const value = (raw ?? "").trim();
  if (!value) return undefined;

  let candidate = value;
  if (/^https?:\/\//i.test(value) || /^(www\.)?(x|twitter|threads)\.(com|net)\//i.test(value)) {
    try {
      const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
      candidate = url.pathname.split("/").filter(Boolean)[0] ?? "";
    } catch {
      return undefined;
    }
  }
  candidate = candidate.replace(/^@/, "");
  if (!HANDLE_PATTERN.test(candidate) || RESERVED_PATHS.has(candidate.toLowerCase())) return undefined;
  return `@${candidate}`;
}

export function socialsFromProfile(profile: { snsX?: string | null; snsThreads?: string | null }): SocialHandles {
  return { x: handleFromLink(profile.snsX), threads: handleFromLink(profile.snsThreads) };
}

// ─── まとめ ─────────────────────────────────────────────────────────────

export interface RenderOptions {
  coverFont: CoverFontId;
  socials: SocialHandles;
  /** 表紙だけを描く(フォントの見本づくりなど) */
  onlyCover?: boolean;
}

export function defaultRenderOptions(profile?: { snsX?: string | null; snsThreads?: string | null }): RenderOptions {
  return { coverFont: DEFAULT_COVER_FONT, socials: profile ? socialsFromProfile(profile) : {} };
}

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
  { id: "dela-tall", label: "極太ゴシック(縦長)", family: "Dela Gothic One", weight: 400, scaleX: 0.78, note: "標準。極太ゴシックを横から詰めて、縦長にしたもの。インパクトが強い" },
  { id: "dela-semi-tall", label: "極太ゴシック(やや縦長)", family: "Dela Gothic One", weight: 400, scaleX: 0.88, note: "縦長の度合いを控えめにしたもの" },
  { id: "mplus-rounded", label: "極太の丸ゴシック", family: "M PLUS Rounded 1c", weight: 900, note: "丸ゴシックの中でも太く、やさしさと力強さが両立する" },
  { id: "mochiy-tall", label: "ポップ体(縦長)", family: "Mochiy Pop One", weight: 400, scaleX: 0.84, note: "ぽってりした丸みのある極太を、縦長に詰めたもの" },
  { id: "noto-sans", label: "ゴシック", family: "Noto Sans JP", weight: 900, note: "読みやすく、クセがない(インパクトは控えめ)" },
];

export type CoverFontId = string;

/** 表紙の見出しに使う、標準のフォント */
export const DEFAULT_COVER_FONT: CoverFontId = "dela-tall";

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

// ─── 最後のスライドの固定文言・キャプションの案内文 ──────────────────────────────

/** 最後のスライドの固定文言。管理画面の設定で変えられる(空欄は、ここの標準に戻る)。 */
export interface CtaTexts {
  /** 大きな見出し */
  headline: string;
  /** 見出しの下の、丸い帯の文言 */
  pill: string;
  /** サイトのドメイン表示 */
  host: string;
  /** まとめの枠の見出し */
  recapTitle: string;
  /** まとめの枠の見出しの横の、小さな一言 */
  recapNote: string;
  /** 一番下の帯の文言 */
  footer: string;
}

export const DEFAULT_CTA_TEXTS: CtaTexts = {
  headline: "続きはブログで",
  pill: "プロフィールのリンクから",
  host: "resilient-cer.com",
  recapTitle: "今日のまとめ",
  recapNote: "保存して、あとで見返そう",
  footer: "保存して、あとで見返してね",
};

/** 入力できる文字数の上限(はみ出さずに収まる量) */
export const CTA_TEXT_LIMITS: Record<keyof CtaTexts, number> = { headline: 12, pill: 16, host: 40, recapTitle: 10, recapNote: 20, footer: 24 };
export const CAPTION_GUIDE_MAX = 300;

/** キャプションの末尾に付ける、記事への案内文の標準。{title} が記事のタイトルになる。 */
export const DEFAULT_CAPTION_GUIDE = "▼ 詳しい解説は、プロフィールのリンクから\nブログ記事「{title}」";

/** 案内文の {title} を、記事のタイトルに置き換える。 */
export function applyCaptionGuide(guide: string | null | undefined, articleTitle: string): string {
  return (guide?.trim() ? guide : DEFAULT_CAPTION_GUIDE)
    .split("{title}")
    .join(articleTitle)
    .replace(/\r\n?/g, "\n")
    .trim();
}

// ─── 管理画面の設定 ─────────────────────────────────────────────────────────

/** 管理画面で編集する、スライド・キャプションの設定。空の文字列は「標準を使う」。 */
export interface InstagramContentSettings {
  /** 台本を作るAIモデルのID。空なら標準のモデル */
  aiModel: string;
  /** XとThreadsのアカウント名(@名前 またはURL)。空ならプロフィールのリンクから取る */
  xHandle: string;
  threadsHandle: string;
  /** 最後のスライドに、アカウント名を載せるか */
  showSocials: boolean;
  /** 表紙のフォントID */
  coverFont: string;
  ctaHeadline: string;
  ctaPill: string;
  ctaHost: string;
  recapTitle: string;
  recapNote: string;
  footerText: string;
  captionGuide: string;
}

export const EMPTY_CONTENT_SETTINGS: InstagramContentSettings = {
  aiModel: "",
  xHandle: "",
  threadsHandle: "",
  showSocials: true,
  coverFont: "",
  ctaHeadline: "",
  ctaPill: "",
  ctaHost: "",
  recapTitle: "",
  recapNote: "",
  footerText: "",
  captionGuide: "",
};

/** 台本づくりの標準のAIモデル(設定が空のとき) */
export const DEFAULT_AI_MODEL = "gemini-3.6-flash";

// ─── まとめ ─────────────────────────────────────────────────────────────

export interface RenderOptions {
  coverFont: CoverFontId;
  socials: SocialHandles;
  /** 最後のスライドの固定文言 */
  texts: CtaTexts;
  /** 表紙だけを描く(フォントの見本づくりなど) */
  onlyCover?: boolean;
  /** リール(動画)の1シーンとして描く。「スワイプして続きを見る」など、画像の投稿だけで意味のある文言を出さない(絵の作りは変えない) */
  reel?: boolean;
}

type Profile = { snsX?: string | null; snsThreads?: string | null };

/**
 * 管理画面の設定と、記事の筆者のプロフィールから、画像の見た目の設定を決める。
 * アカウント名は、設定に入れたものを優先し、空ならプロフィールのリンクから取る。設定で「載せない」にしていれば、載せない。
 */
export function resolveRenderOptions(settings: Partial<InstagramContentSettings> | null | undefined, profile?: Profile): RenderOptions {
  const s = { ...EMPTY_CONTENT_SETTINGS, ...(settings ?? {}) };
  const fromProfile = profile ? socialsFromProfile(profile) : {};
  const text = (value: string, fallback: string) => (value.trim() ? value.trim() : fallback);
  return {
    coverFont: getCoverFont(s.coverFont || DEFAULT_COVER_FONT).id,
    socials: s.showSocials ? { x: handleFromLink(s.xHandle) ?? fromProfile.x, threads: handleFromLink(s.threadsHandle) ?? fromProfile.threads } : {},
    texts: {
      headline: text(s.ctaHeadline, DEFAULT_CTA_TEXTS.headline),
      pill: text(s.ctaPill, DEFAULT_CTA_TEXTS.pill),
      host: text(s.ctaHost, DEFAULT_CTA_TEXTS.host),
      recapTitle: text(s.recapTitle, DEFAULT_CTA_TEXTS.recapTitle),
      recapNote: text(s.recapNote, DEFAULT_CTA_TEXTS.recapNote),
      footer: text(s.footerText, DEFAULT_CTA_TEXTS.footer),
    },
  };
}

export function defaultRenderOptions(profile?: Profile): RenderOptions {
  return resolveRenderOptions(null, profile);
}

// SEOデータ連携リライトで受け渡すデータの型。クライアント(管理画面)からも読むため、Node固有APIには依存しない。
import type { SeoPreset } from "./config";
import type { MetaDecision } from "./meta";

export type KeywordSource = "manual" | "metaKeywords" | "tag" | "tag+title" | "title";

export interface ExtractedKeyword {
  keyword: string;
  source: KeywordSource;
}

export interface SuggestCandidate {
  text: string;
  /** 1段階目で見つかった経路(例: 「あ」「未経験」「直接」) */
  via: string;
  /** 2段階目のサジェストが一定数以上ある = 検索需要がある */
  demand: boolean;
  /** 2段階目のサジェスト(深掘りした候補だけ) */
  children: string[];
}

export interface KeywordSuggestResult {
  keyword: string;
  candidates: SuggestCandidate[];
  requests: number;
  /** 429/403が続いて取得を打ち切った */
  blocked: boolean;
  fromCache: boolean;
}

export interface MergedSuggest {
  text: string;
  demand: boolean;
  /** このサジェストが見つかったキーワード */
  keywords: string[];
}

export interface CompetitorPage {
  url: string;
  ok: boolean;
  error?: string;
  title: string;
  h1: string[];
  h2: string[];
  h3: string[];
  /** 見出しの階層構造(h1〜h3を出現順に並べたもの) */
  outline: { level: 1 | 2 | 3; text: string }[];
}

export interface Cooccurrence {
  term: string;
  /** その語を含む競合ページの数 */
  docFreq: number;
  count: number;
  /** 自社記事の本文に出てこない(= 不足している可能性がある) */
  missing: boolean;
}

export interface GscRow {
  query: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export type GscStatus = "ok" | "skipped" | "empty" | "error";

export interface GscResult {
  status: GscStatus;
  /** skipped / empty / error のときの理由(画面・レポートに出す) */
  reason?: string;
  pageUrl?: string;
  period?: { start: string; end: string };
  totalRows: number;
  /** 順位5〜20位の惜しいクエリ(表示回数の多い順) */
  nearMiss: GscRow[];
  /** 表示回数が多いのにCTRが低いクエリ */
  lowCtr: GscRow[];
  /** 表示回数の多い上位クエリ(参考) */
  top: GscRow[];
}

export interface SeoContext {
  generatedAt: string;
  preset: SeoPreset;
  keywords: ExtractedKeyword[];
  droppedKeywords: { term: string; reason: string }[];
  suggest: { perKeyword: KeywordSuggestResult[]; merged: MergedSuggest[] };
  competitors: { pages: CompetitorPage[]; cooccurrence: Cooccurrence[]; urlSource: "manual" | "search" | "none" };
  gsc: GscResult;
  /** 一部の取得に失敗した・スキップしたなどの注意書き */
  warnings: string[];
}

/** AIが出力する、変更点の説明(「どのクエリ・競合見出しを補うために、どこに何を追記したか」)。 */
export interface SeoChange {
  /** 何を補ったか(サジェスト / GSC / 競合 / 共起語 / FAQ / その他) */
  basis: string;
  /** 根拠になったクエリ・見出し・語句 */
  reference: string;
  /** 本文のどこか(見出し名など) */
  location: string;
  /** 何をしたか */
  action: string;
}

export interface SeoAiReport {
  changes: SeoChange[];
  titleSuggestions: string[];
  metaDescriptionSuggestions: string[];
  /** 筆者の体験談を足すと強くなる箇所の提案など(AIが体験を創作しないための申し送り) */
  experienceHints: string[];
  /** 今回新たに追記した事実(料金・数値・サービス内容・資格名など)。公開前に公式情報で確認する */
  factChecks: string[];
}

export interface ProtectionCheck {
  ok: boolean;
  /** 元記事にあって、リライト後に無くなった(または減った)URL・ショートコード */
  missing: string[];
  /** 元記事にあった数字のうち、リライト後に見当たらないもの(警告のみ) */
  missingNumbers: string[];
}

/** 画面・ジョブの結果に載せる、軽量なSEOレポート(全データは tmp/seo-reports/ のファイルに保存する)。 */
export interface SeoReportView {
  keywords: ExtractedKeyword[];
  gsc: { status: GscStatus; reason?: string; nearMiss: number; lowCtr: number; totalRows: number };
  suggestCount: number;
  demandCount: number;
  competitorPages: { url: string; ok: boolean; title: string }[];
  warnings: string[];
  ai: SeoAiReport | null;
  protection: ProtectionCheck;
  /** タイトル(metaTitle)・メタディスクリプションの選別結果。null = 案が無い、または自動反映が無効 */
  meta: MetaDecision | null;
  /** 選別した値を実際にDBへ反映したか(ドライランでは false) */
  metaApplied: boolean;
  /** ローカルに保存したレポートのフォルダ(本番の関数では null) */
  reportDir: string | null;
}

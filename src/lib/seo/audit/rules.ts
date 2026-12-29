// SEO診断の判定ロジック(純粋な関数だけ。DB・ネットワークには依存しない)。
// サイト全体の検索クエリ×ページの実績から、次の3つを求める。
//   1. 競合(カニバリゼーション): 同じ検索クエリで、複数の記事が表示されている → どちらも順位が伸びにくい
//   2. クエリの機会: 表示されているが順位が低い/記事の見出しに含まれていないクエリ → 追記・専用記事の候補
//   3. 記事ごとの「次にやること」: インデックス状況・順位・競合から、リライトの優先度を決める
import { SEO_CONFIG } from "../config";
import type { IndexCategory } from "./inspect";

/** 順位から、そのCTRの目安を返す(gsc.ts の expectedCtr と同じ表。gsc.ts はサーバー専用のため、ここでは設定から直接引く)。 */
function expectedCtr(position: number): number {
  const table = SEO_CONFIG.gsc.expectedCtrByPosition;
  const index = Math.round(position) - 1;
  return index >= 0 && index < table.length ? table[index] : SEO_CONFIG.gsc.expectedCtrFarPosition;
}

export const AUDIT_CONFIG = {
  /** 競合とみなす条件: 同じクエリの表示回数の合計 */
  cannibalMinTotalImpressions: 3,
  /** 競合とみなす条件: 2番手以降のページの表示回数が、合計に占める最小の割合 */
  cannibalMinSecondShare: 0.15,
  cannibalLimit: 30,
  /** 「機会」にする最小の表示回数(90日)と、対象にする最も良い順位(これより下位=数字が大きい) */
  opportunityMinImpressions: 2,
  opportunityMinPosition: 4,
  opportunityLimit: 40,
  /** クエリの単語のうち、記事のタイトル・タグに含まれる割合がこれ未満なら「見出しに含まれていない」 */
  coveredRatio: 0.6,
  /** 「惜しい順位」の範囲(平均順位) */
  nearMissMin: 4,
  nearMissMax: 20,
  /** 惜しい順位とみなす最小の表示回数(90日) */
  nearMissMinImpressions: 5,
  /** CTR改善の対象にする最小の表示回数(90日)と、期待CTRに対する割合 */
  lowCtrMinImpressions: 20,
  lowCtrRatio: 0.7,
} as const;

/** 検索クエリ×ページの実績(期間内の合計)。positionSum は「順位×表示回数」の合計。 */
export interface QueryPageRow {
  query: string;
  path: string;
  impressions: number;
  clicks: number;
  positionSum: number;
}

export interface PageShare {
  path: string;
  impressions: number;
  clicks: number;
  position: number;
  /** そのクエリの表示回数の合計に占める割合(0〜1) */
  share: number;
}

export interface CannibalGroup {
  query: string;
  totalImpressions: number;
  totalClicks: number;
  /** 表示回数の多い順 */
  pages: PageShare[];
}

function averagePosition(positionSum: number, impressions: number): number {
  return impressions > 0 ? Math.round((positionSum / impressions) * 10) / 10 : 0;
}

/** 同じクエリで複数のページが表示されているものを、表示回数の多い順に返す。 */
export function findCannibalization(rows: QueryPageRow[]): CannibalGroup[] {
  const byQuery = new Map<string, QueryPageRow[]>();
  for (const row of rows) {
    if (row.impressions <= 0) continue;
    const list = byQuery.get(row.query) ?? [];
    list.push(row);
    byQuery.set(row.query, list);
  }
  const groups: CannibalGroup[] = [];
  for (const [query, list] of byQuery) {
    if (list.length < 2) continue;
    const totalImpressions = list.reduce((sum, r) => sum + r.impressions, 0);
    if (totalImpressions < AUDIT_CONFIG.cannibalMinTotalImpressions) continue;
    const pages = list
      .map((r) => ({ path: r.path, impressions: r.impressions, clicks: r.clicks, position: averagePosition(r.positionSum, r.impressions), share: r.impressions / totalImpressions }))
      .sort((a, b) => b.impressions - a.impressions);
    // 2番手のページの割合が小さい(たまたま1回表示された程度)ものは、競合とみなさない
    if (pages[1].share < AUDIT_CONFIG.cannibalMinSecondShare) continue;
    groups.push({ query, totalImpressions, totalClicks: list.reduce((sum, r) => sum + r.clicks, 0), pages });
  }
  return groups.sort((a, b) => b.totalImpressions - a.totalImpressions).slice(0, AUDIT_CONFIG.cannibalLimit);
}

/** 比較用に文字をそろえる(全角/半角・大文字小文字・空白)。 */
export function normalizeText(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/** クエリを単語に分ける(2文字以上のものだけ)。 */
export function queryTokens(query: string): string[] {
  const segmenter = new Intl.Segmenter("ja", { granularity: "word" });
  const tokens: string[] = [];
  for (const part of segmenter.segment(normalizeText(query))) {
    if (part.isWordLike && part.segment.length >= 2) tokens.push(part.segment);
  }
  return [...new Set(tokens)];
}

/** クエリの単語が、記事のタイトル・タグにどれだけ含まれているか(0〜1)。単語が取れないクエリは 1(判定しない)。 */
export function coverageRatio(query: string, articleText: string): number {
  const tokens = queryTokens(query);
  if (tokens.length === 0) return 1;
  const text = normalizeText(articleText);
  return tokens.filter((t) => text.includes(t)).length / tokens.length;
}

export type OpportunityKind = "title_gap" | "near_miss" | "far";

export interface QueryOpportunity {
  query: string;
  impressions: number;
  clicks: number;
  position: number;
  /** そのクエリでいちばん表示されているページ */
  path: string;
  kind: OpportunityKind;
  /** 他にもそのクエリで表示されているページの数(競合の疑い) */
  otherPages: number;
}

export interface ArticleText {
  path: string;
  /** タイトル・メタタイトル・タグ名をつなげたもの */
  text: string;
}

/**
 * 表示はされているが順位が低い(または記事の見出しに含まれていない)クエリを、機会として返す。
 *   title_gap: 記事のタイトル・タグにクエリの単語が含まれない → 見出し・本文への追記、または専用記事の候補
 *   near_miss: 4〜20位 → 内容の充実・内部リンクで、1ページ目に上がる余地がある
 *   far:       21位以下 → まず、その話題を扱う記事を強化するか判断する
 */
export function findQueryOpportunities(rows: QueryPageRow[], articles: ArticleText[]): QueryOpportunity[] {
  const textByPath = new Map(articles.map((a) => [a.path, a.text]));
  const byQuery = new Map<string, QueryPageRow[]>();
  for (const row of rows) {
    if (row.impressions <= 0) continue;
    const list = byQuery.get(row.query) ?? [];
    list.push(row);
    byQuery.set(row.query, list);
  }
  const out: QueryOpportunity[] = [];
  for (const [query, list] of byQuery) {
    const top = [...list].sort((a, b) => b.impressions - a.impressions)[0];
    const impressions = list.reduce((sum, r) => sum + r.impressions, 0);
    if (impressions < AUDIT_CONFIG.opportunityMinImpressions) continue;
    const position = averagePosition(top.positionSum, top.impressions);
    if (position < AUDIT_CONFIG.opportunityMinPosition) continue;
    const covered = coverageRatio(query, textByPath.get(top.path) ?? "") >= AUDIT_CONFIG.coveredRatio;
    const kind: OpportunityKind = !covered ? "title_gap" : position <= AUDIT_CONFIG.nearMissMax ? "near_miss" : "far";
    out.push({ query, impressions, clicks: list.reduce((sum, r) => sum + r.clicks, 0), position, path: top.path, kind, otherPages: list.length - 1 });
  }
  return out.sort((a, b) => b.impressions - a.impressions).slice(0, AUDIT_CONFIG.opportunityLimit);
}

// ─── 記事ごとの「次にやること」 ──────────────────────────────────────────────────

export type ActionKind =
  | "blocked"
  | "fix_unknown"
  | "fix_discovered"
  | "fix_crawled"
  | "fix_canonical"
  | "fix_fetch"
  | "merge_cannibal"
  | "rewrite_near_miss"
  | "improve_ctr"
  | "check_index"
  | "build_links"
  | "keep";

export interface ArticleSignals {
  impressions90: number;
  clicks90: number;
  /** 平均順位(表示がなければ null) */
  position90: number | null;
  /** この記事が関わる競合クエリの数 */
  cannibalCount: number;
  /** インデックス確認の結果(未確認なら undefined) */
  index?: IndexCategory;
  /** 直近で、すでにリライトした(効果の測定待ち)か */
  recentlyRewritten?: boolean;
}

export interface Recommendation {
  kind: ActionKind;
  /** 短い見出し */
  label: string;
  /** 理由と、やること */
  reason: string;
  /** 大きいほど先にやる */
  priority: number;
  /** リライト(AIリライト)で対処する内容か */
  rewrite: boolean;
}

export const INDEX_LABEL: Record<IndexCategory, string> = {
  indexed: "登録済み",
  discovered_not_indexed: "検出済み・未登録",
  crawled_not_indexed: "巡回済み・未登録",
  unknown: "Google未認識",
  blocked: "登録を止めている",
  other_canonical: "別URLが正規",
  fetch_problem: "取得に問題",
  failed: "確認に失敗",
};

/** 記事の指標から、次にやることを決める(上から順に、最初に当てはまったもの)。 */
export function recommendAction(s: ArticleSignals): Recommendation {
  switch (s.index) {
    case "blocked":
      return { kind: "blocked", label: "登録を止めている設定を確認", reason: "noindexまたはrobots.txtで、Googleへの登録が止められています。意図していなければ解除してください(リライトより先)。", priority: 95, rewrite: false };
    case "fetch_problem":
      return { kind: "fix_fetch", label: "ページの取得エラーを確認", reason: "404・リダイレクト・サーバーエラーのいずれかで、Googleがページを取得できていません。URLと公開状態を確認してください。", priority: 90, rewrite: false };
    case "unknown":
      return { kind: "fix_unknown", label: "Googleに存在を知らせる", reason: "Googleがまだこのページを知りません。サイトマップ・他の記事からの内部リンクを確認し、Search Consoleの「インデックス登録をリクエスト」を送ってください(リライトより先)。", priority: 90, rewrite: false };
    case "discovered_not_indexed":
      return { kind: "fix_discovered", label: "内部リンクを増やして巡回を促す", reason: "Googleは存在を知っていますが、まだ巡回していません。関連記事から内部リンクを足し、「インデックス登録をリクエスト」を送ってください。", priority: 85, rewrite: false };
    case "crawled_not_indexed":
      return { kind: "fix_crawled", label: "リライトで独自性を足す", reason: "巡回されたのに登録されていません。内容が薄い・他と似ていると判断された可能性があります。体験談・具体例を足すリライトの価値が高い記事です。", priority: 85, rewrite: true };
    case "other_canonical":
      return { kind: "fix_canonical", label: "正規URLの設定を確認", reason: "Googleが別のURLを正規としており、このURLは登録されていません。canonicalの設定と、重複する記事がないかを確認してください。", priority: 80, rewrite: false };
    default:
      break;
  }

  if (s.cannibalCount > 0) {
    return { kind: "merge_cannibal", label: "競合する記事を整理", reason: `同じ検索クエリ(${s.cannibalCount}件)で、複数の記事が表示されています。どちらの記事で受けるかを決め、役割を分ける(または統合する)と順位が安定します。`, priority: 75, rewrite: true };
  }

  const near = s.position90 !== null && s.position90 >= AUDIT_CONFIG.nearMissMin && s.position90 <= AUDIT_CONFIG.nearMissMax && s.impressions90 >= AUDIT_CONFIG.nearMissMinImpressions;
  if (near && !s.recentlyRewritten) {
    return { kind: "rewrite_near_miss", label: "SEOリライト(惜しい順位)", reason: `平均${(s.position90 as number).toFixed(1)}位で表示されています。内容の充実・見出しの見直しで、1ページ目に上がる余地があります。`, priority: 60 + Math.min(14, s.impressions90 / 2), rewrite: true };
  }

  if (!s.recentlyRewritten && s.position90 !== null && s.impressions90 >= AUDIT_CONFIG.lowCtrMinImpressions) {
    const ctr = s.clicks90 / s.impressions90;
    if (ctr < expectedCtr(s.position90) * AUDIT_CONFIG.lowCtrRatio) {
      return { kind: "improve_ctr", label: "タイトル・メタを見直す", reason: "表示の割にクリックされていません。タイトルとメタディスクリプションの改善が効きます(運用画面の「タイトル・メタの最適化」の対象)。", priority: 55, rewrite: true };
    }
  }

  if (s.impressions90 === 0) {
    if (s.index === undefined) {
      return { kind: "check_index", label: "インデックス状況を確認", reason: "この90日間、検索で一度も表示されていません。まず「インデックス確認」を実行して、Googleに登録されているかを調べてください。", priority: 50, rewrite: false };
    }
    return { kind: "build_links", label: "需要のあるキーワードで見直す", reason: "登録済みですが、表示されていません。検索されるキーワードを狙った内容か(タイトル・見出し)と、他の記事からの内部リンクを見直してください。", priority: 40, rewrite: true };
  }

  return { kind: "keep", label: "現状維持", reason: s.recentlyRewritten ? "リライト後の効果を測定中です。しばらく様子を見てください。" : "大きな課題は見つかりませんでした。", priority: s.recentlyRewritten ? 5 : 10, rewrite: false };
}

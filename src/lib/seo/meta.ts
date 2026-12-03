// AIが出したタイトル案・メタディスクリプション案から、最も良いものをプログラムで選ぶ。
// 選び方は固定の採点(キーワードの含有・長さ・誇大表現の有無)で、AIを追加で呼ばない。
// 現在の値も同じ基準で採点し、案のほうが明確に良いときだけ置き換える(今の値が十分良ければ変えない)。
import { normalizeForCompare } from "./keywords";
import type { ExtractedKeyword, GscRow, SeoAiReport } from "./types";

/** 検索結果に出るタイトル(metaTitle)。表示幅(全角=1・半角=0.5)でこの範囲が目安。 */
const TITLE_IDEAL = [24, 34] as const;
const TITLE_ACCEPT = [16, 40] as const;
/** メタディスクリプション。全角換算で110〜130字前後が検索結果に収まる目安。 */
const DESC_IDEAL = [100, 130] as const;
const DESC_ACCEPT = [60, 170] as const;
/** 案が現在の値を、この点数以上うわまわったときだけ置き換える */
const REPLACE_MARGIN = 1.5;

/** 誇大表現・断定(本文の裏付けが無いまま検索結果に出ると、信頼を損なう)。 */
const OVERPROMISE = /絶対|必ず|100%|百パーセント|誰でも|確実に|間違いなし|最強|完全保証|驚愕|衝撃/;
const CTA_WORDS = /解説|紹介|方法|ポイント|まとめ|チェック|確認|ガイド|比較|注意点|体験|理由|違い/;

export interface MetaCandidateScore {
  text: string;
  score: number;
  /** 長さなどの条件を満たさず、採用の対象から外した */
  rejected?: string;
}

export interface MetaFieldDecision {
  field: "metaTitle" | "metaDescription";
  before: string;
  /** 採用した値(置き換えないときは before と同じ) */
  after: string;
  applied: boolean;
  reason: string;
  candidates: MetaCandidateScore[];
}

export interface MetaDecision {
  title: MetaFieldDecision | null;
  description: MetaFieldDecision | null;
}

/** 表示幅(全角=1・半角=0.5)。 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += ch.charCodeAt(0) <= 0x7e || (ch.charCodeAt(0) >= 0xff61 && ch.charCodeAt(0) <= 0xff9f) ? 0.5 : 1;
  return width;
}

/** 候補を整える。改行・引用符を除き、サイト名の接尾辞(「 | サイト名」)を取り除く。 */
export function cleanCandidate(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, " ")
    .replace(/["“”]/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*[|｜]\s*レジリエンサー\s*Cafe\s*$/i, "")
    .trim();
}

function keywordCoverage(text: string, keyword: string): number {
  const haystack = normalizeForCompare(text);
  const tokens = keyword.normalize("NFKC").split(/\s+/).map(normalizeForCompare).filter(Boolean);
  if (tokens.length === 0) return 0;
  return tokens.filter((t) => haystack.includes(t)).length / tokens.length;
}

function rangeScore(width: number, ideal: readonly [number, number], accept: readonly [number, number]): number {
  if (width >= ideal[0] && width <= ideal[1]) return 3;
  const near = 6;
  if (width >= ideal[0] - near && width <= ideal[1] + near) return 1;
  return width >= accept[0] && width <= accept[1] ? 0 : -2;
}

function scoreText(
  text: string,
  kind: "title" | "description",
  keywords: ExtractedKeyword[],
  queries: GscRow[]
): number {
  const width = displayWidth(text);
  let score = kind === "title" ? rangeScore(width, TITLE_IDEAL, TITLE_ACCEPT) : rangeScore(width, DESC_IDEAL, DESC_ACCEPT);

  // 主キーワード(先頭)は重く、他のキーワードは軽く評価する
  const [primary, ...others] = keywords;
  if (primary) {
    score += 4 * keywordCoverage(text, primary.keyword);
    if (kind === "title") {
      const firstToken = primary.keyword.split(/\s+/)[0] ?? "";
      const head = normalizeForCompare(text).slice(0, 16);
      if (firstToken && head.includes(normalizeForCompare(firstToken))) score += 1;
    }
  }
  if (others.length > 0) score += (1.5 * others.reduce((sum, k) => sum + keywordCoverage(text, k.keyword), 0)) / others.length;

  // 実際にこの記事が表示されているクエリを含められているか(GSCがあるときだけ)
  if (queries.length > 0 && queries.slice(0, 5).some((q) => keywordCoverage(text, q.query) === 1)) score += 1;

  if (OVERPROMISE.test(text)) score -= 3;
  if (kind === "description") {
    if (/[。！!？?]$/.test(text)) score += 0.5;
    if (CTA_WORDS.test(text)) score += 0.5;
  }
  return Math.round(score * 100) / 100;
}

function decide(
  field: MetaFieldDecision["field"],
  kind: "title" | "description",
  rawCandidates: string[],
  before: string,
  keywords: ExtractedKeyword[],
  queries: GscRow[]
): MetaFieldDecision | null {
  const accept = kind === "title" ? TITLE_ACCEPT : DESC_ACCEPT;
  const seen = new Set<string>();
  const candidates: MetaCandidateScore[] = [];
  for (const raw of rawCandidates) {
    const text = cleanCandidate(raw);
    const key = normalizeForCompare(text);
    if (!text || seen.has(key)) continue;
    seen.add(key);
    const width = displayWidth(text);
    const rejected = width < accept[0] ? "短すぎる" : width > accept[1] ? "長すぎる" : OVERPROMISE.test(text) ? "誇大表現を含む" : undefined;
    candidates.push({ text, score: scoreText(text, kind, keywords, queries), rejected });
  }
  const usable = candidates.filter((c) => !c.rejected).sort((a, b) => b.score - a.score);
  if (usable.length === 0) return null;

  const best = usable[0];
  const currentScore = before ? scoreText(before, kind, keywords, queries) : -Infinity;
  const replace = !before.trim() || best.score >= currentScore + REPLACE_MARGIN;
  const label = kind === "title" ? "タイトル" : "メタディスクリプション";
  return {
    field,
    before,
    after: replace ? best.text : before,
    applied: replace && best.text !== before,
    reason: !before.trim()
      ? `現在の${label}が未設定のため、候補${usable.length}件のうち最高点(${best.score})の案を採用`
      : replace
        ? `現在の${label}(${currentScore}点)より、候補${usable.length}件のうち最高点の案(${best.score}点)が${REPLACE_MARGIN}点以上高いため採用`
        : `現在の${label}(${currentScore}点)が最高点の案(${best.score}点)と同等以上のため、変更しない`,
    candidates,
  };
}

/**
 * AIの案から、タイトル(metaTitle)とメタディスクリプションを選ぶ。
 * 現在の値は、metaTitle が空なら記事タイトルを基準にする(検索結果には metaTitle || title が出る)。
 */
export function selectMeta(
  ai: SeoAiReport | null,
  keywords: ExtractedKeyword[],
  queries: GscRow[],
  current: { title: string; metaTitle: string; metaDescription: string }
): MetaDecision {
  if (!ai) return { title: null, description: null };
  const titleBefore = current.metaTitle.trim() || current.title.trim();
  const title = decide("metaTitle", "title", ai.titleSuggestions, titleBefore, keywords, queries);
  // 「現在の値は記事タイトルのまま」のとき、置き換えなければ metaTitle は空のままにする(従来どおり記事タイトルが使われる)
  if (title && !title.applied) title.after = current.metaTitle;
  return {
    title,
    description: decide("metaDescription", "description", ai.metaDescriptionSuggestions, current.metaDescription.trim(), keywords, queries),
  };
}

// 記事のメタ情報(metaKeywords・タグ・カテゴリー・タイトル)から、検索クエリとして成立するキーワードを抽出する。
// 除外語・抽象タグの一覧は config.ts で管理する。
import { SEO_CONFIG } from "./config";
import type { ExtractedKeyword } from "./types";

export interface KeywordArticleInput {
  title: string;
  metaTitle?: string;
  metaKeywords?: string;
  tags: string[];
  categoryName?: string;
}

export type KeywordMode = "override" | "merge";

export interface KeywordExtraction {
  keywords: ExtractedKeyword[];
  dropped: { term: string; reason: string }[];
}

const ABSTRACT = new Set(SEO_CONFIG.keywords.abstractTags.map(normalizeForCompare));
const STOP = new Set(SEO_CONFIG.keywords.stopWords.map(normalizeForCompare));

/** 比較用の正規化(全角半角・大文字小文字・空白の違いを無くす)。 */
export function normalizeForCompare(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

/** カンマ・読点・改行区切りの文字列、または配列を、重複のないキーワード配列にする。 */
export function parseKeywordInput(input: string | string[] | undefined | null): string[] {
  const parts = Array.isArray(input) ? input : (input ?? "").split(/[,，、\n]/);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of parts) {
    const keyword = raw.normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, SEO_CONFIG.keywords.maxKeywordLength);
    const key = normalizeForCompare(keyword);
    if (!keyword || seen.has(key)) continue;
    seen.add(key);
    result.push(keyword);
  }
  return result;
}

// 漢字・カタカナ・英数字の連なりを1語とみなす(ひらがなの助詞・語尾で自然に区切られる)。
const RUN_PATTERN = /[一-龠々ァ-ヴーA-Za-z0-9]+/g;
const NOISE_RUN = /^(\d+|\d{4}年?版?|\d+(選|つ|個|ステップ|step|パターン|点|社|人|位|本|冊))$/i;

/** タイトルの区切り記号・括弧でセグメントに分ける。先頭のセグメントが記事の主題であることが多い。 */
function titleSegments(title: string): string[] {
  const separators = SEO_CONFIG.keywords.titleSeparators.replace(/[\\\]^-]/g, "\\$&");
  return title
    .normalize("NFKC")
    .replace(/[【】「」『』()（）\[\]<>]/g, "|")
    .split(new RegExp(`[${separators}|]`))
    .map((s) => s.trim())
    .filter(Boolean);
}

function isUsableRun(run: string): boolean {
  if (run.length < 2) return false;
  if (NOISE_RUN.test(run)) return false;
  if (STOP.has(normalizeForCompare(run))) return false;
  // ひらがな・記号を含まない連なりなので、ここでの判定は「数字だけ」を除くのみ
  return !/^\d+$/.test(run);
}

/** タイトルから、抽象語・ストップワードを除いた主要語句(最大 limit 個、出現順)を取る。 */
export function extractTitlePhrases(title: string, limit = 3): string[] {
  const phrases: string[] = [];
  const seen = new Set<string>();
  for (const segment of titleSegments(title)) {
    for (const run of segment.match(RUN_PATTERN) ?? []) {
      const key = normalizeForCompare(run);
      if (!isUsableRun(run) || ABSTRACT.has(key) || seen.has(key)) continue;
      seen.add(key);
      phrases.push(run);
      if (phrases.length >= limit) return phrases;
    }
  }
  return phrases;
}

/** 検索クエリとして短すぎる語(AI・IT・SNSなど)。抽象語と同じく、タイトルの語句と組み合わせる。 */
const MIN_STANDALONE_LENGTH = 3;

function isAbstractOnly(keyword: string): boolean {
  if (normalizeForCompare(keyword).length < MIN_STANDALONE_LENGTH) return true;
  const runs = (keyword.normalize("NFKC").match(RUN_PATTERN) ?? []).map(normalizeForCompare);
  return runs.length > 0 && runs.every((run) => ABSTRACT.has(run) || STOP.has(run));
}

/** タイトルの語句に抽象語を足す。その抽象語が語句の中に既に含まれている(例: 「IT転職」と「転職」)ときは足さない。 */
function combineWithTitle(titleHead: string[], abstractTerm: string): string {
  const headKey = normalizeForCompare(titleHead.join(""));
  return headKey.includes(normalizeForCompare(abstractTerm)) ? titleHead.join(" ") : [...titleHead, abstractTerm].join(" ");
}

/**
 * キーワードを決める。
 *   手動指定(manual)があれば最優先。mode=override なら手動のみ、merge なら自動抽出を後ろに足す。
 *   自動抽出の優先順: metaKeywords → 具体的なタグ → 抽象タグ+タイトルの主要語句 → タイトルの主要語句(メタ情報が空のとき)。
 */
export function extractKeywords(
  article: KeywordArticleInput,
  options: { manual?: string | string[]; mode?: KeywordMode; maxKeywords?: number } = {}
): KeywordExtraction {
  const mode = options.mode ?? "override";
  const maxAuto = options.maxKeywords ?? SEO_CONFIG.suggest.presets.full.maxKeywords;
  const manual = parseKeywordInput(options.manual);
  const dropped: KeywordExtraction["dropped"] = [];

  const picked: ExtractedKeyword[] = [];
  const seen = new Set<string>();
  const add = (keyword: string, source: ExtractedKeyword["source"]): boolean => {
    const cleaned = keyword.normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, SEO_CONFIG.keywords.maxKeywordLength);
    const key = normalizeForCompare(cleaned);
    if (!cleaned || seen.has(key)) return false;
    seen.add(key);
    picked.push({ keyword: cleaned, source });
    return true;
  };

  for (const keyword of manual) add(keyword, "manual");
  const manualCount = picked.length;

  if (manualCount > 0 && mode === "override") {
    return { keywords: picked.slice(0, SEO_CONFIG.hardMaxKeywords), dropped };
  }

  const autoLimit = manualCount + maxAuto;
  const room = () => picked.length < Math.min(autoLimit, SEO_CONFIG.hardMaxKeywords);
  const phrases = extractTitlePhrases(article.title, 3);
  const phrasesFromMeta = article.metaTitle ? extractTitlePhrases(article.metaTitle, 3) : [];
  const titleHead = (phrases.length > 0 ? phrases : phrasesFromMeta).slice(0, 2);

  // 1. metaKeywords(運営者が意図して入れたキーワード)。タイトルに含まれるものほど記事の主題に近いので先に使う
  const titleKey = normalizeForCompare(article.title);
  const metaList = parseKeywordInput(article.metaKeywords);
  const inTitle = (keyword: string) => titleKey.includes(normalizeForCompare(keyword));
  metaList.sort((a, b) => Number(inTitle(b)) - Number(inTitle(a)));
  for (const keyword of metaList) {
    if (!room()) break;
    if (isAbstractOnly(keyword)) {
      // 抽象語だけなら、タイトルの主要語句と組み合わせて検索クエリにする(下のタグと同じ扱い)
      const combined = combineWithTitle(titleHead, keyword);
      if (titleHead.length > 0 && add(combined, "tag+title")) continue;
      dropped.push({ term: keyword, reason: "抽象的な語のみで、組み合わせるタイトル語句も無い" });
      continue;
    }
    add(keyword, "metaKeywords");
  }

  // 2. 具体的なタグ
  const abstractTags: string[] = [];
  for (const tag of article.tags) {
    if (!room()) break;
    const cleaned = tag.normalize("NFKC").trim();
    if (!cleaned) continue;
    if (isAbstractOnly(cleaned)) {
      abstractTags.push(cleaned);
      continue;
    }
    add(cleaned, "tag");
  }

  // 3. 抽象タグ+タイトルの主要語句(単独では検索クエリにならないタグの救済)
  for (const tag of abstractTags) {
    if (!room()) break;
    if (titleHead.length === 0) {
      dropped.push({ term: tag, reason: "抽象的な語のみで、組み合わせるタイトル語句も無い" });
      continue;
    }
    if (!add(combineWithTitle(titleHead, tag), "tag+title")) dropped.push({ term: tag, reason: "他のキーワードと重複" });
  }

  // 4. フォールバック: メタ情報から1件も取れなかったら、タイトルの主要語句
  if (picked.length === 0) {
    const fallback = (phrases.length > 0 ? phrases : phrasesFromMeta).join(" ");
    if (fallback) add(fallback, "title");
    else if (article.categoryName) add(article.categoryName, "title");
  }

  return { keywords: picked.slice(0, SEO_CONFIG.hardMaxKeywords), dropped };
}

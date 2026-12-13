import { extractJsonFromText } from "@/lib/ai/json";
import { selectMeta, type MetaDecision } from "@/lib/seo/meta";
import type { ExtractedKeyword, GscRow, SeoAiReport } from "@/lib/seo/types";
import type { Candidate } from "./candidates";

// 候補の記事について、AIにタイトル・メタディスクリプションの案を出させ、プログラムで最良の案を選ぶ(選び方は、既存のSEOリライトと同じ)。
// AIには、本文の事実だけを根拠にさせる。選別は固定の採点なので、AIの出力が崩れても、変更されるのは、基準を満たした案だけ。

/** AIの呼び出し(テストでは差し替える)。 */
export type GenerateText = (system: string, prompt: string) => Promise<string>;

const SYSTEM = [
  "あなたは日本語のSEO編集者です。検索結果に表示される「タイトル」と「メタディスクリプション」の案を作ります。",
  "守ること:",
  "- 記事の本文に書かれている内容だけを根拠にする。本文に無い数字・効果・実績・サービス名を足さない。",
  "- 「絶対」「必ず」「誰でも」「最強」など、誇大な断定表現は使わない。",
  "- 検索されているクエリの語を、自然な日本語で含める(特に表示回数の多いクエリ)。不自然な語の羅列はしない。",
  "- タイトルは全角換算で24〜34字、メタディスクリプションは全角換算で100〜130字。サイト名は付けない。",
  "- クリックしたくなるよう、読者が得られること(何が分かるか・どんな人向けか)を具体的に書く。",
  "出力は、次のJSONだけ(説明文やコードブロックは付けない):",
  '{"titleSuggestions":["案1","案2","案3","案4","案5"],"metaDescriptionSuggestions":["案1","案2","案3","案4","案5"]}',
].join("\n");

/** 本文を、プロンプトに載せる分だけに縮める(見出しと、冒頭の文章)。ショートコード・リンク・画像は除く。 */
export function summarizeBody(markdown: string, maxChars = 1800): { headings: string[]; lead: string } {
  const headings = markdown
    .split(/\r?\n/)
    .filter((line) => /^#{2,3}\s+/.test(line))
    .map((line) => line.replace(/^#{2,3}\s+/, "").trim())
    .slice(0, 20);
  const text = markdown
    .replace(/\[[a-z-]+[^\]]*\]/gi, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+.*$/gm, "")
    .replace(/<[^>]+>/g, "")
    .replace(/[*_`>|-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return { headings, lead: text.slice(0, maxChars) };
}

export function buildPrompt(candidate: Candidate, body: { headings: string[]; lead: string }): string {
  const queries = candidate.queries.length
    ? candidate.queries.map((q) => `- 「${q.query}」 表示${q.impressions}・クリック${q.clicks}・平均${q.position.toFixed(1)}位`).join("\n")
    : "(クエリのデータなし)";
  return [
    `記事タイトル: ${candidate.title}`,
    `現在の検索結果タイトル: ${candidate.metaTitle.trim() || `(未設定。記事タイトルが表示される)`}`,
    `現在のメタディスクリプション: ${candidate.metaDescription.trim() || `(未設定。${candidate.excerpt.slice(0, 80) || "冒頭の文章"}が表示される)`}`,
    `直近28日の実績: 表示${candidate.impressions}・クリック${candidate.clicks}・CTR ${(candidate.ctr * 100).toFixed(1)}%・平均${candidate.position.toFixed(1)}位(この順位の目安CTRは${(candidate.expectedCtr * 100).toFixed(1)}%)`,
    "",
    "この記事が実際に検索されているクエリ:",
    queries,
    "",
    `記事の見出し: ${body.headings.length ? body.headings.join(" / ") : "(なし)"}`,
    `記事の冒頭: ${body.lead}`,
    "",
    "CTRを上げるための、タイトルとメタディスクリプションの案を、それぞれ5つ作ってください。",
  ].join("\n");
}

function toStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0) : [];
}

export interface GeneratedProposal {
  decision: MetaDecision;
  suggestions: { titleSuggestions: string[]; metaDescriptionSuggestions: string[] };
}

/** AIの案を作って、最良のものを選ぶ。AIの出力が読めないときは、例外にする。 */
export async function generateProposal(candidate: Candidate, contentMarkdown: string, generate: GenerateText): Promise<GeneratedProposal> {
  const text = await generate(SYSTEM, buildPrompt(candidate, summarizeBody(contentMarkdown)));
  let parsed: { titleSuggestions?: unknown; metaDescriptionSuggestions?: unknown };
  try {
    parsed = JSON.parse(extractJsonFromText(text));
  } catch {
    throw new Error("AIの出力を読み取れませんでした(JSONの形式ではありません)。");
  }
  const titleSuggestions = toStrings(parsed.titleSuggestions);
  const metaDescriptionSuggestions = toStrings(parsed.metaDescriptionSuggestions);
  if (titleSuggestions.length === 0 && metaDescriptionSuggestions.length === 0) throw new Error("AIから、タイトル・メタディスクリプションの案が返りませんでした。");

  // 採点の基準にするキーワードは、実際に表示されているクエリ(表示回数の多い順)
  const keywords: ExtractedKeyword[] = candidate.queries.slice(0, 4).map((q) => ({ keyword: q.query, source: "manual" as const }));
  const queries: GscRow[] = candidate.queries.map((q) => ({ query: q.query, clicks: q.clicks, impressions: q.impressions, ctr: q.ctr, position: q.position }));
  const ai: SeoAiReport = { changes: [], titleSuggestions, metaDescriptionSuggestions, experienceHints: [], factChecks: [] };
  const decision = selectMeta(ai, keywords, queries, { title: candidate.title, metaTitle: candidate.metaTitle, metaDescription: candidate.metaDescription });
  return { decision, suggestions: { titleSuggestions, metaDescriptionSuggestions } };
}

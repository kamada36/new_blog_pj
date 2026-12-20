import { z } from "zod";
import { extractJsonFromText } from "@/lib/ai/json";
import { summarizeBody, type GenerateText } from "../optimize/generate";
import type { GrowthCandidate } from "./candidates";
import { contextAround, findLinkable, hasLinkTo, type GrowthOp } from "./edits";

// 候補の記事について、AIに「改善プラン」(要点と、記事へ足す編集案)を作らせる。
// 編集案は、本文の追記(節)と、内部リンク(本文中の語句をリンクにする/関連記事へ足す)。画面で確認して、承認したものだけを記事へ反映する。
// 内部リンクの相手は、こちらが渡した記事の一覧から選ばせ、一覧に無いものは捨てる(存在しないURLへのリンクを防ぐ)。
// リンクにする語句は、本文にそのまま出てくるものだけ使う。見当たらなければ「関連記事」の箇条書きへ足す編集にする。

export interface SiblingArticle {
  id: string;
  slug: string;
  title: string;
  /** その記事の本文(すでにリンクしているか・語句があるかの判定に使う。AIには渡さない) */
  contentMarkdown: string;
}

const planSchema = z.object({
  summary: z.string().trim().min(1).max(400),
  sections: z.array(z.object({ heading: z.string().trim().min(1).max(60), reason: z.string().trim().min(1).max(200), markdown: z.string().trim().min(40).max(2400) })).max(4),
  outgoing: z.array(z.object({ slug: z.string(), anchor: z.string().trim().min(1).max(60) })).max(6),
  incoming: z.array(z.object({ slug: z.string(), anchor: z.string().trim().min(1).max(60) })).max(6),
});

export interface GrowthPlan {
  summary: string;
  ops: GrowthOp[];
}

const MAX_SECTIONS = 2;
const MAX_LINKS = 4;
/** AIに渡す本文の長さ(語句を本文から選ばせるため、長めに) */
const BODY_CHARS = 6000;

const SYSTEM = [
  "あなたは日本語のSEO編集者です。検索での表示回数(インプレッション)を増やすための、記事の改善プランと、記事へ足す編集案を作ります。",
  "守ること:",
  "- 本文に書かれている内容と、渡された情報だけを根拠にする。本文に無い数字・統計・実績・サービス名・固有名詞・事実を足さない。一般的な考え方・手順の整理にとどめる。",
  "- 「sections」は、実際に検索されているクエリに答えるために足りない内容の節。markdown には、「## 見出し」から始まる本文(段落と、必要なら箇条書き。300〜700字程度)をそのまま書く。URLやリンクは書かない。記事の文体(です・ます調)に合わせる。",
  "- 「outgoing」は、この記事の本文から、一覧の記事へリンクを張る案。anchor(リンクにする語句)は、記事の本文にそのまま出てくる語句にする(言い換えない)。",
  "- 「incoming」は、一覧の記事の本文から、この記事へリンクを張る案。anchor は、その記事の本文にありそうな、この記事の話題を表す語句にする。",
  "- 内部リンクは、必ず「内部リンクの候補」の一覧にあるスラッグだけを使う。関連が薄いものは出さない。",
  "- 誇大な断定表現(絶対・必ず・誰でも)は使わない。",
  "出力は、次のJSONだけ(説明文やコードブロックは付けない):",
  '{"summary":"検索意図と、いまの課題を1〜2文","sections":[{"heading":"節の見出し","reason":"なぜ必要か","markdown":"## 節の見出し\\n本文…"}],"outgoing":[{"slug":"一覧のスラッグ","anchor":"本文にある語句"}],"incoming":[{"slug":"一覧のスラッグ","anchor":"リンクの語句"}]}',
].join("\n");

export function buildGrowthPrompt(candidate: GrowthCandidate, body: { headings: string[]; lead: string }, siblings: SiblingArticle[]): string {
  const queries = candidate.queries.length
    ? candidate.queries.map((q) => `- 「${q.query}」 表示${q.impressions}・クリック${q.clicks}・平均${q.position.toFixed(1)}位`).join("\n")
    : "(クエリのデータなし)";
  const reason =
    candidate.kind === "position"
      ? `この記事は、検索で平均${candidate.position?.toFixed(1)}位(表示${candidate.impressions}回/28日)に出ています。上位(1ページ目)に上げるための改善を考えてください。`
      : "この記事は、ほかの記事からのリンクが1本もありません。見つけてもらうための内部リンクと、中身の改善を考えてください。";
  return [
    `記事タイトル: ${candidate.title}`,
    reason,
    "",
    "この記事が実際に検索されているクエリ:",
    queries,
    "",
    `記事の見出し: ${body.headings.length ? body.headings.join(" / ") : "(なし)"}`,
    `記事の本文: ${body.lead}`,
    "",
    "内部リンクの候補(スラッグ | タイトル):",
    siblings.map((s) => `- ${s.slug} | ${s.title}`).join("\n") || "(なし)",
    "",
    "改善プランと編集案を作ってください。",
  ].join("\n");
}

/** 節の本文を整える: 先頭を「## 見出し」にし、コードブロック・URLを含むものは捨てる。 */
function cleanSection(heading: string, markdown: string): string | null {
  let text = markdown.replace(/\r\n/g, "\n").trim();
  if (/```|https?:\/\//.test(text)) return null;
  if (!/^##\s/.test(text)) text = `## ${heading}\n\n${text.replace(/^#{1,6}\s.*\n?/, "").trim()}`;
  else text = text.replace(/^#{1,6}\s*/, "## ");
  return text.length >= 80 ? text : null;
}

/** AIのプランを作って、編集案に直す。AIの出力が読めないとき、または使える編集が何も無いときは、例外にする。 */
export async function generateGrowthPlan(
  candidate: GrowthCandidate,
  article: { id: string; title: string; slug: string; contentMarkdown: string },
  siblings: SiblingArticle[],
  generate: GenerateText
): Promise<GrowthPlan> {
  const text = await generate(SYSTEM, buildGrowthPrompt(candidate, summarizeBody(article.contentMarkdown, BODY_CHARS), siblings));
  let json: unknown;
  try {
    json = JSON.parse(extractJsonFromText(text));
  } catch {
    throw new Error("AIの出力を読み取れませんでした(JSONの形式ではありません)。");
  }
  const parsed = planSchema.safeParse(json);
  if (!parsed.success) throw new Error("AIの出力の形式が正しくありません。");

  const ops: GrowthOp[] = [];
  const add = (op: Omit<GrowthOp, "id" | "state">) => ops.push({ ...op, id: `op${ops.length + 1}`, state: "pending" });
  const base = { articleId: article.id, articleTitle: article.title, articleSlug: article.slug };

  for (const s of parsed.data.sections.slice(0, MAX_SECTIONS * 2)) {
    if (ops.filter((o) => o.type === "section").length >= MAX_SECTIONS) break;
    const markdown = cleanSection(s.heading, s.markdown);
    if (markdown) add({ type: "section", ...base, markdown, reason: s.reason });
  }

  const bySlug = new Map(siblings.map((s) => [s.slug, s]));
  const seen = new Set<string>();
  // この記事から、ほかの記事へ
  for (const o of parsed.data.outgoing) {
    const target = bySlug.get(o.slug);
    if (!target || seen.has(`o:${o.slug}`) || hasLinkTo(article.contentMarkdown, o.slug)) continue;
    if (ops.filter((x) => x.articleId === article.id && x.type !== "section").length >= MAX_LINKS) break;
    seen.add(`o:${o.slug}`);
    const context = findLinkable(article.contentMarkdown, o.anchor) ? contextAround(article.contentMarkdown, o.anchor) : null;
    if (context) add({ type: "link", ...base, anchor: o.anchor, targetSlug: target.slug, targetTitle: target.title, context });
    else add({ type: "related", ...base, targetSlug: target.slug, targetTitle: target.title, reason: `本文に「${o.anchor}」が見つからないため、関連記事の一覧に足します。` });
  }
  // ほかの記事から、この記事へ
  let incoming = 0;
  for (const i of parsed.data.incoming) {
    const source = bySlug.get(i.slug);
    if (!source || incoming >= MAX_LINKS || seen.has(`i:${i.slug}`) || hasLinkTo(source.contentMarkdown, article.slug)) continue;
    seen.add(`i:${i.slug}`);
    incoming++;
    const sourceBase = { articleId: source.id, articleTitle: source.title, articleSlug: source.slug };
    const context = findLinkable(source.contentMarkdown, i.anchor) ? contextAround(source.contentMarkdown, i.anchor) : null;
    if (context) add({ type: "link", ...sourceBase, anchor: i.anchor, targetSlug: article.slug, targetTitle: article.title, context });
    else add({ type: "related", ...sourceBase, targetSlug: article.slug, targetTitle: article.title, reason: `本文に「${i.anchor}」が見つからないため、関連記事の一覧に足します。` });
  }

  if (ops.length === 0) throw new Error("AIから、使える編集案が返りませんでした。");
  return { summary: parsed.data.summary, ops };
}

/** 内部リンクの候補にする記事: 同じタグが多い・同じカテゴリの記事を先に、最大 limit 件。 */
export function pickSiblings(
  target: { id: string; categoryId: string | null; tagIds: string[] },
  all: { id: string; slug: string; title: string; contentMarkdown: string; categoryId: string | null; tagIds: string[] }[],
  limit = 15
): SiblingArticle[] {
  const tags = new Set(target.tagIds);
  return all
    .filter((a) => a.id !== target.id)
    .map((a) => ({ a, score: a.tagIds.filter((t) => tags.has(t)).length * 2 + (a.categoryId && a.categoryId === target.categoryId ? 1 : 0) }))
    .sort((x, y) => y.score - x.score)
    .slice(0, limit)
    .map(({ a }) => ({ id: a.id, slug: a.slug, title: a.title, contentMarkdown: a.contentMarkdown }));
}

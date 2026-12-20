import { z } from "zod";
import { extractJsonFromText } from "@/lib/ai/json";
import { summarizeBody, type GenerateText } from "../optimize/generate";
import { linksToSlug, type GrowthCandidate } from "./candidates";

// 候補の記事について、AIに「改善プラン」を作らせる。プランは、人が読んで対応する提案で、記事は変えない。
// 内部リンクの相手は、こちらが渡した記事の一覧から選ばせ、一覧に無いものは捨てる(存在しないURLへのリンクを防ぐ)。

export interface SiblingArticle {
  slug: string;
  title: string;
  /** その記事の本文(すでにリンクしているかの判定に使う。AIには渡さない) */
  contentMarkdown: string;
}

const planSchema = z.object({
  summary: z.string().trim().min(1).max(400),
  additions: z.array(z.object({ heading: z.string().trim().min(1).max(60), reason: z.string().trim().min(1).max(200), query: z.string().trim().max(60).optional() })).max(6),
  outgoing: z.array(z.object({ slug: z.string(), anchor: z.string().trim().min(1).max(60), note: z.string().trim().max(120).optional() })).max(6),
  incoming: z.array(z.object({ slug: z.string(), anchor: z.string().trim().min(1).max(60) })).max(6),
});

export interface GrowthPlan {
  summary: string;
  additions: { heading: string; reason: string; query?: string }[];
  /** この記事の本文から、ほかの記事へ張るリンクの案 */
  outgoing: { slug: string; title: string; anchor: string; note?: string }[];
  /** ほかの記事の本文から、この記事へ張るリンクの案 */
  incoming: { slug: string; title: string; anchor: string }[];
}

const SYSTEM = [
  "あなたは日本語のSEO編集者です。検索での表示回数(インプレッション)を増やすための、記事の改善プランを作ります。",
  "守ること:",
  "- 本文に書かれている内容と、渡された情報だけを根拠にする。本文に無い数字・実績・サービス名・事実を足さない。",
  "- 「追記する節」は、読者の検索意図(実際に検索されているクエリ)に答えるために足りない内容を、見出し案と理由で示す(本文そのものは書かない)。",
  "- 内部リンクは、必ず「内部リンクの候補」の一覧にあるスラッグだけを使い、自然なアンカーテキスト(リンクの文字)を付ける。関連が薄いものは出さない。",
  "- 「incoming」は、一覧の記事の本文から、この記事へリンクを張ると自然なもの。「outgoing」は、この記事から一覧の記事へリンクを張ると自然なもの。",
  "- 誇大な断定表現(絶対・必ず・誰でも)は使わない。",
  "出力は、次のJSONだけ(説明文やコードブロックは付けない):",
  '{"summary":"検索意図と、いまの課題を1〜2文","additions":[{"heading":"追記する節の見出し案","reason":"なぜ必要か","query":"対応するクエリ(任意)"}],"outgoing":[{"slug":"一覧のスラッグ","anchor":"リンクの文字","note":"どこに入れるか(任意)"}],"incoming":[{"slug":"一覧のスラッグ","anchor":"リンクの文字"}]}',
].join("\n");

export function buildGrowthPrompt(candidate: GrowthCandidate, body: { headings: string[]; lead: string }, siblings: SiblingArticle[]): string {
  const queries = candidate.queries.length
    ? candidate.queries.map((q) => `- 「${q.query}」 表示${q.impressions}・クリック${q.clicks}・平均${q.position.toFixed(1)}位`).join("\n")
    : "(クエリのデータなし)";
  const reason =
    candidate.kind === "position"
      ? `この記事は、検索で平均${candidate.position?.toFixed(1)}位(表示${candidate.impressions}回/28日)に出ています。上位(1ページ目)に上げるための改善点を考えてください。`
      : "この記事は、ほかの記事からのリンクが1本もありません。見つけてもらうための内部リンクと、中身の改善点を考えてください。";
  return [
    `記事タイトル: ${candidate.title}`,
    reason,
    "",
    "この記事が実際に検索されているクエリ:",
    queries,
    "",
    `記事の見出し: ${body.headings.length ? body.headings.join(" / ") : "(なし)"}`,
    `記事の冒頭: ${body.lead}`,
    "",
    "内部リンクの候補(スラッグ | タイトル):",
    siblings.map((s) => `- ${s.slug} | ${s.title}`).join("\n") || "(なし)",
    "",
    "改善プランを作ってください。",
  ].join("\n");
}

/** AIのプランを作って、検証する。AIの出力が読めないとき、または使えるものが何も無いときは、例外にする。 */
export async function generateGrowthPlan(candidate: GrowthCandidate, contentMarkdown: string, siblings: SiblingArticle[], generate: GenerateText): Promise<GrowthPlan> {
  const text = await generate(SYSTEM, buildGrowthPrompt(candidate, summarizeBody(contentMarkdown), siblings));
  let json: unknown;
  try {
    json = JSON.parse(extractJsonFromText(text));
  } catch {
    throw new Error("AIの出力を読み取れませんでした(JSONの形式ではありません)。");
  }
  const parsed = planSchema.safeParse(json);
  if (!parsed.success) throw new Error("AIの出力の形式が正しくありません。");

  const bySlug = new Map(siblings.map((s) => [s.slug, s]));
  const seen = new Set<string>();
  const outgoing = parsed.data.outgoing.flatMap((o) => {
    const target = bySlug.get(o.slug);
    // 一覧に無いスラッグ・すでにリンク済みのもの・重複は捨てる
    if (!target || seen.has(`o:${o.slug}`) || linksToSlug(contentMarkdown, o.slug)) return [];
    seen.add(`o:${o.slug}`);
    return [{ slug: o.slug, title: target.title, anchor: o.anchor, ...(o.note ? { note: o.note } : {}) }];
  });
  const incoming = parsed.data.incoming.flatMap((i) => {
    const source = bySlug.get(i.slug);
    if (!source || seen.has(`i:${i.slug}`) || linksToSlug(source.contentMarkdown, candidate.slug)) return [];
    seen.add(`i:${i.slug}`);
    return [{ slug: i.slug, title: source.title, anchor: i.anchor }];
  });
  const plan: GrowthPlan = { summary: parsed.data.summary, additions: parsed.data.additions, outgoing, incoming };
  if (plan.additions.length === 0 && plan.outgoing.length === 0 && plan.incoming.length === 0) throw new Error("AIから、使える改善プランが返りませんでした。");
  return plan;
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
    .map(({ a }) => ({ slug: a.slug, title: a.title, contentMarkdown: a.contentMarkdown }));
}

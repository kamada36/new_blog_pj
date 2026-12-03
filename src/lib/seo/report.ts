// SEOレポートの組み立てと保存。
//   - 画面・ジョブ結果に載せる軽量なレポート(SeoReportView)
//   - ローカル実行のときだけ、収集した中間データと分析レポートを tmp/seo-reports/<slug>/<日時>/ に保存する(Git管理外)
//     Netlifyの関数のファイルシステムは永続しないため、本番(AI_JOB_MODE=netlify)では保存せず、ジョブの結果に載せる。
import fs from "node:fs";
import path from "node:path";
import { decodeSlug } from "@/lib/slug";
import type { MetaDecision } from "./meta";
import type { ProtectionCheck, SeoAiReport, SeoContext, SeoReportView } from "./types";

export const REPORT_ROOT = path.join("tmp", "seo-reports");

/** ファイルとして保存してよい環境か(本番の関数では保存しない)。 */
export function canWriteReportFiles(): boolean {
  return process.env.AI_JOB_MODE !== "netlify" && !process.env.NETLIFY;
}

export function buildReportView(
  ctx: SeoContext,
  ai: SeoAiReport | null,
  protection: ProtectionCheck,
  reportDir: string | null,
  meta: MetaDecision | null = null,
  metaApplied = false
): SeoReportView {
  return {
    keywords: ctx.keywords,
    gsc: {
      status: ctx.gsc.status,
      reason: ctx.gsc.reason,
      nearMiss: ctx.gsc.nearMiss.length,
      lowCtr: ctx.gsc.lowCtr.length,
      totalRows: ctx.gsc.totalRows,
    },
    suggestCount: ctx.suggest.merged.length,
    demandCount: ctx.suggest.merged.filter((s) => s.demand).length,
    competitorPages: ctx.competitors.pages.map((p) => ({ url: p.url, ok: p.ok, title: p.title })),
    warnings: ctx.warnings,
    ai,
    protection,
    meta,
    metaApplied,
    reportDir,
  };
}

function safeName(value: string): string {
  return (
    decodeSlug(value)
      .replace(/[\\/:*?"<>|\s]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "article"
  );
}

function timestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

const list = (items: string[], empty = "(なし)") => (items.length > 0 ? items.map((i) => `- ${i}`).join("\n") : empty);

/** 人が読むためのMarkdownレポート。 */
export function renderReportMarkdown(input: {
  title: string;
  slug: string;
  mode: string;
  model?: string;
  ctx: SeoContext;
  ai: SeoAiReport | null;
  protection: ProtectionCheck | null;
  summary: string | null;
  meta?: MetaDecision | null;
  metaApplied?: boolean;
}): string {
  const { ctx, ai, protection } = input;
  const lines: string[] = [
    `# SEOリライトレポート: ${input.title}`,
    "",
    `- スラッグ: ${input.slug}`,
    `- 実行モード: ${input.mode}${input.model ? `(モデル: ${input.model})` : ""}`,
    `- 実行日時: ${ctx.generatedAt}`,
    `- プリセット: ${ctx.preset}`,
    "",
    "## 使用したキーワード",
    list(ctx.keywords.map((k) => `${k.keyword}(${k.source})`)),
  ];
  if (ctx.droppedKeywords.length > 0) lines.push("", "除外したキーワード候補:", list(ctx.droppedKeywords.map((d) => `${d.term}: ${d.reason}`)));

  lines.push(
    "",
    "## データ取得の状況",
    `- サジェスト: ${ctx.suggest.merged.length}件(需要あり ${ctx.suggest.merged.filter((s) => s.demand).length}件)` +
      (ctx.suggest.perKeyword.some((r) => r.blocked) ? " ※アクセス制限で一部打ち切り" : ""),
    `- 競合ページ: ${ctx.competitors.pages.filter((p) => p.ok).length}/${ctx.competitors.pages.length}件を取得(URLの出所: ${ctx.competitors.urlSource})`,
    `- GSC: ${ctx.gsc.status}${ctx.gsc.reason ? `(${ctx.gsc.reason})` : ` — ${ctx.gsc.totalRows}クエリ(惜しいクエリ ${ctx.gsc.nearMiss.length}件・CTR低 ${ctx.gsc.lowCtr.length}件)`}`
  );
  if (ctx.warnings.length > 0) lines.push("", "### 注意", list(ctx.warnings));

  lines.push("", "## 変更点のサマリー");
  if (input.summary) lines.push(input.summary, "");
  if (ai && ai.changes.length > 0) {
    lines.push("| 根拠 | 参照したクエリ・見出し | 追記した位置 | 内容 |", "|---|---|---|---|");
    for (const c of ai.changes) lines.push(`| ${c.basis} | ${c.reference} | ${c.location} | ${c.action} |`.replace(/\n/g, " "));
  } else {
    lines.push("(AIからの変更点レポートはありません)");
  }

  if (ai) {
    lines.push("", "## タイトル案", list(ai.titleSuggestions), "", "## メタディスクリプション案", list(ai.metaDescriptionSuggestions));
    if (input.meta && (input.meta.title || input.meta.description)) {
      lines.push("", `## タイトル・メタディスクリプションの選別(${input.metaApplied ? "DBへ反映しました" : "反映していません(ドライラン・または保存前)"})`);
      for (const d of [input.meta.title, input.meta.description]) {
        if (!d) continue;
        lines.push(
          "",
          `### ${d.field === "metaTitle" ? "タイトル(metaTitle)" : "メタディスクリプション"}: ${d.applied ? "変更" : "変更なし"}`,
          `- 現在: ${d.before || "(未設定)"}`,
          `- 採用: ${d.after || "(未設定)"}`,
          `- 理由: ${d.reason}`,
          "- 候補の採点: " + d.candidates.map((c) => `${c.text}(${c.rejected ? "除外: " + c.rejected : c.score + "点"})`).join(" / ")
        );
      }
    }
    lines.push("", "## 体験談を足すと強くなる箇所の提案(筆者向け)", list(ai.experienceHints));
    lines.push("", "## 公開前に確認が必要な追記事実(料金・数値・サービス内容など)", list(ai.factChecks));
  }

  if (protection) {
    lines.push("", "## 収益導線の保護チェック", protection.ok ? "OK: 元記事のURL・ショートコードはすべて残っています。" : "NG: 次のURL・ショートコードが欠落しています。", ...(protection.ok ? [] : [list(protection.missing)]));
    if (protection.missingNumbers.length > 0) lines.push("", `警告: 元記事にあった次の数字がリライト後に見当たりません: ${protection.missingNumbers.join(", ")}`);
  }
  return lines.join("\n") + "\n";
}

export interface SaveReportInput {
  slug: string;
  title: string;
  mode: string;
  model?: string;
  ctx: SeoContext;
  ai: SeoAiReport | null;
  rawAiReport?: string | null;
  protection: ProtectionCheck | null;
  summary: string | null;
  meta?: MetaDecision | null;
  metaApplied?: boolean;
  original?: string;
  rewritten?: string;
  prompt?: { system: string; prompt: string };
}

/** 中間データと分析レポートを tmp/seo-reports/<slug>/<日時>/ に保存し、そのフォルダを返す。保存できない環境では null。 */
export function saveReportFiles(input: SaveReportInput): string | null {
  if (!canWriteReportFiles()) return null;
  try {
    const dir = path.join(process.cwd(), REPORT_ROOT, safeName(input.slug), timestamp());
    fs.mkdirSync(dir, { recursive: true });
    const json = (name: string, value: unknown) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2), "utf8");
    const { ctx } = input;

    json("keywords.json", { keywords: ctx.keywords, dropped: ctx.droppedKeywords });
    json("suggest.json", ctx.suggest);
    json("competitors.json", ctx.competitors);
    json("gsc.json", ctx.gsc);
    json("seo-context.json", ctx);
    if (input.ai || input.rawAiReport) json("ai-report.json", { parsed: input.ai, raw: input.rawAiReport ?? null });
    if (input.original !== undefined) fs.writeFileSync(path.join(dir, "original.md"), input.original, "utf8");
    if (input.rewritten !== undefined) fs.writeFileSync(path.join(dir, "rewritten.md"), input.rewritten, "utf8");
    if (input.prompt) fs.writeFileSync(path.join(dir, "prompt.md"), `# system\n\n${input.prompt.system}\n\n# prompt\n\n${input.prompt.prompt}\n`, "utf8");
    fs.writeFileSync(path.join(dir, "report.md"), renderReportMarkdown(input), "utf8");
    return path.relative(process.cwd(), dir);
  } catch (error) {
    console.error("[seo] レポートファイルの保存に失敗しました(リライト自体は続行します):", error);
    return null;
  }
}

/** サジェスト取得結果のファイルキャッシュ(ローカル実行用。tmp/seo-cache/)。 */
export function createFileSuggestCache(cacheDays: number): import("./collect").SuggestCache | undefined {
  if (!canWriteReportFiles()) return undefined;
  const dir = path.join(process.cwd(), "tmp", "seo-cache");
  const fileOf = (key: string) => path.join(dir, `${Buffer.from(key).toString("hex").slice(0, 120)}.json`);
  return {
    get(key) {
      try {
        const file = fileOf(key);
        if (Date.now() - fs.statSync(file).mtimeMs > cacheDays * 24 * 60 * 60 * 1000) return null;
        return JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(fileOf(key), JSON.stringify(value), "utf8");
      } catch {
        // キャッシュを書けなくても動作には影響しない
      }
    },
  };
}

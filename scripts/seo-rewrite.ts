/**
 * SEOデータ連携リライトのCLI。既存の管理画面のリライト(/admin/rewrite)と同じ処理(runRewriteJob)を使い、
 * 前段でキーワード自動抽出・Googleサジェスト・競合の見出し/共起語・Search Consoleの実績を集める。
 * 収集した中間データと分析レポートは tmp/seo-reports/<slug>/<日時>/ に保存する(Git管理外)。
 *
 *   npm run seo:rewrite -- --slug <記事のスラッグ>                 # 既定: --collect-only(AIは呼ばない)
 *   npm run seo:rewrite -- --slug <slug> --collect-only            # SEOデータの収集とプロンプトの生成だけ(DB・AIとも変更なし)
 *   npm run seo:rewrite -- --slug <slug> --dry-run                 # AIでリライト案まで生成(DBは一切変更しない。AIの利用料は発生する)
 *
 * オプション:
 *   --keywords "a,b"      手動でキーワードを指定(カンマ区切り。最大5件)。既定では自動抽出より優先される
 *   --merge               手動指定のキーワードに、メタ情報から自動抽出したキーワードを追加する
 *   --competitors "u1,u2" 競合のURL(カンマ区切り。最大5件)。未指定なら GOOGLE_CSE_* があれば検索上位を使う
 *   --preset lite|full    サジェストの取得範囲(既定: full。lite は50音を省く)
 *   --model <id>          リライトに使うモデル(既定: 管理画面のリライトと同じ)
 *   --no-gsc              Search Consoleを使わない
 *   --no-meta             タイトル・メタディスクリプションの選別(管理画面では自動反映)を行わない
 *
 * 本番の記事への反映は、管理画面(/admin/rewrite)の「SEOデータを使う」から行う(確定・元に戻す操作が使えるため)。
 * このCLIは本番データを書き換えない。実行には --conditions=react-server が必要(npm script で指定済み)。
 */
import "dotenv/config";
import { prisma } from "../src/lib/prisma";
import { DEFAULT_REWRITE_MODEL } from "../src/lib/ai/models";
import { rewriteRequestSchema } from "../src/lib/ai/schemas";
import { buildRewritePrompt } from "../src/lib/ai/rewritePrompts";
import { getResidentPersona } from "../src/lib/ai/articleStore";
import { stripSpacers, hasSpacers } from "../src/lib/ai/spacing";
import { runRewriteJob } from "../src/lib/ai/jobs/rewrite";
import { collectSeoContext } from "../src/lib/seo/collect";
import { SEO_CONFIG } from "../src/lib/seo/config";
import { buildSeoPromptSection, buildSeoRules } from "../src/lib/seo/prompt";
import { buildReportView, createFileSuggestCache, saveReportFiles } from "../src/lib/seo/report";
import { parseKeywordInput } from "../src/lib/seo/keywords";

function parseArgs(argv: string[]) {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      values.set(name, next);
      i++;
    } else {
      flags.add(name);
    }
  }
  return { flags, values };
}

function fail(message: string): never {
  console.error(`エラー: ${message}`);
  process.exit(1);
}

async function main() {
  const { flags, values } = parseArgs(process.argv.slice(2));
  if (flags.has("apply")) fail("--apply は用意していません。本番の記事への反映は、管理画面(/admin/rewrite)の「SEOデータを使う」から行ってください。");
  const slug = values.get("slug");
  if (!slug) fail("--slug <記事のスラッグ> を指定してください。");
  const dryRun = flags.has("dry-run");
  const preset = (values.get("preset") ?? "full") as "lite" | "full";
  if (preset !== "lite" && preset !== "full") fail("--preset は lite か full を指定してください。");

  const article = await prisma.article.findFirst({
    where: { slug: decodeURIComponent(slug) },
    select: {
      id: true,
      title: true,
      slug: true,
      contentMarkdown: true,
      metaTitle: true,
      metaKeywords: true,
      tags: { select: { name: true } },
      category: { select: { name: true } },
    },
  });
  if (!article) fail(`スラッグ「${slug}」の記事が見つかりませんでした。`);

  const seo = {
    keywords: parseKeywordInput(values.get("keywords")),
    keywordMode: flags.has("merge") ? ("merge" as const) : ("override" as const),
    competitorUrls: (values.get("competitors") ?? "").split(",").map((u) => u.trim()).filter(Boolean),
    preset,
    useGsc: !flags.has("no-gsc"),
    applyMeta: !flags.has("no-meta"),
  };
  const modelId = values.get("model") ?? DEFAULT_REWRITE_MODEL;

  console.log(`記事: ${article.title}(${article.slug})`);
  console.log(`モード: ${dryRun ? "dry-run(AIでリライト案を生成。DBは変更しない)" : "collect-only(収集とプロンプト生成のみ)"} / プリセット: ${preset}`);

  if (dryRun) {
    // 管理画面と同じ runRewriteJob を、dryRun で実行する(DBへの書き込み・バックアップ・履歴は一切行わない)
    const body = rewriteRequestSchema.parse({ articleId: article.id, modelId, seo, insertUpdatedNote: false });
    const controller = new AbortController();
    process.on("SIGINT", () => controller.abort());
    let chars = 0;
    const output = await runRewriteJob(
      body,
      {
        userId: "cli",
        signal: controller.signal,
        startedAt: Date.now(),
        send: (event) => {
          if (event.type === "progress") console.log(`  ${event.message}`);
          else if (event.type === "delta") {
            chars += event.text.length;
            if (chars % 2000 < event.text.length) process.stdout.write(`\r  AIが生成中… ${chars}文字`);
          }
        },
      },
      { dryRun: true, modeLabel: "cli dry-run" }
    );
    process.stdout.write("\n");
    console.log(`\n変更概要: ${output.summary ?? "(なし)"}`);
    const report = output.seoReport;
    if (report) {
      console.log(`収益導線の保護チェック: ${report.protection.ok ? "OK" : `NG(欠落: ${report.protection.missing.join(", ")})`}`);
      if (report.protection.missingNumbers.length > 0) console.log(`警告: 元記事にあった数字がリライト後に見当たりません: ${report.protection.missingNumbers.join(", ")}`);
      for (const d of [report.meta?.title, report.meta?.description]) {
        if (!d) continue;
        const name = d.field === "metaTitle" ? "タイトル" : "メタディスクリプション";
        console.log(d.applied ? `${name}: 管理画面なら更新される(今回は反映せず)
  変更前: ${d.before || "(未設定)"}
  変更後: ${d.after}` : `${name}: 変更なし(${d.reason})`);
      }
      console.log(`レポート: ${report.reportDir ?? "(保存なし)"}`);
    } else {
      console.log("SEOデータが使えなかったため、通常のリライトとして実行しました。");
    }
    console.log("DBは変更していません。");
    return;
  }

  // collect-only: 収集して、プロンプトまで組み立てる(AIは呼ばない)
  const ctx = await collectSeoContext(
    {
      title: article.title,
      slug: article.slug,
      metaTitle: article.metaTitle,
      metaKeywords: article.metaKeywords,
      tags: article.tags.map((t) => t.name),
      categoryName: article.category.name,
      contentMarkdown: article.contentMarkdown,
    },
    seo,
    { progress: (m) => console.log(`  ${m}`), cache: createFileSuggestCache(SEO_CONFIG.suggest.cacheDays) }
  );
  const resident = await getResidentPersona();
  const promptBody = rewriteRequestSchema.parse({ articleId: article.id, modelId, seo, insertUpdatedNote: false });
  const built = buildRewritePrompt({
    title: article.title,
    contentMarkdown: hasSpacers(article.contentMarkdown) ? stripSpacers(article.contentMarkdown) : article.contentMarkdown,
    internalLinks: [],
    internalLinkFormat: promptBody.internalLinkFormat,
    insertUpdatedNote: false,
    resident,
    seo: { section: buildSeoPromptSection(ctx), rules: buildSeoRules(ctx.gsc.status === "ok") },
  });
  const dir = saveReportFiles({
    slug: article.slug,
    title: article.title,
    mode: "cli collect-only",
    ctx,
    ai: null,
    protection: null,
    summary: null,
    original: article.contentMarkdown,
    prompt: built,
  });
  const view = buildReportView(ctx, null, { ok: true, missing: [], missingNumbers: [] }, dir);
  console.log("\n── 収集結果 ──");
  console.log(`キーワード: ${view.keywords.map((k) => `${k.keyword}(${k.source})`).join(" / ") || "(なし)"}`);
  console.log(`サジェスト: ${view.suggestCount}件(需要あり ${view.demandCount}件)`);
  console.log(`競合ページ: ${view.competitorPages.filter((p) => p.ok).length}/${view.competitorPages.length}件`);
  console.log(`GSC: ${view.gsc.status}${view.gsc.reason ? `(${view.gsc.reason})` : ` ${view.gsc.totalRows}クエリ`}`);
  for (const w of view.warnings) console.log(`注意: ${w}`);
  console.log(`レポート: ${dir ?? "(保存できませんでした)"}`);
  console.log("DB・AIは使っていません(AIでリライト案まで見る場合は --dry-run)。");
}

main()
  .catch((error) => {
    console.error("失敗しました:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

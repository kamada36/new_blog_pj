/**
 * 作成済みの記事から、アイキャッチのプロンプトを作り直せるかの確認(画像は作らない。文章生成のGeminiだけ数回呼ぶ。数円)。
 * DBは記事の読み取りのみ(書き込みなし)。DATABASE_URL は本番でもよい(読み取りだけなので)。
 *
 *   npx tsx --conditions=react-server scripts/verify-eyecatch-regenerate.ts [件数]
 */
import "dotenv/config";
import assert from "node:assert/strict";

async function main() {
  const { prisma } = await import("../src/lib/prisma");
  const { buildEyecatchSourceFromArticle } = await import("../src/lib/ai/eyecatchSource");
  const { planEyecatch } = await import("../src/lib/ai/eyecatch");

  // 純粋関数の確認: 見出し・抜粋・本文冒頭が拾えること
  const sample = buildEyecatchSourceFromArticle({
    title: "テスト記事",
    excerpt: "概要です",
    contentMarkdown: "導入の文章です。\n\n## 見出しA\n\nAの本文\n\n### 小見出し\n\n## 見出しB\n\nBの本文",
  });
  assert.match(sample, /タイトル: テスト記事/);
  assert.match(sample, /見出し: 見出しA \/ 見出しB/);
  assert.ok(!sample.includes("小見出し /"), "H3は見出しに含めない");
  assert.match(sample, /本文の冒頭: 導入の文章です/);
  console.log("OK 記事テーマの組み立て");

  const count = Number(process.argv[2] ?? 4);
  const articles = await prisma.article.findMany({
    where: { status: "published" },
    orderBy: { publishedAt: "desc" },
    take: count,
    select: { title: true, excerpt: true, contentMarkdown: true },
  });
  for (const article of articles) {
    const plan = await planEyecatch(buildEyecatchSourceFromArticle(article), undefined, "gemini-3.5-flash", {
      recent: { compositions: [], mediums: [], accents: [] },
    });
    assert.ok(plan, `プロンプトを作れなかった: ${article.title}`);
    console.log(`\n■ ${article.title}\n  [${plan.compositionId} / ${plan.mediumId} / ${plan.accentColor}${plan.characterIds.length ? " / " + plan.characterIds.join("+") : ""}] ${plan.hook}`);
    console.log(`  ${plan.prompt.split(" Composition:")[0].split(" Medium and texture:")[0]}`);
  }
  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

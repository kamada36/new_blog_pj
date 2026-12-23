/**
 * アイキャッチ画像の「構図×画材×差し色」の振り分けと、キャラクター登場の見た目を確認する。
 * 実際にGemini(文章・画像)を呼ぶ(1枚あたり約$0.07)。DBはサイト設定の読み取りだけ(書き込みなし)。
 * 画像はR2へ保存せず、指定フォルダ(OUT_DIR)へ書き出すだけ。
 *
 *   OUT_DIR=<出力先> npx tsx --conditions=react-server scripts/verify-eyecatch.ts [mode]
 *
 * mode:
 *   plan        … プロンプトだけを作って表示する(画像は作らない。文章生成の分だけ費用がかかる)
 *   plain       … キャラなしで、同じジャンルの記事を複数枚作る
 *   char        … キャラ登場(キャラは元の画風のまま、まわりだけ画材の質感)
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";

const OUT_DIR = process.env.OUT_DIR;
if (!OUT_DIR) {
  console.error("OUT_DIR を指定してください。");
  process.exit(1);
}
fs.mkdirSync(OUT_DIR, { recursive: true });

// 「ジャンルが近い」記事を並べて、構図・画風が散らばるかを見る(IT転職まわりの題材)
const SAMPLES = [
  "未経験からIT転職する30代が、面接で聞かれやすい質問と答え方",
  "製造業からIT業界に転職して分かった、年収と働き方の変化",
  "IT転職エージェントの選び方と、断られたときの対処法",
  "プログラミングスクールは必要か? 独学との費用・期間の比較",
  "未経験歓迎のIT求人の見極め方と、ブラック企業を避けるチェックリスト",
  "ITパスポートと基本情報技術者、転職に有利なのはどっち?",
];

async function main() {
  const mode = process.argv[2] ?? "plan";
  const modelId = process.env.VERIFY_MODEL ?? "gemini-3.5-flash";
  const { planEyecatch, generateEyecatchBytes } = await import("../src/lib/ai/eyecatch");

  const count = Number(process.env.COUNT ?? SAMPLES.length);
  const rows: string[] = [];

  for (let i = 0; i < Math.min(count, SAMPLES.length); i++) {
    const source = SAMPLES[i];
    const plan = await planEyecatch(source, undefined, modelId, {
      withCharacters: mode === "char",
    });
    if (!plan) {
      console.log(`#${i + 1} プロンプト作成に失敗`);
      continue;
    }
    console.log(
      `#${i + 1} [${plan.compositionId} / ${plan.mediumId} / ${plan.accentColor}${plan.characterIds.length ? " / " + plan.characterIds.join("+") : ""}] ${plan.hook}`
    );
    console.log(`   ${plan.prompt}\n`);
    rows.push(`#${i + 1}\t${mode}\t${plan.compositionId}\t${plan.mediumId}\t${plan.accentColor}\t${plan.characterIds.join("+")}\t${plan.hook}\t${source}`);

    if (mode === "plan") continue;
    try {
      const image = await generateEyecatchBytes(plan.prompt);
      const file = path.join(OUT_DIR!, `${mode}-${i + 1}.${image.mimeType.split("/")[1]?.replace("jpeg", "jpg") ?? "png"}`);
      fs.writeFileSync(file, image.bytes);
      console.log(`   → ${file}\n`);
    } catch (error) {
      console.error(`   画像生成に失敗: ${error instanceof Error ? error.message : error}\n`);
    }
  }
  fs.appendFileSync(path.join(OUT_DIR!, "plans.tsv"), rows.join("\n") + "\n");
  const { prisma } = await import("../src/lib/prisma");
  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

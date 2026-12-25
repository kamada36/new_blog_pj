/**
 * リール(フィード投稿の内容を、1枚のページにまとめた動画)の、デザイン確認用。台本のJSONから、部品の画像を描いて書き出す(DBは使わない)。
 *   npx tsx --conditions=react-server scripts/preview-reel-summary.ts <台本のJSONファイル> <出力フォルダ> [台本の番号=0] [スライドの数] [mix] [video] [bgm]
 *   台本のJSONファイル: [{ "script": {…台本…} }, …] の形(台本そのものを1つ書いたファイルでも可)
 *   スライドの数: 台本のスライドを、この数に切り詰める(足りなければ繰り返して増やす)
 *   mix: 2枚目をNG→OK、3枚目をQ&Aに作り替えて、3つの型の見た目を確認する
 *   video: 動画(MP4)まで組み立てる(ffmpeg が必要。FFMPEG_PATH で場所を指定できる)
 *   bgm: video のとき、BGMも載せる(R2とDBの設定を読むので、-r dotenv/config を付けて実行する)
 * デザイン(src/lib/instagram/reel/summaryAssets.tsx・summary.ts)を変えたら、timeline.ts の SUMMARY_DESIGN_VERSION を増やすこと。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveRenderOptions } from "../src/lib/instagram/options";
import { scriptSchema, type InstagramScript } from "../src/lib/instagram/script";
import { summaryLayoutOf } from "../src/lib/instagram/reel/summary";
import { renderSummaryPart } from "../src/lib/instagram/reel/summaryAssets";

async function main() {
  const [file, outDir, indexArg, countArg, ...flags] = process.argv.slice(2);
  if (!file || !outDir) {
    console.error("使い方: npx tsx --conditions=react-server scripts/preview-reel-summary.ts <台本のJSON> <出力フォルダ> [番号] [スライドの数] [mix] [video]");
    process.exit(1);
  }
  const raw = JSON.parse(await readFile(file, "utf8")) as unknown;
  const entry = Array.isArray(raw) ? (raw[Number(indexArg) || 0] as { script?: unknown }) : (raw as { script?: unknown });
  const base = (entry.script ?? entry) as Record<string, unknown>;
  const slides = [...(base.slides as Record<string, unknown>[])];
  const want = Number(countArg) || slides.length;
  while (slides.length < want) slides.push(slides[slides.length % Math.max(1, slides.length)]);
  slides.length = want;
  if (flags.includes("mix") && slides.length >= 3) {
    const a = slides[1] as { heading: string; bullets: string[]; aiko: { line: string; emotion: string }; resilient: { line: string; emotion: string } };
    slides[1] = { type: "compare", heading: a.heading, ng: a.bullets[0], ok: a.bullets[1] ?? a.bullets[0], aiko: a.aiko, resilient: a.resilient };
    const b = slides[2] as { bullets: string[]; aiko: { line: string; emotion: string }; resilient: { line: string; emotion: string } };
    slides[2] = {
      type: "qa",
      question: `${b.aiko.line}`.slice(0, 46),
      questionEmotion: b.aiko.emotion,
      answer: `${b.resilient.line}${b.bullets.join("。")}。`.slice(0, 76),
      answerEmotion: b.resilient.emotion,
    };
  }
  const script: InstagramScript = scriptSchema.parse({ ...base, slides });
  const options = resolveRenderOptions(null);
  const layout = summaryLayoutOf(script);
  console.log(`スライド${script.slides.length}枚 → 項目の高さ ${layout.items[0].height}px(${layout.items[0].mode})、動画 ${layout.durationSec}秒`);
  for (const i of layout.items) console.log(`  ${i.name}: ${i.mode} 見出し${i.headingSize}px「${i.heading}」 詳細${i.detailSize}px「${i.detail}」 ${i.startSec}秒`);

  await mkdir(outDir, { recursive: true });
  const parts: Record<string, Buffer> = {};
  for (const part of layout.parts) {
    const started = Date.now();
    const { body } = await renderSummaryPart(script, options, part.name);
    parts[part.name] = body;
    await writeFile(join(outDir, `${part.name}.${part.ext}`), body);
    console.log(`  ${part.name}.${part.ext}: ${Math.round(body.length / 1024)}KB ${Date.now() - started}ms`);
  }
  if (flags.includes("video")) {
    const { buildSummaryVideo } = await import("../src/lib/instagram/reel/video");
    const { chooseBgm } = await import("../src/lib/instagram/reel/bgm");
    const bgm = flags.includes("bgm") ? await chooseBgm("preview") : null;
    const built = await buildSummaryVideo(layout, parts, bgm?.data);
    console.log("BGM:", bgm ? bgm.name : "なし", "使用:", built.bgmUsed);
    await writeFile(join(outDir, "reel.mp4"), built.video);
    console.log(`動画: ${Math.round(built.video.length / 1024)}KB ${built.durationSec}秒`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

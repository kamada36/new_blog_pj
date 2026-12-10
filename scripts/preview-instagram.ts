/**
 * Instagramスライドのデザイン確認用。サンプルの台本から画像を描いて、指定のフォルダへ書き出す(DB・AIは使わない)。
 *   npx tsx scripts/preview-instagram.ts <出力フォルダ> [point|compare|qa] [表紙のフォントID]
 * デザイン(src/lib/instagram/render.tsx)を変えたら、src/lib/instagram/hash.ts の DESIGN_VERSION を増やすこと。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderSlides } from "../src/lib/instagram/render";
import { COVER_FONTS, resolveRenderOptions } from "../src/lib/instagram/options";
import { scriptSchema, type InstagramScript } from "../src/lib/instagram/script";

const CAPTION = { caption: "サンプルのキャプションです。", hashtags: ["#未経験転職", "#IT転職"] };

const SAMPLES: Record<string, unknown> = {
  point: {
    hook: { kicker: "製造業からIT転職へ", title: "製造業の経験は、IT転職で武器になる", highlight: "武器", sub: "未経験でも評価される3つの強み", resilientEmotion: "wink", aikoEmotion: "surprised" },
    slides: [
      {
        type: "point",
        heading: "品質管理の目は強み",
        bullets: ["不具合を見つける習慣", "再発防止まで考える力", "手順を守る正確さ"],
        aiko: { emotion: "worried", line: "ITの経験ゼロでも通用しますか?" },
        resilient: { emotion: "happy", line: "テストや品質保証で、そのまま活きますよ。" },
      },
      {
        type: "point",
        heading: "改善の発想も使える",
        bullets: ["ムダを見つけて減らす", "小さく試して直していく"],
        aiko: { emotion: "surprised", line: "カイゼンってITでも使うんですか?" },
        resilient: { emotion: "wink", line: "開発の進め方と相性がいいんです。" },
      },
      {
        type: "point",
        heading: "まず強みを書き出す",
        bullets: ["これまでの仕事を棚卸し", "ITの言葉に言い換える", "数字や成果を添える"],
        aiko: { emotion: "blank", line: "何から手をつければいいのかな…" },
        resilient: { emotion: "normal", line: "まず紙に、仕事を10個書き出しましょう。" },
      },
      {
        type: "point",
        heading: "応募先は育成で選ぶ",
        bullets: ["研修があるか確かめる", "未経験の入社実績を聞く"],
        aiko: { emotion: "worried", line: "内定が出れば、どこでもいいかも…" },
        resilient: { emotion: "normal", line: "入社後の環境は、必ず確認してくださいね。" },
      },
    ],
    cta: { recap: ["現場の目は、品質保証で活きる", "強みは、ITの言葉に言い換える", "応募先は、育成の仕組みで選ぶ"], line: "保存して、応募前に見返してくださいね" },
    ...CAPTION,
  },
  compare: {
    hook: { kicker: "30代・未経験の方へ", title: "資格だけ取っても、転職できない", highlight: "転職できない", sub: "未経験が最初にやるべきこと", resilientEmotion: "normal", aikoEmotion: "worried" },
    slides: [
      {
        type: "compare",
        heading: "勉強の進め方",
        ng: "参考書を読み切ってから始める",
        ok: "最初から小さなものを作る",
        aiko: { emotion: "worried", line: "つい、読むだけで終わります…" },
        resilient: { emotion: "wink", line: "手を動かすのが、いちばんの近道です。" },
      },
      {
        type: "compare",
        heading: "アピールの仕方",
        ng: "資格名だけを職務経歴書に並べる",
        ok: "作ったものと学びを見せる",
        aiko: { emotion: "sad", line: "作品なんて、まだ無いです…" },
        resilient: { emotion: "happy", line: "小さくても、1つ作れば武器になります。" },
      },
      {
        type: "compare",
        heading: "企業の選び方",
        ng: "知名度だけで応募先を決める",
        ok: "未経験の育成実績を確かめる",
        aiko: { emotion: "surprised", line: "有名な会社なら安心かと思ってました。" },
        resilient: { emotion: "normal", line: "入社後に育つ環境があるかが、大事ですよ。" },
      },
      {
        type: "compare",
        heading: "面接の準備",
        ng: "質問に答えるだけの受け身",
        ok: "逆質問で研修や配属を確認",
        aiko: { emotion: "blank", line: "逆質問って、何を聞けばいいの?" },
        resilient: { emotion: "wink", line: "研修の内容と、配属先を聞きましょう。" },
      },
    ],
    cta: { recap: ["資格より、作った証拠を見せる", "企業は、育成の実績で選ぶ", "面接では、逆質問で見極める"], line: "あとで見返せるよう、保存してくださいね" },
    ...CAPTION,
  },
  qa: {
    hook: { kicker: "文系・未経験の方へ", title: "文系でもエンジニアになれる?", highlight: "文系でも", sub: "アイコの素朴な疑問に答えます", resilientEmotion: "happy", aikoEmotion: "worried" },
    slides: [
      {
        type: "qa",
        question: "数学が苦手でも大丈夫ですか?",
        questionEmotion: "worried",
        answer: "多くの仕事は四則演算で足ります。必要になった時に学べば十分ですよ。",
        answerEmotion: "happy",
      },
      {
        type: "qa",
        question: "30代からだと、遅いですよね…",
        questionEmotion: "sad",
        answer: "現場経験は強みです。年齢より、学び続けられるかを見られます。",
        answerEmotion: "wink",
      },
      {
        type: "qa",
        question: "何から始めればいいですか?",
        questionEmotion: "surprised",
        answer: "まず小さなWebページを作りましょう。動いた経験が自信になります。",
        answerEmotion: "normal",
      },
      {
        type: "qa",
        question: "独学だけで転職できますか?",
        questionEmotion: "blank",
        answer: "可能ですが、作品と学習の記録を必ず残してくださいね。",
        answerEmotion: "happy",
      },
    ],
    cta: { recap: ["文系でも、目指せる", "経験は強み、年齢より姿勢", "作品と記録を残す"], line: "最初の一歩、保存して応援していますよ" },
    ...CAPTION,
  },
};

async function main() {
  const [outDir, only, fontId] = process.argv.slice(2);
  if (!outDir) throw new Error("使い方: npx tsx scripts/preview-instagram.ts <出力フォルダ> [point|compare|qa] [表紙のフォントID]");
  await mkdir(outDir, { recursive: true });
  for (const [name, raw] of Object.entries(SAMPLES)) {
    if (only && only !== name) continue;
    const script: InstagramScript = scriptSchema.parse(raw);
    const started = Date.now();
    const options = resolveRenderOptions({ coverFont: COVER_FONTS.some((f) => f.id === fontId) ? fontId : "", xHandle: "@resilient_cer", threadsHandle: "@resilient_cer" });
    const images = await renderSlides(script, options);
    console.log(`${name}: ${images.length}枚 ${Date.now() - started}ms`);
    for (const [i, body] of images.entries()) await writeFile(join(outDir, `${name}-${i + 1}.jpg`), body);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

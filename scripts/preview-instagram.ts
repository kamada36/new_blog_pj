/**
 * Instagramスライドのデザイン確認用。サンプルの台本から画像を描いて、指定のフォルダへ書き出す(DB・AIは使わない)。
 *   npx tsx scripts/preview-instagram.ts <出力フォルダ> [point|compare|qa] [表紙のフォントID]
 * デザイン(src/lib/instagram/render.tsx)を変えたら、src/lib/instagram/hash.ts の DESIGN_VERSION を増やすこと。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderSlides } from "../src/lib/instagram/render";
import { COVER_FONTS, DEFAULT_COVER_FONT } from "../src/lib/instagram/options";
import { scriptSchema, type InstagramScript } from "../src/lib/instagram/script";

const SAMPLES: Record<string, unknown> = {
  point: {
    hook: { title: "製造業の経験は、IT転職で武器になる", sub: "未経験でも評価される3つの強み" },
    slides: [
      {
        type: "point",
        heading: "品質管理の目が活きる",
        bullets: ["不具合を見つける習慣", "再発防止まで考える力", "手順を守る正確さ"],
        speaker: "resilient",
        emotion: "happy",
        line: "現場の目は、そのままテストの力になりますよ",
      },
      {
        type: "point",
        heading: "改善の発想がそのまま使える",
        bullets: ["ムダを見つけて減らす", "小さく試して直していく"],
        speaker: "aiko",
        emotion: "surprised",
        line: "カイゼンってITでも使えるんですね",
      },
      {
        type: "point",
        heading: "チームで動いた経験",
        bullets: ["報連相の基本ができている", "他部署と調整してきた", "納期を意識して動ける"],
        speaker: "resilient",
        emotion: "wink",
        line: "開発もチームプレーですからね",
      },
      {
        type: "point",
        heading: "まず強みを書き出そう",
        bullets: ["これまでの仕事を棚卸しする", "ITの言葉に言い換えてみる"],
        speaker: "resilient",
        emotion: "normal",
        line: "言い換えるだけで、伝わり方が変わります",
      },
    ],
    cta: { line: "あなたの経験、きっと活かせますよ" },
    caption: "製造業の経験、実はIT転職で強い武器になります。\n\n品質管理、改善活動、チームでの調整。どれも開発の現場で求められる力です。\n自分の強みを言い換えて、アピールしてみませんか?",
    hashtags: ["#未経験転職", "#IT転職", "#製造業からIT", "#キャリアチェンジ"],
  },
  compare: {
    hook: { title: "資格だけ取っても転職できない?", sub: "未経験が最初にやるべきこと" },
    slides: [
      {
        type: "compare",
        heading: "勉強の進め方",
        ng: "参考書を最後まで読んでから手を動かす",
        ok: "最初から小さなアプリを作りながら学ぶ",
        speaker: "resilient",
        emotion: "wink",
        line: "手を動かすのが、いちばんの近道です",
      },
      {
        type: "compare",
        heading: "アピールの仕方",
        ng: "資格の名前だけを職務経歴書に並べる",
        ok: "作ったものと、そこで学んだことを見せる",
        speaker: "aiko",
        emotion: "worried",
        line: "作品がないと不安になっちゃいます",
      },
      {
        type: "compare",
        heading: "企業の選び方",
        ng: "知名度だけで応募先を決める",
        ok: "未経験を育てる仕組みがあるか確かめる",
        speaker: "resilient",
        emotion: "normal",
        line: "入社後の環境は大事ですね",
      },
    ],
    cta: { line: "まず1つ、作ってみましょう" },
    caption: "資格を取れば安心、とは限りません。\n\n大事なのは、手を動かした証拠を作ることです。\n学び方・アピール・企業選びの3つで、NGとOKを比べました。",
    hashtags: ["#未経験転職", "#プログラミング学習", "#IT転職"],
  },
  qa: {
    hook: { title: "文系でもエンジニアになれる?", sub: "アイコの素朴な疑問にレジサンが答えます" },
    slides: [
      {
        type: "qa",
        question: "数学が苦手でも大丈夫ですか?",
        questionEmotion: "worried",
        answer: "多くの仕事は四則演算で足ります。必要になったら、そのとき学べば十分ですよ。",
        answerEmotion: "happy",
      },
      {
        type: "qa",
        question: "30代からでも遅くないですか?",
        questionEmotion: "sad",
        answer: "現場経験のある人は、むしろ強みがあります。年齢より、続ける力が大切です。",
        answerEmotion: "wink",
      },
      {
        type: "qa",
        question: "何から始めればいいですか?",
        questionEmotion: "surprised",
        answer: "まずは小さなWebページを作ってみましょう。動いたときの嬉しさが原動力になります。",
        answerEmotion: "normal",
      },
    ],
    cta: { line: "最初の一歩、応援していますよ" },
    caption: "文系でも、30代からでも、エンジニアは目指せます。\n\nアイコの疑問に、レジサンが答えました。\n不安な気持ち、ひとりで抱えていませんか?",
    hashtags: ["#文系エンジニア", "#未経験転職", "#IT転職"],
  },
};

async function main() {
  const [outDir, only, fontId] = process.argv.slice(2);
  if (!outDir) throw new Error("使い方: npx tsx scripts/preview-instagram.ts <出力フォルダ> [point|compare|qa]");
  await mkdir(outDir, { recursive: true });
  for (const [name, raw] of Object.entries(SAMPLES)) {
    if (only && only !== name) continue;
    const script: InstagramScript = scriptSchema.parse(raw);
    const started = Date.now();
    const coverFont = COVER_FONTS.some((f) => f.id === fontId) ? fontId : DEFAULT_COVER_FONT;
    const images = await renderSlides(script, { coverFont, socials: { x: "@resilient_cer", threads: "@resilient_cer" } });
    console.log(`${name}: ${images.length}枚 ${Date.now() - started}ms`);
    for (const [i, body] of images.entries()) await writeFile(join(outDir, `${name}-${i + 1}.jpg`), body);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

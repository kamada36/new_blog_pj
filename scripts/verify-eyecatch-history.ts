/**
 * アイキャッチの「構図・画材の履歴の記録と、直近の重複回避」「粒子の後処理」の動作確認。
 * 画像生成は呼ばない(文章生成のGeminiだけ1回呼ぶ。数円)。R2にも保存しない(Mediaの行を直接作る)。
 * 必ず「使い捨てのローカルDB」で実行すること(localhost 以外のDBなら実行を拒否する)。
 *
 *   npx prisma dev --name eyetest --detach
 *   DIRECT_URL=<URL> DATABASE_URL=<URL> npx prisma migrate deploy      # ← DIRECT_URL も必ず指定する(未指定だと、本番へ向く)
 *   DATABASE_URL=<URL> npx tsx --conditions=react-server scripts/verify-eyecatch-history.ts
 */
import "dotenv/config";
import assert from "node:assert/strict";

const dbUrl = process.env.DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\/[^/]*@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl)) {
  console.error("DATABASE_URL が localhost のDBではないため、実行を中止しました(本番・共有DBを守るため)。");
  process.exit(1);
}

async function main() {
  const { prisma } = await import("../src/lib/prisma");
  const { COMPOSITIONS, MEDIUMS, ACCENT_COLORS, pickDirection, detectStyleTags } = await import("../src/lib/ai/eyecatchStyles");
  const { planEyecatch, loadRecentStyles } = await import("../src/lib/ai/eyecatch");
  const { applyPaperGrain } = await import("../src/lib/ai/eyecatchPost");

  // 1. 直近の重複回避: 履歴を足しながら500回振り分け、直近の窓の中で同じ構図・画材・差し色が出ないこと
  {
    const recent = { compositions: [] as string[], mediums: [] as string[], accents: [] as string[] };
    const seenComposition = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const d = pickDirection(Math.random, 2, recent);
      // LLMが選ぶのは候補のどちらか。ここでは先頭を選んだものとして記録する
      const composition = d.compositionCandidates[0].id;
      assert.equal(new Set(d.compositionCandidates.map((c) => c.id)).size, 2, "候補が重複している");
      assert.ok(!recent.compositions.slice(0, 6).includes(d.compositionCandidates[0].id), `構図が直近6件と重複: ${composition}`);
      assert.ok(!recent.compositions.slice(0, 6).includes(d.compositionCandidates[1].id), "構図(候補2)が直近6件と重複");
      assert.ok(!recent.mediums.slice(0, 4).includes(d.medium.id), `画材が直近4件と重複: ${d.medium.id}`);
      assert.ok(!recent.accents.slice(0, 3).includes(d.accentColor), `差し色が直近3件と重複: ${d.accentColor}`);
      recent.compositions.unshift(composition);
      recent.mediums.unshift(d.medium.id);
      recent.accents.unshift(d.accentColor);
      seenComposition.add(composition);
    }
    assert.ok(seenComposition.size >= 10, `構図の偏りが大きい: ${seenComposition.size}種`);
    console.log(`OK 重複回避: 500回で構図${seenComposition.size}/${COMPOSITIONS.length}種を使用、窓内の重複なし`);

    // 履歴が候補数を上回るほど多くても(全部が除外対象でも)、必ず選べる
    const all = { compositions: COMPOSITIONS.map((c) => c.id), mediums: MEDIUMS.map((m) => m.id), accents: [...ACCENT_COLORS] };
    const d = pickDirection(Math.random, 2, all);
    assert.equal(d.compositionCandidates.length, 2);
    console.log("OK 履歴が全種を覆っていても振り分けできる");
  }

  // 2. 履歴の読み書き: メディアの行に記録 → loadRecentStyles が新しい順に返す
  {
    await prisma.media.deleteMany({});
    const rows = [
      { composition: "flatlay", medium: "gouache", accent: "deep teal" },
      { composition: "diorama", medium: "linocut", accent: "sage green" },
      { composition: "low-angle", medium: "risograph", accent: "dusty blue" },
    ];
    for (let i = 0; i < rows.length; i++) {
      await prisma.media.create({
        data: {
          key: `t/${i}`, url: `https://x/${i}`, filename: `e${i}.jpg`, mimeType: "image/jpeg", size: 1,
          eyecatchComposition: rows[i].composition, eyecatchMedium: rows[i].medium, eyecatchAccent: rows[i].accent,
          createdAt: new Date(Date.now() - (rows.length - i) * 1000),
        },
      });
    }
    // タグのない通常のメディア(記事内画像など)は、履歴に入らない
    await prisma.media.create({ data: { key: "t/plain", url: "https://x/plain", filename: "p.jpg", mimeType: "image/jpeg", size: 1 } });
    const recent = await loadRecentStyles();
    assert.deepEqual(recent.compositions, ["low-angle", "diorama", "flatlay"]);
    assert.deepEqual(recent.mediums, ["risograph", "linocut", "gouache"]);
    assert.deepEqual(recent.accents, ["dusty blue", "sage green", "deep teal"]);
    console.log("OK 履歴: 新しい順に読み出せ、タグなしのメディアは含まれない");
  }

  // 3. プロンプト → タグの読み取り(再生成でも記録できること)。文章生成のGeminiを1回呼ぶ
  {
    const plan = await planEyecatch("未経験からIT転職する30代の面接対策", undefined, process.env.VERIFY_MODEL ?? "gemini-3.5-flash", {
      withCharacters: false,
      recent: { compositions: [], mediums: [], accents: [] },
    });
    assert.ok(plan, "プロンプトを作れなかった");
    const tags = detectStyleTags(plan.prompt);
    assert.equal(tags.composition, plan.compositionId);
    assert.equal(tags.medium, plan.mediumId);
    assert.equal(tags.accent, plan.accentColor);
    assert.equal(tags.characters, null);
    // 管理画面で文面を書き換えて一致しなくなった項目は、nullになる(エラーにならない)
    const edited = detectStyleTags(plan.prompt.replace(/Composition: [^.]+\./, "Composition: my own."));
    assert.equal(edited.composition, null);
    assert.equal(edited.medium, plan.mediumId);
    console.log(`OK タグの読み取り: ${tags.composition} / ${tags.medium} / ${tags.accent}`);

    // キャラクターの読み取り(参照画像の説明文の並び順で、id をつなぐ)
    const chars = [
      { id: "resilient", prompt: "Resilient-san, a young man" },
      { id: "aiko", prompt: "Aiko, a young woman" },
    ];
    assert.equal(detectStyleTags("image 1 is Aiko, a young woman; image 2 is Resilient-san, a young man.", chars).characters, "aiko+resilient");
    console.log("OK キャラクターの読み取り");
  }

  // 4. 粒子の後処理: JPEG以外・壊れた画像は元のまま、JPEGは処理済みになり、画像として読める
  {
    const sharp = (await import("sharp")).default;
    const base = await sharp({ create: { width: 640, height: 360, channels: 3, background: "#e9d9bd" } }).jpeg({ quality: 95 }).toBuffer();
    const src = new Uint8Array(base) as Uint8Array<ArrayBuffer>;
    const out = applyPaperGrain(src, "image/jpeg", { seed: 1 });
    assert.equal(out.processed, true);
    const meta = await sharp(out.bytes).metadata();
    assert.equal(meta.width, 640);
    assert.equal(meta.height, 360);
    // ベタ塗りだった面に、粒子(ばらつき)が入っている
    const stats = await sharp(out.bytes).stats();
    assert.ok(stats.channels[0].stdev > 1.5, `粒子が入っていない: stdev=${stats.channels[0].stdev}`);
    assert.ok(stats.channels[0].stdev < 12, `粒子が強すぎる: stdev=${stats.channels[0].stdev}`);
    const png = applyPaperGrain(src, "image/png");
    assert.equal(png.processed, false);
    const broken = applyPaperGrain(new Uint8Array([1, 2, 3]) as Uint8Array<ArrayBuffer>, "image/jpeg");
    assert.equal(broken.processed, false);
    console.log(`OK 後処理: ベタ塗りの標準偏差 ${stats.channels[0].stdev.toFixed(2)}、PNG・壊れた画像は元のまま`);
  }

  await prisma.media.deleteMany({});
  await prisma.$disconnect();
  console.log("すべてOK");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

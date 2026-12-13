/**
 * 運用のタイトル・メタの最適化(候補選び・案の作成・シャドー/承認/自動・適用と取り消し・28日後の評価と自動の取り消し・通知)の動作確認。
 * AI・Discordの本物は呼ばず、AIの出力と fetch を差し替えて動かす。
 * 必ず「使い捨てのローカルDB」で実行すること(localhost 以外のDBなら実行を拒否する)。手順は verify-ops-collect.ts と同じ。
 *
 *   DATABASE_URL=<ローカルのURL> npx tsx --conditions=react-server scripts/verify-ops-optimize.ts
 */
import "dotenv/config";
import assert from "node:assert/strict";

const dbUrl = process.env.DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\/[^/]*@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl)) {
  console.error("DATABASE_URL が localhost のDBではないため、実行を中止しました(本番・共有DBを守るため)。");
  process.exit(1);
}

process.env.NEXT_PUBLIC_SITE_URL = "https://example.com";
for (const key of Object.keys(process.env)) if (key.startsWith("DISCORD_")) delete process.env[key];
delete process.env.GEMINI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;

const discordPosts: { channel: string; body: { embeds?: { title?: string; description?: string }[] } }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.startsWith("https://discord.com/api/v10/channels/")) {
    discordPosts.push({ channel: url.split("/channels/")[1].split("/")[0], body: JSON.parse(String(init?.body)) });
    return json({ id: "m1" });
  }
  if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "fake" });
  if (url.includes("/searchAnalytics/query") || url.includes(":runReport")) return json({});
  throw new Error(`想定外のfetch: ${url}`);
}) as typeof fetch;

async function main() {
  const { prisma } = await import("../src/lib/prisma");
  const { addDays, jstTodayKey } = await import("../src/lib/ops/dates");
  const { expectedCtr, judge, twoProportionZ } = await import("../src/lib/ops/optimize/stats");
  const { scoreCandidate, findCandidates } = await import("../src/lib/ops/optimize/candidates");
  const { summarizeBody, generateProposal } = await import("../src/lib/ops/optimize/generate");
  const { runOptimizeStep } = await import("../src/lib/ops/optimize/run");
  const { applyProposal, rejectProposal, revertProposal } = await import("../src/lib/ops/optimize/apply");
  const { evaluateDueProposals } = await import("../src/lib/ops/optimize/evaluate");
  const { loadOptimizeSettings, updateOptimizeSettings } = await import("../src/lib/ops/optimize/settings");
  const { loadOptimizeOverview } = await import("../src/lib/ops/optimize/overview");
  const { buildWeeklyReport } = await import("../src/lib/ops/discord/messages");
  const { loadOpsReport } = await import("../src/lib/ops/report");
  const { displayWidth } = await import("../src/lib/seo/meta");
  const { notifyAfterCollect } = await import("../src/lib/ops/afterCollect");
  const { createCollectRun, executeCollectRun } = await import("../src/lib/ops/collect");

  // ── 純粋関数 ──
  assert.equal(expectedCtr(1), 0.28);
  assert.equal(expectedCtr(0.5), 0.28);
  assert.equal(expectedCtr(3), 0.1);
  assert.ok(expectedCtr(7.5) < 0.03 && expectedCtr(7.5) > 0.025, "順位の間は直線で補う");
  assert.equal(expectedCtr(25), 0.003);
  assert.equal(expectedCtr(Number.NaN), 0.28);
  assert.ok(twoProportionZ({ clicks: 10, impressions: 1000 }, { clicks: 30, impressions: 1000 }) > 3);
  assert.equal(twoProportionZ({ clicks: 0, impressions: 0 }, { clicks: 3, impressions: 100 }), 0);
  assert.equal(twoProportionZ({ clicks: 0, impressions: 100 }, { clicks: 0, impressions: 100 }), 0, "どちらも0クリックなら比べられない");
  assert.ok(scoreCandidate({ impressions: 1000, clicks: 25, position: 4 }), "順位のわりにクリックが少ない");
  assert.equal(scoreCandidate({ impressions: 1000, clicks: 70, position: 4 }), null, "期待どおりなら対象外");
  assert.equal(scoreCandidate({ impressions: 100, clicks: 0, position: 4 }), null, "表示が少なければ対象外");
  assert.equal(scoreCandidate({ impressions: 5000, clicks: 10, position: 30 }), null, "20位より下は対象外");
  assert.equal(scoreCandidate({ impressions: 300, clicks: 2, position: 19 }), null, "見込みが小さければ対象外");

  const win = (impressions: number, clicks: number, position: number | null = 5) => ({ start: "2026-01-01", end: "2026-01-28", impressions, clicks, ctr: impressions ? clicks / impressions : 0, position, views: 0 });
  assert.equal(judge(win(100, 5), win(1000, 50)).verdict, "inconclusive", "変更前の表示が足りない");
  assert.equal(judge(win(1000, 50), win(100, 5)).verdict, "inconclusive", "変更後の表示が足りない");
  assert.equal(judge(win(3000, 150), win(3000, 60)).verdict, "worse", "CTRが大きく下がった");
  assert.equal(judge(win(3000, 150, 4), win(3000, 60, 7)).verdict, "neutral", "順位が大きく下がったなら、タイトルのせいとは決めない");
  assert.equal(judge(win(3000, 150), win(3000, 135)).verdict, "neutral", "10%の低下は、元に戻すほどではない");
  assert.equal(judge(win(3000, 150), win(3000, 240)).verdict, "improved");
  assert.equal(judge(win(3000, 150), win(3000, 152)).verdict, "neutral");
  assert.equal(judge(win(3000, 0), win(3000, 40)).verdict, "improved", "変更前が0クリック");
  assert.equal(judge(win(150, 3), win(150, 1)).verdict, "neutral", "クリックが少ない低下は偶然の範囲(z値が足りない)");
  const body = summarizeBody("# 見出し1\n\n導入です。[vc-mylinkbox id=1]\n\n## 準備\n本文 [リンク](https://example.com) と ![画像](https://example.com/a.png)\n### 手順\n- 項目");
  assert.deepEqual(body.headings, ["準備", "手順"]);
  assert.ok(!body.lead.includes("vc-mylinkbox") && !body.lead.includes("https://") && body.lead.includes("導入です") && body.lead.includes("リンク"));

  // ── 準備(データ) ──
  await prisma.opsNotification.deleteMany();
  await prisma.opsRun.deleteMany();
  await prisma.opsProposal.deleteMany();
  await prisma.opsMetricDaily.deleteMany();
  await prisma.opsQueryDaily.deleteMany();
  await prisma.opsSetting.deleteMany();
  await prisma.article.deleteMany({ where: { slug: { startsWith: "opt-" } } });
  const user = await prisma.user.upsert({ where: { email: "ops-test@example.com" }, update: {}, create: { email: "ops-test@example.com", passwordHash: "x", name: "テスト" } });
  const category = await prisma.category.upsert({ where: { slug: "ops-test" }, update: {}, create: { name: "テスト", slug: "ops-test" } });
  const today = jstTodayKey();
  const latest = addDays(today, -1);

  const mkArticle = (slug: string, extra: { status?: string; metaTitle?: string; metaDescription?: string; title?: string } = {}) =>
    prisma.article.create({
      data: {
        title: extra.title ?? "転職の話",
        slug: `opt-${slug}`,
        contentMarkdown: "## 準備\n未経験からIT転職を目指す製造業の方に向けた記事です。\n## 手順\n手順を説明します。",
        excerpt: "",
        status: extra.status ?? "published",
        metaTitle: extra.metaTitle ?? "",
        metaDescription: extra.metaDescription ?? "",
        categoryId: category.id,
        authorId: user.id,
      },
    });
  /** 期間の毎日に、表示 perDay・クリック clicksPerDay・平均順位 position の行を入れる */
  const seed = async (article: { id: string; slug: string }, from: string, to: string, perDay: number, clicksPerDay: number, position: number) => {
    const dates: string[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
    await prisma.opsMetricDaily.createMany({
      data: dates.map((date) => ({ date, path: `/${article.slug}/`, articleId: article.id, gscImpressions: perDay, gscClicks: clicksPerDay, gscPositionSum: perDay * position, ga4Views: 10 })),
    });
  };
  const seedQueries = async (article: { id: string; slug: string }, from: string, to: string) => {
    const dates: string[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
    await prisma.opsQueryDaily.createMany({
      data: dates.flatMap((date) => [
        { date, path: `/${article.slug}/`, articleId: article.id, query: "未経験 IT転職", impressions: 30, clicks: 0, position: 4 },
        { date, path: `/${article.slug}/`, articleId: article.id, query: "製造業 転職", impressions: 10, clicks: 1, position: 4 },
      ]),
    });
  };
  const recentFrom = addDays(latest, -27);

  const A = await mkArticle("a"); // 候補(順位4・CTR 2.5%)
  const B = await mkArticle("b"); // CTRが十分高い(対象外)
  const C = await mkArticle("c"); // 未確定のリライトあり(対象外)
  const D = await mkArticle("d", { status: "draft" }); // 下書き(対象外)
  for (const a of [A, C, D]) await seed(a, recentFrom, latest, 40, 1, 4);
  await seed(B, recentFrom, latest, 40, 4, 4);
  await seedQueries(A, recentFrom, latest);
  await prisma.articleRewriteBackup.create({ data: { articleId: C.id, originalContent: "x", originalStatus: "published" } });

  // ── 候補 ──
  const found = await findCandidates({ limit: 5 });
  assert.deepEqual(found.map((c) => c.slug), ["opt-a"], "候補は、CTRが低い公開記事だけ(高CTR・未確定のリライト・下書きは除く)");
  assert.equal(found[0].impressions, 1120);
  assert.equal(found[0].position, 4);
  assert.deepEqual(found[0].queries.map((q) => q.query), ["未経験 IT転職", "製造業 転職"], "表示回数の多いクエリ順");
  assert.ok(found[0].opportunity > 20);

  // ── 案の作成と選別(AIは差し替え) ──
  const goodTitle = "未経験からIT転職を成功させる手順を製造業出身者が解説";
  const goodDescription = `未経験からIT転職を目指す製造業の方へ。必要な準備と進め方を、実際の経験にもとづいて順番に解説します。${"工場で培った強みの活かし方も紹介します。".repeat(1)}応募前に確認したいポイントや、職務経歴書の書き方の注意点も整理しました。`;
  assert.ok(displayWidth(goodTitle) >= 24 && displayWidth(goodTitle) <= 34, `タイトルの幅: ${displayWidth(goodTitle)}`);
  assert.ok(displayWidth(goodDescription) >= 100 && displayWidth(goodDescription) <= 130, `説明の幅: ${displayWidth(goodDescription)}`);
  const prompts: string[] = [];
  const fakeAi = async (_system: string, prompt: string) => {
    prompts.push(prompt);
    return "```json\n" + JSON.stringify({ titleSuggestions: [goodTitle, "絶対に成功する未経験からのIT転職術を製造業の方へ完全公開", "短い"], metaDescriptionSuggestions: [goodDescription, "短すぎる説明"] }) + "\n```";
  };
  const generated = await generateProposal(found[0], "## 準備\n本文", fakeAi);
  assert.equal(generated.decision.title?.applied, true);
  assert.equal(generated.decision.title?.after, goodTitle);
  assert.equal(generated.decision.description?.applied, true);
  assert.ok(generated.decision.title?.candidates.some((c) => c.rejected === "誇大表現を含む"), "誇大表現の案は除く");
  assert.match(prompts[0], /未経験 IT転職/, "プロンプトに、実際のクエリが入る");
  assert.match(prompts[0], /直近28日の実績: 表示1120・クリック28/);
  await assert.rejects(generateProposal(found[0], "x", async () => "これはJSONではありません"), /読み取れませんでした/);
  await assert.rejects(generateProposal(found[0], "x", async () => '{"titleSuggestions":[],"metaDescriptionSuggestions":[]}'), /案が返りませんでした/);

  // ── 設定 ──
  const initial = await loadOptimizeSettings();
  assert.deepEqual({ mode: initial.mode, weeklyCap: initial.weeklyCap, paused: initial.paused }, { mode: "shadow", weeklyCap: 3, paused: false }, "初期はシャドーモード");
  await assert.rejects(updateOptimizeSettings({ weeklyCap: 0 }), /1週間の上限/);
  await assert.rejects(updateOptimizeSettings({ mode: "other" as never }), /動作の指定/);

  // ── シャドーモード: 案は記録するが、記事は変えない ──
  const shadowRun = await runOptimizeStep({ generate: fakeAi });
  assert.equal(shadowRun.status, "ok");
  assert.equal(shadowRun.mode, "shadow");
  assert.equal(shadowRun.created.length, 1);
  assert.equal(shadowRun.created[0].status, "shadow");
  const articleA = await prisma.article.findUniqueOrThrow({ where: { id: A.id } });
  assert.equal(articleA.metaTitle, "", "シャドーでは記事を変えない");
  const shadowProposal = await prisma.opsProposal.findFirstOrThrow({ where: { articleId: A.id } });
  assert.equal(shadowProposal.status, "shadow");
  assert.equal(shadowProposal.afterMetaTitle, goodTitle);
  assert.equal(shadowProposal.changesTitle, true);
  const again = await runOptimizeStep({ generate: fakeAi });
  assert.equal(again.created.length, 0, "処理中の案がある記事には、重ねて案を作らない");
  assert.equal(await prisma.opsProposal.count(), 1);

  // シャドーの案を、管理画面から手動で適用できる(変更前と同じ内容のとき)
  const manual = await applyProposal(shadowProposal.id, "admin");
  assert.deepEqual(manual, { ok: true });
  const appliedA = await prisma.article.findUniqueOrThrow({ where: { id: A.id } });
  assert.equal(appliedA.metaTitle, goodTitle);
  assert.equal(appliedA.metaDescription, goodDescription);
  assert.equal(appliedA.title, "転職の話", "記事のタイトル(見出し)は変えない");
  const afterApply = await prisma.opsProposal.findUniqueOrThrow({ where: { id: shadowProposal.id } });
  assert.equal(afterApply.status, "applied");
  assert.equal(afterApply.appliedBy, "admin");
  assert.equal(afterApply.evaluateAfter, addDays(today, 31));
  assert.equal((afterApply.baseline as { impressions: number }).impressions, 1120, "変更前28日の実績を記録する");
  assert.match((await applyProposal(shadowProposal.id, "admin") as { error: string }).error, /すでに処理済み/, "二重に適用しない");

  // 手動で元に戻す
  assert.deepEqual(await revertProposal(shadowProposal.id), { ok: true });
  const revertedA = await prisma.article.findUniqueOrThrow({ where: { id: A.id } });
  assert.equal(revertedA.metaTitle, "");
  assert.equal(revertedA.metaDescription, "");
  assert.equal((await prisma.opsProposal.findUniqueOrThrow({ where: { id: shadowProposal.id } })).status, "reverted");

  // ── 上限 ──
  await prisma.opsProposal.deleteMany();
  await updateOptimizeSettings({ weeklyCap: 1, mode: "approval" });
  const first = await runOptimizeStep({ generate: fakeAi });
  assert.equal(first.created[0]?.status, "pending", "承認制では、承認待ちにする");
  // 別の候補を増やす
  const E = await mkArticle("e");
  await seed(E, recentFrom, latest, 40, 1, 4);
  await seedQueries(E, recentFrom, latest);
  const capped = await runOptimizeStep({ generate: fakeAi });
  assert.equal(capped.created.length, 0);
  assert.match(capped.reason ?? "", /上限/, "1週間の上限に達していれば、新しい案を作らない");

  // ── 承認制: 承認(適用)と却下、案のあとに記事が編集されたとき ──
  const pendingA = await prisma.opsProposal.findFirstOrThrow({ where: { articleId: A.id } });
  assert.deepEqual(await rejectProposal(pendingA.id), { ok: true });
  assert.equal((await prisma.opsProposal.findUniqueOrThrow({ where: { id: pendingA.id } })).status, "rejected");
  assert.equal((await rejectProposal(pendingA.id)).ok, false);
  await updateOptimizeSettings({ weeklyCap: 5 });
  const second = await runOptimizeStep({ generate: fakeAi });
  assert.deepEqual(second.created.map((c) => c.slug), ["opt-e"], "却下した記事は、クールダウン中なので、また案を作らない");
  const pendingE = await prisma.opsProposal.findFirstOrThrow({ where: { articleId: E.id } });
  await prisma.article.update({ where: { id: E.id }, data: { metaTitle: "人が書いたタイトル" } });
  const stale = await applyProposal(pendingE.id, "admin");
  assert.equal(stale.ok, false);
  assert.equal((await prisma.opsProposal.findUniqueOrThrow({ where: { id: pendingE.id } })).status, "superseded", "人の編集があれば、上書きせず、無効にする");
  assert.equal((await prisma.article.findUniqueOrThrow({ where: { id: E.id } })).metaTitle, "人が書いたタイトル");

  // ── 自動モード: 上限の範囲で、そのまま変更する ──
  await prisma.opsProposal.deleteMany();
  await updateOptimizeSettings({ mode: "auto", weeklyCap: 3 });
  await prisma.article.update({ where: { id: E.id }, data: { metaTitle: "" } });
  const auto = await runOptimizeStep({ generate: fakeAi });
  assert.deepEqual(auto.created.map((c) => [c.slug, c.status]).sort(), [["opt-a", "applied"], ["opt-e", "applied"]]);
  assert.equal((await prisma.article.findUniqueOrThrow({ where: { id: A.id } })).metaTitle, goodTitle);
  assert.equal(await prisma.opsProposal.count({ where: { status: "applied", appliedBy: "auto" } }), 2);

  // ── 一時停止・データが古い・AIの設定が無い・AIの出力が崩れている ──
  await prisma.opsProposal.deleteMany();
  await prisma.article.updateMany({ where: { id: { in: [A.id, E.id] } }, data: { metaTitle: "", metaDescription: "" } });
  await prisma.opsSetting.update({ where: { id: "default" }, data: { paused: true } });
  const paused = await runOptimizeStep({ generate: fakeAi });
  assert.equal(paused.status, "skipped");
  assert.equal(await prisma.opsProposal.count(), 0, "一時停止中は何もしない");
  await prisma.opsSetting.update({ where: { id: "default" }, data: { paused: false } });
  const stalePast = await runOptimizeStep({ generate: fakeAi, now: new Date(Date.now() + 30 * 86400000) });
  assert.equal(stalePast.status, "skipped");
  assert.match(stalePast.reason ?? "", /古い/);
  const noKey = await runOptimizeStep(); // generate を渡さない = 本物のAI呼び出し。キーが無いので設定エラー
  assert.equal(noKey.status, "error");
  assert.match(noKey.errors.join(" "), /GEMINI_API_KEY/);
  assert.equal(await prisma.opsProposal.count(), 0);
  const broken = await runOptimizeStep({ generate: async () => "{壊れた出力" });
  assert.equal(broken.status, "error");
  assert.equal(await prisma.opsProposal.count(), 0, "AIの出力が崩れていれば、何も記録しない");
  // 「いまの値のほうが良い」ときは、案を作らず、記録(nochange)だけ残して、しばらく再度は作らない
  await prisma.article.update({ where: { id: A.id }, data: { metaTitle: goodTitle, metaDescription: goodDescription } });
  await prisma.article.update({ where: { id: E.id }, data: { status: "draft" } });
  const nochange = await runOptimizeStep({ generate: fakeAi });
  assert.equal(nochange.created[0]?.status, "nochange");
  assert.equal((await prisma.opsProposal.findFirstOrThrow({ where: { articleId: A.id } })).status, "nochange");
  assert.equal((await runOptimizeStep({ generate: fakeAi })).created.length, 0, "nochange のあとは、クールダウン中");

  // ── 28日後の評価 ──
  await prisma.opsProposal.deleteMany();
  await prisma.opsMetricDaily.deleteMany();
  await prisma.opsQueryDaily.deleteMany();
  const applied = addDays(today, -34); // 変更した日。変更後の期間は applied+4 〜 applied+31(= today-3)
  const beforeFrom = addDays(applied, -28);
  const beforeTo = addDays(applied, -1);
  const afterFrom = addDays(applied, 4);
  const afterTo = addDays(applied, 31);
  const mkApplied = async (slug: string, opts: { before: [number, number, number]; after: [number, number, number]; edited?: boolean; extensions?: number }) => {
    const article = await mkArticle(slug, { metaTitle: "新しいタイトル", metaDescription: "新しい説明" });
    await seed(article, beforeFrom, beforeTo, ...opts.before);
    await seed(article, afterFrom, afterTo, ...opts.after);
    await seed(article, addDays(afterTo, 1), latest, 100, 5, 5); // 評価の期間より後のデータ(使わない)
    await prisma.article.update({ where: { id: article.id }, data: { metaTitle: opts.edited ? "あとから人が編集" : "新しいタイトル" } });
    const proposal = await prisma.opsProposal.create({
      data: {
        articleId: article.id, status: "applied", beforeMetaTitle: "古いタイトル", afterMetaTitle: "新しいタイトル", beforeMetaDescription: "古い説明", afterMetaDescription: "新しい説明",
        changesTitle: true, changesDescription: true, appliedAt: new Date(`${applied}T03:00:00+09:00`), appliedBy: "auto", evaluateAfter: afterTo, extensions: opts.extensions ?? 0,
      },
    });
    return { article, proposal };
  };
  // [1日の表示, 1日のクリック, 順位]。表示100/日×28日 = 2800
  const worse = await mkApplied("worse", { before: [100, 5, 4], after: [100, 2, 4] });
  const neutral = await mkApplied("neutral", { before: [100, 5, 4], after: [100, 5, 4] });
  const improved = await mkApplied("improved", { before: [100, 3, 4], after: [100, 6, 4] });
  const lowData = await mkApplied("low", { before: [2, 1, 4], after: [2, 1, 4] });
  const excused = await mkApplied("excused", { before: [100, 5, 3], after: [100, 2, 6] });
  const editedLater = await mkApplied("edited", { before: [100, 5, 4], after: [100, 2, 4], edited: true });
  const notDue = await prisma.opsProposal.create({
    data: { articleId: neutral.article.id, status: "applied", afterMetaTitle: "x", appliedAt: new Date(), evaluateAfter: addDays(today, 20), changesTitle: true },
  });

  const evaluated = await evaluateDueProposals({ now: new Date() , revertEnabled: true });
  const by = (id: string) => evaluated.find((e) => e.id === id);
  assert.equal(by(notDue.id), undefined, "時期が来ていない案は評価しない");
  assert.equal(by(worse.proposal.id)?.verdict, "worse");
  assert.equal(by(worse.proposal.id)?.reverted, true);
  assert.equal(by(neutral.proposal.id)?.verdict, "neutral");
  assert.equal(by(improved.proposal.id)?.verdict, "improved");
  assert.equal(by(lowData.proposal.id)?.verdict, "inconclusive");
  assert.equal(by(lowData.proposal.id)?.extended, true, "表示が足りなければ、1回だけ延ばす");
  assert.equal(by(excused.proposal.id)?.verdict, "neutral", "順位が大きく下がったなら、元に戻さない");
  assert.equal(by(editedLater.proposal.id)?.verdict, "worse");
  assert.equal(by(editedLater.proposal.id)?.reverted, false, "評価が悪くても、そのあと人が編集していれば、戻さない");

  const wArticle = await prisma.article.findUniqueOrThrow({ where: { id: worse.article.id } });
  assert.deepEqual({ t: wArticle.metaTitle, d: wArticle.metaDescription }, { t: "古いタイトル", d: "古い説明" }, "悪化したものは、変更前の値に戻る");
  const wProposal = await prisma.opsProposal.findUniqueOrThrow({ where: { id: worse.proposal.id } });
  assert.equal(wProposal.status, "reverted");
  assert.ok(wProposal.revertedAt && wProposal.evaluatedAt);
  const ev = wProposal.evaluation as { before: { impressions: number; clicks: number }; after: { impressions: number; clicks: number } };
  assert.deepEqual([ev.before.impressions, ev.before.clicks, ev.after.impressions, ev.after.clicks], [2800, 140, 2800, 56], "変更後の期間より後のデータは使わない");
  assert.equal((await prisma.opsProposal.findUniqueOrThrow({ where: { id: neutral.proposal.id } })).status, "kept");
  assert.equal((await prisma.article.findUniqueOrThrow({ where: { id: neutral.article.id } })).metaTitle, "新しいタイトル");
  const low = await prisma.opsProposal.findUniqueOrThrow({ where: { id: lowData.proposal.id } });
  assert.equal(low.status, "applied");
  assert.equal(low.extensions, 1);
  assert.equal(low.evaluateAfter, addDays(afterTo, 14), "評価を14日延ばす");
  const edited = await prisma.opsProposal.findUniqueOrThrow({ where: { id: editedLater.proposal.id } });
  assert.equal(edited.status, "kept");
  assert.match((edited.evaluation as { note: string }).note, /編集されている/);
  assert.equal((await prisma.article.findUniqueOrThrow({ where: { id: editedLater.article.id } })).metaTitle, "あとから人が編集");
  // 延ばしたあとは、期間が足りれば評価できる(ここでは、延ばした日が未来なので、まだ評価されない)
  assert.equal((await evaluateDueProposals({ revertEnabled: true })).length, 0, "評価済みのものは再評価しない");
  // 延長後の評価でも足りなければ、そのまま残す(2回目は延ばさない)
  await prisma.opsProposal.update({ where: { id: lowData.proposal.id }, data: { evaluateAfter: afterTo } });
  const final = await evaluateDueProposals({ revertEnabled: true });
  assert.equal(final[0]?.verdict, "inconclusive");
  assert.equal(final[0]?.extended, false);
  assert.equal((await prisma.opsProposal.findUniqueOrThrow({ where: { id: lowData.proposal.id } })).status, "kept");
  assert.equal((await revertProposal(neutral.proposal.id)).ok, true, "残した(kept)変更も、あとから手動で戻せる");

  // ── 実行の中での評価と通知 ──
  await prisma.opsProposal.deleteMany();
  const e2 = await mkApplied("worse2", { before: [100, 5, 4], after: [100, 2, 4] });
  await updateOptimizeSettings({ mode: "approval" });
  const summaryRun = await runOptimizeStep({ generate: fakeAi });
  assert.equal(summaryRun.evaluated.find((e) => e.id === e2.proposal.id)?.reverted, true, "実行のたびに、評価の時期が来た変更を評価する");

  // ── 概要・週次レポート ──
  await prisma.opsProposal.deleteMany();
  const shadowArticle = await mkArticle("shadow-view");
  await prisma.opsProposal.create({
    data: { articleId: shadowArticle.id, status: "shadow", beforeMetaTitle: "", afterMetaTitle: goodTitle, afterMetaDescription: goodDescription, changesTitle: true, changesDescription: true, reason: { opportunity: 12.5, queries: [{ query: "未経験 IT転職", impressions: 300, position: 4 }] } },
  });
  await updateOptimizeSettings({ mode: "shadow" });
  const overview = await loadOptimizeOverview();
  assert.equal(overview.proposals.length, 1);
  assert.equal(overview.proposals[0].opportunity, 12.5);
  assert.equal(overview.week.shadow, 1);
  assert.equal(overview.shadowDay >= 1, true);
  const opsReport = await loadOpsReport({ windowDays: 7 });
  const message = buildWeeklyReport({ report: opsReport, nearMiss: [], siteUrl: "https://example.com", paused: false, social: null, optimize: overview });
  const embed = message.embeds?.find((e) => e.title === "🛠 タイトル・メタの最適化");
  assert.ok(embed, "週次レポートに最適化の欄が入る");
  assert.match(embed.description ?? "", /シャドー/);
  assert.match(JSON.stringify(embed.fields), /シャドーの案/);
  assert.match(JSON.stringify(embed.fields), new RegExp(goodTitle.slice(0, 10)));
  const noProposals = buildWeeklyReport({ report: opsReport, nearMiss: [], siteUrl: "https://example.com", paused: false, social: null, optimize: { ...overview, proposals: [] } });
  assert.ok(!noProposals.embeds?.some((e) => e.title === "🛠 タイトル・メタの最適化"), "案が無ければ欄を出さない");

  // ── Discordへの通知(自動で変更・元に戻した・最適化の失敗) ──
  process.env.DISCORD_BOT_TOKEN = "fake";
  process.env.DISCORD_CHANNEL_REPORT = "333333333333333333";
  process.env.DISCORD_CHANNEL_ALERT = "444444444444444444";
  const notifyRun = await prisma.opsRun.create({
    data: {
      kind: "collect", status: "done", finishedAt: new Date(), params: {},
      result: {
        gsc: { status: "ok", counts: {} }, ga4: { status: "ok", counts: {} },
        optimize: {
          status: "ok", mode: "auto", errors: [],
          created: [{ id: "p-applied", articleId: "x", title: "自動で変更した記事", slug: "opt-x", status: "applied", changesTitle: true, changesDescription: false, beforeTitle: "古い", afterTitle: "新しい", opportunity: 5 }],
          evaluated: [{ id: "p-reverted", articleId: "y", title: "戻した記事", slug: "opt-y", verdict: "worse", reason: "CTRが下がった", reverted: true, extended: false }],
        },
      },
    },
  });
  discordPosts.length = 0;
  await notifyAfterCollect(notifyRun.id);
  const titles = discordPosts.filter((p) => p.channel === "444444444444444444").map((p) => p.body.embeds?.[0]?.title ?? "");
  assert.ok(titles.some((t) => t.includes("タイトル・メタを自動で変更しました")), `自動変更の通知: ${titles.join(" / ")}`);
  assert.ok(titles.some((t) => t.includes("元に戻しました")), "取り消しの通知");
  const applied1 = discordPosts.find((p) => p.body.embeds?.[0]?.title?.includes("自動で変更"));
  assert.match(applied1?.body.embeds?.[0]?.description ?? "", /「古い」→「新しい」/);
  const count = discordPosts.length;
  await notifyAfterCollect(notifyRun.id);
  assert.equal(discordPosts.filter((p) => /自動で変更|元に戻し/.test(p.body.embeds?.[0]?.title ?? "")).length, 2, `同じ通知は重複して送らない(${count})`);
  for (const key of Object.keys(process.env)) if (key.startsWith("DISCORD_")) delete process.env[key];

  // ── 取り込みの実行と一緒に動く(AIの設定が無い環境でも、取り込みは成功する) ──
  process.env.GSC_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: "t@example.iam.gserviceaccount.com", private_key: (await import("node:crypto")).generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey });
  process.env.GSC_SITE_URL = "sc-domain:example.com";
  process.env.GA4_PROPERTY_ID = "123456789";
  await prisma.opsProposal.deleteMany();
  await prisma.opsMetricDaily.deleteMany();
  const F = await mkArticle("f");
  await seed(F, recentFrom, latest, 40, 1, 4);
  const run = await createCollectRun({ days: 7, trigger: "manual" });
  await executeCollectRun(run.id);
  const finished = await prisma.opsRun.findUniqueOrThrow({ where: { id: run.id } });
  assert.equal(finished.status, "done", "最適化が失敗しても、取り込みは失敗にしない");
  const result = finished.result as { optimize?: { status: string; errors: string[] } };
  assert.equal(result.optimize?.status, "error");
  assert.match(result.optimize?.errors.join(" ") ?? "", /GEMINI_API_KEY/);

  console.log("すべての確認に成功しました。");
  await prisma.article.deleteMany({ where: { slug: { startsWith: "opt-" } } });
  await prisma.$disconnect();
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    globalThis.fetch = realFetch;
    setTimeout(() => process.exit(process.exitCode ?? 0), 100);
  });

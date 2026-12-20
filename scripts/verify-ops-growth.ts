/**
 * 成長のための改善プラン(順位10〜40位・リンクの無い記事を選ぶ・AIの編集案の検証・週の上限・一時停止・記事への反映/元に戻す・見送り・通知)の動作確認。
 * AI・Discordの本物は呼ばず、AIの出力と fetch を差し替えて動かす。
 * 必ず「使い捨てのローカルDB」で実行すること(localhost 以外のDBなら実行を拒否する)。手順は verify-ops-collect.ts と同じ。
 *
 *   DATABASE_URL=<ローカルのURL> DIRECT_URL=<同じURL> npx tsx --conditions=react-server scripts/verify-ops-growth.ts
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

const discordPosts: { channel: string; body: { embeds?: { title?: string; description?: string }[]; components?: unknown[] } }[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.startsWith("https://discord.com/api/v10/channels/")) {
    discordPosts.push({ channel: url.split("/channels/")[1].split("/")[0], body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ id: "m1" }), { status: 200, headers: { "content-type": "application/json" } });
  }
  throw new Error(`想定外のfetch: ${url}`);
}) as typeof fetch;

async function main() {
  const { prisma } = await import("../src/lib/prisma");
  const { addDays, jstTodayKey } = await import("../src/lib/ops/dates");
  const cand = await import("../src/lib/ops/growth/candidates");
  const { generateGrowthPlan, pickSiblings } = await import("../src/lib/ops/growth/generate");
  const { runGrowthStep, validateGrowthWeeklyCount, saveGrowthWeeklyCount, getGrowthWeeklyCount } = await import("../src/lib/ops/growth/run");
  const { loadGrowthOverview } = await import("../src/lib/ops/growth/overview");
  const { buildGrowthMessage, sendGrowthResult } = await import("../src/lib/ops/discord/growth");

  // ── 純粋関数 ──
  assert.equal(cand.isPositionCandidate({ impressions: 10, position: 15 }), true);
  assert.equal(cand.isPositionCandidate({ impressions: 4, position: 15 }), false, "表示が少なすぎる");
  assert.equal(cand.isPositionCandidate({ impressions: 50, position: 5 }), false, "すでに上位");
  assert.equal(cand.isPositionCandidate({ impressions: 50, position: 55 }), false, "圏外に近い");
  assert.equal(cand.isPositionCandidate({ impressions: 50, position: null }), false);
  assert.ok(cand.positionScore(10, 12) > cand.positionScore(10, 25) && cand.positionScore(10, 25) > cand.positionScore(10, 38), "順位が高いほど先");
  assert.equal(cand.linksToSlug("本文 [記事](/abc/) 続き", "abc"), true);
  assert.equal(cand.linksToSlug(`[x](https://example.com/${encodeURIComponent("日本語")}/)`, "日本語"), true, "日本語のスラッグは %xx でも判定");
  assert.equal(cand.linksToSlug("[x](/abcd/)", "abc"), false);
  assert.equal(validateGrowthWeeklyCount(0), null);
  assert.equal(validateGrowthWeeklyCount(10), null);
  assert.match(validateGrowthWeeklyCount(11) ?? "", /0〜10/);
  assert.match(validateGrowthWeeklyCount(1.5) ?? "", /0〜10/);

  // ── 編集の処理(純粋関数) ──
  const edits = await import("../src/lib/ops/growth/edits");
  const doc = "## 見出し\n製造業からIT転職を考える人向けです。[詳しくは](/other/)を見てください。\n\n```\nIT転職 in code\n```\n\nhttps://example.com/IT転職\n\n## まとめ\nIT転職のまとめ。\n";
  const linked1 = edits.applyLink(doc, "IT転職", "target");
  assert.ok(linked1.ok);
  if (linked1.ok) {
    assert.ok(linked1.markdown.includes("製造業から[IT転職](/target/)を考える"), "最初の、リンクにできる場所だけ");
    assert.equal(linked1.markdown.split("[IT転職](/target/)").length, 2, "1か所だけ");
    assert.ok(linked1.markdown.includes("IT転職 in code") && !linked1.markdown.includes("[IT転職](/target/) in code"), "コードの中は避ける");
    const undone = edits.undoLink(linked1.markdown, "IT転職", "target");
    assert.ok(undone.ok && undone.markdown === doc, "リンクを戻すと、元の本文と同じ");
    assert.equal(edits.applyLink(linked1.markdown, "考える", "target").ok, false, "すでにリンクがあれば、足さない");
  }
  assert.equal(edits.applyLink(doc, "詳しくは", "target").ok, false, "既存のリンクの文字の中は避ける");
  assert.equal(edits.applyLink("## IT転職\n本文", "IT転職", "t").ok, false, "見出しの中は避ける");
  assert.equal(edits.applyLink("[sc name=\"x\"] だけ", "sc", "t").ok, false, "ショートコードの中は避ける");
  assert.equal(edits.findLinkable(doc, "ない語句"), null);
  assert.match(edits.contextAround(doc, "IT転職") ?? "", /製造業から.*【IT転職】を考える/);
  const sec = "## 未経験からの進め方\n\n段落です。";
  const sec1 = edits.applySection(doc, sec);
  assert.ok(sec1.ok && sec1.markdown.indexOf("## 未経験からの進め方") < sec1.markdown.indexOf("## まとめ"), "最後の「まとめ」の前に入る");
  if (sec1.ok) {
    assert.equal(edits.applySection(sec1.markdown, sec).ok, false, "同じ見出しは、二重に入れない");
    const back = edits.undoSection(sec1.markdown, sec);
    assert.ok(back.ok && back.markdown.trim() === doc.trim(), "節を戻すと、元の本文と同じ");
  }
  const noEnd = edits.applySection("## 見出し\n本文\n", sec);
  assert.ok(noEnd.ok && noEnd.markdown.trimEnd().endsWith("段落です。"), "まとめが無ければ末尾へ");
  const rel1 = edits.applyRelated("## 見出し\n本文\n", "記事A", "a");
  assert.ok(rel1.ok && rel1.markdown.includes("## 関連記事\n\n- [記事A](/a/)"));
  if (rel1.ok) {
    const rel2 = edits.applyRelated(rel1.markdown, "記事B", "b");
    assert.ok(rel2.ok && rel2.markdown.includes("- [記事A](/a/)\n- [記事B](/b/)"), "既存の関連記事の一覧に足す");
    const r = edits.undoRelated(rel1.markdown, "記事A", "a");
    assert.ok(r.ok && !r.markdown.includes("関連記事"), "最後の1件を戻すと、見出しも消える");
  }
  assert.equal(edits.applyRelated("[x](/a/)", "記事A", "a").ok, false);

  // ── DB ──
  await prisma.opsNotification.deleteMany();
  await prisma.opsGrowthPlan.deleteMany();
  await prisma.opsMetricDaily.deleteMany();
  await prisma.opsQueryDaily.deleteMany();
  await prisma.opsSetting.deleteMany();
  await prisma.article.deleteMany();
  const user = await prisma.user.upsert({ where: { email: "ops-test@example.com" }, update: {}, create: { email: "ops-test@example.com", passwordHash: "x", name: "テスト" } });
  const category = await prisma.category.upsert({ where: { slug: "ops-test" }, update: {}, create: { name: "テスト", slug: "ops-test" } });
  const tag = await prisma.tag.upsert({ where: { slug: "ops-growth-tag" }, update: {}, create: { name: "成長", slug: "ops-growth-tag" } });
  const mk = (slug: string, title: string, body = "## 見出し\n本文です。", status = "published") =>
    prisma.article.create({ data: { title, slug, contentMarkdown: body, excerpt: "", status, publishedAt: new Date(), categoryId: category.id, authorId: user.id, tags: { connect: [{ id: tag.id }] } } });
  const mid = await mk("mid", "順位15位の記事", "## 見出し\n製造業からIT転職を考える人向けの本文です。\n\n## まとめ\nまとめの文です。"); // 15位・表示多め
  const low = await mk("low", "順位35位の記事"); // 35位
  const top = await mk("top", "上位の記事"); // 5位 → 対象外
  const tiny = await mk("tiny", "表示が少ない記事"); // 表示2回 → 対象外
  const orphan = await mk("orphan", "リンクの無い記事", "## 見出し\n製造業のIT転職について触れます。\n\n## まとめ\nおわり");
  const linked = await mk("linked", "リンクされた記事", "## 見出し\n[順位15位](/mid/) [順位35位](/low/) [上位](/top/) [少ない](/tiny/) と、日本語は不要。");
  const linkedBack = await mk("linked-back", "さらにリンクされた記事", "[リンクされた](/linked/) [リンクの無い記事は無し]");
  const draft = await mk("draft-one", "下書きの記事", "本文", "draft");
  void draft;

  const today = jstTodayKey(new Date());
  const latest = addDays(today, -1);
  const seed = async (id: string, slug: string, perDay: number, position: number) => {
    const dates: string[] = [];
    for (let d = addDays(latest, -27); d <= latest; d = addDays(d, 1)) dates.push(d);
    await prisma.opsMetricDaily.createMany({ data: dates.map((date) => ({ date, path: `/${slug}/`, articleId: id, gscImpressions: perDay, gscClicks: 0, gscPositionSum: perDay * position, ga4Views: 1 })) });
  };
  await seed(mid.id, "mid", 3, 15); // 84回
  await seed(low.id, "low", 1, 35); // 28回
  await seed(top.id, "top", 5, 5);
  await prisma.opsMetricDaily.create({ data: { date: latest, path: "/tiny/", articleId: tiny.id, gscImpressions: 2, gscClicks: 0, gscPositionSum: 30 } });
  await prisma.opsQueryDaily.createMany({ data: [{ date: latest, path: "/mid/", articleId: mid.id, query: "製造業 IT転職", impressions: 20, clicks: 0, position: 15 }] });

  // ── 候補の選び方 ──
  const found = await cand.findGrowthCandidates({ limit: 10 });
  assert.deepEqual(found.filter((c) => c.kind === "position").map((c) => c.slug), ["mid", "low"], "10〜40位で表示のある記事を、点数の高い順に");
  const orphans = found.filter((c) => c.kind === "orphan").map((c) => c.slug).sort();
  assert.deepEqual(orphans, ["linked-back", "orphan"].sort(), "リンクを受けていない公開記事(position の候補は除く)");
  assert.ok(!found.some((c) => c.slug === "draft-one"), "下書きは対象外");
  assert.ok(!found.some((c) => c.slug === "top" || c.slug === "tiny"));
  const midCand = found.find((c) => c.slug === "mid")!;
  assert.equal(midCand.queries[0]?.query, "製造業 IT転職");
  assert.equal(midCand.position, 15);
  assert.equal((await cand.findGrowthCandidates({ limit: 1 })).length, 1, "limitを守る");
  assert.equal((await cand.findGrowthCandidates({ limit: 0 })).length, 0);

  // ── 内部リンクの数え方 ──
  const counts = cand.inboundLinkCounts(
    (await prisma.article.findMany({ where: { status: "published" }, select: { id: true, slug: true, contentMarkdown: true } }))
  );
  assert.equal(counts.get(mid.id), 1);
  assert.equal(counts.get(orphan.id), 0);
  assert.equal(counts.get(linked.id), 1);

  // ── AIのプランの検証 ──
  const all = (await prisma.article.findMany({ where: { status: "published" }, select: { id: true, slug: true, title: true, contentMarkdown: true, categoryId: true, tags: { select: { id: true } } } })).map((a) => ({
    id: a.id, slug: a.slug, title: a.title, contentMarkdown: a.contentMarkdown, categoryId: a.categoryId, tagIds: a.tags.map((t) => t.id),
  }));
  const sib = pickSiblings({ id: mid.id, categoryId: category.id, tagIds: [tag.id] }, all);
  assert.ok(!sib.some((s) => s.slug === "mid"), "自分自身は含めない");
  assert.ok(sib.length <= 15);
  const prompts: string[] = [];
  const sectionMd = "## 未経験からの進め方\n\n製造業の現場で身につけた段取りや改善の考え方は、IT職でも活かせます。まず求人で求められるスキルを書き出し、学習の順番を決めましょう。次に小さな制作物を作って、職務経歴書に具体的に書ける形にします。";
  const goodAi = async (_s: string, prompt: string) => {
    prompts.push(prompt);
    return JSON.stringify({
      summary: "検索意図は転職の具体策。事例が足りない。",
      sections: [{ heading: "未経験からの進め方", reason: "検索語に答えるため", markdown: sectionMd }],
      outgoing: [{ slug: "orphan", anchor: "IT転職" }, { slug: "linked", anchor: "本文にない語句" }, { slug: "no-such", anchor: "存在しない" }],
      incoming: [{ slug: "orphan", anchor: "IT転職" }, { slug: "linked", anchor: "リンク済み" }, { slug: "ghost", anchor: "存在しない" }],
    });
  };
  const midArticle = { id: mid.id, title: mid.title, slug: mid.slug, contentMarkdown: mid.contentMarkdown };
  const plan = await generateGrowthPlan(midCand, midArticle, sib, goodAi);
  assert.match(prompts[0], /平均15\.0位/);
  assert.match(prompts[0], /製造業 IT転職/);
  const types = plan.ops.map((o) => `${o.type}:${o.articleSlug}`);
  assert.deepEqual(types, ["section:mid", "link:mid", "related:mid", "link:orphan"], "節・(語句が本文にあれば)リンク・(無ければ)関連記事・ほかの記事からのリンク");
  assert.match(plan.ops[1].context ?? "", /【IT転職】/);
  assert.equal(plan.ops[1].targetSlug, "orphan");
  assert.ok(plan.ops.every((o) => o.state === "pending"));
  assert.equal(new Set(plan.ops.map((o) => o.id)).size, plan.ops.length, "編集のidは重ならない");
  assert.ok(!plan.ops.some((o) => o.targetSlug === "no-such" || o.articleSlug === "ghost"), "一覧に無いスラッグは捨てる");
  assert.equal(plan.ops.find((o) => o.type === "link" && o.articleSlug === "orphan")?.targetSlug, "mid", "ほかの記事の本文から、この記事へ");
  await assert.rejects(() => generateGrowthPlan(midCand, midArticle, sib, async () => "これはJSONではありません"), /読み取れませんでした/);
  await assert.rejects(() => generateGrowthPlan(midCand, midArticle, sib, async () => JSON.stringify({ summary: "x", sections: [], outgoing: [{ slug: "no-such", anchor: "x" }], incoming: [] })), /使える編集案/);
  await assert.rejects(() => generateGrowthPlan(midCand, midArticle, sib, async () => JSON.stringify({ summary: "" })), /形式/);
  // URLを含む節は捨てる
  await assert.rejects(
    () => generateGrowthPlan(midCand, midArticle, sib, async () => JSON.stringify({ summary: "x", sections: [{ heading: "見出し", reason: "r", markdown: "## 見出し\n詳しくは https://example.com を見てください。".padEnd(120, "あ") }], outgoing: [], incoming: [] })),
    /使える編集案/
  );

  // ── 実行 ──
  assert.equal(await getGrowthWeeklyCount(), 3);
  const run1 = await runGrowthStep({ generate: goodAi });
  assert.equal(run1.status, "ok", run1.errors.join("\n"));
  assert.equal(run1.created.length, 3, "週の上限(3件)まで作る");
  assert.deepEqual(run1.created.map((c) => c.kind), ["position", "position", "orphan"]);
  assert.equal(await prisma.opsGrowthPlan.count(), 3);
  const row = await prisma.opsGrowthPlan.findFirstOrThrow({ where: { articleId: mid.id } });
  assert.equal(row.status, "open");
  assert.equal((row.baseline as { impressions: number }).impressions, 84);
  // 記事は変えない
  assert.equal((await prisma.article.findUniqueOrThrow({ where: { id: mid.id } })).contentMarkdown, mid.contentMarkdown);
  // 週の上限に達したら、作らない
  const run2 = await runGrowthStep({ generate: goodAi });
  assert.equal(run2.created.length, 0);
  assert.match(run2.reason ?? "", /上限/);
  // 上限を増やすと、まだ作っていない記事に作る(同じ記事は、対応待ちの間は作り直さない)
  await saveGrowthWeeklyCount(10);
  assert.equal(await getGrowthWeeklyCount(), 10);
  const run3 = await runGrowthStep({ generate: goodAi });
  assert.equal(run3.created.length, 1, "残りの1件(orphan)だけ");
  assert.ok(!run3.created.some((c) => c.articleId === mid.id || c.articleId === low.id));
  assert.equal((await runGrowthStep({ generate: goodAi })).created.length, 0, "候補が尽きたら作らない");
  // 0なら作らない
  await saveGrowthWeeklyCount(0);
  assert.equal((await runGrowthStep({ generate: goodAi })).status, "skipped");
  await saveGrowthWeeklyCount(10);
  // 一時停止中は作らない
  await prisma.opsGrowthPlan.deleteMany();
  await prisma.opsSetting.update({ where: { id: "default" }, data: { paused: true } });
  assert.equal((await runGrowthStep({ generate: goodAi })).status, "skipped");
  await prisma.opsSetting.update({ where: { id: "default" }, data: { paused: false } });
  // データが古いときは作らない
  await prisma.opsMetricDaily.deleteMany({ where: { date: { gt: addDays(today, -10) } } });
  assert.equal((await runGrowthStep({ generate: goodAi })).status, "skipped");
  await seed(mid.id, "mid-recent", 0, 15).catch(() => undefined);
  await prisma.opsMetricDaily.create({ data: { date: latest, path: "/mid/", articleId: mid.id, gscImpressions: 3, gscClicks: 0, gscPositionSum: 45, ga4Views: 1 } });

  // AIが失敗しても、ほかの記事は続ける(1件失敗・他は成功)
  let n = 0;
  const flaky = async (s: string, p: string) => {
    if (n++ === 0) throw new Error("AIが応答しません");
    return goodAi(s, p);
  };
  const run4 = await runGrowthStep({ generate: flaky });
  assert.ok(run4.errors.some((e) => e.includes("AIが応答しません")));
  assert.ok(run4.created.length >= 1, "1件の失敗で、全体を止めない");
  assert.equal(run4.status, "ok");

  // ── 管理画面用の一覧 ──
  await prisma.opsGrowthPlan.deleteMany({ where: { articleId: mid.id } });
  await prisma.opsGrowthPlan.create({ data: { articleId: mid.id, kind: "position", plan: JSON.parse(JSON.stringify(plan)), baseline: { impressions: 84, clicks: 0, position: 15, queries: [] } } });
  const overview = await loadGrowthOverview();
  assert.ok(overview.rows.length >= 1);
  assert.equal(overview.weeklyCount, 10);
  const target = overview.rows.find((r) => r.articleId === mid.id)!;
  assert.ok(target.plan.ops.length >= 2);

  // ── 反映・元に戻す ──
  const { applyGrowthOps, revertGrowthOps } = await import("../src/lib/ops/growth/apply");
  const originalMid = (await prisma.article.findUniqueOrThrow({ where: { id: mid.id } })).contentMarkdown;
  const originalOrphan = (await prisma.article.findUniqueOrThrow({ where: { id: orphan.id } })).contentMarkdown;
  const sectionOp = target.plan.ops.find((o) => o.type === "section")!;
  const linkMidOp = target.plan.ops.find((o) => o.type === "link" && o.articleSlug === "mid")!;
  const incomingOp = target.plan.ops.find((o) => o.type === "link" && o.articleSlug === "orphan")!;
  const relatedOp = target.plan.ops.find((o) => o.type === "related")!;
  // 選んだ編集だけ反映される(関連記事の編集は選ばない)
  const applied = await applyGrowthOps(target.id, [sectionOp.id, linkMidOp.id, incomingOp.id]);
  assert.ok(!("error" in applied));
  if ("error" in applied) throw new Error(String(applied.error));
  assert.equal(applied.applied, 3, JSON.stringify(applied.skipped));
  const midAfter = (await prisma.article.findUniqueOrThrow({ where: { id: mid.id } })).contentMarkdown;
  assert.ok(midAfter.includes("## 未経験からの進め方") && midAfter.indexOf("## 未経験からの進め方") < midAfter.indexOf("## まとめ"), "節が「まとめ」の前に入った");
  assert.ok(midAfter.includes("[IT転職](/orphan/)"), "本文中の語句がリンクになった");
  assert.ok(!midAfter.includes("関連記事"), "選ばなかった編集は反映されない");
  assert.ok((await prisma.article.findUniqueOrThrow({ where: { id: orphan.id } })).contentMarkdown.includes("[IT転職](/mid/)"), "ほかの記事の本文にも反映");
  let stored = await prisma.opsGrowthPlan.findUniqueOrThrow({ where: { id: target.id } });
  assert.equal(stored.status, "open", "未反映の編集が残っていれば、対応待ちのまま");
  const ops = (stored.plan as unknown as { ops: { id: string; state: string }[] }).ops;
  assert.deepEqual(ops.map((o) => o.state), ["applied", "applied", "pending", "applied"]);
  // 二重に反映しない
  assert.equal(((await applyGrowthOps(target.id, [sectionOp.id])) as { applied: number }).applied, 0);
  // 残りの編集を反映 → 全部処理済みになり、プランは「反映済み」
  const rest = (await applyGrowthOps(target.id, [relatedOp.id])) as { applied: number };
  assert.equal(rest.applied, 1);
  stored = await prisma.opsGrowthPlan.findUniqueOrThrow({ where: { id: target.id } });
  assert.equal(stored.status, "done");
  assert.ok(stored.resolvedAt);
  // 元に戻す: 本文が、反映前と一字一句同じに戻る
  const reverted = (await revertGrowthOps(target.id, [sectionOp.id, linkMidOp.id, incomingOp.id, relatedOp.id])) as { applied: number; skipped: unknown[] };
  assert.equal(reverted.applied, 4, JSON.stringify(reverted.skipped));
  assert.equal((await prisma.article.findUniqueOrThrow({ where: { id: mid.id } })).contentMarkdown.trim(), originalMid.trim());
  assert.equal((await prisma.article.findUniqueOrThrow({ where: { id: orphan.id } })).contentMarkdown.trim(), originalOrphan.trim());
  // 反映後に人が編集していたら、その部分は戻さない・消さない
  await prisma.opsGrowthPlan.update({ where: { id: target.id }, data: { status: "open" } });
  const reApply = (await applyGrowthOps(target.id, [sectionOp.id])) as { applied: number };
  assert.equal(reApply.applied, 0, "戻した編集(state=reverted)は、もう一度は反映されない");
  // 本文が変わっていて、語句が見つからない編集は「反映できなかった」になる(ほかの編集は続ける)
  await prisma.article.update({ where: { id: orphan.id }, data: { contentMarkdown: "## 見出し\n別の本文です。" } });
  const fresh = await prisma.opsGrowthPlan.create({
    data: {
      articleId: mid.id,
      kind: "position",
      plan: {
        summary: "テスト",
        ops: [
          { id: "a", type: "link", articleId: orphan.id, articleTitle: orphan.title, articleSlug: "orphan", anchor: "IT転職", targetSlug: "mid", targetTitle: mid.title, state: "pending" },
          { id: "b", type: "section", articleId: mid.id, articleTitle: mid.title, articleSlug: "mid", markdown: "## テスト節\n\n本文です。", state: "pending" },
        ],
      },
    },
  });
  const partial = (await applyGrowthOps(fresh.id, ["a", "b"])) as { applied: number; skipped: { id: string; reason: string }[] };
  assert.equal(partial.applied, 1);
  assert.deepEqual(partial.skipped.map((x) => x.id), ["a"]);
  assert.match(partial.skipped[0].reason, /見つかりません/);
  // 反映したあとに人が節を編集 → 元に戻せない(編集を消さない)
  await prisma.article.update({ where: { id: mid.id }, data: { contentMarkdown: "## 全部書き換えた\n本文" } });
  const noRevert = (await revertGrowthOps(fresh.id, ["b"])) as { applied: number; skipped: { reason: string }[] };
  assert.equal(noRevert.applied, 0);
  assert.match(noRevert.skipped[0].reason, /見つかりません/);
  assert.equal((await prisma.article.findUniqueOrThrow({ where: { id: mid.id } })).contentMarkdown, "## 全部書き換えた\n本文", "人の編集は消さない");
  // 見送り: 対応待ちのものだけ
  const dismissable = await prisma.opsGrowthPlan.create({ data: { articleId: low.id, kind: "position", plan: { summary: "x", ops: [{ id: "a", type: "related", articleId: low.id, articleTitle: "t", articleSlug: "low", targetSlug: "mid", targetTitle: "m", state: "pending" }] } } });
  const { dismissGrowthPlan } = await import("../src/lib/ops/growth/overview");
  assert.equal(await dismissGrowthPlan(dismissable.id), true);
  assert.equal(await dismissGrowthPlan(dismissable.id), false, "処理済みは変えられない");
  assert.ok("error" in ((await applyGrowthOps(dismissable.id, ["a"])) as object), "見送りにしたものは反映できない");
  // 作り直しの猶予: 反映・見送りしたあとも、期間内は作り直さない
  const again = await cand.findGrowthCandidates({ limit: 10 });
  assert.ok(!again.some((c) => c.articleId === mid.id || c.articleId === low.id), "処理後も、56日は作り直さない");

  // ── Discord ──
  const summary = { status: "ok" as const, created: [{ id: "g1", articleId: mid.id, title: "順位15位の記事", kind: "position" as const }], errors: [] };
  const message = buildGrowthMessage(summary, "https://example.com");
  assert.match(message.embeds?.[0]?.description ?? "", /1件/);
  assert.match(JSON.stringify(message.components), /\/admin\/ops\/#growth/);
  const config = { botToken: "t", reportChannel: "r", alertChannel: "al", approvalChannel: "ap" } as Parameters<typeof sendGrowthResult>[1];
  assert.equal((await sendGrowthResult(summary, config))?.status, "sent");
  assert.equal(discordPosts.at(-1)?.channel, "r", "レポートのチャンネルへ送る");
  assert.equal((await sendGrowthResult(summary, config))?.status, "duplicate", "同じプランの組には1回だけ");
  assert.equal(await sendGrowthResult({ ...summary, created: [] }, config), null, "作らなかったときは送らない");

  void linkedBack;
  await prisma.opsGrowthPlan.deleteMany();
  console.log("すべての確認に成功しました。");
}

main()
  .then(() => setTimeout(() => process.exit(process.exitCode ?? 0), 100))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });

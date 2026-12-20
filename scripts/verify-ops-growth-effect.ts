/**
 * 改善プランの効果測定(反映の前後を、同じ日数で比べる・サイト全体の増減で補正・表示が少ないときは判断しない・Discord通知)の動作確認。
 * Discordの本物は呼ばず、fetch を差し替えて動かす。
 * 必ず「使い捨てのローカルDB」で実行すること(localhost 以外のDBなら実行を拒否する)。手順は verify-ops-growth.ts と同じ。
 *
 *   DATABASE_URL=<ローカルのURL> DIRECT_URL=<同じURL> npx tsx --conditions=react-server scripts/verify-ops-growth-effect.ts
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

const discordPosts: { channel: string; body: { embeds?: { title?: string; description?: string }[] } }[] = [];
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
  const { addDays, dateRange } = await import("../src/lib/ops/dates");
  const fx = await import("../src/lib/ops/growth/effect");
  const { loadGrowthOverview } = await import("../src/lib/ops/growth/overview");
  const { buildGrowthEffectMessage, sendGrowthEffects } = await import("../src/lib/ops/discord/growth");

  // ── 期間の決め方(純粋関数) ──
  const earliest = "2026-09-01";
  assert.equal(fx.effectWindows("2026-12-01", "2026-12-10", earliest).state, "waiting", "反映後9日 → 測定待ち");
  const interim = fx.effectWindows("2026-12-01", "2026-12-20", earliest);
  assert.equal(interim.state, "interim");
  assert.deepEqual([interim.windowDays, interim.beforeStart, interim.beforeEnd, interim.afterStart, interim.afterEnd], [19, "2026-11-12", "2026-11-30", "2026-12-02", "2026-12-20"], "反映日そのものは前後どちらにも入れない・前後は同じ日数");
  const final = fx.effectWindows("2026-12-01", "2027-02-01", earliest);
  assert.equal(final.state, "final");
  assert.deepEqual([final.windowDays, final.beforeStart, final.beforeEnd, final.afterStart, final.afterEnd], [28, "2026-11-03", "2026-11-30", "2026-12-02", "2026-12-29"], "最大28日");
  assert.equal(fx.effectWindows("2026-12-01", "2027-02-01", "2026-11-20").state, "unavailable", "反映前のデータが11日しか無い → 測れない");
  assert.equal(fx.effectWindows("2026-12-01", "2026-12-20", "2026-11-12").state, "interim", "反映前のデータが19日ぶんあれば測れる");
  assert.equal(fx.effectWindows("2026-12-01", "2027-02-01", "2026-11-10").state, "interim", "反映前が28日に満たなければ、確定にはしない(途中経過)");

  // ── 判定(純粋関数) ──
  const p = (impressions: number, clicks = 0, position: number | null = 20) => ({ impressions, clicks, position });
  assert.equal(fx.judgeEffect({ before: p(5), after: p(8), controlBefore: 100, controlAfter: 100 }).verdict, "unclear", "表示が合わせて20回未満 → 判断できない");
  assert.equal(fx.judgeEffect({ before: p(0), after: p(25), controlBefore: 100, controlAfter: 100 }).verdict, "improved", "ほぼ表示されなかった記事が表示された");
  assert.equal(fx.judgeEffect({ before: p(40), after: p(80), controlBefore: 100, controlAfter: 100 }).verdict, "improved", "2倍");
  const adjusted = fx.judgeEffect({ before: p(40), after: p(80), controlBefore: 100, controlAfter: 200 });
  assert.equal(adjusted.verdict, "flat", "サイト全体も2倍なら、効果とは言えない");
  assert.equal(adjusted.adjustedRatio, 1);
  assert.equal(fx.judgeEffect({ before: p(100), after: p(50), controlBefore: 100, controlAfter: 100 }).verdict, "worse");
  assert.equal(fx.judgeEffect({ before: p(100), after: p(110), controlBefore: 100, controlAfter: 100 }).verdict, "flat", "±30%以内");
  assert.equal(fx.judgeEffect({ before: p(100), after: p(60), controlBefore: 0, controlAfter: 0 }).controlRatio, null, "対照が無いときは補正しない");
  const sum = fx.summarizeEffects([null, { state: "waiting" } as never, { state: "interim", verdict: "improved" } as never, { state: "final", verdict: "unclear" } as never]);
  assert.deepEqual(sum, { measured: 2, improved: 1, flat: 0, worse: 0, unclear: 1, waiting: 1 });

  // 反映日 = いちばん新しく反映した編集の日(日本時間)
  const op = (id: string, state: string, appliedAt?: string) => ({ id, type: "link", articleId: "a", articleTitle: "t", articleSlug: "s", state, ...(appliedAt ? { appliedAt } : {}) });
  const planOf = (ops: unknown[]) => ({ summary: "x", ops }) as never;
  assert.equal(fx.appliedDateOf(planOf([op("1", "applied", "2026-12-01T16:00:00.000Z")])), "2026-12-02", "UTCの16時 = 日本時間で翌日");
  assert.equal(fx.appliedDateOf(planOf([op("1", "applied", "2026-12-01T03:00:00.000Z"), op("2", "applied", "2026-12-10T03:00:00.000Z"), op("3", "reverted", "2026-12-20T03:00:00.000Z")])), "2026-12-10", "戻した編集は数えない・いちばん新しい反映の日");
  assert.equal(fx.appliedDateOf(planOf([op("1", "pending"), op("2", "skipped")])), null);

  // ── DB ──
  await prisma.opsNotification.deleteMany();
  await prisma.opsProposal.deleteMany();
  await prisma.opsGrowthPlan.deleteMany();
  await prisma.opsMetricDaily.deleteMany();
  await prisma.opsQueryDaily.deleteMany();
  await prisma.opsSetting.deleteMany();
  await prisma.article.deleteMany();
  const user = await prisma.user.upsert({ where: { email: "ops-test@example.com" }, update: {}, create: { email: "ops-test@example.com", passwordHash: "x", name: "テスト" } });
  const category = await prisma.category.upsert({ where: { slug: "ops-test" }, update: {}, create: { name: "テスト", slug: "ops-test" } });
  const mk = (slug: string, title: string) =>
    prisma.article.create({ data: { title, slug, contentMarkdown: "## 見出し\n本文", excerpt: "", status: "published", publishedAt: new Date(), categoryId: category.id, authorId: user.id } });
  const target = await mk("target", "対象の記事"); // 反映した記事(2倍に増える)
  const source = await mk("source", "リンクを足した記事"); // 被リンクを足した記事(対照から外れる。反映後に激減させて、外れていることを確かめる)
  const wait = await mk("wait", "反映したばかりの記事");
  const conf = await mk("conf", "別の変更もあった記事");
  const control1 = await mk("control1", "対照1");
  const control2 = await mk("control2", "対照2");
  const none = await mk("none", "反映していない記事");

  // 2026-10-01 〜 2027-01-10 の日次データ。反映日は 2026-12-01(日本時間)なので、最新=2027-01-10 → 反映後40日(確定)
  const latest = "2027-01-10";
  const applied = "2026-12-01";
  const appliedAt = "2026-12-01T03:00:00.000Z";
  const days = dateRange("2026-10-01", latest);
  const rows: { date: string; path: string; articleId: string; gscImpressions: number; gscClicks: number; gscPositionSum: number }[] = [];
  const put = (a: { id: string }, slug: string, f: (date: string) => number, position: number) => {
    for (const date of days) {
      const n = f(date);
      rows.push({ date, path: `/${slug}/`, articleId: a.id, gscImpressions: n, gscClicks: 0, gscPositionSum: n * position });
    }
  };
  put(target, "target", (d) => (d < applied ? 1 : d === applied ? 9 : 2), 20); // 前1回/日 → 後2回/日(反映日の9は、どちらにも数えない)
  put(source, "source", (d) => (d < applied ? 50 : 0), 10); // 対照に含めると、サイト全体が激減して見えてしまう
  put(control1, "control1", () => 5, 10);
  put(control2, "control2", () => 5, 10);
  put(conf, "conf", (d) => (d < "2026-12-10" ? 1 : 3), 15);
  put(wait, "wait", () => 2, 15);
  put(none, "none", () => 1, 15);
  await prisma.opsMetricDaily.createMany({ data: rows });

  const recent = new Date(Date.parse(`${addDays(latest, -5)}T03:00:00Z`)).toISOString();
  const mkPlan = (article: { id: string }, ops: unknown[], status = "done") =>
    prisma.opsGrowthPlan.create({ data: { articleId: article.id, kind: "position", status, plan: { summary: "x", ops } as never, baseline: { impressions: 0, clicks: 0, position: null, queries: [] } } });
  const planOp = (article: { id: string }, slug: string, state: string, at?: string) => ({ id: "o1", type: "related", articleId: article.id, articleTitle: slug, articleSlug: slug, targetSlug: "x", targetTitle: "x", state, ...(at ? { appliedAt: at } : {}) });
  const targetPlan = await mkPlan(target, [planOp(source, "source", "applied", appliedAt)]);
  await mkPlan(wait, [planOp(wait, "wait", "applied", recent)]);
  const confPlan = await mkPlan(conf, [planOp(conf, "conf", "applied", appliedAt)]);
  await mkPlan(none, [planOp(none, "none", "pending")], "open");
  await prisma.opsProposal.create({ data: { articleId: conf.id, status: "applied", appliedAt: new Date("2026-12-12T03:00:00Z") } });

  const ctx = await fx.loadEffectContext();
  assert.equal(ctx.latest, latest);
  assert.equal(ctx.earliest, "2026-10-01");
  assert.deepEqual([...ctx.touched].sort(), [target.id, source.id, wait.id, conf.id].sort(), "反映したプランの記事・編集した記事は、対照から外す");

  const t = await fx.measurePlan({ articleId: target.id, plan: (await prisma.opsGrowthPlan.findUniqueOrThrow({ where: { id: targetPlan.id } })).plan as never }, ctx);
  assert.ok(t);
  assert.equal(t.state, "final");
  assert.equal(t.appliedDate, applied);
  assert.equal(t.windowDays, 28);
  assert.equal(t.before?.impressions, 28, "反映前28日 × 1回");
  assert.equal(t.after?.impressions, 56, "反映後28日 × 2回(反映日の9回は数えない)");
  assert.equal(t.controlRatio, 1, "対照は、無関係な記事だけ(編集した記事の激減は含めない)");
  assert.equal(t.adjustedRatio, 2);
  assert.equal(t.verdict, "improved");
  assert.equal(t.confounded, null);

  const c = (await loadGrowthOverview(new Date(`${latest}T12:00:00Z`))).rows;
  const byArticle = (id: string) => c.find((r) => r.articleId === id);
  assert.equal(byArticle(wait.id)?.effect?.state, "waiting", "反映して5日 → 測定待ち");
  assert.match(byArticle(wait.id)?.effect?.note ?? "", /あと9日/);
  assert.equal(byArticle(none.id)?.effect, null, "反映していないプランは測らない");
  const confEffect = byArticle(conf.id)?.effect;
  assert.equal(confEffect?.state, "final");
  assert.match(confEffect?.confounded ?? "", /タイトル・メタ/, "同じ期間にタイトル・メタの変更があれば、切り分けられない旨を出す");
  const overview = await loadGrowthOverview(new Date(`${latest}T12:00:00Z`));
  assert.equal(overview.effects.measured, 2);
  assert.equal(overview.effects.waiting, 1);
  assert.equal(overview.effects.improved, 2, "target(2倍)・conf(3倍)");

  // ── 通知: 確定したプランだけ・1回だけ ──
  const finals = await fx.findFinalEffects();
  assert.deepEqual(finals.map((f) => f.planId).sort(), [targetPlan.id, confPlan.id].sort());
  const message = buildGrowthEffectMessage({ title: "対象の記事", effect: t }, "https://example.com");
  assert.match(message.embeds?.[0]?.title ?? "", /効果がありました/);
  assert.match(message.embeds?.[0]?.description ?? "", /28回 → 56回/);
  assert.match(JSON.stringify(message.components), /\/admin\/ops\/#growth/);
  const config = { botToken: "t", reportChannel: "r", alertChannel: "al", approvalChannel: "ap" } as Parameters<typeof sendGrowthEffects>[0];
  assert.equal(await sendGrowthEffects(config), 2, "確定した2件を送る");
  assert.equal(discordPosts.at(-1)?.channel, "r", "レポートのチャンネルへ送る");
  assert.equal(await sendGrowthEffects(config), 0, "同じプランには1回だけ");

  // 反映した編集をすべて元に戻したプランは、測らない
  await prisma.opsGrowthPlan.update({ where: { id: targetPlan.id }, data: { plan: { summary: "x", ops: [planOp(source, "source", "reverted", appliedAt)] } as never } });
  assert.equal((await fx.findFinalEffects()).some((f) => f.planId === targetPlan.id), false);

  await prisma.opsProposal.deleteMany();
  await prisma.opsGrowthPlan.deleteMany();
  await prisma.opsMetricDaily.deleteMany();
  console.log("すべての確認に成功しました。");
}

main()
  .then(() => setTimeout(() => process.exit(process.exitCode ?? 0), 100))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });

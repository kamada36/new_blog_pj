/**
 * SNS投稿案の週次の自動作成(日曜・数週間先の月〜日・承認待ちのまま予約・言い回しの変更・重複しない・通知)の動作確認。
 * AI・Discordの本物は呼ばず、AIの出力と fetch を差し替えて動かす。
 * 必ず「使い捨てのローカルDB」で実行すること(localhost 以外のDBなら実行を拒否する)。手順は verify-ops-collect.ts と同じ。
 *
 *   DATABASE_URL=<ローカルのURL> npx tsx --conditions=react-server scripts/verify-sns-weekly.ts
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
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.startsWith("https://discord.com/api/v10/channels/")) {
    discordPosts.push({ channel: url.split("/channels/")[1].split("/")[0], body: JSON.parse(String(init?.body)) });
    return json({ id: "m1" });
  }
  throw new Error(`想定外のfetch: ${url}`);
}) as typeof fetch;

async function main() {
  const { prisma } = await import("../src/lib/prisma");
  const { planRotation } = await import("../src/lib/sns/rotation");
  const { addDaysToDateKey } = await import("../src/lib/sns/schedule");
  const { jstDateKey } = await import("../src/lib/viewAnalytics");
  const weekly = await import("../src/lib/sns/weekly");
  const { sendSnsReminderIfDue, sendSnsWeeklyResult, buildSnsWeeklyMessage } = await import("../src/lib/ops/discord/snsWeekly");

  // ── 日付の計算 ──
  assert.equal(weekly.weekdayOf("2026-12-20"), 0, "2026-12-20は日曜");
  assert.equal(weekly.mondayOf("2026-12-20"), "2026-12-14", "日曜は、その週(月曜始まり)の最後の日");
  assert.equal(weekly.mondayOf("2026-12-21"), "2026-12-21");
  assert.equal(weekly.targetWeekStart("2026-12-20", 2), "2026-12-28", "日曜に動かすと、来週の次の週の月曜");
  assert.equal(weekly.targetWeekStart("2026-12-20", 1), "2026-12-21");
  assert.equal(weekly.nextMondayAfter("2026-12-25"), "2026-12-28");
  assert.equal(weekly.nextMondayAfter("2026-12-20"), "2026-12-21");
  assert.equal(weekly.nextMondayAfter("2026-12-21"), "2026-12-28", "月曜なら、翌週の月曜");
  assert.equal(weekly.validateWeeklySettings({ enabled: true, postsPerDay: 3, weeksAhead: 2 }), null);
  assert.match(weekly.validateWeeklySettings({ enabled: true, postsPerDay: 0, weeksAhead: 2 }) ?? "", /投稿数/);
  assert.match(weekly.validateWeeklySettings({ enabled: true, postsPerDay: 3, weeksAhead: 9 }) ?? "", /何週先/);

  // ── 順番制: 承認前の文面に、日付だけ予約する ──
  const draftPost = (id: string, variant: number) => ({ id, variant, cycle: 1, status: "draft", scheduledDate: null, slot: null, scheduledTime: null });
  const article = (id: string, title: string) => ({ id, title, isNew: false, viewCount: 0, posts: [draftPost(`${id}-1`, 1), draftPost(`${id}-2`, 2)] });
  const base = { occupied: [], today: "2026-12-15", startDate: "2026-12-28", days: 2, postsPerDay: 1, slotCount: 3 };
  const blocked = planRotation({ ...base, articles: [article("a", "A"), article("b", "B")] });
  assert.equal(blocked.assignments.length, 0, "承認前の文面には、通常は割り当てない");
  assert.equal(blocked.emptySlots, 2);
  const reserved = planRotation({ ...base, articles: [article("a", "A"), article("b", "B")], reserveDrafts: true });
  assert.equal(reserved.assignments.length, 2, "予約モードでは、承認前の文面にも日付を予約する");
  assert.deepEqual(reserved.assignments.map((a) => a.kind), ["fresh", "fresh"]);
  assert.equal(new Set(reserved.assignments.map((a) => a.articleId)).size, 2, "同じ記事を同じ日に入れない・順番に回る");

  // ── DB ──
  await prisma.opsNotification.deleteMany();
  await prisma.opsSetting.deleteMany();
  await prisma.snsSetting.deleteMany();
  await prisma.snsPost.deleteMany();
  await prisma.article.deleteMany(); // 使い捨てのDBなので、ほかの確認スクリプトの記事も消す(記事の数を、この確認で決めるため)
  const user = await prisma.user.upsert({ where: { email: "ops-test@example.com" }, update: {}, create: { email: "ops-test@example.com", passwordHash: "x", name: "テスト" } });
  const category = await prisma.category.upsert({ where: { slug: "ops-test" }, update: {}, create: { name: "テスト", slug: "ops-test" } });
  const mkArticle = (slug: string) =>
    prisma.article.create({
      data: { title: `記事${slug}`, slug: `sw-${slug}`, contentMarkdown: "## 見出し\n本文です。", excerpt: "", status: "published", publishedAt: new Date(), categoryId: category.id, authorId: user.id },
    });
  const [a1, a2, a3] = await Promise.all([mkArticle("1"), mkArticle("2"), mkArticle("3"), mkArticle("4")]);
  // a1〜a3 は文面あり(承認待ち)。a4 は文面なし(自動で作られる)
  for (const a of [a1, a2, a3]) {
    await prisma.snsPost.createMany({
      data: [1, 2, 3].map((variant) => ({ articleId: a.id, variant, mainText: `${a.title}のメイン${variant}`, replyBody: `${a.title}の返信${variant}` })),
    });
  }

  // 実行日(日曜)は、狙いの週が必ず「いま」より先になるよう、来週以降の日曜にする
  let sunday = jstDateKey(new Date());
  while (weekly.weekdayOf(sunday) !== 0 || sunday <= jstDateKey(new Date())) sunday = addDaysToDateKey(sunday, 1);
  const sundayNow = new Date(`${sunday}T01:00:00+09:00`);
  const monday = weekly.targetWeekStart(sunday, 2);
  const lastDay = addDaysToDateKey(monday, 6);

  const generateCalls: string[] = [];
  const rephraseCalls: string[] = [];
  const deps = {
    generate: async (source: { title: string }, variants: number[]) => {
      generateCalls.push(source.title);
      return variants.map((variant) => ({ variant, mainText: `${source.title}の新しいメイン${variant}`, replyBody: `${source.title}の新しい返信${variant}` }));
    },
    rephrase: async (base: { mainText: string; replyBody: string }) => {
      rephraseCalls.push(base.mainText);
      return { mainText: `${base.mainText}(言い換え)`, replyBody: `${base.replyBody}(言い換え)` };
    },
  };

  // 設定がオフなら、何もしない
  assert.equal(await weekly.runWeeklyPlan({ now: sundayNow, deps }), null, "オフなら何もしない");
  assert.deepEqual(await weekly.getWeeklySettings(), { enabled: false, postsPerDay: 3, weeksAhead: 2 });
  await weekly.saveWeeklySettings({ enabled: true, postsPerDay: 3, weeksAhead: 2 });
  assert.deepEqual(await weekly.getWeeklySettings(), { enabled: true, postsPerDay: 3, weeksAhead: 2 });
  // 日曜でなければ何もしない
  assert.equal(await weekly.runWeeklyPlan({ now: new Date(`${addDaysToDateKey(sunday, 1)}T01:00:00+09:00`), deps }), null, "日曜以外は何もしない");
  assert.equal(await prisma.snsPost.count({ where: { scheduledDate: { not: null } } }), 0);

  // 一時停止中は作らない
  await prisma.opsSetting.create({ data: { id: "default", paused: true } });
  const pausedRun = await weekly.runWeeklyPlan({ now: sundayNow, deps });
  assert.equal(pausedRun?.status, "skipped");
  assert.equal(await prisma.snsPost.count({ where: { scheduledDate: { not: null } } }), 0);
  await prisma.opsSetting.deleteMany();

  // 日曜に動かす
  const first = (await weekly.runWeeklyPlan({ now: sundayNow, deps }))!;
  assert.equal(first.status, "ok");
  assert.deepEqual([first.start, first.end], [monday, lastDay]);
  assert.equal(first.generatedArticles, 1, "文面の無い記事(a4)の投稿文を作る");
  assert.deepEqual(generateCalls, ["記事4"]);
  assert.equal(first.scheduled, 21, "1日3件 × 7日");
  assert.equal(first.errors.length, 0, first.errors.join("\n"));
  const scheduled = await prisma.snsPost.findMany({ where: { scheduledDate: { not: null } }, orderBy: [{ scheduledDate: "asc" }, { slot: "asc" }] });
  assert.equal(scheduled.length, 21);
  assert.ok(scheduled.every((p) => p.scheduledDate! >= monday && p.scheduledDate! <= lastDay), "狙いの週の月〜日だけ");
  assert.ok(scheduled.every((p) => p.status === "draft"), "すべて承認待ちのまま(承認は人が行う)");
  assert.ok(scheduled.every((p) => p.scheduledTime && p.replyTime), "時刻も決まる");
  assert.equal(new Set(scheduled.map((p) => p.scheduledDate)).size, 7, "7日すべてに入る");
  const reused = scheduled.filter((p) => p.cycle > 1);
  assert.equal(first.reused, reused.length);
  assert.ok(reused.length > 0, "文面を使い切ったら、再利用の写しを作る");
  assert.ok(reused.every((p) => !p.needsRephrase && p.mainText.endsWith("(言い換え)")), "再利用の写しは、言い回しが変わっている");
  assert.equal(first.rephrased, reused.length);
  assert.equal(rephraseCalls.length, reused.length);
  assert.equal(first.awaitingApproval, 21);
  assert.ok(first.emptySlots === 0);

  // 同じ記事は、同じ日に2回入らない
  const perDay = new Map<string, string[]>();
  for (const p of scheduled) perDay.set(p.scheduledDate!, [...(perDay.get(p.scheduledDate!) ?? []), p.articleId]);
  assert.ok([...perDay.values()].every((ids) => new Set(ids).size === ids.length));

  // 何度動かしても、増えない(空いている枠だけを埋める)
  const second = (await weekly.runWeeklyPlan({ now: sundayNow, deps }))!;
  assert.equal(second.scheduled, 0);
  assert.equal(second.generatedArticles, 0);
  assert.equal(await prisma.snsPost.count({ where: { scheduledDate: { not: null } } }), 21);

  // 承認済みの予定を、上書きしない。すでに予定が入っている週は、空きだけを埋める
  const approved = scheduled.find((p) => p.cycle === 1)!;
  await prisma.snsPost.update({ where: { id: approved.id }, data: { status: "approved" } });
  const freed = scheduled.find((p) => p.id !== approved.id && p.cycle === 1)!;
  await prisma.snsPost.update({ where: { id: freed.id }, data: { scheduledDate: null, slot: null, scheduledTime: null, replyTime: null } });
  const third = (await weekly.runWeeklyPlan({ now: sundayNow, deps }))!;
  assert.equal(third.scheduled, 1, "1枠だけ空いたので、1件だけ埋める");
  const keep = await prisma.snsPost.findUniqueOrThrow({ where: { id: approved.id } });
  assert.deepEqual([keep.status, keep.scheduledDate, keep.slot], ["approved", approved.scheduledDate, approved.slot], "承認済みの予定は、そのまま");
  assert.equal(await prisma.snsPost.count({ where: { scheduledDate: { not: null } } }), 21);

  // CSV(サイトのキュー)には、承認済みだけが出る
  const { loadQueueRows } = await import("../src/lib/sns/store");
  const queue = await loadQueueRows({ from: monday, to: lastDay });
  assert.equal(queue.length, 1, "承認していない案は、投稿ツールへ渡らない");

  // ── Discordの通知 ──
  const message = buildSnsWeeklyMessage(first, "https://example.com");
  assert.match(message.embeds?.[0]?.description ?? "", new RegExp(`${monday.slice(5).replace("-", "/")}`));
  assert.match(JSON.stringify(message.components), /\/admin\/sns\//);
  const config = { botToken: "t", reportChannel: "r", alertChannel: "al", approvalChannel: "ap" } as Parameters<typeof sendSnsWeeklyResult>[1];
  const sent = await sendSnsWeeklyResult(first, config, sunday);
  assert.equal(sent?.status, "sent");
  assert.equal(discordPosts.at(-1)?.channel, "ap", "承認待ちのチャンネルへ送る");
  assert.equal((await sendSnsWeeklyResult(first, config, sunday))?.status, "duplicate", "同じ週は1回だけ");
  assert.equal(await sendSnsWeeklyResult({ ...first, status: "skipped" }, config, sunday), null);
  const failedNotice = await sendSnsWeeklyResult({ ...first, status: "error", reason: "AIのキーが無い" }, config, sunday);
  assert.equal(failedNotice?.status, "sent");
  assert.equal(discordPosts.at(-1)?.channel, "al", "失敗はアラートのチャンネルへ");

  // 金曜のリマインド: 承認待ちが残っているとき、来週の予定が無いとき。それ以外の曜日・すべて承認済みなら送らない
  const friday = new Date(`${addDaysToDateKey(sunday, 5)}T01:00:00+09:00`);
  const sat = new Date(`${addDaysToDateKey(sunday, 6)}T01:00:00+09:00`);
  assert.equal(await sendSnsReminderIfDue(sat, config), null, "金曜以外は送らない");
  const before = discordPosts.length;
  const reminder = await sendSnsReminderIfDue(friday, config);
  assert.equal(reminder?.status, "sent");
  assert.equal(discordPosts.length, before + 1);
  assert.match(discordPosts.at(-1)?.body.embeds?.[0]?.description ?? "", /承認待ちの投稿案が \*\*\d+件\*\*/);
  assert.equal((await sendSnsReminderIfDue(friday, config))?.status, "duplicate", "同じ日は1回だけ");
  // 来週の予定が無いとき(狙いの週の予定を全部消す)
  await prisma.snsPost.updateMany({ data: { scheduledDate: null, slot: null, scheduledTime: null, replyTime: null } });
  await prisma.opsNotification.deleteMany({ where: { key: { startsWith: "sns-reminder" } } });
  const gap = await sendSnsReminderIfDue(friday, config);
  assert.equal(gap?.status, "sent");
  assert.match(discordPosts.at(-1)?.body.embeds?.[0]?.description ?? "", /投稿の予定がありません/);
  // 自動作成がオフなら、リマインドもしない
  await weekly.saveWeeklySettings({ enabled: false, postsPerDay: 3, weeksAhead: 2 });
  await prisma.opsNotification.deleteMany({ where: { key: { startsWith: "sns-reminder" } } });
  assert.equal(await sendSnsReminderIfDue(friday, config), null);

  console.log("すべての確認に成功しました。");
  await prisma.snsPost.deleteMany();
  await prisma.snsSetting.deleteMany();
  await prisma.article.deleteMany({ where: { slug: { startsWith: "sw-" } } });
  await prisma.opsNotification.deleteMany();
  await prisma.$disconnect();
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    globalThis.fetch = realFetch;
  });

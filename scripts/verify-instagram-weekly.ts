/**
 * Instagram投稿案の週次の自動作成(日曜・本数を選べる・数週間先の月〜日・承認待ちのまま日付を予約・承認しても予約日を保つ・重複しない・通知)の動作確認。
 * AI・Discordの本物は呼ばず、AIの出力と fetch を差し替えて動かす。画像の描画は行わない(関数では描かない仕様)。
 * 必ず「使い捨てのローカルDB」で実行すること(localhost 以外のDBなら実行を拒否する)。手順は verify-ops-collect.ts と同じ。
 *
 *   DATABASE_URL=<ローカルのURL> npx tsx --conditions=react-server scripts/verify-instagram-weekly.ts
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
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.startsWith("https://discord.com/api/v10/channels/")) {
    discordPosts.push({ channel: url.split("/channels/")[1].split("/")[0], body: JSON.parse(String(init?.body)) });
    return json({ id: "m1" });
  }
  throw new Error(`想定外のfetch: ${url}`);
}) as typeof fetch;

/** 台本として正しい最小のJSON */
function fakeScript(title: string) {
  const say = { emotion: "happy", line: "ひとこと" };
  return {
    hook: { title: `${title}の話`, sub: "副題", resilientEmotion: "happy", aikoEmotion: "surprised" },
    slides: [1, 2, 3].map((n) => ({ type: "point", heading: `見出し${n}`, bullets: ["要点A", "要点B"], aiko: say, resilient: say })),
    cta: { line: "保存して見返してね" },
    caption: `${title}の本文です。`,
    hashtags: ["#転職", "#IT"],
  };
}

async function main() {
  const { prisma } = await import("../src/lib/prisma");
  const { addDaysToDateKey } = await import("../src/lib/sns/schedule");
  const { jstDateKey } = await import("../src/lib/viewAnalytics");
  const { targetWeekStart, weekdayOf } = await import("../src/lib/sns/weekly");
  const weekly = await import("../src/lib/instagram/weekly");
  const { approvePosts } = await import("../src/lib/instagram/store");
  const { pickSlotsForDays } = await import("../src/lib/instagram/schedule");
  const { scriptRenderHash } = await import("../src/lib/instagram/hash");
  const { resolveRenderOptions } = await import("../src/lib/instagram/options");
  const { getInstagramSettings } = await import("../src/lib/instagram/settings");
  const { buildInstagramWeeklyMessage, sendInstagramWeeklyResult, sendInstagramReminderIfDue } = await import("../src/lib/ops/discord/snsWeekly");

  // ── 日の選び方(pickDays) ──
  const week = Array.from({ length: 7 }, (_, i) => addDaysToDateKey("2026-12-28", i)); // 月〜日
  assert.deepEqual(weekly.pickDays(week, new Set(), [1, 3, 5], 3), ["2026-12-28", "2026-12-30", "2027-01-01"], "設定の曜日(月水金)を使う");
  assert.deepEqual(weekly.pickDays(week, new Set(), [1, 3, 5], 2), ["2026-12-28", "2027-01-01"], "2本なら、月と金(間隔を均等に)");
  assert.deepEqual(weekly.pickDays(week, new Set(), [1, 3, 5], 1), ["2026-12-28"]);
  const five = weekly.pickDays(week, new Set(), [1, 3, 5], 5);
  assert.equal(five.length, 5);
  assert.ok(["2026-12-28", "2026-12-30", "2027-01-01"].every((d) => five.includes(d)), "設定の曜日を先に使い、足りない分は他の曜日");
  assert.equal(weekly.pickDays(week, new Set(), [1, 3, 5], 7).length, 7, "最大は7日(1日1投稿)");
  assert.deepEqual(weekly.pickDays(week, new Set(["2026-12-28"]), [1, 3, 5], 3), ["2026-12-30", "2027-01-01", "2026-12-29"].sort(), "埋まっている日は避ける");
  assert.equal(weekly.pickDays(week, new Set(week), [1, 3, 5], 3).length, 0);
  assert.equal(weekly.validateInstagramWeeklySettings({ enabled: true, count: 3, weeksAhead: 2 }), null);
  assert.match(weekly.validateInstagramWeeklySettings({ enabled: true, count: 0, weeksAhead: 2 }) ?? "", /本数/);
  assert.match(weekly.validateInstagramWeeklySettings({ enabled: true, count: 8, weeksAhead: 2 }) ?? "", /本数/);
  assert.match(weekly.validateInstagramWeeklySettings({ enabled: true, count: 3, weeksAhead: 5 }) ?? "", /何週先/);
  assert.match(weekly.validateInstagramWeeklySettings({ enabled: true, count: 2.5, weeksAhead: 2 }) ?? "", /本数/);

  // 時刻は、設定の時間帯の中
  const slots = pickSlotsForDays(["2026-12-28", "2026-12-30"], { start: "19:00", end: "21:00" } as Parameters<typeof pickSlotsForDays>[1]);
  assert.equal(slots.length, 2);
  for (const [i, s] of slots.entries()) {
    const jst = new Date(s.getTime() + 9 * 3600 * 1000).toISOString();
    assert.equal(jst.slice(0, 10), ["2026-12-28", "2026-12-30"][i]);
    const hm = jst.slice(11, 16);
    assert.ok(hm >= "19:00" && hm <= "21:00", `時間帯の中: ${hm}`);
  }

  // ── DB ──
  await prisma.opsNotification.deleteMany();
  await prisma.opsSetting.deleteMany();
  await prisma.instagramPost.deleteMany();
  await prisma.instagramSetting.deleteMany();
  await prisma.article.deleteMany();
  const user = await prisma.user.upsert({ where: { email: "ops-test@example.com" }, update: {}, create: { email: "ops-test@example.com", passwordHash: "x", name: "テスト" } });
  const category = await prisma.category.upsert({ where: { slug: "ops-test" }, update: {}, create: { name: "テスト", slug: "ops-test" } });
  const articles: { id: string }[] = [];
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
    articles.push(
      await prisma.article.create({
        data: { title: `記事${n}`, slug: `iw-${n}`, contentMarkdown: "## 見出し\n本文です。", excerpt: "", status: "published", publishedAt: new Date(Date.now() - n * 86400000), categoryId: category.id, authorId: user.id },
      })
    );
  }

  let sunday = jstDateKey(new Date());
  while (weekdayOf(sunday) !== 0 || sunday <= jstDateKey(new Date())) sunday = addDaysToDateKey(sunday, 1);
  const sundayNow = new Date(`${sunday}T01:00:00+09:00`);
  const monday = targetWeekStart(sunday, 2);
  const lastDay = addDaysToDateKey(monday, 6);
  const dayOf = (d: Date) => new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);

  const generated: string[] = [];
  type Generate = NonNullable<Parameters<typeof weekly.runInstagramWeekly>[0]>["deps"];
  const deps: Generate = {
    generate: (async (source: { title: string }) => {
      generated.push(source.title);
      return fakeScript(source.title);
    }) as never,
  };

  // 設定がオフなら何もしない
  assert.equal(await weekly.runInstagramWeekly({ now: sundayNow, deps }), null, "オフなら何もしない");
  assert.deepEqual(await weekly.getInstagramWeeklySettings(), { enabled: false, count: 3, weeksAhead: 2 });
  await weekly.saveInstagramWeeklySettings({ enabled: true, count: 3, weeksAhead: 2 });
  assert.deepEqual(await weekly.getInstagramWeeklySettings(), { enabled: true, count: 3, weeksAhead: 2 });
  // 日曜でなければ何もしない
  assert.equal(await weekly.runInstagramWeekly({ now: new Date(`${addDaysToDateKey(sunday, 1)}T01:00:00+09:00`), deps }), null, "日曜以外は何もしない");

  // 連携前は作らない
  const notConnected = await weekly.runInstagramWeekly({ now: sundayNow, deps });
  assert.equal(notConnected?.status, "skipped");
  assert.equal(await prisma.instagramPost.count(), 0);
  await prisma.instagramSetting.update({ where: { id: "default" }, data: { accessToken: "token", igUserId: "123", igUsername: "tester", weekdays: "1,3,5", timeFrame: "19:00-21:00" } });

  // 一時停止中は作らない
  await prisma.opsSetting.create({ data: { id: "default", paused: true } });
  assert.equal((await weekly.runInstagramWeekly({ now: sundayNow, deps }))?.status, "skipped");
  assert.equal(await prisma.instagramPost.count(), 0);
  await prisma.opsSetting.deleteMany();

  // 日曜に動かす(3本)
  const first = (await weekly.runInstagramWeekly({ now: sundayNow, deps }))!;
  assert.equal(first.status, "ok", first.errors.join("\n"));
  assert.deepEqual([first.start, first.end], [monday, lastDay]);
  assert.equal(first.created, 3);
  assert.equal(first.reservedExisting, 0);
  assert.equal(first.errors.length, 0, first.errors.join("\n"));
  assert.equal(first.awaitingApproval, 3);
  assert.equal(first.needImages, 3, "画像は作らない(管理画面の「画像をまとめて作る」で作る)");
  const drafts = await prisma.instagramPost.findMany({ orderBy: { scheduledAt: "asc" } });
  assert.equal(drafts.length, 3);
  assert.ok(drafts.every((p) => p.status === "draft"), "承認待ちのまま(承認は人が行う)");
  assert.ok(drafts.every((p) => p.scheduledAt && dayOf(p.scheduledAt) >= monday && dayOf(p.scheduledAt) <= lastDay), "狙いの週の月〜日だけ");
  assert.deepEqual(drafts.map((p) => weekdayOf(dayOf(p.scheduledAt!))), [1, 3, 5], "設定の曜日(月水金)");
  assert.equal(new Set(drafts.map((p) => p.articleId)).size, 3, "同じ記事は重ならない");
  assert.equal(generated.length, 3);

  // 何度動かしても、増えない
  const second = (await weekly.runInstagramWeekly({ now: sundayNow, deps }))!;
  assert.equal(second.created, 0);
  assert.equal(generated.length, 3);
  assert.equal(await prisma.instagramPost.count(), 3);
  assert.equal(second.awaitingApproval, 3);

  // 本数を選べる: 5本に増やすと、足りない2本だけ作る
  await weekly.saveInstagramWeeklySettings({ enabled: true, count: 5, weeksAhead: 2 });
  const third = (await weekly.runInstagramWeekly({ now: sundayNow, deps }))!;
  assert.equal(third.created, 2);
  assert.equal(await prisma.instagramPost.count(), 5);
  const days5 = (await prisma.instagramPost.findMany()).map((p) => dayOf(p.scheduledAt!));
  assert.equal(new Set(days5).size, 5, "1日1投稿まで");
  // 1本に減らしても、すでにあるものは消さない
  await weekly.saveInstagramWeeklySettings({ enabled: true, count: 1, weeksAhead: 2 });
  assert.equal((await weekly.runInstagramWeekly({ now: sundayNow, deps }))!.created, 0);
  assert.equal(await prisma.instagramPost.count(), 5);

  // 何週先かを選べる: 1週先なら、その次の週(来週)
  await weekly.saveInstagramWeeklySettings({ enabled: true, count: 2, weeksAhead: 1 });
  const near = (await weekly.runInstagramWeekly({ now: sundayNow, deps }))!;
  assert.equal(near.start, targetWeekStart(sunday, 1));
  assert.equal(near.created, 2);
  assert.deepEqual(
    (await prisma.instagramPost.findMany({ where: { scheduledAt: { gte: new Date(`${near.start}T00:00:00+09:00`), lt: new Date(`${addDaysToDateKey(near.end, 1)}T00:00:00+09:00`) } } })).map((p) => weekdayOf(dayOf(p.scheduledAt!))).sort(),
    [1, 5],
    "2本なら、月と金"
  );

  // 承認済み・投稿済みの日も、埋まった日として数える。日付のない承認待ちの案は、先に使う
  await prisma.instagramPost.deleteMany();
  generated.length = 0;
  await weekly.saveInstagramWeeklySettings({ enabled: true, count: 3, weeksAhead: 2 });
  const mk = (n: number, data: Record<string, unknown>) =>
    prisma.instagramPost.create({ data: { articleId: articles[n].id, variant: 1, script: fakeScript(`既存${n}`), caption: "既存", ...data } as Parameters<typeof prisma.instagramPost.create>[0]["data"] });
  await mk(0, { status: "approved", scheduledAt: new Date(`${monday}T20:00:00+09:00`) }); // 月曜に、承認済み
  const loose = await mk(1, { status: "draft" }); // 日付なしの承認待ち
  const fourth = (await weekly.runInstagramWeekly({ now: sundayNow, deps }))!;
  assert.equal(fourth.reservedExisting, 1, "日付のない承認待ちの案に、先に日付を予約する");
  assert.equal(fourth.created, 1, "残りの1本だけ、新しく作る(承認済みの1本を数える)");
  assert.equal(await prisma.instagramPost.count(), 3);
  assert.ok((await prisma.instagramPost.findUniqueOrThrow({ where: { id: loose.id } })).scheduledAt, "日付が入った");
  const approvedAfter = await prisma.instagramPost.findFirstOrThrow({ where: { status: "approved" } });
  assert.equal(dayOf(approvedAfter.scheduledAt!), monday, "承認済みの予定は、そのまま");
  assert.equal(new Set((await prisma.instagramPost.findMany()).map((p) => dayOf(p.scheduledAt!))).size, 3);

  // 台本を作れる記事が足りないとき: エラーを知らせて、あるぶんだけ作る
  await prisma.instagramPost.deleteMany();
  await prisma.article.deleteMany({ where: { id: { notIn: [articles[0].id] } } });
  await weekly.saveInstagramWeeklySettings({ enabled: true, count: 3, weeksAhead: 2 });
  await prisma.instagramPost.createMany({ data: [2, 3].map((v) => ({ articleId: articles[0].id, variant: v, script: fakeScript("x"), caption: "x", status: "skipped" })) });
  const shortage = (await weekly.runInstagramWeekly({ now: sundayNow, deps }))!;
  assert.equal(shortage.status, "ok");
  assert.equal(shortage.created, 1, "作れる1本だけ作る");
  assert.ok(shortage.errors.length > 0, "作れない理由を伝える");
  // 台本の作成が失敗しても、残りは続ける
  await prisma.instagramPost.deleteMany();
  const failing = (await weekly.runInstagramWeekly({ now: sundayNow, deps: { generate: (async () => { throw new Error("AIが応答しません"); }) as never } }))!;
  assert.equal(failing.created, 0);
  assert.match(failing.errors.join("\n"), /AIが応答しません/);
  assert.equal(await prisma.instagramPost.count(), 0, "失敗した分は、中途半端に残らない");

  // ── 承認: 予約した日時を、そのまま使う ──
  await prisma.instagramPost.deleteMany();
  const settings = await getInstagramSettings();
  const author = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { snsX: true, snsThreads: true } });
  const options = resolveRenderOptions(settings.content, author);
  const script = fakeScript("承認");
  const parsed = (await import("../src/lib/instagram/script")).parseScript(script)!;
  const hash = scriptRenderHash(parsed, options);
  const future = (n: number, hh: string) => new Date(`${addDaysToDateKey(sunday, n)}T${hh}:00+09:00`);
  const withImages = { slideUrls: ["https://example.com/1.png", "https://example.com/2.png"], renderHash: hash, script, caption: "本文" };
  const a1 = await prisma.instagramPost.create({ data: { articleId: articles[0].id, variant: 1, ...withImages, scheduledAt: future(10, "20:15") } });
  const a2 = await prisma.instagramPost.create({ data: { articleId: articles[0].id, variant: 2, ...withImages, scheduledAt: future(10, "19:30") } }); // a1 と同じ日
  const a3 = await prisma.instagramPost.create({ data: { articleId: articles[0].id, variant: 3, ...withImages } }); // 日付なし
  const a4 = await prisma.instagramPost.create({ data: { articleId: articles[0].id, variant: 4, ...withImages, scheduledAt: new Date(Date.now() - 3600_000) } }); // 過ぎた日時
  const result = await approvePosts([a1.id, a2.id, a3.id, a4.id]);
  assert.equal(result.rejected.length, 0, JSON.stringify(result.rejected));
  assert.equal(result.approved, 4);
  const after = new Map((await prisma.instagramPost.findMany()).map((p) => [p.id, p]));
  assert.equal(after.get(a1.id)!.scheduledAt!.getTime(), future(10, "20:15").getTime(), "予約した日時を、そのまま使う");
  assert.notEqual(dayOf(after.get(a2.id)!.scheduledAt!), dayOf(future(10, "19:30")), "同じ日に重なる分は、別の日に取り直す");
  assert.ok(after.get(a3.id)!.scheduledAt!.getTime() > Date.now(), "日付なしは、これまでどおり次の空きに割り当てる");
  assert.ok(after.get(a4.id)!.scheduledAt!.getTime() > Date.now(), "過ぎた日時は、使わない");
  const approvedDays = [...after.values()].map((p) => dayOf(p.scheduledAt!));
  assert.equal(new Set(approvedDays).size, 4, "承認後も、1日1投稿");
  assert.ok([...after.values()].every((p) => p.status === "approved"));
  // 画像が最新でない案は、承認できない
  const stale = await prisma.instagramPost.create({ data: { articleId: articles[0].id, variant: 5, script, caption: "x", scheduledAt: future(12, "20:00") } });
  const staleResult = await approvePosts([stale.id]);
  assert.equal(staleResult.approved, 0);
  assert.match(staleResult.rejected[0].reason, /画像/);

  // 画像待ちの一覧
  const needing = await weekly.listDraftsNeedingImages();
  assert.deepEqual(needing, [stale.id]);

  // ── Discordの通知 ──
  const summary = { status: "ok" as const, start: monday, end: lastDay, created: 3, reservedExisting: 1, awaitingApproval: 4, needImages: 4, errors: [] };
  const message = buildInstagramWeeklyMessage(summary, "https://example.com");
  assert.match(message.embeds?.[0]?.description ?? "", /画像がまだ作られていない案が 4件/);
  assert.match(JSON.stringify(message.components), /\/admin\/instagram\//);
  assert.match(buildInstagramWeeklyMessage({ ...summary, needImages: 0 }, "https://example.com").embeds?.[0]?.description ?? "", /内容を確認して、承認してください/);
  const config = { botToken: "t", reportChannel: "r", alertChannel: "al", approvalChannel: "ap" } as Parameters<typeof sendInstagramWeeklyResult>[1];
  const sent = await sendInstagramWeeklyResult(summary, config, sunday);
  assert.equal(sent?.status, "sent");
  assert.equal(discordPosts.at(-1)?.channel, "ap", "承認待ちのチャンネルへ送る");
  assert.equal((await sendInstagramWeeklyResult(summary, config, sunday))?.status, "duplicate", "同じ週は1回だけ");
  assert.equal(await sendInstagramWeeklyResult({ ...summary, status: "skipped" }, config, sunday), null);
  assert.equal(await sendInstagramWeeklyResult({ ...summary, created: 0, reservedExisting: 0 }, config, sunday), null, "何も作らなかったときは送らない");
  const failedNotice = await sendInstagramWeeklyResult({ ...summary, status: "error", reason: "AIのキーが無い" }, config, sunday);
  assert.equal(failedNotice?.status, "sent");
  assert.equal(discordPosts.at(-1)?.channel, "al", "失敗はアラートのチャンネルへ");

  // 金曜のリマインド
  await prisma.instagramPost.deleteMany({ where: { id: { in: [a1.id, a2.id, a3.id, a4.id] } } });
  const friday = new Date(`${addDaysToDateKey(sunday, 5)}T01:00:00+09:00`);
  assert.equal(await sendInstagramReminderIfDue(new Date(`${addDaysToDateKey(sunday, 6)}T01:00:00+09:00`), config), null, "金曜以外は送らない");
  await prisma.instagramPost.update({ where: { id: stale.id }, data: { scheduledAt: new Date(friday.getTime() + 9 * 86400000) } });
  const before = discordPosts.length;
  assert.equal((await sendInstagramReminderIfDue(friday, config))?.status, "sent");
  assert.equal(discordPosts.length, before + 1);
  assert.match(discordPosts.at(-1)?.body.embeds?.[0]?.description ?? "", /承認待ちのInstagram投稿案が \*\*1件\*\*/);
  assert.equal((await sendInstagramReminderIfDue(friday, config))?.status, "duplicate", "同じ日は1回だけ");
  await prisma.instagramPost.deleteMany();
  await prisma.opsNotification.deleteMany({ where: { key: { startsWith: "ig-reminder" } } });
  assert.equal(await sendInstagramReminderIfDue(friday, config), null, "承認待ちが無ければ送らない");
  await weekly.saveInstagramWeeklySettings({ enabled: false, count: 3, weeksAhead: 2 });
  await prisma.instagramPost.create({ data: { articleId: articles[0].id, variant: 1, script, caption: "x", scheduledAt: new Date(friday.getTime() + 9 * 86400000) } });
  assert.equal(await sendInstagramReminderIfDue(friday, config), null, "自動作成がオフなら送らない");

  await prisma.instagramPost.deleteMany();
  await prisma.instagramSetting.deleteMany();
  console.log("OK: Instagram週次の自動作成の確認がすべて通りました");
}

main()
  .then(() => setTimeout(() => process.exit(process.exitCode ?? 0), 100))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });

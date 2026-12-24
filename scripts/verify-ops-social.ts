/**
 * 運用のSNS反応の取り込み(Instagramのインサイト、X・Threadsを受ける /api/sns-metrics、SNSの集計とレポート)の動作確認。
 * Instagram・Google・Discordの本物は呼ばず、fetch を差し替えた偽の応答で動かす。
 * 必ず「使い捨てのローカルDB」で実行すること(localhost 以外のDBなら実行を拒否する)。手順は verify-ops-collect.ts と同じ。
 *
 *   DATABASE_URL=<ローカルのURL> npx tsx --conditions=react-server scripts/verify-ops-social.ts
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

const dbUrl = process.env.DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\/[^/]*@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl)) {
  console.error("DATABASE_URL が localhost のDBではないため、実行を中止しました(本番・共有DBを守るため)。");
  process.exit(1);
}

process.env.NEXT_PUBLIC_SITE_URL = "https://example.com";
for (const key of Object.keys(process.env)) if (key.startsWith("DISCORD_")) delete process.env[key];
delete process.env.SNS_QUEUE_TOKEN;

const googleKeys = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
process.env.GSC_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: "t@example.iam.gserviceaccount.com", private_key: googleKeys.privateKey });
process.env.GSC_SITE_URL = "sc-domain:example.com";
process.env.GA4_PROPERTY_ID = "123456789";

const IG_USER = "17841000000000000";
const MEDIA_OK = "media-ok";
const MEDIA_OLD = "media-old";
const REEL_OK = "media-reel";

type InsightsMode = "deleted" | "ok" | "no-permission" | "mixed" | "none" | "token-invalid" | "followers-fail";
let insightsMode: InsightsMode = "ok";
const graphCalls: string[] = [];

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const apiError = (code: number, message: string, status = 400) => json({ error: { message, code } }, status);

  if (url.host === "graph.facebook.com") {
    const path = url.pathname.replace(/^\/v[\d.]+\//, "");
    graphCalls.push(`${path}?${[...url.searchParams].filter(([k]) => k !== "access_token").map(([k, v]) => `${k}=${v}`).join("&")}`);
    if (insightsMode === "token-invalid") return apiError(190, "Error validating access token", 401);
    if (path === IG_USER) return insightsMode === "followers-fail" ? apiError(2, "temporary", 500) : json({ followers_count: 1234 });
    const mediaId = path.split("/")[0];
    if (insightsMode === "deleted") {
      return json({ error: { message: `Unsupported get request. Object with ID '${mediaId}' does not exist`, code: 100, error_subcode: 33 } }, 400);
    }
    if (path.endsWith("/insights")) {
      const metric = url.searchParams.get("metric") ?? "";
      if (insightsMode === "no-permission") return apiError(10, "(#10) Application does not have permission for this action", 403);
      if (insightsMode === "none") return apiError(100, "Unsupported metric", 400);
      if (insightsMode === "mixed") {
        if (metric.includes(",")) return apiError(100, "metric[3] must be one of the following values: ...");
        if (metric === "saved") return apiError(100, "Unsupported metric saved");
        if (metric === "ig_reels_avg_watch_time") return apiError(100, "Unsupported metric ig_reels_avg_watch_time");
        const values: Record<string, number> = { views: 300, reach: 200, shares: 4 };
        return json({ data: [{ name: metric, values: [{ value: values[metric] ?? 0 }] }] });
      }
      return json({
        data: [
          { name: "views", values: [{ value: 500 }] },
          { name: "reach", total_value: { value: 400 } },
          { name: "saved", values: [{ value: 12 }] },
          { name: "shares", values: [{ value: 3 }] },
          ...(metric.includes("ig_reels_avg_watch_time") ? [{ name: "ig_reels_avg_watch_time", values: [{ value: 3200 }] }] : []),
        ],
      });
    }
    return json({ like_count: mediaId === MEDIA_OK ? 25 : 1, comments_count: mediaId === MEDIA_OK ? 2 : 0 });
  }
  if (url.host === "oauth2.googleapis.com") return json({ access_token: "fake" });
  if (url.pathname.includes("/searchAnalytics/query") || url.pathname.includes(":runReport")) return json({});
  if (url.pathname.includes("/.netlify/functions/")) return new Response(null, { status: 202 });
  throw new Error(`想定外のfetch: ${url}`);
}) as typeof fetch;

type SocialMetricRowForTest = Parameters<typeof import("../src/lib/ops/social/store").upsertSocialMetrics>[0][number];

async function main() {
  const { prisma } = await import("../src/lib/prisma");
  const { addDays, jstTodayKey } = await import("../src/lib/ops/dates");
  const { fetchMediaSnapshot, collectInstagram } = await import("../src/lib/ops/social/instagram");
  const { metricsPayloadSchema, parseSiteId, ingestSocialMetrics } = await import("../src/lib/ops/social/ingest");
  const { upsertSocialMetrics } = await import("../src/lib/ops/social/store");
  const { loadSocialReport, engagementOf } = await import("../src/lib/ops/social/report");
  const { isQueueAuthorized } = await import("../src/lib/sns/queueAuth");
  const { POST } = await import("../src/app/api/sns-metrics/route");
  const { buildWeeklyReport } = await import("../src/lib/ops/discord/messages");
  const { loadOpsReport } = await import("../src/lib/ops/report");
  const { createCollectRun, executeCollectRun } = await import("../src/lib/ops/collect");

  // ── 準備 ──
  await prisma.opsSocialMetricDaily.deleteMany();
  await prisma.opsAccountDaily.deleteMany();
  await prisma.opsRun.deleteMany();
  await prisma.opsNotification.deleteMany();
  await prisma.instagramReel.deleteMany();
  await prisma.instagramPost.deleteMany();
  await prisma.instagramSetting.deleteMany();
  await prisma.article.deleteMany({ where: { slug: { in: ["social-test", "social-test-2"] } } });
  const user = await prisma.user.upsert({ where: { email: "ops-test@example.com" }, update: {}, create: { email: "ops-test@example.com", passwordHash: "x", name: "テスト" } });
  const category = await prisma.category.upsert({ where: { slug: "ops-test" }, update: {}, create: { name: "テスト", slug: "ops-test" } });
  const article = await prisma.article.create({ data: { title: "未経験からIT転職するロードマップ", slug: "social-test", contentMarkdown: "x", status: "published", categoryId: category.id, authorId: user.id } });
  const article2 = await prisma.article.create({ data: { title: "工場の経験を職務経歴書に活かす", slug: "social-test-2", contentMarkdown: "x", status: "published", categoryId: category.id, authorId: user.id } });
  const sns = await prisma.snsPost.create({ data: { variant: 1, mainText: "メイン", replyBody: "返信", articleId: article.id } });
  const sns2 = await prisma.snsPost.create({ data: { variant: 1, mainText: "メイン2", replyBody: "返信2", articleId: article2.id } });
  const today = jstTodayKey();

  // ── 純粋関数 ──
  assert.deepEqual(parseSiteId("abc"), { id: "abc", reply: false });
  assert.deepEqual(parseSiteId("abc_r"), { id: "abc", reply: true });
  assert.equal(engagementOf({ likes: 1, replies: 2, reposts: 3, saves: 4, shares: 5 }), 15);
  const bearer = (token?: string) => new Request("https://x.test/", { headers: token ? { authorization: `Bearer ${token}` } : {} });
  assert.equal(isQueueAuthorized(bearer("abc"), {}), false, "トークン未設定は常に不許可");
  assert.equal(isQueueAuthorized(bearer("abc"), { SNS_QUEUE_TOKEN: "abc" }), true);
  assert.equal(isQueueAuthorized(bearer("abd"), { SNS_QUEUE_TOKEN: "abc" }), false);
  assert.equal(isQueueAuthorized(bearer("ab"), { SNS_QUEUE_TOKEN: "abc" }), false, "長さが違っても落ちない");
  assert.equal(isQueueAuthorized(bearer(), { SNS_QUEUE_TOKEN: "abc" }), false);
  assert.equal(metricsPayloadSchema.safeParse({ posts: [{ siteId: "a", platform: "facebook", externalId: "1", metrics: {} }] }).success, false, "対応しないプラットフォームは不可");
  assert.equal(metricsPayloadSchema.safeParse({ posts: [{ siteId: "a", platform: "x", externalId: "1", metrics: { views: -1 } }] }).success, false, "負の数は不可");
  assert.equal(metricsPayloadSchema.safeParse({ posts: Array.from({ length: 301 }, () => ({ siteId: "a", platform: "x", externalId: "1", metrics: {} })) }).success, false, "301件は不可");

  // ── /api/sns-metrics ──
  const send = (body: unknown, token?: string, raw?: string) =>
    POST(new Request("https://x.test/api/sns-metrics/", { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: raw ?? JSON.stringify(body) }));
  const payload = {
    posts: [
      { siteId: sns.id, platform: "threads", externalId: "th-1", postedAt: new Date(Date.now() - 2 * 86400000).toISOString(), metrics: { views: 900, likes: 30, replies: 3, reposts: 2, quotes: 1, shares: 1 } },
      { siteId: `${sns.id}_r`, platform: "threads", externalId: "th-1r", metrics: { views: 100, likes: 1 } },
      { siteId: sns.id, platform: "x", externalId: "x-1", postedAt: new Date(Date.now() - 2 * 86400000).toISOString(), metrics: { views: 2000, likes: 10, reposts: 4, saves: 6 } },
      { siteId: sns2.id, platform: "x", externalId: "x-2", postedAt: new Date(Date.now() - 1 * 86400000).toISOString(), metrics: { views: 50 } },
      { siteId: "no-such-post", platform: "x", externalId: "x-9", metrics: { views: 1 } },
    ],
  };
  assert.equal((await send(payload, "tok")).status, 404, "トークン未設定のサイトは404");
  process.env.SNS_QUEUE_TOKEN = "tok";
  assert.equal((await send(payload)).status, 404, "トークン無しは404");
  assert.equal((await send(payload, "wrong")).status, 404, "違うトークンは404");
  assert.equal((await send(null, "tok", "{not json")).status, 400, "JSONでなければ400");
  assert.equal((await send({ posts: [{ siteId: "a" }] }, "tok")).status, 400, "形が違えば400");
  const ok = await send(payload, "tok");
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { accepted: 4, unknown: 1 });

  // フォロワー数(X・Threads): 投稿が無くても保存できる。同じ日は上書き
  const withAccounts = await send({ posts: [], accounts: [{ platform: "threads", followers: 321 }, { platform: "x", followers: 654 }] }, "tok");
  assert.equal(withAccounts.status, 200);
  assert.deepEqual(await withAccounts.json(), { accepted: 0, unknown: 0, accounts: 2 });
  await send({ accounts: [{ platform: "x", followers: 700 }] }, "tok");
  const followerRows = await prisma.opsAccountDaily.findMany({ where: { platform: { in: ["x", "threads"] } }, orderBy: { platform: "asc" } });
  assert.deepEqual(followerRows.map((r) => [r.platform, r.followers]), [["threads", 321], ["x", 700]]);
  assert.equal((await send({ accounts: [{ platform: "instagram", followers: 1 }] }, "tok")).status, 400, "Instagramのフォロワーは受け付けない(サイトが直接取る)");
  await prisma.opsAccountDaily.deleteMany({ where: { platform: { in: ["x", "threads"] } } }); // 後の集計の確認に影響しないよう片づける
  const rows = await prisma.opsSocialMetricDaily.findMany({ orderBy: [{ platform: "asc" }, { externalId: "asc" }] });
  assert.equal(rows.length, 4);
  const th1 = rows.find((r) => r.externalId === "th-1")!;
  assert.equal(th1.kind, "main");
  assert.equal(th1.reposts, 3, "リポストと引用を足して数える");
  assert.equal(th1.articleId, article.id);
  assert.equal(th1.postRef, sns.id);
  assert.equal(th1.date, today);
  assert.ok(th1.postedAt, "投稿日時が入る");
  assert.equal(rows.find((r) => r.externalId === "th-1r")!.kind, "reply");
  assert.equal(rows.find((r) => r.externalId === "x-1")!.saves, 6);
  // 同じ日に送り直すと上書き(重複しない)
  const again = { posts: [{ siteId: sns.id, platform: "threads", externalId: "th-1", metrics: { views: 1000, likes: 31 } }] };
  assert.equal((await send(again, "tok")).status, 200);
  assert.equal(await prisma.opsSocialMetricDaily.count({ where: { externalId: "th-1" } }), 1);
  const updated = await prisma.opsSocialMetricDaily.findFirstOrThrow({ where: { externalId: "th-1" } });
  assert.equal(updated.views, 1000);
  assert.ok(updated.postedAt, "送り直しで投稿日時が消えない");
  // 同じ投稿が1回の送信に2回あっても落ちない(後のものを使う)
  const dup = await ingestSocialMetrics({ posts: [{ siteId: sns.id, platform: "x", externalId: "x-1", metrics: { views: 1 } }, { siteId: sns.id, platform: "x", externalId: "x-1", metrics: { views: 2 } }] });
  assert.equal(dup.accepted, 1);
  assert.equal((await prisma.opsSocialMetricDaily.findFirstOrThrow({ where: { externalId: "x-1" } })).views, 2);
  // Xの数字を元に戻す
  await ingestSocialMetrics(metricsPayloadSchema.parse({ posts: [payload.posts[2]] }));
  assert.equal(await upsertSocialMetrics([]), 0, "空の保存は何もしない");

  // ── Instagram: 1投稿の数字 ──
  graphCalls.length = 0;
  insightsMode = "ok";
  assert.deepEqual(await fetchMediaSnapshot(MEDIA_OK, "t"), { likes: 25, replies: 2, views: 500, reach: 400, saves: 12, shares: 3, avgWatchMs: 0, insights: "ok" });
  insightsMode = "no-permission";
  const noPerm = await fetchMediaSnapshot(MEDIA_OK, "t");
  assert.equal(noPerm.insights, "no-permission");
  assert.equal(noPerm.likes, 25, "インサイトの権限が無くても、いいねは取れる");
  insightsMode = "mixed";
  const mixed = await fetchMediaSnapshot(MEDIA_OK, "t");
  assert.deepEqual({ views: mixed.views, reach: mixed.reach, saves: mixed.saves, shares: mixed.shares, insights: mixed.insights }, { views: 300, reach: 200, saves: 0, shares: 4, insights: "ok" }, "取れない項目があれば、取れた項目だけ使う");
  insightsMode = "none";
  assert.equal((await fetchMediaSnapshot(MEDIA_OK, "t")).insights, "unavailable");

  // ── Instagram: 取り込み ──
  assert.equal((await collectInstagram()).status, "skipped", "未連携ならスキップ");
  await prisma.instagramSetting.create({ data: { id: "default", igUserId: IG_USER, igUsername: "test", accessToken: "tok", tokenExpiresAt: new Date(Date.now() - 1000) } });
  const expired = await collectInstagram();
  assert.equal(expired.status, "error");
  assert.match(expired.reason ?? "", /期限/);
  await prisma.instagramSetting.update({ where: { id: "default" }, data: { tokenExpiresAt: null } });

  const mk = (variant: number, data: { status: string; mediaId: string | null; postedAt: Date | null; articleId?: string }) =>
    prisma.instagramPost.create({ data: { variant, script: {}, caption: "c", articleId: data.articleId ?? article.id, status: data.status, mediaId: data.mediaId, postedAt: data.postedAt } });
  const posted = await mk(1, { status: "posted", mediaId: MEDIA_OK, postedAt: new Date(Date.now() - 3 * 86400000) });
  await mk(2, { status: "posted", mediaId: MEDIA_OLD, postedAt: new Date(Date.now() - 45 * 86400000) });
  await mk(3, { status: "approved", mediaId: null, postedAt: null });

  insightsMode = "ok";
  graphCalls.length = 0;
  const okRun = await collectInstagram();
  assert.equal(okRun.status, "ok");
  assert.equal(okRun.reason, undefined);
  assert.deepEqual(okRun.counts, { followers: 1234, posts: 1 });
  assert.ok(!graphCalls.some((c) => c.startsWith(MEDIA_OLD)), "30日より古い投稿は追跡しない");
  const igRow = await prisma.opsSocialMetricDaily.findFirstOrThrow({ where: { platform: "instagram" } });
  assert.deepEqual(
    { externalId: igRow.externalId, postRef: igRow.postRef, articleId: igRow.articleId, kind: igRow.kind, views: igRow.views, reach: igRow.reach, likes: igRow.likes, replies: igRow.replies, saves: igRow.saves, shares: igRow.shares },
    { externalId: MEDIA_OK, postRef: posted.id, articleId: article.id, kind: "carousel", views: 500, reach: 400, likes: 25, replies: 2, saves: 12, shares: 3 }
  );
  assert.equal((await prisma.opsAccountDaily.findUniqueOrThrow({ where: { platform_date: { platform: "instagram", date: today } } })).followers, 1234);

  insightsMode = "no-permission";
  const limited = await collectInstagram();
  assert.equal(limited.status, "ok", "権限が無くても、取れた分は保存して成功扱い");
  assert.match(limited.reason ?? "", /instagram_manage_insights/);
  const kept = await prisma.opsSocialMetricDaily.findFirstOrThrow({ where: { platform: "instagram" } });
  assert.equal(kept.likes, 25);
  assert.equal(kept.views, 0, "権限が無い間は閲覧数が0で上書きされる(同じ日の行)");
  insightsMode = "followers-fail";
  const noFollowers = await collectInstagram();
  assert.equal(noFollowers.status, "ok", "フォロワー数が取れなくても、投稿の数字は取り込む");
  assert.match(noFollowers.reason ?? "", /フォロワー数/);
  insightsMode = "token-invalid";
  const invalid = await collectInstagram();
  assert.equal(invalid.status, "error");
  assert.match(invalid.reason ?? "", /登録し直して/);
  insightsMode = "ok";
  await collectInstagram(); // 数字を元に戻す

  // ── 集計(SNS) ──
  await prisma.opsAccountDaily.create({ data: { platform: "instagram", date: addDays(today, -8), followers: 1200 } });
  const report = await loadSocialReport();
  assert.equal(report.hasData, true);
  assert.deepEqual(report.platforms.map((p) => p.platform), ["instagram", "threads", "x"]);
  const ig = report.platforms[0];
  assert.deepEqual({ posts7: ig.posts7, views7: ig.views7, engagement7: ig.engagement7, followers: ig.followers, delta: ig.followersDelta7 }, { posts7: 1, views7: 500, engagement7: 25 + 2 + 12 + 3, followers: 1234, delta: 34 });
  const th = report.platforms[1];
  assert.equal(th.posts28, 1, "返信(kind=reply)は投稿数に数えない");
  assert.equal(th.views28, 1000, "返信の閲覧数は合計に混ぜない");
  assert.equal(th.followers, null);
  const x = report.platforms[2];
  assert.equal(x.posts28, 2);
  assert.equal(x.views28, 2050);
  assert.deepEqual(report.topPosts.map((p) => p.externalId), ["x-1", "th-1", MEDIA_OK, "x-2"], "閲覧の多い順・返信は含めない");
  assert.equal(report.topPosts[0].title, "未経験からIT転職するロードマップ");
  assert.equal(report.topPosts[3].title, "工場の経験を職務経歴書に活かす");

  // ── 週次レポートへの反映 ──
  const opsReport = await loadOpsReport({ windowDays: 7 });
  const withSocial = buildWeeklyReport({ report: opsReport, nearMiss: [], siteUrl: "https://example.com", paused: false, social: report });
  const embeds = withSocial.embeds ?? [];
  const socialEmbed = embeds.find((e) => e.title === "📣 SNSの反応");
  assert.ok(socialEmbed, "週次レポートにSNSの欄が入る");
  assert.match(socialEmbed.description ?? "", /Instagram.*フォロワー 1,234\(前週比 🟢 \+34\)/);
  assert.match(JSON.stringify(socialEmbed.fields), /未経験からIT転職するロードマップ/);
  assert.ok(embeds.indexOf(socialEmbed) < embeds.findIndex((e) => (e.title ?? "").includes("流入元")), "流入元の前に置く");
  const withoutSocial = buildWeeklyReport({ report: opsReport, nearMiss: [], siteUrl: "https://example.com", paused: false, social: { hasData: false, platforms: [], reels: null, topPosts: [] } });
  assert.ok(!(withoutSocial.embeds ?? []).some((e) => e.title === "📣 SNSの反応"), "データが無ければ欄を出さない");
  const empty = await loadSocialReport(new Date(Date.now() + 120 * 86400000));
  assert.equal(empty.hasData, false, "古いデータだけなら、データ無しとして扱う");

  // ── 取り込みの実行(Instagramも一緒に取り込まれる) ──
  const run = await createCollectRun({ days: 7, trigger: "manual" });
  await executeCollectRun(run.id);
  const finished = await prisma.opsRun.findUniqueOrThrow({ where: { id: run.id } });
  assert.equal(finished.status, "done");
  const result = finished.result as { instagram?: { status: string; counts: Record<string, number> } };
  assert.equal(result.instagram?.status, "ok");
  assert.equal(result.instagram?.counts.posts, 1);

  // Instagramが失敗した場合も、結果に理由つきで残る
  insightsMode = "token-invalid";
  const run2 = await createCollectRun({ days: 7, trigger: "manual" });
  await executeCollectRun(run2.id);
  const finished2 = await prisma.opsRun.findUniqueOrThrow({ where: { id: run2.id } });
  const ig2 = (finished2.result as { instagram?: { status: string; reason?: string } }).instagram;
  assert.equal(ig2?.status, "error");
  assert.match(ig2?.reason ?? "", /登録し直して/);

  // Instagram側で削除された投稿は、失敗ではなく「削除済み」として扱う(フォロワー数は取れる)
  insightsMode = "deleted";
  const gone = await collectInstagram();
  assert.equal(gone.status, "ok");
  assert.match(gone.reason ?? "", /削除されている/);
  assert.doesNotMatch(gone.reason ?? "", /失敗/);

  // ── リール(kind=reel): 取り込みと、集計・レポートへの反映 ──
  insightsMode = "ok";
  assert.equal(
    (await fetchMediaSnapshot(REEL_OK, "t", "reel")).avgWatchMs,
    3200,
    "リールは平均視聴時間(ミリ秒)も取る",
  );
  assert.ok(graphCalls.some((c) => c.startsWith(`${REEL_OK}/insights`) && c.includes("ig_reels_avg_watch_time")), "リールには、平均視聴時間を問い合わせる");
  graphCalls.length = 0;
  await fetchMediaSnapshot(MEDIA_OK, "t");
  assert.ok(!graphCalls.some((c) => c.includes("ig_reels_avg_watch_time")), "カルーセルには、平均視聴時間を問い合わせない");
  insightsMode = "mixed";
  const reelMixed = await fetchMediaSnapshot(REEL_OK, "t", "reel");
  assert.deepEqual(
    { views: reelMixed.views, reach: reelMixed.reach, avgWatchMs: reelMixed.avgWatchMs, insights: reelMixed.insights },
    { views: 300, reach: 200, avgWatchMs: 0, insights: "ok" },
    "平均視聴時間だけ取れなくても、ほかの数字は使う",
  );

  const reelPosts = await prisma.instagramPost.findMany({ orderBy: { variant: "asc" } });
  const [postFresh, postOld, postApproved] = reelPosts;
  const mkReel = (postId: string, data: { status: string; mediaId: string | null; postedAt: Date | null }) =>
    prisma.instagramReel.create({ data: { postId, caption: "c", status: data.status, mediaId: data.mediaId, postedAt: data.postedAt } });
  const reelFresh = await mkReel(postFresh.id, { status: "posted", mediaId: REEL_OK, postedAt: new Date(Date.now() - 2 * 86400000) });
  await mkReel(postOld.id, { status: "posted", mediaId: "media-reel-old", postedAt: new Date(Date.now() - 45 * 86400000) });
  await mkReel(postApproved.id, { status: "approved", mediaId: null, postedAt: null });
  // ストーリー(kind=story)は24時間で消えるので、リールの指標には入れない
  await prisma.instagramReel.create({
    data: { postId: postFresh.id, kind: "story", caption: "c", status: "posted", mediaId: "media-story", postedAt: new Date(Date.now() - 86400000) },
  });

  insightsMode = "ok";
  graphCalls.length = 0;
  const reelRun = await collectInstagram();
  assert.equal(reelRun.status, "ok");
  assert.equal(reelRun.reason, undefined);
  assert.deepEqual(reelRun.counts, { followers: 1234, posts: 2, reels: 1 });
  assert.ok(!graphCalls.some((c) => c.startsWith("media-reel-old")), "30日より古いリールは追跡しない");
  const reelRow = await prisma.opsSocialMetricDaily.findFirstOrThrow({ where: { kind: "reel" } });
  assert.deepEqual(
    { externalId: reelRow.externalId, postRef: reelRow.postRef, articleId: reelRow.articleId, views: reelRow.views, reach: reelRow.reach, likes: reelRow.likes, saves: reelRow.saves, shares: reelRow.shares, avgWatchMs: reelRow.avgWatchMs },
    { externalId: REEL_OK, postRef: reelFresh.id, articleId: article.id, views: 500, reach: 400, likes: 1, saves: 12, shares: 3, avgWatchMs: 3200 },
  );
  assert.equal((await prisma.opsSocialMetricDaily.findFirstOrThrow({ where: { externalId: MEDIA_OK } })).avgWatchMs, 0, "カルーセルの平均視聴時間は0");

  const reelReport = await loadSocialReport();
  const igAfter = reelReport.platforms.find((p) => p.platform === "instagram")!;
  assert.equal(igAfter.posts28, 1, "リールは、Instagramの投稿数・閲覧に混ぜない");
  assert.equal(igAfter.views28, 500);
  assert.ok(!reelReport.topPosts.some((r) => r.externalId === REEL_OK), "閲覧の多い投稿(フィード)にリールを混ぜない");
  assert.ok(reelReport.reels);
  assert.deepEqual(
    { count7: reelReport.reels.count7, count28: reelReport.reels.count28, views28: reelReport.reels.views28, avgViews28: reelReport.reels.avgViews28, feedAvgViews28: reelReport.reels.feedAvgViews28, avgWatchSec: reelReport.reels.avgWatchSec, watchRatePercent: reelReport.reels.watchRatePercent, recent: reelReport.reels.recent.map((r) => r.externalId) },
    { count7: 1, count28: 1, views28: 500, avgViews28: 500, feedAvgViews28: 500, avgWatchSec: 3.2, watchRatePercent: 53, recent: [REEL_OK] },
  );
  assert.equal(reelReport.reels.recent[0].title, "未経験からIT転職するロードマップ");

  const reelEmbed = (buildWeeklyReport({ report: opsReport, nearMiss: [], siteUrl: "https://example.com", paused: false, social: reelReport }).embeds ?? []).find((e) => e.title === "📣 SNSの反応");
  assert.match(reelEmbed?.description ?? "", /🎞 \*\*リール\*\* 投稿1件\(28日で1件\)・1本あたり閲覧 500\(フィード1投稿あたり 500\)・平均視聴 3\.2秒\(53%\)/);

  // 権限が無くて平均視聴時間が取れない日は、平均視聴時間を出さない(0秒と表示しない)
  insightsMode = "no-permission";
  await collectInstagram();
  const noWatch = (await loadSocialReport()).reels!;
  assert.equal(noWatch.avgWatchSec, null);
  assert.equal(noWatch.watchRatePercent, null);
  const noWatchEmbed = (buildWeeklyReport({ report: opsReport, nearMiss: [], siteUrl: "https://example.com", paused: false, social: await loadSocialReport() }).embeds ?? []).find((e) => e.title === "📣 SNSの反応");
  assert.doesNotMatch(noWatchEmbed?.description ?? "", /平均視聴/);
  insightsMode = "ok";

  // 平均視聴時間は、閲覧数で重みを付けた平均。取れていない(0)リールは、平均に混ぜない
  await prisma.opsSocialMetricDaily.deleteMany({ where: { kind: "reel" } });
  const recentAt = new Date(Date.now() - 86400000);
  const reelRow2 = (externalId: string, views: number, avgWatchMs: number): SocialMetricRowForTest => ({ platform: "instagram", externalId, date: today, postRef: null, articleId: article.id, kind: "reel", postedAt: recentAt, views, reach: views, likes: 0, replies: 0, reposts: 0, saves: 0, shares: 0, avgWatchMs });
  await upsertSocialMetrics([reelRow2("r-a", 100, 2000), reelRow2("r-b", 300, 4000), reelRow2("r-c", 50, 0)]);
  const weighted = (await loadSocialReport()).reels!;
  assert.deepEqual(
    { count28: weighted.count28, views28: weighted.views28, avgViews28: weighted.avgViews28, avgWatchSec: weighted.avgWatchSec, watchRatePercent: weighted.watchRatePercent },
    { count28: 3, views28: 450, avgViews28: 150, avgWatchSec: 3.5, watchRatePercent: 58 },
  );
  await prisma.opsSocialMetricDaily.deleteMany({ where: { kind: "reel" } });
  assert.equal((await loadSocialReport()).reels, null, "リールが無ければ、リールの集計は出さない");

  console.log("すべての確認に成功しました。");
  await prisma.article.deleteMany({ where: { slug: { in: ["social-test", "social-test-2"] } } });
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

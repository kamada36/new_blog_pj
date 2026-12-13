/**
 * 運用のDiscord連携の動作確認。Discordもgoogleも本物は呼ばず、fetch を差し替えた偽の応答で動かす。
 * 必ず「使い捨てのローカルDB」で実行すること(localhost 以外のDBなら実行を拒否する)。手順は verify-ops-collect.ts と同じ。
 *
 *   DATABASE_URL=<ローカルのURL> npx tsx --conditions=react-server scripts/verify-ops-discord.ts
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";

const dbUrl = process.env.DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\/[^/]*@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl)) {
  console.error("DATABASE_URL が localhost のDBではないため、実行を中止しました(本番・共有DBを守るため)。");
  process.exit(1);
}

// ── 偽の鍵・設定 ──
const discordKeys = generateKeyPairSync("ed25519");
const publicKeyHex = discordKeys.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
const OWNER = "111111111111111111";
const GUILD = "222222222222222222";
const REPORT_CHANNEL = "333333333333333333";
const ALERT_CHANNEL = "444444444444444444";
const APP_ID = "555555555555555555";

process.env.DISCORD_APP_ID = APP_ID;
process.env.DISCORD_PUBLIC_KEY = publicKeyHex;
process.env.DISCORD_BOT_TOKEN = "fake-bot-token";
process.env.DISCORD_GUILD_ID = GUILD;
process.env.DISCORD_OWNER_USER_ID = OWNER;
process.env.DISCORD_CHANNEL_REPORT = REPORT_CHANNEL;
process.env.DISCORD_CHANNEL_ALERT = ALERT_CHANNEL;
process.env.NEXT_PUBLIC_SITE_URL = "https://example.com";
process.env.AUTH_SECRET = "test-secret";

const googleKeys = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}
const calls: Call[] = [];
let discordFail = false;
let googleMode: "error" | "ok" = "error";

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const raw = typeof init?.body === "string" && init.body.startsWith("{") || typeof init?.body === "string" && init.body.startsWith("[") ? JSON.parse(init.body) : undefined;
  calls.push({ url, method: init?.method ?? "GET", headers: (init?.headers ?? {}) as Record<string, string>, body: raw });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.startsWith("https://discord.com/api/v10/")) {
    if (discordFail) return json({ message: "Missing Access", code: 50001 }, 403);
    if (url.includes("/channels/") && url.endsWith("/messages")) return json({ id: "m1" });
    return json({});
  }
  if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "fake" });
  if (url.includes("/searchAnalytics/query") || url.includes(":runReport")) {
    return googleMode === "error" ? json({ error: { message: "denied" } }, 403) : json({});
  }
  if (url.includes("/.netlify/functions/")) return new Response(null, { status: 202 });
  throw new Error(`想定外のfetch: ${url}`);
}) as typeof fetch;

const discordCalls = () => calls.filter((c) => c.url.startsWith("https://discord.com/api/v10/"));
const posts = () => discordCalls().filter((c) => c.method === "POST" && c.url.endsWith("/messages"));

function signed(body: unknown, options: { timestamp?: string; tamper?: boolean } = {}) {
  const rawBody = JSON.stringify(body);
  const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000));
  const signature = sign(null, Buffer.from(timestamp + rawBody), discordKeys.privateKey).toString("hex");
  return { rawBody: options.tamper ? `${rawBody} ` : rawBody, signature, timestamp };
}

async function main() {
  const { prisma } = await import("../src/lib/prisma");
  const { addDays, isoWeekKey, jstTodayKey } = await import("../src/lib/ops/dates");
  const { verifyDiscordSignature } = await import("../src/lib/ops/discord/verify");
  const { handleInteraction, completeDeferred } = await import("../src/lib/ops/discord/interactions");
  const { enforceLimits, formatDelta, sparkline, buildWeeklyReport, clip } = await import("../src/lib/ops/discord/messages");
  const { sendOnce, sendWeeklyReportIfDue, sendAlertOnce, sendTestMessage } = await import("../src/lib/ops/discord/notify");
  const { runCommand, COMMAND_DEFINITIONS } = await import("../src/lib/ops/discord/commands");
  const { dispatchDeferred, signDiscordWork } = await import("../src/lib/ops/discord/dispatch");
  const { readDiscordConfig, describeDiscordConfig } = await import("../src/lib/ops/discord/config");
  const { registerCommands } = await import("../src/lib/ops/discord/api");
  const { createCollectRun, executeCollectRun } = await import("../src/lib/ops/collect");
  const { loadOpsReport } = await import("../src/lib/ops/report");

  // ── 純粋関数 ──
  assert.equal(isoWeekKey("2026-12-14"), "2026-W51");
  assert.equal(isoWeekKey("2026-12-13"), "2026-W50", "日曜は、その前の月曜から始まる週");
  assert.equal(isoWeekKey("2027-01-01"), "2026-W53", "年をまたぐ週は、木曜の属する年");
  assert.equal(isoWeekKey("2025-12-29"), "2026-W01");
  assert.equal(isoWeekKey("2024-12-30"), "2025-W01");
  assert.equal(sparkline([0, 0, 0]), "▁▁▁");
  assert.equal(sparkline([0, 4, 8]), "▁▅█");
  assert.equal(formatDelta(110, 100), "🟢 +10%");
  assert.equal(formatDelta(90, 100), "🔴 -10%");
  assert.equal(formatDelta(5, 0), "–");
  assert.equal(formatDelta(8.2, 9.0, { lowerIsBetter: true, unit: "位" }), "🟢 -0.8位");
  assert.equal(formatDelta(100, 100), "±0");
  assert.equal(clip("あいうえお", 3), "あい…");
  const huge = enforceLimits({ embeds: Array.from({ length: 12 }, () => ({ title: "t".repeat(400), description: "d".repeat(5000), fields: Array.from({ length: 30 }, () => ({ name: "n".repeat(300), value: "v".repeat(1500) })) })) });
  assert.ok((huge.embeds?.length ?? 0) <= 10);
  assert.ok(huge.embeds!.every((e) => (e.title?.length ?? 0) <= 256 && (e.description?.length ?? 0) <= 4096 && (e.fields?.length ?? 0) <= 25));
  const total = (m: typeof huge) => m.embeds!.reduce((s, e) => s + (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.fields ?? []).reduce((a, f) => a + f.name.length + f.value.length, 0), 0);
  assert.ok(total(huge) <= 6000, `埋め込み全体が6000文字以内: ${total(huge)}`);
  assert.deepEqual(huge.allowed_mentions, { parse: [] });

  // ── 署名の確認 ──
  const ping = signed({ type: 1 });
  assert.equal(verifyDiscordSignature({ publicKeyHex, signatureHex: ping.signature, timestamp: ping.timestamp, rawBody: ping.rawBody }), true);
  assert.equal(verifyDiscordSignature({ publicKeyHex, signatureHex: ping.signature, timestamp: ping.timestamp, rawBody: ping.rawBody + " " }), false, "本文が違えば不正");
  const otherKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  assert.equal(verifyDiscordSignature({ publicKeyHex: otherKey, signatureHex: ping.signature, timestamp: ping.timestamp, rawBody: ping.rawBody }), false, "別の鍵は不正");
  const old = signed({ type: 1 }, { timestamp: String(Math.floor(Date.now() / 1000) - 3600) });
  assert.equal(verifyDiscordSignature({ publicKeyHex, signatureHex: old.signature, timestamp: old.timestamp, rawBody: old.rawBody }), false, "古い呼び出しは不正");
  assert.equal(verifyDiscordSignature({ publicKeyHex, signatureHex: "zz", timestamp: ping.timestamp, rawBody: ping.rawBody }), false);
  assert.equal(verifyDiscordSignature({ publicKeyHex: "short", signatureHex: ping.signature, timestamp: ping.timestamp, rawBody: ping.rawBody }), false);

  // ── 受け口 ──
  const config = readDiscordConfig();
  const ask = (body: unknown, options?: { tamper?: boolean }) => {
    const s = signed(body, options);
    return handleInteraction({ rawBody: s.rawBody, signature: s.signature, timestamp: s.timestamp, config });
  };
  assert.deepEqual(ask({ type: 1 }).body, { type: 1 }, "PING には PONG");
  assert.equal(ask({ type: 1 }, { tamper: true }).status, 401, "署名が合わなければ401");
  assert.equal(handleInteraction({ rawBody: "{}", signature: null, timestamp: null, config }).status, 401);
  const command = (name: string, user = OWNER, guild = GUILD) => ({ type: 2, token: "tok", application_id: APP_ID, guild_id: guild, member: { user: { id: user } }, data: { name } });
  const ok = ask(command("status"));
  assert.equal((ok.body as { type: number }).type, 5, "許可した人のコマンドは、まず「処理中」を返す");
  assert.deepEqual(ok.work, { appId: APP_ID, token: "tok", command: "status" });
  assert.equal(ask(command("status", "999")).work, undefined, "他の人のコマンドは実行しない");
  assert.match(JSON.stringify(ask(command("status", "999")).body), /できません/);
  assert.equal(ask(command("status", OWNER, "888")).work, undefined, "他のサーバーのコマンドは実行しない");
  assert.equal(ask(command("unknown")).work, undefined, "未対応のコマンドは実行しない");
  assert.equal(ask({ type: 3, token: "t", member: { user: { id: OWNER } } }).work, undefined, "ボタンなどは、この段階では未対応");
  assert.deepEqual(COMMAND_DEFINITIONS.map((c) => c.name), ["status", "report", "pause", "resume", "ask", "mode", "help"]);
  assert.ok(COMMAND_DEFINITIONS.every((c) => /^[a-z0-9_-]{1,32}$/.test(c.name) && c.description.length <= 100));

  // ── 設定の確認 ──
  assert.deepEqual(describeDiscordConfig(config).missing, []);
  assert.equal(describeDiscordConfig(readDiscordConfig({ DISCORD_APP_ID: " \"123\" " })).commands, false);
  assert.equal(readDiscordConfig({ DISCORD_CHANNEL_REPORT: "1" }).alertChannel, "1", "アラートのチャンネル未設定なら、レポートと同じ");

  // ── 準備(データ) ──
  await prisma.opsNotification.deleteMany();
  await prisma.opsRun.deleteMany();
  await prisma.opsMetricDaily.deleteMany();
  await prisma.opsQueryDaily.deleteMany();
  await prisma.opsTrafficDaily.deleteMany();
  await prisma.opsSetting.deleteMany();
  await prisma.article.deleteMany({ where: { slug: "discord-test" } });
  const user = await prisma.user.upsert({ where: { email: "ops-test@example.com" }, update: {}, create: { email: "ops-test@example.com", passwordHash: "x", name: "テスト" } });
  const category = await prisma.category.upsert({ where: { slug: "ops-test" }, update: {}, create: { name: "テスト", slug: "ops-test" } });
  const article = await prisma.article.create({ data: { title: "製造業からIT転職する最初の一歩", slug: "discord-test", contentMarkdown: "x", status: "published", categoryId: category.id, authorId: user.id } });
  const today = jstTodayKey();
  const latest = addDays(today, -1);
  for (let i = 0; i < 14; i++) {
    const date = addDays(latest, -i);
    const recent = i < 7;
    await prisma.opsMetricDaily.create({
      data: { date, path: "/discord-test/", articleId: article.id, gscImpressions: 50, gscClicks: recent ? 4 : 2, gscPositionSum: 50 * 9, ga4Views: recent ? 20 : 10, ga4Sessions: 15, ga4Users: 12 },
    });
  }
  await prisma.opsQueryDaily.create({ data: { date: latest, path: "/discord-test/", query: "製造業 IT転職", articleId: article.id, impressions: 40, clicks: 1, position: 8.5 } });
  await prisma.opsTrafficDaily.create({ data: { date: latest, path: "/discord-test/", source: "google", medium: "organic", articleId: article.id, sessions: 9, views: 9 } });

  // ── 週次レポートの内容 ──
  const report = await loadOpsReport({ windowDays: 7 });
  assert.equal(report.site.current.clicks, 28);
  assert.equal(report.site.previous.clicks, 14);
  const { nearMiss } = { nearMiss: [{ query: "製造業 IT転職", articleId: article.id, title: article.title, slug: article.slug, impressions: 40, clicks: 1, position: 8.5 }] };
  const message = buildWeeklyReport({ report, nearMiss, siteUrl: "https://example.com", paused: false });
  const text = JSON.stringify(message);
  assert.match(text, /週次レポート/);
  assert.match(text, /\+100%/, "クリックが前週の2倍");
  assert.match(text, /https:\/\/example\.com\/discord-test\//, "記事へのリンク");
  assert.match(text, /惜しいクエリ/);
  assert.ok(message.flags === 4096, "通知音は鳴らさない");
  assert.ok(JSON.stringify(message.components).includes("/admin/ops/"));

  // ── 通知: 週1通・重複しない ──
  const now = new Date();
  const first = await sendWeeklyReportIfDue(now);
  assert.equal(first.status, "sent");
  assert.equal(posts().length, 1);
  const post = posts()[0];
  assert.equal(post.url, `https://discord.com/api/v10/channels/${REPORT_CHANNEL}/messages`);
  assert.equal(post.headers.Authorization, "Bot fake-bot-token");
  assert.ok(JSON.stringify(post.body).includes("週次レポート"));
  assert.equal((await sendWeeklyReportIfDue(now)).status, "duplicate", "同じ週は2通目を送らない");
  assert.equal(posts().length, 1);
  const nextWeek = new Date(now.getTime() + 7 * 24 * 3600e3);
  assert.equal((await sendWeeklyReportIfDue(nextWeek)).status, "sent", "翌週は送る");
  assert.equal(posts().length, 2);

  // ── 通知: 失敗の記録と再送 ──
  await prisma.opsNotification.deleteMany();
  discordFail = true;
  const failed = await sendWeeklyReportIfDue(now);
  assert.equal(failed.status, "failed");
  assert.match((failed as { error: string }).error, /Missing Access/);
  const row = await prisma.opsNotification.findUniqueOrThrow({ where: { key: `weekly-report:${isoWeekKey(today)}` } });
  assert.equal(row.ok, false);
  discordFail = false;
  assert.equal((await sendWeeklyReportIfDue(now)).status, "sent", "失敗した分は、次回また送る");
  assert.equal((await prisma.opsNotification.findUniqueOrThrow({ where: { key: row.key } })).ok, true);

  // ── 通知: アラートの重複防止・送り先 ──
  const before = posts().length;
  assert.equal((await sendAlertOnce("x:1", "テスト", "説明")).status, "sent");
  assert.equal((await sendAlertOnce("x:1", "テスト", "説明")).status, "duplicate");
  assert.equal(posts().length, before + 1);
  assert.ok(posts().at(-1)!.url.includes(ALERT_CHANNEL), "アラートはアラート用のチャンネルへ");
  assert.equal((await sendTestMessage()).status, "sent");
  assert.equal((await sendTestMessage()).status, "sent", "テストは何度でも送れる");
  const unconfigured = await sendOnce({ key: "k", kind: "test", channel: "report", message: {}, config: readDiscordConfig({}) });
  assert.equal(unconfigured.status, "skipped");

  // ── コマンド ──
  assert.match(JSON.stringify(await runCommand("help")), /\/pause/);
  const status0 = JSON.stringify(await runCommand("status"));
  assert.match(status0, /最新のデータ/);
  assert.match(status0, new RegExp(latest));
  assert.match(JSON.stringify(await runCommand("pause")), /一時停止しました/);
  assert.equal((await prisma.opsSetting.findUniqueOrThrow({ where: { id: "default" } })).paused, true);
  assert.match(JSON.stringify(await runCommand("status")), /一時停止中/);
  assert.match(JSON.stringify(await runCommand("report")), /一時停止中/, "レポートにも一時停止が出る");
  assert.match(JSON.stringify(await runCommand("resume")), /解除/);
  assert.equal((await prisma.opsSetting.findUniqueOrThrow({ where: { id: "default" } })).paused, false);
  const reportReply = await runCommand("report");
  assert.equal(reportReply.flags, 64, "/report の返信は本人にだけ見える");

  // ── 応答の書き換え(処理中 → 実際の内容) ──
  calls.length = 0;
  await completeDeferred({ appId: APP_ID, token: "tok123", command: "help" });
  const patch = discordCalls().at(-1)!;
  assert.equal(patch.method, "PATCH");
  assert.equal(patch.url, `https://discord.com/api/v10/webhooks/${APP_ID}/tok123/messages/@original`);
  assert.equal(patch.headers.Authorization, undefined, "応答の書き換えにボットのトークンは使わない");
  assert.match(JSON.stringify(patch.body), /使えるコマンド/);

  // ── 続きの起動(本番はバックグラウンド関数・ローカルは同じプロセス) ──
  let ranLocal = false;
  delete process.env.AI_JOB_MODE;
  await dispatchDeferred({ appId: APP_ID, token: "t", command: "help" }, { origin: "https://x.example", runLocal: (task) => { ranLocal = true; void task().catch(() => undefined); } });
  assert.equal(ranLocal, true);
  process.env.AI_JOB_MODE = "netlify";
  calls.length = 0;
  const work = { appId: APP_ID, token: "t2", command: "status" as const };
  await dispatchDeferred(work, { origin: "https://x.example", runLocal: () => assert.fail("本番では同じプロセスで実行しない") });
  const bg = calls.at(-1)!;
  assert.equal(bg.url, "https://x.example/.netlify/functions/ops-discord-background");
  assert.equal(bg.headers["x-ops-signature"], signDiscordWork(JSON.stringify(work)));
  delete process.env.AI_JOB_MODE;

  // ── コマンドの登録 ──
  calls.length = 0;
  await registerCommands(config, [...COMMAND_DEFINITIONS]);
  assert.equal(calls.at(-1)!.method, "PUT");
  assert.equal(calls.at(-1)!.url, `https://discord.com/api/v10/applications/${APP_ID}/guilds/${GUILD}/commands`);
  assert.equal((calls.at(-1)!.body as unknown[]).length, 7);

  // ── 取り込み後の通知(取り込みの流れの中で) ──
  process.env.GSC_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: "t@example.iam.gserviceaccount.com", private_key: googleKeys.privateKey });
  process.env.GSC_SITE_URL = "sc-domain:example.com";
  process.env.GA4_PROPERTY_ID = "123456789";
  await prisma.opsNotification.deleteMany();
  calls.length = 0;
  googleMode = "error"; // 両方失敗 → 実行は失敗 → アラート(同じ日は1通だけ)
  for (let i = 0; i < 2; i++) {
    const run = await createCollectRun({ days: 7, trigger: "manual" });
    await executeCollectRun(run.id);
    assert.equal((await prisma.opsRun.findUniqueOrThrow({ where: { id: run.id } })).status, "error");
  }
  const alerts = posts().filter((c) => JSON.stringify(c.body).includes("取り込みに失敗しました"));
  assert.equal(alerts.length, 1, "失敗のアラートは、同じ日に1通だけ");
  assert.equal(posts().filter((c) => JSON.stringify(c.body).includes("週次レポート")).length, 0, "失敗した日は週次レポートを送らない");

  googleMode = "ok"; // 成功(0件) → 週次レポートが届く
  calls.length = 0;
  const okRun = await createCollectRun({ days: 7, trigger: "schedule" });
  await executeCollectRun(okRun.id);
  assert.equal((await prisma.opsRun.findUniqueOrThrow({ where: { id: okRun.id } })).status, "done");
  assert.equal(posts().filter((c) => JSON.stringify(c.body).includes("週次レポート")).length, 1, "取り込みの完了後に、週次レポートが届く");
  const okRun2 = await createCollectRun({ days: 7, trigger: "schedule" });
  await executeCollectRun(okRun2.id);
  assert.equal(posts().filter((c) => JSON.stringify(c.body).includes("週次レポート")).length, 1, "同じ週に2通目は届かない");

  // 古いデータだけ → 「更新が止まっている」アラート
  await prisma.opsMetricDaily.deleteMany();
  await prisma.opsMetricDaily.create({ data: { date: addDays(today, -10), path: "/", gscImpressions: 1 } });
  await prisma.opsNotification.deleteMany();
  calls.length = 0;
  const staleRun = await createCollectRun({ days: 7, trigger: "schedule" });
  await executeCollectRun(staleRun.id);
  assert.ok(posts().some((c) => JSON.stringify(c.body).includes("データの更新が止まっています")), "更新停止のアラート");

  // Discord未設定なら、何も送らず、取り込みも失敗しない
  for (const key of Object.keys(process.env)) if (key.startsWith("DISCORD_")) delete process.env[key];
  calls.length = 0;
  const quietRun = await createCollectRun({ days: 7, trigger: "manual" });
  await executeCollectRun(quietRun.id);
  assert.equal(discordCalls().length, 0);
  assert.equal((await prisma.opsRun.findUniqueOrThrow({ where: { id: quietRun.id } })).status, "done");

  console.log("すべての確認に成功しました。");
  await prisma.article.delete({ where: { id: article.id } });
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

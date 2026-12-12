/**
 * 運用の取り込み(Search Console・GA4 → DB)の動作確認。Googleのサーバーは本物を呼ばず、fetch を差し替えた偽の応答で動かす。
 * 必ず「使い捨てのローカルDB」で実行すること(共有DB・本番DBには書き込まない。localhost 以外のDBなら実行を拒否する)。
 *
 *   npx prisma dev --name opstest --detach          # 使い捨てのPostgres(表示される postgres:// のURLを使う)
 *   DIRECT_URL=<URL> DATABASE_URL=<URL> npx prisma migrate deploy
 *   DATABASE_URL=<URL> npx tsx --conditions=react-server scripts/verify-ops-collect.ts
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

const dbUrl = process.env.DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\/[^/]*@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl)) {
  console.error("DATABASE_URL が localhost のDBではないため、実行を中止しました(本番・共有DBを守るため)。");
  process.exit(1);
}

// 偽の認証情報(署名できる形のRSA鍵)と設定
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
process.env.GSC_SERVICE_ACCOUNT_JSON = JSON.stringify({ client_email: "test@example.iam.gserviceaccount.com", private_key: privateKey });
process.env.GSC_SITE_URL = "sc-domain:example.com";
process.env.GA4_PROPERTY_ID = "properties/123456789";
process.env.NEXT_PUBLIC_SITE_URL = "https://example.com";
process.env.AUTH_SECRET = "test-secret";

const realFetch = globalThis.fetch;
const calls: { url: string; body?: Record<string, unknown> }[] = [];
let gscMode: "normal" | "error" | "paged" = "normal";
let ga4Mode: "normal" | "error" = "normal";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const isJson = typeof init?.body === "string" && init.body.startsWith("{");
  const body = isJson ? (JSON.parse(String(init?.body)) as Record<string, unknown>) : undefined;
  calls.push({ url, body });
  if (url.startsWith("https://oauth2.googleapis.com/token")) return jsonResponse({ access_token: "fake-token" });
  if (url.includes("/searchAnalytics/query")) {
    const data = gscResponse(body ?? {});
    return jsonResponse(data, "error" in data ? 403 : 200);
  }
  if (url.includes(":runReport")) {
    const data = ga4Response(body ?? {});
    return jsonResponse(data, "error" in data ? 403 : 200);
  }
  throw new Error(`想定外のfetch: ${url}`);
}) as typeof fetch;

let DAY1 = "";
let DAY2 = "";

function gscResponse(body: Record<string, unknown>) {
  if (gscMode === "error") return { error: { message: "User does not have sufficient permission" } };
  const dimensions = body.dimensions as string[];
  const startRow = Number(body.startRow ?? 0);
  const encoded = "https://example.com/%e3%82%a2%e3%83%83%e3%83%97/"; // 日本語スラッグ(小文字の%エンコード)
  const wwwEncoded = "https://www.example.com/%E3%82%A2%E3%83%83%E3%83%97/"; // wwwあり・大文字の%エンコード(同じ記事)
  const top = "https://example.com/";
  if (gscMode === "paged" && dimensions.length === 2) {
    // 25,000行を超える場合のページ送り: 1回目は満杯、2回目は残り
    if (startRow === 0) return { rows: Array.from({ length: 25000 }, (_, i) => ({ keys: [DAY1, `https://example.com/p${i}/`], clicks: 1, impressions: 2, position: 5 })) };
    return { rows: [{ keys: [DAY1, "https://example.com/last/"], clicks: 1, impressions: 2, position: 5 }] };
  }
  if (dimensions.length === 2) {
    return {
      rows: [
        { keys: [DAY1, encoded], clicks: 4, impressions: 100, position: 8 },
        { keys: [DAY1, wwwEncoded], clicks: 1, impressions: 100, position: 12 },
        { keys: [DAY2, encoded], clicks: 6, impressions: 50, position: 6 },
        { keys: [DAY1, top], clicks: 2, impressions: 40, position: 3 },
        { keys: [DAY1, "https://example.com/page-not-article/"], clicks: 0, impressions: 5, position: 30 },
      ],
    };
  }
  if (gscMode === "paged") return { rows: [] };
  return {
    rows: [
      { keys: [DAY1, encoded, "アップ 転職"], clicks: 3, impressions: 60, position: 7 },
      { keys: [DAY1, wwwEncoded, "アップ 転職"], clicks: 1, impressions: 60, position: 9 },
      { keys: [DAY2, encoded, "製造業 IT"], clicks: 6, impressions: 50, position: 6 },
    ],
  };
}

function ga4Response(body: Record<string, unknown>) {
  if (ga4Mode === "error") return { error: { message: "Google Analytics Data API has not been used in project" } };
  const dims = (body.dimensions as { name: string }[]).map((d) => d.name);
  const d1 = DAY1.replaceAll("-", "");
  const d2 = DAY2.replaceAll("-", "");
  const slugPath = "/%E3%82%A2%E3%83%83%E3%83%97/";
  if (dims.length === 2) {
    return {
      rows: [
        { dimensionValues: [{ value: d1 }, { value: slugPath }], metricValues: [{ value: "30" }, { value: "20" }, { value: "25" }, { value: "600" }] },
        // ?utm_source 付きは同じパスに足し合わされる
        { dimensionValues: [{ value: d1 }, { value: `${slugPath}?utm_source=x` }], metricValues: [{ value: "5" }, { value: "4" }, { value: "4" }, { value: "50" }] },
        { dimensionValues: [{ value: d2 }, { value: slugPath }], metricValues: [{ value: "10" }, { value: "8" }, { value: "9" }, { value: "100" }] },
        { dimensionValues: [{ value: d1 }, { value: "/" }], metricValues: [{ value: "12" }, { value: "10" }, { value: "10" }, { value: "90" }] },
        { dimensionValues: [{ value: "(other)" }, { value: "/" }], metricValues: [{ value: "1" }, { value: "1" }, { value: "1" }, { value: "1" }] },
      ],
    };
  }
  return {
    rows: [
      { dimensionValues: [{ value: d1 }, { value: slugPath }, { value: "google" }, { value: "organic" }], metricValues: [{ value: "20" }, { value: "24" }] },
      { dimensionValues: [{ value: d1 }, { value: `${slugPath}?utm_source=x` }, { value: "t.co" }, { value: "referral" }], metricValues: [{ value: "4" }, { value: "5" }] },
      { dimensionValues: [{ value: d2 }, { value: slugPath }, { value: "(direct)" }, { value: "(none)" }], metricValues: [{ value: "9" }, { value: "10" }] },
    ],
  };
}

async function main() {
  const { prisma } = await import("../src/lib/prisma");
  const { collectRange, addDays } = await import("../src/lib/ops/dates");
  const { createCollectRun, executeCollectRun, startDailyCollectIfDue, RunAlreadyActiveError } = await import("../src/lib/ops/collect");
  const { loadOpsReport, classifyTraffic } = await import("../src/lib/ops/report");
  const { normalizePagePath } = await import("../src/lib/ops/paths");
  const { readGa4PropertyId } = await import("../src/lib/ops/sources");

  const range = collectRange(7);
  DAY2 = range.end;
  DAY1 = addDays(range.end, -1);

  // ── 純粋関数 ──
  assert.equal(normalizePagePath("https://www.example.com/%E3%82%A2%E3%83%83%E3%83%97/"), "/アップ/");
  assert.equal(normalizePagePath("/%e3%82%a2%e3%83%83%e3%83%97?utm_source=x#top"), "/アップ/");
  assert.equal(normalizePagePath("/"), "/");
  assert.equal(normalizePagePath("(not set)"), null);
  assert.equal(readGa4PropertyId({ GA4_PROPERTY_ID: " 'properties/123456789' " }), "123456789");
  assert.equal(readGa4PropertyId({ GA4_PROPERTY_ID: "G-ABC" }), null);
  assert.equal(classifyTraffic("google", "organic"), "検索(Googleなど)");
  assert.equal(classifyTraffic("t.co", "referral"), "X");
  assert.equal(classifyTraffic("l.instagram.com", "referral"), "Instagram");
  assert.equal(classifyTraffic("(direct)", "(none)"), "直接・ブックマーク");

  // ── 準備(記事データ) ──
  await prisma.opsRun.deleteMany();
  await prisma.opsMetricDaily.deleteMany();
  await prisma.opsQueryDaily.deleteMany();
  await prisma.opsTrafficDaily.deleteMany();
  await prisma.article.deleteMany({ where: { slug: { in: ["アップ"] } } });
  const user = await prisma.user.upsert({ where: { email: "ops-test@example.com" }, update: {}, create: { email: "ops-test@example.com", passwordHash: "x", name: "テスト" } });
  const category = await prisma.category.upsert({ where: { slug: "ops-test" }, update: {}, create: { name: "テスト", slug: "ops-test" } });
  const article = await prisma.article.create({
    data: { title: "アップ記事", slug: "アップ", contentMarkdown: "x", status: "published", categoryId: category.id, authorId: user.id },
  });

  // ── 1. 通常の取り込み ──
  const run1 = await createCollectRun({ days: 7, trigger: "manual" });
  await assert.rejects(() => createCollectRun({ days: 7, trigger: "manual" }), RunAlreadyActiveError, "実行中は2つ目を始められない");
  await executeCollectRun(run1.id);
  const done1 = await prisma.opsRun.findUniqueOrThrow({ where: { id: run1.id } });
  assert.equal(done1.status, "done", JSON.stringify(done1));
  const result1 = done1.result as { gsc: { status: string; counts: Record<string, number> }; ga4: { status: string; counts: Record<string, number> } };
  assert.equal(result1.gsc.status, "ok");
  assert.equal(result1.ga4.status, "ok");

  const metrics = await prisma.opsMetricDaily.findMany({ orderBy: [{ date: "asc" }, { path: "asc" }] });
  const upD1 = metrics.find((m) => m.date === DAY1 && m.path === "/アップ/");
  assert.ok(upD1, "日本語スラッグの記事の行がある(wwwの有無・%エンコードの大小が、同じパスにまとまる)");
  assert.equal(upD1.articleId, article.id, "パスから記事IDが引ける");
  assert.equal(upD1.gscImpressions, 200);
  assert.equal(upD1.gscClicks, 5);
  assert.equal(upD1.gscPositionSum, 8 * 100 + 12 * 100, "順位×表示回数の合計");
  assert.equal(upD1.ga4Views, 35, "?utm 付きが同じパスに足される");
  assert.equal(upD1.ga4Sessions, 29);
  assert.equal(upD1.ga4EngagedSec, 650);
  const top = metrics.find((m) => m.date === DAY1 && m.path === "/");
  assert.equal(top?.articleId, null, "トップページは記事に紐づかない");
  assert.equal(top?.gscClicks, 2);
  assert.equal(top?.ga4Views, 12);
  assert.ok(!metrics.some((m) => m.date.startsWith("(")), "(other) の日付行は取り込まない");

  const queries = await prisma.opsQueryDaily.findMany();
  const q1 = queries.find((q) => q.date === DAY1 && q.query === "アップ 転職");
  assert.equal(q1?.impressions, 120);
  assert.equal(q1?.clicks, 4);
  assert.equal(q1?.articleId, article.id);
  assert.ok(Math.abs((q1?.position ?? 0) - 8) < 1e-9, "表示回数で重みづけした順位(7と9の平均=8)");

  const traffic = await prisma.opsTrafficDaily.findMany();
  assert.equal(traffic.length, 3);
  assert.equal(traffic.find((t) => t.source === "t.co")?.sessions, 4);

  // ── 2. 同じ期間を再取り込みしても件数も値も変わらない(冪等) ──
  const before = { m: metrics.length, q: queries.length, t: traffic.length };
  const run2 = await createCollectRun({ days: 7, trigger: "manual" });
  await executeCollectRun(run2.id);
  assert.equal((await prisma.opsRun.findUniqueOrThrow({ where: { id: run2.id } })).status, "done");
  assert.deepEqual(
    { m: await prisma.opsMetricDaily.count(), q: await prisma.opsQueryDaily.count(), t: await prisma.opsTrafficDaily.count() },
    before
  );

  // ── 3. GA4だけ失敗しても、Search Consoleの数字は取り込まれ、GA4の列は消えない ──
  await prisma.opsMetricDaily.updateMany({ data: { gscClicks: 999 } });
  ga4Mode = "error";
  const run3 = await createCollectRun({ days: 7, trigger: "manual" });
  await executeCollectRun(run3.id);
  const done3 = await prisma.opsRun.findUniqueOrThrow({ where: { id: run3.id } });
  assert.equal(done3.status, "done", "片方が成功していれば、実行は完了");
  assert.equal((done3.result as { ga4: { status: string } }).ga4.status, "error");
  const after3 = await prisma.opsMetricDaily.findUniqueOrThrow({ where: { date_path: { date: DAY1, path: "/アップ/" } } });
  assert.equal(after3.gscClicks, 5, "Search Consoleの値は取り直した値で上書きされる");
  assert.equal(after3.ga4Views, 35, "GA4の列は、取得に失敗しても消えない");
  ga4Mode = "normal";

  // ── 4. 両方失敗 → 実行は失敗として記録される ──
  gscMode = "error";
  ga4Mode = "error";
  const run4 = await createCollectRun({ days: 7, trigger: "manual" });
  await executeCollectRun(run4.id);
  const done4 = await prisma.opsRun.findUniqueOrThrow({ where: { id: run4.id } });
  assert.equal(done4.status, "error");
  assert.ok(done4.errorMessage?.includes("Search Console"), done4.errorMessage ?? "");
  gscMode = "normal";
  ga4Mode = "normal";

  // ── 5. 認証情報が無い → スキップ(失敗にはしない) ──
  const savedGsc = process.env.GSC_SERVICE_ACCOUNT_JSON;
  delete process.env.GSC_SERVICE_ACCOUNT_JSON;
  const run5 = await createCollectRun({ days: 7, trigger: "manual" });
  await executeCollectRun(run5.id);
  const done5 = await prisma.opsRun.findUniqueOrThrow({ where: { id: run5.id } });
  assert.equal(done5.status, "done");
  assert.equal((done5.result as { gsc: { status: string } }).gsc.status, "skipped");
  process.env.GSC_SERVICE_ACCOUNT_JSON = savedGsc;

  // ── 6. ページ送り(25,000行を超える) ──
  gscMode = "paged";
  calls.length = 0;
  const run6 = await createCollectRun({ days: 7, trigger: "manual" });
  await executeCollectRun(run6.id);
  const done6 = await prisma.opsRun.findUniqueOrThrow({ where: { id: run6.id } });
  assert.equal(done6.status, "done", JSON.stringify(done6));
  assert.equal((done6.result as { gsc: { counts: { pages: number } } }).gsc.counts.pages, 25001);
  assert.equal(await prisma.opsMetricDaily.count({ where: { date: DAY1, path: { startsWith: "/p" } } }) >= 25000, true);
  gscMode = "normal";
  await prisma.opsMetricDaily.deleteMany({ where: { path: { startsWith: "/p" } } });
  await prisma.opsMetricDaily.deleteMany({ where: { path: "/last/" } });

  // ── 7. 画面用の集計 ──
  await prisma.opsRun.deleteMany();
  const report = await loadOpsReport();
  assert.equal(report.latest, DAY2);
  assert.equal(report.currentRange?.end, DAY2);
  assert.ok(report.articles.some((a) => a.articleId === article.id && a.current.clicks === 11), JSON.stringify(report.articles));
  assert.equal(report.site.current.clicks, 13, "サイト全体 = 記事 11 + トップ 2");
  assert.ok(report.traffic.some((t) => t.label === "X" && t.sessions === 4));
  assert.ok(report.queries.length >= 2);
  assert.equal(report.daily.length, 28);

  // ── 8. 日次の自動開始: 時刻前は動かない / 1日1回だけ ──
  const todayJstAt = (hour: number) => new Date(`${new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10)}T${String(hour).padStart(2, "0")}:00:00+09:00`);
  assert.equal(await startDailyCollectIfDue(todayJstAt(6)), null, "午前7時前は始めない");
  const first = await startDailyCollectIfDue(todayJstAt(7));
  assert.ok(first, "午前7時以降で、今日の分が無ければ始める");
  assert.equal(await startDailyCollectIfDue(todayJstAt(8)), null, "実行中は重ねて始めない");
  await executeCollectRun(first.runId);
  assert.equal(await startDailyCollectIfDue(todayJstAt(9)), null, "今日の分が終わっていれば始めない");

  console.log("すべての確認に成功しました。");
  // KEEP_DATA=1 のときは、画面の確認用にデータを残す
  if (process.env.KEEP_DATA !== "1") await prisma.article.delete({ where: { id: article.id } });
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

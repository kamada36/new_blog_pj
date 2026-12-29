/**
 * SEO診断(インデックス確認・競合/機会の検出・リライトの効果測定)の動作確認。DB・外部APIには触れない(通信は偽物に差し替える)。
 *
 *   npx tsx scripts/verify-seo-audit.ts
 */
import assert from "node:assert/strict";
import { classifyIndexStatus, inspectUrl, inspectUrls, articleInspectionUrl } from "../src/lib/seo/audit/inspect";
import { coverageRatio, findCannibalization, findQueryOpportunities, queryTokens, recommendAction } from "../src/lib/seo/audit/rules";
import { effectiveRewrites, groupDaily, measureRewrite, type DailyMetric } from "../src/lib/seo/audit/rewriteEffect";
import { addDays } from "../src/lib/ops/dates";

let passed = 0;
function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  return (async () => fn())().then(
    () => {
      passed++;
      console.log(`  ok  ${name}`);
    },
    (error) => {
      console.error(`  NG  ${name}\n      ${error instanceof Error ? error.message : error}`);
      process.exitCode = 1;
    }
  );
}

const URL1 = "https://example.com/a/";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function main() {
  console.log("インデックス状況の分類");
  await check("登録済み", () => {
    assert.equal(classifyIndexStatus({ verdict: "PASS", coverageState: "Submitted and indexed" }, URL1), "indexed");
    assert.equal(classifyIndexStatus({ verdict: "PASS", coverageState: "Indexed, not submitted in sitemap" }, URL1), "indexed");
  });
  await check("未登録の各パターン", () => {
    assert.equal(classifyIndexStatus({ verdict: "NEUTRAL", coverageState: "URL is unknown to Google" }, URL1), "unknown");
    assert.equal(classifyIndexStatus({ verdict: "NEUTRAL", coverageState: "Discovered - currently not indexed" }, URL1), "discovered_not_indexed");
    assert.equal(classifyIndexStatus({ verdict: "NEUTRAL", coverageState: "Crawled - currently not indexed" }, URL1), "crawled_not_indexed");
    assert.equal(classifyIndexStatus({ verdict: "NEUTRAL", coverageState: "Duplicate, Google chose different canonical than user" }, URL1), "other_canonical");
    assert.equal(classifyIndexStatus({ verdict: "FAIL", coverageState: "Excluded by ‘noindex’ tag", indexingState: "BLOCKED_BY_META_TAG" }, URL1), "blocked");
    assert.equal(classifyIndexStatus({ verdict: "FAIL", coverageState: "Blocked by robots.txt", robotsTxtState: "DISALLOWED" }, URL1), "blocked");
    assert.equal(classifyIndexStatus({ verdict: "FAIL", coverageState: "Not found (404)" }, URL1), "fetch_problem");
    assert.equal(classifyIndexStatus({ verdict: "NEUTRAL", coverageState: "Page with redirect" }, URL1), "fetch_problem");
    assert.equal(classifyIndexStatus(undefined, URL1), "failed");
  });
  await check("登録済みでも、Googleが別のURLを正規とすれば other_canonical", () => {
    assert.equal(
      classifyIndexStatus({ verdict: "PASS", coverageState: "Indexed", googleCanonical: "https://example.com/other/", userCanonical: "https://example.com/a/" }, URL1),
      "other_canonical"
    );
    // 末尾スラッシュ・%エンコードの違いだけなら、同じURL
    assert.equal(
      classifyIndexStatus({ verdict: "PASS", coverageState: "Indexed", googleCanonical: "https://example.com/a", userCanonical: "https://example.com/a/" }, URL1),
      "indexed"
    );
  });

  console.log("URL検査APIの呼び出し(通信は偽物)");
  await check("成功: 結果を分類して返す", async () => {
    let body = "";
    const result = await inspectUrl("tok", "sc-domain:example.com", URL1, {
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        body = String(init?.body);
        assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer tok");
        return jsonResponse({ inspectionResult: { indexStatusResult: { verdict: "PASS", coverageState: "Submitted and indexed", lastCrawlTime: "2026-12-01T00:00:00Z" } } });
      }) as typeof fetch,
    });
    assert.equal(result.category, "indexed");
    assert.equal(result.lastCrawlTime, "2026-12-01T00:00:00Z");
    assert.deepEqual(JSON.parse(body), { inspectionUrl: URL1, siteUrl: "sc-domain:example.com" });
  });
  await check("429は待って再試行し、成功すれば結果を返す", async () => {
    let calls = 0;
    const waits: number[] = [];
    const result = await inspectUrl("tok", "s", URL1, {
      sleep: async (ms) => void waits.push(ms),
      fetchImpl: (async () => {
        calls++;
        return calls < 3 ? jsonResponse({ error: { message: "quota" } }, 429) : jsonResponse({ inspectionResult: { indexStatusResult: { verdict: "PASS", coverageState: "Indexed" } } });
      }) as typeof fetch,
    });
    assert.equal(calls, 3);
    assert.equal(waits.length, 2);
    assert.equal(result.category, "indexed");
  });
  await check("403(権限なし)は再試行せず、理由つきの failed", async () => {
    let calls = 0;
    const result = await inspectUrl("tok", "s", URL1, {
      fetchImpl: (async () => {
        calls++;
        return jsonResponse({ error: { message: "User does not have sufficient permission for site" } }, 403);
      }) as typeof fetch,
    });
    assert.equal(calls, 1);
    assert.equal(result.category, "failed");
    assert.match(result.error ?? "", /sufficient permission/);
  });
  await check("通信エラーは例外にせず failed", async () => {
    const result = await inspectUrl("tok", "s", URL1, {
      sleep: async () => {},
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as typeof fetch,
    });
    assert.equal(result.category, "failed");
    assert.match(result.error ?? "", /network down/);
  });
  await check("認証情報が無ければスキップ(例外にしない)", async () => {
    const saved = { json: process.env.GSC_SERVICE_ACCOUNT_JSON, email: process.env.GSC_CLIENT_EMAIL, key: process.env.GSC_PRIVATE_KEY };
    delete process.env.GSC_SERVICE_ACCOUNT_JSON;
    delete process.env.GSC_CLIENT_EMAIL;
    delete process.env.GSC_PRIVATE_KEY;
    try {
      const batch = await inspectUrls([URL1]);
      assert.equal(batch.status, "skipped");
      assert.equal(batch.results.length, 0);
    } finally {
      if (saved.json !== undefined) process.env.GSC_SERVICE_ACCOUNT_JSON = saved.json;
      if (saved.email !== undefined) process.env.GSC_CLIENT_EMAIL = saved.email;
      if (saved.key !== undefined) process.env.GSC_PRIVATE_KEY = saved.key;
    }
  });
  await check("検査するURLは、サイトのURL+記事のパス", () => {
    assert.equal(articleInspectionUrl("my-post", "https://example.com/"), "https://example.com/my-post/");
    assert.equal(articleInspectionUrl("my-post", undefined), null);
    // %エンコードは大文字(Googleの記録と同じ形)。小文字だと、登録済みの記事が「未認識」と出てしまう
    assert.equal(articleInspectionUrl("日本語", "https://example.com"), "https://example.com/%E6%97%A5%E6%9C%AC%E8%AA%9E/");
  });

  console.log("競合・機会の検出");
  const row = (query: string, path: string, impressions: number, position: number, clicks = 0) => ({ query, path, impressions, clicks, positionSum: position * impressions });
  await check("同じクエリで複数ページが表示されていれば競合。偶然の1回表示は除く", () => {
    const groups = findCannibalization([
      row("dmm ai camp 評判", "/a/", 6, 12),
      row("dmm ai camp 評判", "/b/", 4, 18),
      row("転職 面接", "/a/", 20, 5),
      row("転職 面接", "/c/", 1, 40), // 2番手の割合が小さい
      row("単独クエリ", "/a/", 9, 7),
    ]);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].query, "dmm ai camp 評判");
    assert.equal(groups[0].totalImpressions, 10);
    assert.deepEqual(groups[0].pages.map((p) => p.path), ["/a/", "/b/"]);
    assert.equal(groups[0].pages[0].position, 12);
  });
  await check("クエリの単語分割とカバー率", () => {
    assert.deepEqual(queryTokens("ウズウズIT 評判").sort(), ["it", "ウズウズ", "評判"].sort());
    assert.equal(coverageRatio("ウズウズIT 評判", "ウズウズITの評判と口コミ"), 1);
    assert.ok(coverageRatio("製造業 転職 未経験", "ITエンジニアへの転職") < 0.6);
  });
  await check("機会: 見出しに無い話題 / 惜しい順位 / 上位は対象外", () => {
    const opportunities = findQueryOpportunities(
      [row("製造業 未経験 IT", "/a/", 8, 14), row("ウズウズIT 評判", "/b/", 5, 9), row("ウズウズIT 口コミ", "/b/", 5, 2), row("まれなクエリ", "/a/", 1, 30)],
      [
        { path: "/a/", text: "転職エージェントの選び方" },
        { path: "/b/", text: "ウズウズIT 評判 口コミ" },
      ]
    );
    assert.deepEqual(opportunities.map((o) => [o.query, o.kind]), [
      ["製造業 未経験 IT", "title_gap"],
      ["ウズウズIT 評判", "near_miss"],
    ]);
  });

  console.log("次にやること");
  const base = { impressions90: 0, clicks90: 0, position90: null, cannibalCount: 0 };
  await check("インデックス未確認で表示0 → 先に確認", () => assert.equal(recommendAction(base).kind, "check_index"));
  await check("Google未認識 → リライトより先に登録(rewrite=false)", () => {
    const r = recommendAction({ ...base, index: "unknown" });
    assert.equal(r.kind, "fix_unknown");
    assert.equal(r.rewrite, false);
  });
  await check("巡回済み・未登録 → リライトが有効(rewrite=true)", () => assert.equal(recommendAction({ ...base, index: "crawled_not_indexed" }).rewrite, true));
  await check("登録済みで表示0 → 内部リンク・キーワード見直し", () => assert.equal(recommendAction({ ...base, index: "indexed" }).kind, "build_links"));
  await check("惜しい順位 → SEOリライト。リライト直後は様子見", () => {
    const s = { impressions90: 20, clicks90: 0, position90: 11, cannibalCount: 0, index: "indexed" as const };
    assert.equal(recommendAction(s).kind, "rewrite_near_miss");
    assert.equal(recommendAction({ ...s, recentlyRewritten: true }).kind, "keep");
  });
  await check("競合があれば、順位より先に整理", () => assert.equal(recommendAction({ impressions90: 20, clicks90: 0, position90: 11, cannibalCount: 2 }).kind, "merge_cannibal"));
  await check("表示の割にクリックが少ない → タイトル・メタ", () => assert.equal(recommendAction({ impressions90: 200, clicks90: 0, position90: 3, cannibalCount: 0 }).kind, "improve_ctr"));
  await check("優先度の並び: 登録問題 > 競合 > 惜しい順位 > 表示0", () => {
    const p = (s: Parameters<typeof recommendAction>[0]) => recommendAction(s).priority;
    assert.ok(p({ ...base, index: "unknown" }) > p({ impressions90: 20, clicks90: 0, position90: 11, cannibalCount: 1 }));
    assert.ok(p({ impressions90: 20, clicks90: 0, position90: 11, cannibalCount: 1 }) > p({ impressions90: 20, clicks90: 0, position90: 11, cannibalCount: 0 }));
    assert.ok(p({ impressions90: 20, clicks90: 0, position90: 11, cannibalCount: 0 }) > p(base));
  });

  console.log("リライトの効果測定");
  const key = (d: Date) => d.toISOString().slice(0, 10);
  await check("履歴から、有効なリライトだけを拾う(元に戻した・失敗は除く)", () => {
    const at = (s: string) => new Date(`${s}T03:00:00Z`);
    const map = effectiveRewrites(
      [
        { articleId: "a", status: "success", createdAt: at("2026-10-01") },
        { articleId: "a", status: "success", createdAt: at("2026-11-01") },
        { articleId: "b", status: "success", createdAt: at("2026-10-05") },
        { articleId: "b", status: "reverted", createdAt: at("2026-10-06") },
        { articleId: "c", status: "failed", createdAt: at("2026-10-07") },
      ],
      key
    );
    assert.deepEqual([...map.keys()], ["a"]);
    assert.deepEqual(map.get("a"), { appliedDate: "2026-11-01", earlier: ["2026-10-01"] });
  });

  const days = (from: string, n: number) => Array.from({ length: n }, (_, i) => addDays(from, i));
  const series = (articleId: string, from: string, n: number, impressions: number): DailyMetric[] =>
    days(from, n).map((date) => ({ articleId, date, impressions, clicks: 0, positionSum: impressions * 12 }));
  // 2026-10-01〜2026-12-28 の日次データ。a は 11/01 にリライト(前は1日1回、後は1日3回)。対照 z は一定(2回/日)
  const daily = [...series("a", "2026-10-01", 31, 1), ...series("a", "2026-11-01", 58, 3), ...series("z", "2026-10-01", 89, 2)];
  const input = { articleId: "a", appliedDate: "2026-11-01", byArticle: groupDaily(daily), touched: new Set(["a"]), latest: "2026-12-28", earliest: "2026-10-01", otherChangeDates: [] };
  await check("28日以上たてば確定。対照が一定なら、表示3倍は『改善』", () => {
    const e = measureRewrite(input);
    assert.equal(e.state, "final");
    assert.equal(e.verdict, "improved");
    assert.equal(e.windowDays, 28);
    assert.equal(e.before?.impressions, 28);
    assert.equal(e.after?.impressions, 84);
    assert.equal(e.adjustedRatio, 3);
    assert.equal(e.confounded, null);
  });
  await check("サイト全体が同じだけ増えていたら、補正して『変化なし』", () => {
    const grown = [...series("a", "2026-10-01", 31, 1), ...series("a", "2026-11-01", 58, 3), ...series("z", "2026-10-01", 31, 2), ...series("z", "2026-11-01", 58, 6)];
    const e = measureRewrite({ ...input, byArticle: groupDaily(grown) });
    assert.equal(e.verdict, "flat");
  });
  await check("14日未満は測定待ち、同じ期間の別の変更は注記", () => {
    assert.equal(measureRewrite({ ...input, latest: "2026-11-10" }).state, "waiting");
    assert.ok(measureRewrite({ ...input, otherChangeDates: ["2026-11-10"] }).confounded);
  });
  await check("リライト前のデータが無ければ測定不能。表示が少なすぎれば判断しない", () => {
    assert.equal(measureRewrite({ ...input, appliedDate: "2026-10-05" }).state, "unavailable");
    const tiny = [...series("a", "2026-10-01", 31, 0), ...series("a", "2026-11-01", 58, 0), ...series("z", "2026-10-01", 89, 2)];
    assert.equal(measureRewrite({ ...input, byArticle: groupDaily(tiny) }).verdict, "unclear");
  });

  console.log(`\n${passed} 件OK${process.exitCode ? "(失敗あり)" : ""}`);
}

main();

// GAS(gas/gasコード.js)のサイト連携部分を、Google側の部品(スプレッドシート・UrlFetchApp など)を
// 模したスタブの上で動かして確認する。実際のサイト・X・Threadsには、通信しない。
//   実行: node scripts/verify-gas-site-sync.mjs
import fs from "node:fs";
import vm from "node:vm";
import crypto from "node:crypto";
import assert from "node:assert/strict";

const source = fs.readFileSync(new URL("../gas/gasコード.js", import.meta.url), "utf8");

// ---- スタブ ----
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = ""; rows.push(row); row = [];
    } else field += ch;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function formatDate(date, tz, pattern) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(date).map((p) => [p.type, p.value])
  );
  return pattern.replace("yyyy", parts.year).replace("MM", parts.month).replace("dd", parts.day).replace("HH", parts.hour).replace("mm", parts.minute).replace("ss", parts.second);
}

function colIndex(letters) { return [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0); }

class FakeSheet {
  constructor(rows = [], maxColumns = 20) { this.rows = rows; this.maxColumns = maxColumns; }
  grid(r, c) { while (this.rows.length < r) this.rows.push([]); const row = this.rows[r - 1]; while (row.length < c) row.push(""); return row; }
  getLastRow() { return this.rows.length; }
  getMaxColumns() { return this.maxColumns; }
  insertColumnsAfter(_after, n) { this.maxColumns += n; }
  appendRow(values) { this.rows.push(values); }
  getDataRange() { return this.range(1, 1, this.rows.length, Math.max(...this.rows.map((r) => r.length), 1)); }
  getRange(a, b, c, d) {
    if (typeof a === "string") {
      const m = a.match(/^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/);
      const c1 = colIndex(m[1]); const r1 = Number(m[2]);
      const c2 = m[3] ? colIndex(m[3]) : c1; const r2 = m[4] ? Number(m[4]) : r1;
      return this.range(r1, c1, r2 - r1 + 1, c2 - c1 + 1);
    }
    return this.range(a, b, c ?? 1, d ?? 1);
  }
  range(r, c, nr, nc) {
    const read = () => { const out = []; for (let i = 0; i < nr; i++) { const row = []; for (let j = 0; j < nc; j++) row.push(this.rows[r - 1 + i]?.[c - 1 + j] ?? ""); out.push(row); } return out; };
    const api = {
      getValues: read,
      getDisplayValues: () => read().map((row) => row.map(String)),
      getValue: () => read()[0][0],
      getDisplayValue: () => String(read()[0][0]),
      setValues: (values) => { values.forEach((row, i) => row.forEach((v, j) => { this.grid(r + i, c + j + 1)[c - 1 + j] = v; })); return api; },
      setValue: (value) => { this.grid(r, c)[c - 1] = value; return api; },
      setFontWeight() { return api; },
    };
    return api;
  }
}

function createEnv() {
  const props = {};
  const fetchLog = [];
  const alerts = [];
  const triggers = [];
  const posts = new FakeSheet([Array.from({ length: 20 }, (_, i) => `h${i + 1}`)]);
  const settings = new FakeSheet([]);
  settings.getRange("B4:D6").setValues([[1, "07:00", "09:00"], [2, "12:00", "13:00"], [3, "20:00", "22:00"]]);
  settings.getRange("B18:C18").setValues([[1, 1]]);
  settings.getRange("G4:G7").setValues([["xk"], ["xs"], ["xt"], ["xts"]]);
  settings.getRange("G10:G11").setValues([["threadsUser"], ["threadsToken"]]);
  const log = new FakeSheet([]);
  const sheets = { 投稿管理: posts, 設定: settings, ログ: log };
  const env = { handler: () => ({ code: 404, body: "" }) };

  const response = (code, body) => ({ getResponseCode: () => code, getContentText: () => (typeof body === "string" ? body : JSON.stringify(body)) });
  const doFetch = (url, options = {}) => {
    fetchLog.push({ url, options });
    const r = env.handler(url, options);
    return response(r.code, r.body);
  };

  const sandbox = {
    console: { log() {}, error() {}, warn() {} },
    Session: { getScriptTimeZone: () => "Asia/Tokyo" },
    Utilities: {
      parseCsv, formatDate,
      getUuid: () => crypto.randomUUID(),
      MacAlgorithm: { HMAC_SHA_1: "sha1" },
      computeHmacSignature: (_alg, value, key) => [...crypto.createHmac("sha1", key).update(value).digest()],
      base64Encode: (bytes) => Buffer.from(bytes).toString("base64"),
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] ?? null, setProperty: (k, v) => { props[k] = v; } }) },
    UrlFetchApp: { fetch: doFetch, fetchAll: (requests) => requests.map((r) => { const { url, ...rest } = r; return doFetch(url, rest); }) },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({ getSheetByName: (name) => sheets[name] ?? null }),
      getUi: () => ({ alert: (m) => alerts.push(m), prompt: () => { throw new Error("prompt unexpected"); }, ButtonSet: { OK_CANCEL: 1 }, Button: { OK: 1 } }),
    },
    ScriptApp: {
      getProjectTriggers: () => triggers.map((t) => ({ getHandlerFunction: () => t.fn, __t: t })),
      deleteTrigger: (wrapper) => { triggers.splice(triggers.indexOf(wrapper.__t), 1); },
      newTrigger: (fn) => ({ timeBased: () => ({ everyDays: () => ({ atHour: () => ({ create: () => triggers.push({ fn }) }) }) }) }),
    },
    HtmlService: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "gasコード.js" });
  // vmの中で作られた配列・オブジェクトは、比較できるよう、こちら側の値に作り直す
  const run = (code) => { const v = vm.runInContext(code, sandbox); return v && typeof v === "object" ? JSON.parse(JSON.stringify(v)) : v; };
  return { run, props, fetchLog, alerts, triggers, posts, settings, log, env };
}

const queueJson = (posts) => ({ code: 200, body: { from: "2026-12-13", to: "2026-12-27", posts } });
const samplePosts = [
  { id: "p1", date: "2026-12-15", slot: 1, time: "08:10", replyTime: "08:15", main: 'メイン,"引用"\n二行目', reply: "返信 https://example.com/a/" },
  { id: "p2", date: "2026-12-16", slot: 2, time: "12:30", replyTime: "12:35", main: "二つ目", reply: "二つ目の返信" },
];

let passed = 0;
function test(name, fn) { fn(); passed++; console.log("ok  - " + name); }

// 1. CSV変換
test("buildCsvFromQueueJson_ はCSV取り込みの形式(改行は \\n 、ID_r)にする", () => {
  const e = createEnv();
  const csv = e.run(`buildCsvFromQueueJson_(${JSON.stringify(samplePosts)})`);
  const rows = parseCsv(csv);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0], ["2026-12-15", "1", 'メイン,"引用"\\n二行目', "1", "1", "08:10", "0", "p1"]);
  assert.deepEqual(rows[1], ["2026-12-15", "1", "返信 https://example.com/a/", "1", "1", "08:15", "1", "p1_r"]);
});

// 2. 取り込み
test("syncQueueFromSite_ はトークン付きで取得し、メイン+返信を取り込む。2回目は重複で0件", () => {
  const e = createEnv();
  e.props.SITE_BASE_URL = "https://site.example";
  e.props.SITE_QUEUE_TOKEN = "tok";
  e.env.handler = () => queueJson(samplePosts);
  const first = e.run("syncQueueFromSite_()");
  assert.equal(first.imported, 4);
  const req = e.fetchLog[0];
  assert.match(req.url, /^https:\/\/site\.example\/api\/sns-queue\/\?format=json&to=\d{4}-\d{2}-\d{2}$/);
  assert.equal(req.options.headers.Authorization, "Bearer tok");
  const rows = e.posts.rows.slice(1);
  assert.equal(rows.length, 4);
  assert.equal(rows[0][0], 1); assert.equal(rows[0][1], "");
  assert.equal(rows[0][2], "2026-12-15"); assert.equal(rows[0][4], "08:10:00");
  assert.equal(rows[0][5], 'メイン,"引用"\n二行目');
  assert.equal(rows[0][19], "p1");
  assert.equal(rows[1][0], "1_1"); assert.equal(rows[1][1], 1); assert.equal(rows[1][19], "p1_r");
  assert.equal(rows[2][0], 2);
  assert.deepEqual(e.alerts, [], "画面表示(getUi().alert)を呼ばない");
  const second = e.run("syncQueueFromSite_()");
  assert.equal(second.imported, 0);
  assert.equal(e.posts.rows.length, 5);
});

test("syncQueueFromSite_ は404/500/未設定/予定なしを区別する", () => {
  const e = createEnv();
  assert.throws(() => e.run("syncQueueFromSite_()"), /未設定/);
  e.props.SITE_BASE_URL = "https://site.example";
  e.props.SITE_QUEUE_TOKEN = "tok";
  e.env.handler = () => ({ code: 404, body: "" });
  assert.throws(() => e.run("syncQueueFromSite_()"), /SNS_QUEUE_TOKEN/);
  e.env.handler = () => ({ code: 500, body: "" });
  assert.throws(() => e.run("syncQueueFromSite_()"), /HTTP 500/);
  e.env.handler = () => queueJson([]);
  assert.equal(e.run("syncQueueFromSite_()").imported, 0);
});

test("importCSVData(ダイアログ用)は失敗を画面に出して false、importCsvCore_ は例外", () => {
  const e = createEnv();
  assert.equal(e.run('importCSVData("")'), false);
  assert.match(e.alerts[0], /インポートできませんでした/);
  assert.throws(() => e.run('importCsvCore_("")'), /CSVデータが空/);
  const ok = e.run('importCSVData("2026-12-20,1,テスト,1,1,,0,\\nx")');
  assert.ok(ok && ok.imported === 1, "従来のCSV(サイトID無し)も取り込める");
});

// 3. 反応の取得対象
test("collectMetricTargets_ はサイトIDとX/ThreadsのIDがある、期間内の行だけ拾う", () => {
  const e = createEnv();
  const row = (siteId, date, time, x, thr) => { const r = Array(20).fill(""); r[2] = date; r[4] = time; r[17] = x; r[18] = thr; r[19] = siteId; return r; };
  const values = [
    Array(20).fill("h"),
    row("p1", "2026-12-10", "08:10:00", "111", "t1"),
    row("", "2026-12-10", "08:10:00", "222", "t2"),
    row("p3", "2026-01-01", "08:10:00", "333", ""),
    row("p4", new Date("2026-12-11T03:00:00Z"), new Date("1899-12-30T05:20:00Z"), "", "t4"),
  ];
  const targets = e.run(`collectMetricTargets_(${JSON.stringify(values)}, "2026-11-13")`);
  assert.deepEqual(targets.map((t) => `${t.siteId}:${t.platform}:${t.externalId}`), ["p1:x:111", "p1:threads:t1", "p4:threads:t4"]);
  assert.equal(targets[0].postedAt, "2026-12-10T08:10:00+09:00");
});

test("Threads/X の応答を、サイトへ送る形に直す", () => {
  const e = createEnv();
  const t = e.run(`parseThreadsInsights_(${JSON.stringify({ data: [{ name: "views", values: [{ value: 120 }] }, { name: "likes", total_value: { value: 7 } }, { name: "other", values: [{ value: 1 }] }] })})`);
  assert.deepEqual({ ...t }, { views: 120, likes: 7 });
  const x = e.run(`parseXPublicMetrics_(${JSON.stringify({ impression_count: 500, like_count: 3, reply_count: 1, retweet_count: 2, quote_count: 0, bookmark_count: 4 })})`);
  assert.deepEqual({ ...x }, { views: 500, likes: 3, replies: 1, reposts: 2, quotes: 0, saves: 4 });
});

// 4. 送信
function seedPostedRows(e) {
  const today = new Date();
  const d = formatDate(new Date(today.getTime() - 2 * 86400000), "Asia/Tokyo", "yyyy-MM-dd");
  const mk = (siteId, x, thr) => { const r = Array(20).fill(""); r[2] = d; r[4] = "08:10:00"; r[17] = x; r[18] = thr; r[19] = siteId; return r; };
  e.posts.rows.push(mk("p1", "1001", "t-1"), mk("p1_r", "1002", "t-2"));
}

test("pushMetricsToSite_ はThreads/Xの反応を集めてサイトへ送る", () => {
  const e = createEnv();
  e.props.SITE_BASE_URL = "https://site.example";
  e.props.SITE_QUEUE_TOKEN = "tok";
  seedPostedRows(e);
  let sent = null;
  e.env.handler = (url, options) => {
    if (url.includes("/threads_insights?metric=followers_count")) return { code: 200, body: { data: [{ name: "followers_count", total_value: { value: 321 } }] } };
    if (url.startsWith("https://api.twitter.com/2/users/me")) { assert.match(options.headers.Authorization, /^OAuth /); return { code: 200, body: { data: { public_metrics: { followers_count: 654 } } } }; }
    if (url.startsWith("https://graph.threads.net/")) return { code: 200, body: { data: [{ name: "views", values: [{ value: 90 }] }, { name: "likes", values: [{ value: 5 }] }] } };
    if (url.startsWith("https://api.twitter.com/2/tweets?")) {
      assert.match(options.headers.Authorization, /^OAuth /);
      assert.match(url, /ids=1001%2C1002/);
      return { code: 200, body: { data: [{ id: "1001", public_metrics: { impression_count: 400, like_count: 2, reply_count: 0, retweet_count: 1, quote_count: 0, bookmark_count: 1 } }] } };
    }
    if (url === "https://site.example/api/sns-metrics/") { sent = JSON.parse(options.payload); assert.equal(options.headers.Authorization, "Bearer tok"); return { code: 200, body: { accepted: sent.posts.length, unknown: 0 } }; }
    return { code: 404, body: "" };
  };
  const message = e.run("pushMetricsToSite_()");
  assert.match(message, /3 件の反応を送りました/);
  assert.match(message, /フォロワー数: Threads 321、X 654/);
  assert.deepEqual(JSON.parse(JSON.stringify(sent.accounts)), [{ platform: "threads", followers: 321 }, { platform: "x", followers: 654 }]);
  const byKey = Object.fromEntries(sent.posts.map((p) => [`${p.platform}:${p.externalId}`, p]));
  assert.equal(byKey["threads:t-1"].siteId, "p1"); assert.equal(byKey["threads:t-1"].metrics.views, 90);
  assert.equal(byKey["threads:t-2"].siteId, "p1_r");
  assert.equal(byKey["x:1001"].metrics.views, 400);
  assert.ok(!byKey["x:1002"], "Xの応答に無い投稿は送らない");
  assert.match(byKey["x:1001"].postedAt, /\+09:00$/);
});

test("pushMetricsToSite_ はXの投稿が多くても、問い合わせのURLをApps Scriptの上限(2KB)以内に分ける", () => {
  const e = createEnv();
  e.props.SITE_BASE_URL = "https://site.example";
  e.props.SITE_QUEUE_TOKEN = "tok";
  const today = new Date();
  const d = formatDate(new Date(today.getTime() - 2 * 86400000), "Asia/Tokyo", "yyyy-MM-dd");
  for (let i = 0; i < 150; i++) { const r = Array(20).fill(""); r[2] = d; r[4] = "08:10:00"; r[17] = "19" + String(1000000000000000 + i); r[19] = "p" + i; e.posts.rows.push(r); }
  let longest = 0;
  let calls = 0;
  e.env.handler = (url, options) => {
    if (url.startsWith("https://api.twitter.com/2/tweets?")) {
      calls++;
      longest = Math.max(longest, url.length);
      if (url.length > 2048) throw new Error("上限を超えています: URLFetch URL の長さ");
      return { code: 200, body: { data: [] } };
    }
    return { code: 404, body: "" };
  };
  e.run("pushMetricsToSite_()");
  assert.ok(calls >= 4, "150件は複数回に分ける: " + calls);
  assert.ok(longest <= 1500, "URLの長さ: " + longest);
});

test("pushMetricsToSite_ はX APIが使えない(402)ときも、Threadsだけ送り、理由を伝える", () => {
  const e = createEnv();
  e.props.SITE_BASE_URL = "https://site.example";
  e.props.SITE_QUEUE_TOKEN = "tok";
  seedPostedRows(e);
  let sent = null;
  e.env.handler = (url, options) => {
    if (url.startsWith("https://graph.threads.net/")) return { code: 200, body: { data: [{ name: "views", values: [{ value: 9 }] }] } };
    if (url.startsWith("https://api.twitter.com/")) return { code: 402, body: "" };
    if (url.endsWith("/api/sns-metrics/")) { sent = JSON.parse(options.payload); return { code: 200, body: { accepted: sent.posts.length, unknown: 1 } }; }
    return { code: 404, body: "" };
  };
  const message = e.run("pushMetricsToSite_()");
  assert.equal(sent.posts.every((p) => p.platform === "threads"), true);
  assert.match(message, /HTTP 402/);
  assert.match(message, /対応する投稿が無い 1 件/);
});

test("pushMetricsToSite_ は404/500を、わかる言葉の例外にする", () => {
  const e = createEnv();
  e.props.SITE_BASE_URL = "https://site.example";
  e.props.SITE_QUEUE_TOKEN = "tok";
  seedPostedRows(e);
  e.env.handler = (url) => (url.startsWith("https://graph.threads.net/") ? { code: 200, body: { data: [{ name: "views", values: [{ value: 1 }] }] } } : url.startsWith("https://api.twitter.com/") ? { code: 403, body: "" } : { code: 404, body: "" });
  assert.throws(() => e.run("pushMetricsToSite_()"), /SNS_QUEUE_TOKEN/);
});

test("対象が無いときは、送信せずに説明する", () => {
  const e = createEnv();
  e.props.SITE_BASE_URL = "https://site.example";
  e.props.SITE_QUEUE_TOKEN = "tok";
  assert.match(e.run("pushMetricsToSite_()"), /対象の投稿/);
  assert.ok(!e.fetchLog.some((f) => String(f.url || f).includes("/api/sns-metrics/")), "送るものが無いときは、サイトへ送らない");
});

// 5. 毎日の実行
test("siteSyncDaily は未設定なら何もせず、取り込みが失敗しても送信を試み、結果をログに残す", () => {
  const e = createEnv();
  e.run("siteSyncDaily()");
  assert.equal(e.fetchLog.length, 0);
  e.props.SITE_BASE_URL = "https://site.example";
  e.props.SITE_QUEUE_TOKEN = "tok";
  seedPostedRows(e);
  e.env.handler = (url, options) => {
    if (url.includes("/api/sns-queue/")) return { code: 500, body: "" };
    if (url.startsWith("https://graph.threads.net/")) return { code: 200, body: { data: [{ name: "views", values: [{ value: 3 }] }] } };
    if (url.startsWith("https://api.twitter.com/")) return { code: 403, body: "" };
    if (url.endsWith("/api/sns-metrics/")) return { code: 200, body: { accepted: JSON.parse(options.payload).posts.length, unknown: 0 } };
    return { code: 404, body: "" };
  };
  e.run("siteSyncDaily()");
  const logs = e.log.rows.map((r) => r[1]);
  assert.ok(logs.some((l) => /取り込み\)に失敗: .*HTTP 500/.test(l)), logs.join("\n"));
  assert.ok(logs.some((l) => /反応の送信\): サイトへ 2 件/.test(l)), logs.join("\n"));
  assert.deepEqual(e.alerts, []);
});

test("setupSiteSyncTrigger はトリガーを1つだけ置き、再実行しても増えない", () => {
  const e = createEnv();
  e.run("setupSiteSyncTrigger()");
  assert.equal(e.triggers.length, 0, "未設定なら置かない");
  e.props.SITE_BASE_URL = "https://site.example";
  e.props.SITE_QUEUE_TOKEN = "tok";
  e.triggers.push({ fn: "otherTrigger" });
  e.run("setupSiteSyncTrigger()");
  e.run("setupSiteSyncTrigger()");
  assert.deepEqual(e.triggers.map((t) => t.fn).sort(), ["otherTrigger", "siteSyncDaily"]);
});

console.log(`\n${passed} 件の確認がすべて通りました`);

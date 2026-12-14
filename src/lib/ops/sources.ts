import { getAccessToken, readGscCredentials, readGscSiteUrl } from "@/lib/seo/gsc";
import { normalizePagePath } from "./paths";

// Search Console と GA4 から、日付ごとの数字を取り込む(どちらも無料のAPI)。認証は、リライト機能のSearch Console連携と
// 同じサービスアカウント(GSC_SERVICE_ACCOUNT_JSON)を使う。GA4側は、そのサービスアカウントをGA4プロパティの閲覧者に追加しておく。
// 環境変数が未設定・認証失敗・データ0件でも例外にせず、状態(status)とその理由を返す(どちらか一方が使えなくても、もう一方は取り込める)。
//
//   GA4_PROPERTY_ID  GA4のプロパティID(数字。「プロパティの詳細」に出る。"properties/123456789" の形でもよい)

export type SourceStatus = "ok" | "empty" | "skipped" | "error";

export interface SourceResult<T> {
  status: SourceStatus;
  /** skipped / empty / error のときの理由(画面に出す) */
  reason?: string;
  rows: T;
}

/** ページ×日付の数字(Search Console)。path は正規化済み。 */
export interface GscPageRow {
  date: string;
  path: string;
  impressions: number;
  clicks: number;
  position: number;
}

export interface GscQueryRow extends GscPageRow {
  query: string;
}

export interface GscData {
  pages: GscPageRow[];
  queries: GscQueryRow[];
}

export interface Ga4PageRow {
  date: string;
  path: string;
  views: number;
  users: number;
  sessions: number;
  engagedSec: number;
}

export interface Ga4TrafficRow {
  date: string;
  path: string;
  source: string;
  medium: string;
  sessions: number;
  views: number;
}

export interface Ga4Data {
  pages: Ga4PageRow[];
  traffic: Ga4TrafficRow[];
}

const GSC_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const GA4_SCOPE = "https://www.googleapis.com/auth/analytics.readonly";

const GSC_PAGE_SIZE = 25_000;
/** 無限ループの保険(25,000行 × この回数まで) */
const GSC_MAX_REQUESTS = 12;
const GA4_PAGE_SIZE = 100_000;
const GA4_MAX_REQUESTS = 6;

interface AbortOptions {
  signal?: AbortSignal;
}

async function apiErrorMessage(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
  return body.error?.message ?? `HTTP ${res.status}`;
}

// ─── Search Console ──────────────────────────────────────────────────────────────

interface GscApiRow {
  keys: string[];
  clicks: number;
  impressions: number;
  position: number;
}

async function queryGsc(
  token: string,
  siteUrl: string,
  body: { startDate: string; endDate: string; dimensions: string[] },
  signal?: AbortSignal
): Promise<GscApiRow[]> {
  const rows: GscApiRow[] = [];
  for (let request = 0; request < GSC_MAX_REQUESTS; request++) {
    const res = await fetch(`https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, rowLimit: GSC_PAGE_SIZE, startRow: request * GSC_PAGE_SIZE }),
      signal,
    });
    if (!res.ok) throw new Error(await apiErrorMessage(res));
    const data = (await res.json()) as { rows?: GscApiRow[] };
    const batch = data.rows ?? [];
    rows.push(...batch);
    if (batch.length < GSC_PAGE_SIZE) break;
  }
  return rows;
}

/** 同じ(日付, ページ[, クエリ])の行を足し合わせる(wwwの有無などURLの表記違いが、同じパスにまとまるため)。 */
function mergeGscRows<T extends GscPageRow>(rows: T[], keyOf: (row: T) => string): T[] {
  const merged = new Map<string, { row: T; positionSum: number }>();
  for (const row of rows) {
    const key = keyOf(row);
    const entry = merged.get(key);
    if (entry) {
      entry.row.impressions += row.impressions;
      entry.row.clicks += row.clicks;
      entry.positionSum += row.position * row.impressions;
      entry.row.position = entry.row.impressions > 0 ? entry.positionSum / entry.row.impressions : row.position;
    } else {
      merged.set(key, { row: { ...row }, positionSum: row.position * row.impressions });
    }
  }
  return [...merged.values()].map((entry) => entry.row);
}

export async function fetchGscDaily(range: { start: string; end: string }, options: AbortOptions = {}): Promise<SourceResult<GscData>> {
  const empty = (status: SourceStatus, reason: string): SourceResult<GscData> => ({ status, reason, rows: { pages: [], queries: [] } });

  const { credentials, reason } = readGscCredentials();
  if (!credentials) return empty("skipped", reason ?? "Search Consoleの認証情報が未設定のため、スキップしました。");
  const siteUrl = readGscSiteUrl();
  if (!siteUrl) return empty("skipped", "GSC_SITE_URL(またはNEXT_PUBLIC_SITE_URL)が未設定のため、スキップしました。");

  try {
    const token = await getAccessToken(credentials, options.signal, GSC_SCOPE);
    const base = { startDate: range.start, endDate: range.end };
    // クエリ別の行は、検索した人が特定されないよう一部が省かれる。ページ全体の合計は、別に取って正確に保つ
    const [pageRows, queryRows] = await Promise.all([
      queryGsc(token, siteUrl, { ...base, dimensions: ["date", "page"] }, options.signal),
      queryGsc(token, siteUrl, { ...base, dimensions: ["date", "page", "query"] }, options.signal),
    ]);

    const pages: GscPageRow[] = [];
    for (const row of pageRows) {
      const path = normalizePagePath(row.keys[1] ?? "");
      if (path) pages.push({ date: row.keys[0], path, impressions: row.impressions, clicks: row.clicks, position: row.position });
    }
    const queries: GscQueryRow[] = [];
    for (const row of queryRows) {
      const path = normalizePagePath(row.keys[1] ?? "");
      const query = row.keys[2]?.trim();
      if (path && query) queries.push({ date: row.keys[0], path, query, impressions: row.impressions, clicks: row.clicks, position: row.position });
    }

    const data: GscData = {
      pages: mergeGscRows(pages, (r) => `${r.date}\t${r.path}`),
      queries: mergeGscRows(queries, (r) => `${r.date}\t${r.path}\t${r.query}`),
    };
    if (data.pages.length === 0) {
      return { status: "empty", reason: "この期間のSearch Consoleのデータが0件でした(公開直後・データの反映待ちでは正常です)。", rows: data };
    }
    return { status: "ok", rows: data };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return empty(
      "error",
      `Search Consoleの取得に失敗しました(${message})。プロパティ(${JSON.stringify(siteUrl)})にサービスアカウントを追加済みか確認してください。`
    );
  }
}

// ─── GA4 ────────────────────────────────────────────────────────────────────────

/** GA4_PROPERTY_ID から、プロパティIDの数字を取り出す("properties/123" の形や引用符付きも可)。数字以外が混ざるものは無効(null)。 */
export function readGa4PropertyId(env: Record<string, string | undefined> = process.env): string | null {
  const raw = env.GA4_PROPERTY_ID?.replace(/[\s'"`‘’“”「」]/g, "") ?? "";
  const digits = raw.replace(/^properties\//i, "");
  return /^\d{4,}$/.test(digits) ? digits : null;
}

/** GA4の日付("20261210")を "2026-12-10" にする。 */
function ga4DateKey(value: string): string | null {
  return /^\d{8}$/.test(value) ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}` : null;
}

interface Ga4ApiRow {
  dimensionValues?: { value?: string }[];
  metricValues?: { value?: string }[];
}

async function runGa4Report(
  token: string,
  propertyId: string,
  body: { startDate: string; endDate: string; dimensions: string[]; metrics: string[] },
  signal?: AbortSignal
): Promise<Ga4ApiRow[]> {
  const rows: Ga4ApiRow[] = [];
  for (let request = 0; request < GA4_MAX_REQUESTS; request++) {
    const res = await fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        dateRanges: [{ startDate: body.startDate, endDate: body.endDate }],
        dimensions: body.dimensions.map((name) => ({ name })),
        metrics: body.metrics.map((name) => ({ name })),
        limit: GA4_PAGE_SIZE,
        offset: request * GA4_PAGE_SIZE,
      }),
      signal,
    });
    if (!res.ok) throw new Error(await apiErrorMessage(res));
    const data = (await res.json()) as { rows?: Ga4ApiRow[]; rowCount?: number };
    const batch = data.rows ?? [];
    rows.push(...batch);
    if (batch.length < GA4_PAGE_SIZE) break;
  }
  return rows;
}

const metric = (row: Ga4ApiRow, index: number): number => {
  const value = Number(row.metricValues?.[index]?.value ?? 0);
  return Number.isFinite(value) ? value : 0;
};
const dimension = (row: Ga4ApiRow, index: number): string => row.dimensionValues?.[index]?.value ?? "";

export async function fetchGa4Daily(range: { start: string; end: string }, options: AbortOptions = {}): Promise<SourceResult<Ga4Data>> {
  const empty = (status: SourceStatus, reason: string): SourceResult<Ga4Data> => ({ status, reason, rows: { pages: [], traffic: [] } });

  const propertyId = readGa4PropertyId();
  if (!propertyId) return empty("skipped", "GA4_PROPERTY_ID が未設定(または数字ではない)ため、GA4の取り込みをスキップしました。");
  const { credentials, reason } = readGscCredentials();
  if (!credentials) return empty("skipped", reason ?? "サービスアカウントの認証情報が未設定のため、GA4の取り込みをスキップしました。");

  try {
    const token = await getAccessToken(credentials, options.signal, GA4_SCOPE);
    const [pageRows, trafficRows] = await Promise.all([
      runGa4Report(
        token,
        propertyId,
        {
          startDate: range.start,
          endDate: range.end,
          dimensions: ["date", "pagePath"],
          metrics: ["screenPageViews", "activeUsers", "sessions", "userEngagementDuration"],
        },
        options.signal
      ),
      runGa4Report(
        token,
        propertyId,
        {
          startDate: range.start,
          endDate: range.end,
          dimensions: ["date", "pagePath", "sessionSource", "sessionMedium"],
          metrics: ["sessions", "screenPageViews"],
        },
        options.signal
      ),
    ]);

    // pagePath は「?utm=...」付きの別行になることがある。パスを正規化して、同じ(日付, パス)に足し合わせる
    const pages = new Map<string, Ga4PageRow>();
    for (const row of pageRows) {
      const date = ga4DateKey(dimension(row, 0));
      const path = normalizePagePath(dimension(row, 1));
      if (!date || !path) continue;
      const key = `${date}\t${path}`;
      const entry = pages.get(key) ?? { date, path, views: 0, users: 0, sessions: 0, engagedSec: 0 };
      entry.views += metric(row, 0);
      entry.users += metric(row, 1); // 同じパスの複数行を足すため、厳密な重複排除はされない(目安の値)
      entry.sessions += metric(row, 2);
      entry.engagedSec += Math.round(metric(row, 3));
      pages.set(key, entry);
    }
    const traffic = new Map<string, Ga4TrafficRow>();
    for (const row of trafficRows) {
      const date = ga4DateKey(dimension(row, 0));
      const path = normalizePagePath(dimension(row, 1));
      if (!date || !path) continue;
      const source = dimension(row, 2) || "(not set)";
      const medium = dimension(row, 3) || "(not set)";
      const key = `${date}\t${path}\t${source}\t${medium}`;
      const entry = traffic.get(key) ?? { date, path, source, medium, sessions: 0, views: 0 };
      entry.sessions += metric(row, 0);
      entry.views += metric(row, 1);
      traffic.set(key, entry);
    }

    const data: Ga4Data = { pages: [...pages.values()], traffic: [...traffic.values()] };
    if (data.pages.length === 0) return { status: "empty", reason: "この期間のGA4のデータが0件でした。", rows: data };
    return { status: "ok", rows: data };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return empty(
      "error",
      `GA4の取得に失敗しました(${message})。サービスアカウントをGA4プロパティの閲覧者に追加し、Google Cloudで「Google Analytics Data API」を有効にしているか確認してください。`
    );
  }
}

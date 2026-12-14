// Google Search Console API(無料)から、記事URLの検索クエリ実績(過去90日)を取る。
// 認証はサービスアカウント。追加パッケージは使わず、既存の jose でJWTに署名し、REST APIを直接呼ぶ。
//
//   GSC_SERVICE_ACCOUNT_JSON  サービスアカウントのJSONキー(JSONそのまま、またはbase64)
//   GSC_CLIENT_EMAIL / GSC_PRIVATE_KEY  JSON全体の代わりに2つの値で渡す場合(秘密鍵の改行は \n でもよい)
//   GSC_SITE_URL  Search Consoleのプロパティ(例: sc-domain:example.com または https://example.com/)。
//                 未設定なら NEXT_PUBLIC_SITE_URL を「URLプレフィックス」プロパティとして使う
//
// 環境変数が未設定・認証失敗・データ0件のいずれでも、例外にせず「スキップ」として結果を返す(パイプラインを止めない)。
import { SignJWT, importPKCS8 } from "jose";
import { SEO_CONFIG } from "./config";
import type { GscResult, GscRow } from "./types";

const C = SEO_CONFIG.gsc;
const SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";

export interface GscCredentials {
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

interface ServiceAccountJson {
  client_email?: string;
  private_key?: string;
  token_uri?: string;
}

/**
 * 環境変数の値から、サービスアカウントのJSONを取り出す。次の形をすべて受け付ける:
 *   JSONそのまま / base64 / それらを '...' や "..." で囲んだもの(.env の書き方のまま、Netlifyの画面に貼った場合)
 */
export function parseServiceAccountJson(raw: string): ServiceAccountJson | null {
  const trimmed = raw.trim();
  const quoted = /^(['"`])([\s\S]*)\1$/.exec(trimmed);
  const unquoted = quoted ? quoted[2].trim() : trimmed;
  const candidates = new Set([trimmed, unquoted]);
  for (const text of [...candidates]) candidates.add(Buffer.from(text, "base64").toString("utf8").trim());
  for (const text of candidates) {
    if (!text.startsWith("{") && !text.startsWith('"')) continue;
    try {
      let value: unknown = JSON.parse(text);
      // JSONが文字列として二重に包まれている場合("{\"type\":...}")
      if (typeof value === "string") value = JSON.parse(value);
      if (value && typeof value === "object" && "client_email" in value) return value as ServiceAccountJson;
    } catch {
      // 次の候補へ
    }
  }
  return null;
}

/** 環境変数から認証情報を読む。未設定・形式不正は null(理由は reason に入る)。 */
export function readGscCredentials(env: NodeJS.ProcessEnv = process.env): { credentials: GscCredentials | null; reason?: string } {
  const raw = env.GSC_SERVICE_ACCOUNT_JSON?.trim();
  let email = env.GSC_CLIENT_EMAIL?.trim();
  let key = env.GSC_PRIVATE_KEY?.trim();
  let tokenUri = DEFAULT_TOKEN_URI;

  if (raw) {
    const json = parseServiceAccountJson(raw);
    if (!json) {
      return {
        credentials: null,
        reason:
          "GSC_SERVICE_ACCOUNT_JSON を読み取れませんでした(JSON全体、またはそのbase64を設定してください。Netlifyの環境変数では、外側の引用符も値の一部になります)。",
      };
    }
    email = json.client_email;
    key = json.private_key;
    if (json.token_uri) tokenUri = json.token_uri;
  }
  if (!email || !key) {
    return { credentials: null, reason: "GSCの認証情報(GSC_SERVICE_ACCOUNT_JSON)が未設定のため、スキップしました。" };
  }
  return { credentials: { clientEmail: email, privateKey: key.replace(/\\n/g, "\n"), tokenUri } };
}

/** サービスアカウントでアクセストークンを取る。scope を変えれば、同じ認証情報でGA4など他のGoogle APIにも使える。 */
export async function getAccessToken(credentials: GscCredentials, signal?: AbortSignal, scope: string = SCOPE): Promise<string> {
  const key = await importPKCS8(credentials.privateKey, "RS256");
  const assertion = await new SignJWT({ scope })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(credentials.clientEmail)
    .setSubject(credentials.clientEmail)
    .setAudience(credentials.tokenUri)
    .setIssuedAt()
    .setExpirationTime("55m")
    .sign(key);
  const res = await fetch(credentials.tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    signal,
  });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; error_description?: string; error?: string };
  if (!res.ok || !data.access_token) throw new Error(`アクセストークンを取得できませんでした(${data.error_description ?? data.error ?? res.status})`);
  return data.access_token;
}

/**
 * Search Consoleのプロパティ名(sc-domain:... / https://...)を環境変数から読む。
 * プロパティ名に、引用符・空白・制御文字は含まれない。Netlifyの環境変数では、貼り付けた引用符(半角・全角とも)や
 * 改行が値の一部になるため、すべて取り除いて読む(fetchGscQueries の中の処理と同じ)。
 */
export function readGscSiteUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const clean = (value: string | undefined) => value?.replace(/[\s'"`‘’“”「」]/g, "");
  return clean(env.GSC_SITE_URL) || clean(env.NEXT_PUBLIC_SITE_URL) || undefined;
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function gscPeriod(now: Date = new Date()): { start: string; end: string } {
  const end = new Date(now.getTime() - C.dataLagDays * 24 * 60 * 60 * 1000);
  const start = new Date(end.getTime() - (C.days - 1) * 24 * 60 * 60 * 1000);
  return { start: isoDate(start), end: isoDate(end) };
}

/** 順位から、そのCTRの目安を返す。 */
export function expectedCtr(position: number): number {
  const index = Math.round(position) - 1;
  return index >= 0 && index < C.expectedCtrByPosition.length ? C.expectedCtrByPosition[index] : C.expectedCtrFarPosition;
}

/** 取得した行を「惜しいクエリ」「CTRが低いクエリ」「上位クエリ」に分類する(純粋関数)。 */
export function classifyGscRows(rows: GscRow[]): Pick<GscResult, "nearMiss" | "lowCtr" | "top"> {
  const nearMiss = rows
    .filter((r) => r.position >= C.positionMin && r.position <= C.positionMax && r.impressions >= C.nearMissMinImpressions)
    .sort((a, b) => b.impressions - a.impressions);
  const lowCtr = rows
    .filter((r) => r.impressions >= C.lowCtrMinImpressions && r.ctr < expectedCtr(r.position) * C.lowCtrRatio)
    .sort((a, b) => b.impressions - a.impressions);
  const top = [...rows].sort((a, b) => b.impressions - a.impressions).slice(0, 20);
  return { nearMiss, lowCtr, top };
}

function empty(status: GscResult["status"], reason: string, extra: Partial<GscResult> = {}): GscResult {
  return { status, reason, totalRows: 0, nearMiss: [], lowCtr: [], top: [], ...extra };
}

/** 記事URL(またはそのバリエーション)の検索クエリ実績を取る。失敗しても例外は投げない。 */
export async function fetchGscQueries(pageUrls: string[], signal?: AbortSignal): Promise<GscResult> {
  const { credentials, reason } = readGscCredentials();
  if (!credentials) return empty("skipped", reason ?? "GSCの認証情報が未設定のため、スキップしました。");

  // プロパティ名(sc-domain:... / https://...)に、引用符・空白・制御文字は含まれない。Netlifyの環境変数では、
  // 貼り付けた引用符(半角・全角とも)や改行が値の一部になるため、すべて取り除いて読む
  const cleanProperty = (value: string | undefined) => value?.replace(/[\s'"`‘’“”「」]/g, "");
  const siteUrl = cleanProperty(process.env.GSC_SITE_URL) || cleanProperty(process.env.NEXT_PUBLIC_SITE_URL);
  if (!siteUrl) return empty("skipped", "GSC_SITE_URL(またはNEXT_PUBLIC_SITE_URL)が未設定のため、スキップしました。");

  const period = gscPeriod();
  try {
    const token = await getAccessToken(credentials, signal);
    for (const pageUrl of pageUrls) {
      const res = await fetch(`https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          startDate: period.start,
          endDate: period.end,
          dimensions: ["query"],
          dimensionFilterGroups: [{ filters: [{ dimension: "page", operator: "equals", expression: pageUrl }] }],
          rowLimit: C.rowLimit,
        }),
        signal,
      });
      if (!res.ok) {
        const detail = ((await res.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message ?? `HTTP ${res.status}`;
        return empty("error", `Search Console APIがエラーを返したため、スキップしました(${detail})。プロパティ(${JSON.stringify(siteUrl)})にサービスアカウントを追加済みか確認してください。`, { period });
      }
      const data = (await res.json()) as { rows?: { keys: string[]; clicks: number; impressions: number; ctr: number; position: number }[] };
      const rows: GscRow[] = (data.rows ?? []).map((r) => ({
        query: r.keys[0],
        clicks: r.clicks,
        impressions: r.impressions,
        ctr: r.ctr,
        position: r.position,
      }));
      if (rows.length > 0) return { status: "ok", pageUrl, period, totalRows: rows.length, ...classifyGscRows(rows) };
    }
    // 立ち上げ初期などでデータが無いのは正常。エラーにせず、サジェスト・競合のデータだけで続行する
    return empty("empty", "この記事のURLの検索実績が0件のため、スキップしました(公開直後などでは正常です)。", { pageUrl: pageUrls[0], period });
  } catch (error) {
    if (signal?.aborted) throw error;
    return empty("error", `GSCの取得に失敗したため、スキップしました(${error instanceof Error ? error.message : String(error)})。`, { period });
  }
}

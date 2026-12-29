// Search Console の「URL検査API」(無料。1サイトあたり 1日2,000回・1分600回まで)で、記事のURLがGoogleに
// インデックス(登録)されているかを調べる。認証は、リライト機能のSearch Console連携と同じサービスアカウント
// (読み取り専用の権限 webmasters.readonly で使える)。追加パッケージは使わず、REST APIを直接呼ぶ。
//
// 環境変数が未設定・認証失敗でも例外にせず、結果に error を入れて返す(1件の失敗で全体を止めない)。
import { getAccessToken, readGscCredentials, readGscSiteUrl } from "../gsc";
import { contentPath } from "../../slug";

const ENDPOINT = "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect";
/** 1回の呼び出しで同時に調べる数(1分600回の上限には十分余裕がある) */
const DEFAULT_CONCURRENCY = 4;
const RETRY_WAIT_MS = 4000;
const MAX_ATTEMPTS = 3;

export type IndexCategory =
  /** 登録済み */
  | "indexed"
  /** Googleは存在を知っているが、まだ巡回していない */
  | "discovered_not_indexed"
  /** 巡回したが、登録しないと判断された(内容が薄い・重複の疑いなど) */
  | "crawled_not_indexed"
  /** Googleがまだ存在を知らない */
  | "unknown"
  /** noindex・robots.txt などで、登録を止めている */
  | "blocked"
  /** 別のURLが正規(canonical)とされ、このURLは登録されていない */
  | "other_canonical"
  /** 404・リダイレクト・サーバーエラーなど、ページの取得に問題がある */
  | "fetch_problem"
  /** 検査そのものに失敗した(権限・上限・通信など) */
  | "failed";

export interface IndexInspection {
  url: string;
  category: IndexCategory;
  /** Search Consoleの「ページのインデックス登録」の状態の文言(英語のまま) */
  coverageState?: string;
  verdict?: string;
  indexingState?: string;
  robotsTxtState?: string;
  pageFetchState?: string;
  lastCrawlTime?: string;
  googleCanonical?: string;
  userCanonical?: string;
  /** category が failed のときの理由 */
  error?: string;
}

interface InspectApiResponse {
  inspectionResult?: {
    indexStatusResult?: {
      verdict?: string;
      coverageState?: string;
      robotsTxtState?: string;
      indexingState?: string;
      lastCrawlTime?: string;
      pageFetchState?: string;
      googleCanonical?: string;
      userCanonical?: string;
    };
  };
}

function sameUrl(a: string, b: string): boolean {
  const norm = (value: string) => {
    try {
      const url = new URL(value);
      return `${url.host}${decodeURIComponent(url.pathname)}`.replace(/\/+$/, "").normalize("NFC").toLowerCase();
    } catch {
      return value.replace(/\/+$/, "").toLowerCase();
    }
  };
  return norm(a) === norm(b);
}

/** URL検査の結果(indexStatusResult)を、画面に出す分類にする(純粋関数)。文言は英語が返るが、日本語表記にも備える。 */
export function classifyIndexStatus(status: NonNullable<NonNullable<InspectApiResponse["inspectionResult"]>["indexStatusResult"]> | undefined, requestedUrl: string): IndexCategory {
  if (!status) return "failed";
  const coverage = status.coverageState ?? "";
  const indexing = status.indexingState ?? "";
  const fetchState = status.pageFetchState ?? "";

  if (/^BLOCKED_/.test(indexing) || status.robotsTxtState === "DISALLOWED" || /noindex|blocked by robots|robots\.txt|noindex/i.test(coverage)) return "blocked";
  if (/canonical/i.test(coverage) || /別の.*canonical|正規/.test(coverage)) return "other_canonical";
  if (/unknown to google|Googleに認識されていません|不明/i.test(coverage)) return "unknown";
  if (/discovered|検出/i.test(coverage)) return "discovered_not_indexed";
  if (/crawled|クロール済み/i.test(coverage)) return "crawled_not_indexed";
  if (/not found|404|soft 404|redirect|server error|5\d\d|access denied|forbidden|リダイレクト|見つかりません/i.test(coverage) || /^(NOT_FOUND|SOFT_404|REDIRECT_ERROR|SERVER_ERROR|ACCESS_DENIED|ACCESS_FORBIDDEN|BLOCKED_ROBOTS_TXT|INVALID_URL|INTERNAL_CRAWL_ERROR)$/.test(fetchState)) {
    return "fetch_problem";
  }
  if (status.verdict === "PASS" || /^(submitted and )?indexed|インデックスに登録済み|登録されています/i.test(coverage)) {
    // 登録済みでも、Googleが別のURLを正規としているときは、このURLそのものは登録されていない
    if (status.googleCanonical && !sameUrl(status.googleCanonical, requestedUrl) && !sameUrl(status.googleCanonical, status.userCanonical ?? requestedUrl)) return "other_canonical";
    return "indexed";
  }
  return "unknown";
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface InspectDeps {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

/** 1つのURLを検査する。失敗しても例外は投げない(category: "failed")。 */
export async function inspectUrl(token: string, siteUrl: string, url: string, deps: InspectDeps = {}): Promise<IndexInspection> {
  const doFetch = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? wait;
  let lastError = "";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await doFetch(ENDPOINT, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ inspectionUrl: url, siteUrl }),
        signal: deps.signal,
      });
      if (res.status === 429 || res.status >= 500) {
        lastError = `HTTP ${res.status}`;
        if (attempt < MAX_ATTEMPTS) {
          await sleep(RETRY_WAIT_MS * attempt);
          continue;
        }
      }
      if (!res.ok) {
        const detail = ((await res.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message ?? `HTTP ${res.status}`;
        return { url, category: "failed", error: detail };
      }
      const data = (await res.json()) as InspectApiResponse;
      const status = data.inspectionResult?.indexStatusResult;
      return {
        url,
        category: classifyIndexStatus(status, url),
        coverageState: status?.coverageState,
        verdict: status?.verdict,
        indexingState: status?.indexingState,
        robotsTxtState: status?.robotsTxtState,
        pageFetchState: status?.pageFetchState,
        lastCrawlTime: status?.lastCrawlTime,
        googleCanonical: status?.googleCanonical,
        userCanonical: status?.userCanonical,
      };
    } catch (error) {
      if (deps.signal?.aborted) throw error;
      lastError = error instanceof Error ? error.message : String(error);
      if (attempt < MAX_ATTEMPTS) await sleep(RETRY_WAIT_MS);
    }
  }
  return { url, category: "failed", error: lastError || "検査に失敗しました" };
}

export interface InspectBatchResult {
  status: "ok" | "skipped" | "error";
  /** skipped / error の理由 */
  reason?: string;
  results: IndexInspection[];
}

/**
 * 記事のスラッグから、検査するURL(公開ページのURL)を作る。サイトのURLが分からないときは null。
 * このサイトのパスは%エンコードを小文字(%e3%81…)で出すが、Googleは大文字(%E3%81…)で記録している。URL検査はURLを文字どおりに
 * 照合するため、小文字のままだと、登録済みの記事も「Googleに認識されていません」と出る。Googleの記録に合わせて大文字にする。
 */
export function articleInspectionUrl(slug: string, siteBase: string | undefined): string | null {
  const base = (siteBase ?? "").replace(/\/+$/, "");
  return base ? `${base}${contentPath(slug).replace(/%[0-9a-f]{2}/g, (m) => m.toUpperCase())}` : null;
}

/**
 * 複数のURLを検査する。認証情報が無い・プロパティが未設定なら、検査せず「スキップ」を返す。
 * Netlifyの関数は60秒で打ち切られるため、呼び出し側は1回に数件ずつに分けて呼ぶこと。
 */
export async function inspectUrls(urls: string[], deps: InspectDeps & { concurrency?: number } = {}): Promise<InspectBatchResult> {
  const { credentials, reason } = readGscCredentials();
  if (!credentials) return { status: "skipped", reason: reason ?? "Search Consoleの認証情報が未設定のため、スキップしました。", results: [] };
  const siteUrl = readGscSiteUrl();
  if (!siteUrl) return { status: "skipped", reason: "GSC_SITE_URL(またはNEXT_PUBLIC_SITE_URL)が未設定のため、スキップしました。", results: [] };

  let token: string;
  try {
    token = await getAccessToken(credentials, deps.signal);
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    return { status: "error", reason: error instanceof Error ? error.message : String(error), results: [] };
  }

  const results: IndexInspection[] = new Array(urls.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(deps.concurrency ?? DEFAULT_CONCURRENCY, urls.length) }, async () => {
    while (next < urls.length) {
      const index = next++;
      results[index] = await inspectUrl(token, siteUrl, urls[index], deps);
    }
  });
  await Promise.all(workers);
  return { status: "ok", results };
}

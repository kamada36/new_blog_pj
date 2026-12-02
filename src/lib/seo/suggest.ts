// Googleサジェスト(無料・非公式のエンドポイント)の取得。
//   1段階目: キーワード単体 + 掛け合わせ語 + 50音(あ〜ん)
//   2段階目: 1段階目の候補をさらにサジェストにかけ、候補が一定数以上あるものを「需要あり」とする
// IPブロックを避けるため、リクエストの間には必ずランダムな待機を入れ、429/403は指数バックオフで再試行する。
// それでも続く場合は取得を打ち切り、そこまでに集めた分で続行する(例外にはしない)。
import { SEO_CONFIG, getSuggestPreset, type SeoPreset } from "./config";
import type { KeywordSuggestResult, MergedSuggest, SuggestCandidate } from "./types";

const C = SEO_CONFIG.suggest;

export class SuggestBlockedError extends Error {
  constructor(status: number) {
    super(`Googleサジェストが HTTP ${status} を返し続けたため、取得を打ち切りました。`);
    this.name = "SuggestBlockedError";
  }
}

export interface SuggestDeps {
  /** テスト用に差し替えられる */
  fetchFn?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  signal?: AbortSignal;
  log?: (message: string) => void;
}

export function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function randomWaitMs(min: number, max: number, random: () => number = Math.random): number {
  return Math.round(min + random() * (max - min));
}

/** 1回のサジェスト取得。429/403は指数バックオフで再試行し、規定回数を超えたら SuggestBlockedError を投げる。 */
export async function fetchSuggestions(query: string, deps: SuggestDeps = {}): Promise<string[]> {
  const fetchFn = deps.fetchFn ?? fetch;
  const sleep = deps.sleep ?? sleepMs;
  const url = `${C.endpoint}?client=${C.client}&hl=${C.hl}&q=${encodeURIComponent(query)}`;

  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(C.requestTimeoutMs);
    const signal = deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await fetchFn(url, { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/120.0" }, signal });
    } catch (error) {
      if (deps.signal?.aborted) throw error;
      // タイムアウト・ネットワークエラーは、このクエリだけ諦める(空配列)
      deps.log?.(`サジェスト取得に失敗(${query}): ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }

    if (res.status === 429 || res.status === 403) {
      if (attempt >= C.maxRetries) throw new SuggestBlockedError(res.status);
      const wait = C.backoffBaseMs * 2 ** attempt;
      deps.log?.(`HTTP ${res.status}: ${Math.round(wait / 1000)}秒待って再試行します(${attempt + 1}/${C.maxRetries})`);
      await sleep(wait, deps.signal);
      continue;
    }
    if (!res.ok) return [];

    try {
      const data = (await res.json()) as unknown;
      const list = Array.isArray(data) && Array.isArray(data[1]) ? (data[1] as unknown[]) : [];
      return list.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
    } catch {
      return [];
    }
  }
}

function normalizeCandidate(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** 1つのキーワードについて、1段階目+2段階目を取得する。 */
export async function collectSuggestForKeyword(
  keyword: string,
  preset: SeoPreset,
  deps: SuggestDeps = {}
): Promise<KeywordSuggestResult> {
  const cfg = getSuggestPreset(preset);
  const sleep = deps.sleep ?? sleepMs;
  const random = deps.random ?? Math.random;
  const base = normalizeCandidate(keyword);

  let requests = 0;
  let blocked = false;
  const wait = async () => {
    if (requests > 0) await sleep(randomWaitMs(C.minWaitMs, C.maxWaitMs, random), deps.signal);
  };
  const request = async (query: string): Promise<string[]> => {
    await wait();
    requests++;
    return fetchSuggestions(query, deps);
  };

  // 1段階目のクエリ: キーワード単体 → 掛け合わせ語 → 50音 の順(需要の高そうな順に、先に取る)
  const firstQueries: { query: string; via: string }[] = [{ query: keyword, via: "直接" }];
  for (const modifier of C.modifiers.slice(0, cfg.modifierLimit)) firstQueries.push({ query: `${keyword} ${modifier}`, via: modifier });
  if (cfg.useKana) for (const kana of C.kana) firstQueries.push({ query: `${keyword} ${kana}`, via: kana });

  const found = new Map<string, SuggestCandidate>();
  try {
    for (const { query, via } of firstQueries) {
      for (const text of await request(query)) {
        const key = normalizeCandidate(text);
        // キーワードそのものは候補に含めない
        if (key === base || found.has(key)) continue;
        found.set(key, { text, via, demand: false, children: [] });
      }
    }

    // 2段階目: 候補をさらにサジェストにかけ、一定数以上あれば「需要あり」
    const deepTargets = [...found.values()].slice(0, cfg.deepDiveLimit);
    for (const candidate of deepTargets) {
      const children = (await request(candidate.text)).filter((c) => normalizeCandidate(c) !== normalizeCandidate(candidate.text));
      candidate.children = children;
      candidate.demand = children.length >= C.demandMinChildren;
    }
  } catch (error) {
    if (!(error instanceof SuggestBlockedError)) throw error;
    blocked = true;
    deps.log?.(error.message);
  }

  // 需要ありを先頭に(同じ区分の中では見つかった順を保つ)
  const candidates = [...found.values()].sort((a, b) => Number(b.demand) - Number(a.demand));
  return { keyword, candidates, requests, blocked, fromCache: false };
}

/** 複数キーワードのサジェストを、重複を除いて1つにまとめる(どのキーワードで見つかったかを残す)。 */
export function mergeSuggestResults(results: KeywordSuggestResult[]): MergedSuggest[] {
  const merged = new Map<string, MergedSuggest>();
  for (const result of results) {
    for (const candidate of result.candidates) {
      const key = normalizeCandidate(candidate.text);
      const existing = merged.get(key);
      if (existing) {
        existing.demand ||= candidate.demand;
        if (!existing.keywords.includes(result.keyword)) existing.keywords.push(result.keyword);
      } else {
        merged.set(key, { text: candidate.text, demand: candidate.demand, keywords: [result.keyword] });
      }
    }
  }
  // 複数のキーワードで見つかったもの → 需要あり → 見つかった順
  return [...merged.values()].sort(
    (a, b) => b.keywords.length - a.keywords.length || Number(b.demand) - Number(a.demand)
  );
}

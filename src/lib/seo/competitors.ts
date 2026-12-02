// 競合(検索上位)記事の構成の抽出。<title>・<h1>〜<h3>の階層構造と、本文中の頻出語(共起語)をJSONにする。
// 競合URLは、手動指定、または(環境変数が設定されていれば)Google Programmable Search の無料枠から取る。
// 取得はSSRF対策つき(ローカル・社内ネットワークは不可)で、競合ページへの負荷を避けるため間にランダムな待機を入れる。
import { assertPublicHttpUrl, fetchWithCheckedRedirects } from "@/lib/ai/scrape";
import { SEO_CONFIG } from "./config";
import { normalizeForCompare } from "./keywords";
import { randomWaitMs, sleepMs } from "./suggest";
import type { CompetitorPage, Cooccurrence } from "./types";

const C = SEO_CONFIG.competitors;
const STOP = new Set(SEO_CONFIG.keywords.stopWords.map(normalizeForCompare));

function decodeEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function textOf(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function headingsOf(html: string, level: 1 | 2 | 3): string[] {
  const re = new RegExp(`<h${level}\\b[^>]*>([\\s\\S]*?)</h${level}>`, "gi");
  return [...html.matchAll(re)].map((m) => textOf(m[1])).filter(Boolean);
}

/** 本文のテキスト(ナビ・フッター・サイドバー・スクリプト類を除く)。<main>/<article> があればその中だけを読む。 */
export function extractBodyText(html: string): string {
  const scope =
    html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] ??
    html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] ??
    html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ??
    html;
  return textOf(
    scope
      .replace(/<(script|style|noscript|nav|header|footer|aside|form|svg)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
  );
}

/** HTMLから、title・見出し・本文テキストを取り出す(純粋関数。ネットワークは使わない)。 */
export function parseCompetitorHtml(url: string, html: string): { page: CompetitorPage; bodyText: string } {
  const title = textOf(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
  const h1 = headingsOf(html, 1);
  const h2 = headingsOf(html, 2);
  const h3 = headingsOf(html, 3);

  // 階層構造(出現順)。ナビ・フッター内の見出しも拾うが、上限で切る
  const outline: CompetitorPage["outline"] = [];
  for (const m of html.matchAll(/<h([123])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const text = textOf(m[2]);
    if (text) outline.push({ level: Number(m[1]) as 1 | 2 | 3, text });
    if (outline.length >= C.maxHeadingsPerPage) break;
  }

  return {
    page: {
      url,
      ok: true,
      title,
      h1: h1.slice(0, 5),
      h2: h2.slice(0, C.maxHeadingsPerPage),
      h3: h3.slice(0, C.maxHeadingsPerPage),
      outline,
    },
    bodyText: extractBodyText(html),
  };
}

// 漢字・カタカナ・英数字の連なり=1語。長すぎる連なり(複合語)は Intl.Segmenter で単語に割る。
const RUN_PATTERN = /[一-龠々ァ-ヴーA-Za-z0-9]+/g;
const MAX_RUN_LENGTH = 6;
let segmenter: Intl.Segmenter | null = null;

export function extractTerms(text: string): string[] {
  const terms: string[] = [];
  for (const run of text.normalize("NFKC").match(RUN_PATTERN) ?? []) {
    const pieces =
      run.length > MAX_RUN_LENGTH
        ? [...(segmenter ??= new Intl.Segmenter("ja", { granularity: "word" })).segment(run)].filter((s) => s.isWordLike).map((s) => s.segment)
        : [run];
    for (const piece of pieces) {
      if (piece.length < 2 || /^\d+$/.test(piece) || STOP.has(normalizeForCompare(piece))) continue;
      terms.push(piece.toLowerCase());
    }
  }
  return terms;
}

/** 競合ページ群の本文から、共起語(複数ページに共通して出る語)を集計する。ownText に出ない語は missing=true。 */
export function computeCooccurrence(bodyTexts: string[], ownText: string, limit = C.maxCooccurrence): Cooccurrence[] {
  const docFreq = new Map<string, number>();
  const counts = new Map<string, number>();
  for (const text of bodyTexts) {
    const terms = extractTerms(text);
    for (const term of terms) counts.set(term, (counts.get(term) ?? 0) + 1);
    for (const term of new Set(terms)) docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
  }
  // 2ページ以上で共通する語を優先(ページが1つだけのときは頻度の高い語)
  const minDocFreq = bodyTexts.length >= 2 ? 2 : 1;
  const own = ownText.normalize("NFKC").toLowerCase();
  return [...counts.entries()]
    .filter(([term]) => (docFreq.get(term) ?? 0) >= minDocFreq && (counts.get(term) ?? 0) >= 2)
    .map(([term, count]) => ({ term, docFreq: docFreq.get(term) ?? 0, count, missing: !own.includes(term) }))
    .sort((a, b) => b.docFreq - a.docFreq || b.count - a.count)
    .slice(0, limit);
}

export interface CompetitorDeps {
  signal?: AbortSignal;
  log?: (message: string) => void;
  /** テスト用: URL→HTMLを返す関数。指定時はネットワークを使わない */
  loadHtml?: (url: string) => Promise<string>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

async function loadHtmlFromWeb(url: string, signal?: AbortSignal): Promise<string> {
  const target = assertPublicHttpUrl(url);
  const timeout = AbortSignal.timeout(C.timeoutMs);
  const res = await fetchWithCheckedRedirects(target, signal ? AbortSignal.any([signal, timeout]) : timeout);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  if (type && !/html|xml/i.test(type)) throw new Error(`HTMLではありません(${type})`);
  return (await res.text()).slice(0, C.maxHtmlChars);
}

/** 競合URLのリストから、構成と共起語を抽出する。1ページの失敗は他のページに影響させない。 */
export async function collectCompetitors(
  urls: string[],
  ownText: string,
  deps: CompetitorDeps = {}
): Promise<{ pages: CompetitorPage[]; cooccurrence: Cooccurrence[] }> {
  const sleep = deps.sleep ?? sleepMs;
  const pages: CompetitorPage[] = [];
  const bodyTexts: string[] = [];

  for (const [index, url] of urls.slice(0, C.maxUrls).entries()) {
    if (index > 0) await sleep(randomWaitMs(C.minWaitMs, C.maxWaitMs), deps.signal);
    try {
      const html = await (deps.loadHtml ? deps.loadHtml(url) : loadHtmlFromWeb(url, deps.signal));
      const { page, bodyText } = parseCompetitorHtml(url, html);
      pages.push(page);
      bodyTexts.push(bodyText);
    } catch (error) {
      if (deps.signal?.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      deps.log?.(`競合ページを取得できませんでした(${url}): ${message}`);
      pages.push({ url, ok: false, error: message, title: "", h1: [], h2: [], h3: [], outline: [] });
    }
  }
  return { pages, cooccurrence: bodyTexts.length > 0 ? computeCooccurrence(bodyTexts, ownText) : [] };
}

/**
 * 検索上位のURLを取る(任意)。GOOGLE_CSE_API_KEY と GOOGLE_CSE_ID(Programmable Search。無料枠は1日100クエリ)が
 * 設定されているときだけ動く。未設定・失敗時は空配列(競合は手動指定のみ)。検索結果ページのスクレイピングはしない。
 */
export async function searchTopUrls(keyword: string, excludeHost: string | null, deps: { signal?: AbortSignal; log?: (m: string) => void } = {}): Promise<string[]> {
  const key = process.env.GOOGLE_CSE_API_KEY?.trim();
  const cx = process.env.GOOGLE_CSE_ID?.trim();
  if (!key || !cx) return [];
  try {
    const url = `https://www.googleapis.com/customsearch/v1?key=${encodeURIComponent(key)}&cx=${encodeURIComponent(cx)}&q=${encodeURIComponent(keyword)}&num=10&hl=ja&lr=lang_ja`;
    const timeout = AbortSignal.timeout(C.timeoutMs);
    const res = await fetch(url, { signal: deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout });
    if (!res.ok) {
      deps.log?.(`競合URLの検索に失敗しました(HTTP ${res.status})。手動指定のURLだけで続行します。`);
      return [];
    }
    const data = (await res.json()) as { items?: { link?: string }[] };
    const links = (data.items ?? []).map((item) => item.link).filter((l): l is string => typeof l === "string");
    const hosts = new Set<string>();
    const result: string[] = [];
    for (const link of links) {
      let host: string;
      try {
        host = new URL(link).hostname;
      } catch {
        continue;
      }
      // 自サイトと、同じサイトの重複は除く
      if ((excludeHost && host.endsWith(excludeHost)) || hosts.has(host)) continue;
      hosts.add(host);
      result.push(link);
      if (result.length >= C.maxUrls) break;
    }
    return result;
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    deps.log?.(`競合URLの検索に失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

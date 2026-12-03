// SEOデータの収集パイプライン。キーワード抽出 → サジェスト → 競合 → GSC の順に集め、1つの SeoContext にまとめる。
// どの段階が失敗・スキップになっても、取れた分だけで続行する(warnings に理由を残す)。中断(signal)だけは伝える。
import { contentPath } from "@/lib/slug";
import { SEO_CONFIG, getSuggestPreset, type SeoPreset } from "./config";
import { collectCompetitors, searchTopUrls } from "./competitors";
import { fetchGscQueries } from "./gsc";
import { extractKeywords, type KeywordArticleInput, type KeywordMode } from "./keywords";
import { collectSuggestForKeyword, mergeSuggestResults, randomWaitMs, sleepMs } from "./suggest";
import type { KeywordSuggestResult, SeoContext } from "./types";

export interface SeoCollectOptions {
  /** 手動指定のキーワード(カンマ区切りまたは配列) */
  keywords?: string | string[];
  keywordMode?: KeywordMode;
  competitorUrls?: string[];
  preset?: SeoPreset;
  useGsc?: boolean;
  useSuggest?: boolean;
  useCompetitors?: boolean;
}

export interface SeoCollectArticle extends KeywordArticleInput {
  slug: string;
  contentMarkdown: string;
}

export interface SeoCollectDeps {
  signal?: AbortSignal;
  /** 進捗の通知(画面・CLIへ) */
  progress?: (message: string) => void;
  /** サジェストのキャッシュ(ローカル実行用)。未指定ならキャッシュしない */
  cache?: SuggestCache;
}

export interface SuggestCache {
  get(key: string): KeywordSuggestResult | null;
  set(key: string, value: KeywordSuggestResult): void;
}

/** サイトURL+記事パスから、GSCに記録されうるURLのバリエーション(%エンコードの大文字小文字・末尾スラッシュ)を作る。 */
export function articlePageUrls(slug: string, siteUrl: string | undefined): string[] {
  const base = (siteUrl || "").replace(/\/+$/, "");
  if (!base) return [];
  const path = contentPath(slug);
  const upper = path.replace(/%[0-9a-f]{2}/g, (m) => m.toUpperCase());
  const variants = [path, upper, path.replace(/\/$/, ""), upper.replace(/\/$/, "")];
  return [...new Set(variants)].map((p) => `${base}${p}`);
}

export async function collectSeoContext(
  article: SeoCollectArticle,
  options: SeoCollectOptions = {},
  deps: SeoCollectDeps = {}
): Promise<SeoContext> {
  const preset = options.preset ?? "lite";
  const presetConfig = getSuggestPreset(preset);
  const warnings: string[] = [];
  const say = (message: string) => deps.progress?.(message);
  const warn = (message: string) => {
    warnings.push(message);
    say(`⚠ ${message}`);
  };

  // 1. キーワード
  say("キーワードを抽出しています");
  const extraction = extractKeywords(article, {
    manual: options.keywords,
    mode: options.keywordMode,
    maxKeywords: presetConfig.maxKeywords,
  });
  // 手動指定は件数の上限を超えても尊重するが、自動抽出ぶんは preset の上限に収める(extractKeywords 側で制御済み)
  const keywords = extraction.keywords;
  if (keywords.length === 0) warn("キーワードを抽出できませんでした。手動でキーワードを指定してください。");
  say(`キーワード: ${keywords.map((k) => k.keyword).join(" / ") || "(なし)"}`);

  // 2. サジェスト
  const perKeyword: KeywordSuggestResult[] = [];
  if (options.useSuggest !== false) {
    for (const [index, { keyword }] of keywords.entries()) {
      const cacheKey = `${preset}:${keyword}`;
      const cached = deps.cache?.get(cacheKey);
      if (cached) {
        say(`サジェスト(${keyword}): キャッシュを使用`);
        perKeyword.push({ ...cached, fromCache: true });
        continue;
      }
      // キーワード間も、続けてリクエストしないよう待機する
      if (perKeyword.some((r) => !r.fromCache) && index > 0) await sleepMs(randomWaitMs(SEO_CONFIG.suggest.minWaitMs, SEO_CONFIG.suggest.maxWaitMs), deps.signal);
      say(`サジェストを取得しています(${index + 1}/${keywords.length}: ${keyword})`);
      const result = await collectSuggestForKeyword(keyword, preset, { signal: deps.signal, log: say });
      perKeyword.push(result);
      if (result.blocked) warn(`「${keyword}」のサジェスト取得を、アクセス制限(429/403)のため途中で打ち切りました。取得済みの ${result.candidates.length} 件で続行します。`);
      else deps.cache?.set(cacheKey, result);
      // 打ち切られたら、続きのキーワードも同じIPでブロックされる可能性が高いので、取得を止める
      if (result.blocked) {
        if (index < keywords.length - 1) warn("残りのキーワードのサジェスト取得は、ブロックを避けるため行いませんでした。");
        break;
      }
    }
  }
  const merged = mergeSuggestResults(perKeyword);
  if (options.useSuggest !== false && merged.length === 0 && keywords.length > 0) warn("Googleサジェストを1件も取得できませんでした。");

  // 3. 競合
  let urlSource: SeoContext["competitors"]["urlSource"] = "none";
  let competitorUrls = (options.competitorUrls ?? []).filter((u) => /^https?:\/\//i.test(u));
  if (competitorUrls.length > 0) urlSource = "manual";
  else if (options.useCompetitors !== false && keywords.length > 0) {
    say("競合の上位URLを検索しています");
    const siteHost = (() => {
      try {
        return process.env.NEXT_PUBLIC_SITE_URL ? new URL(process.env.NEXT_PUBLIC_SITE_URL).hostname : null;
      } catch {
        return null;
      }
    })();
    competitorUrls = await searchTopUrls(keywords[0].keyword, siteHost, { signal: deps.signal, log: say });
    if (competitorUrls.length > 0) urlSource = "search";
    else say("競合URLが指定されておらず、自動検索も未設定のため、競合の分析はスキップします(--competitors で指定できます)。");
  }
  let competitors: SeoContext["competitors"] = { pages: [], cooccurrence: [], urlSource };
  if (options.useCompetitors !== false && competitorUrls.length > 0) {
    say(`競合ページ ${Math.min(competitorUrls.length, SEO_CONFIG.competitors.maxUrls)} 件の見出し・共起語を抽出しています`);
    try {
      const result = await collectCompetitors(competitorUrls, article.contentMarkdown, { signal: deps.signal, log: say });
      competitors = { ...result, urlSource };
      const failed = result.pages.filter((p) => !p.ok).length;
      if (failed > 0) warn(`競合ページ ${failed} 件を取得できませんでした。`);
    } catch (error) {
      if (deps.signal?.aborted) throw error;
      warn(`競合ページの分析に失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // 4. GSC
  let gsc: SeoContext["gsc"];
  if (options.useGsc === false) {
    gsc = { status: "skipped", reason: "GSCの利用が無効に設定されています。", totalRows: 0, nearMiss: [], lowCtr: [], top: [] };
  } else {
    say("Search Consoleの実績を取得しています");
    gsc = await fetchGscQueries(articlePageUrls(article.slug, process.env.NEXT_PUBLIC_SITE_URL), deps.signal);
    if (gsc.status !== "ok") say(`GSC: ${gsc.reason}`);
  }

  return {
    generatedAt: new Date().toISOString(),
    preset,
    keywords,
    droppedKeywords: extraction.dropped,
    suggest: { perKeyword, merged },
    competitors,
    gsc,
    warnings,
  };
}

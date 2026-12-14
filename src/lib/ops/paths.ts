import { decodeSlug } from "@/lib/slug";

// Search Console(完全なURL)とGA4(パス+クエリ)で表記がぶれるページの場所を、同じキーにそろえる。
// キーは「デコードしたパス + 末尾の / 」(例: "/ai-era-transfer/"、日本語のスラッグも日本語のまま、トップは "/")。

const MAX_PATH_LENGTH = 500;

/** URLまたはパスから、正規化したパスを返す。判別できないときは null。 */
export function normalizePagePath(input: string): string | null {
  let pathname = input.trim();
  if (!pathname) return null;
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      return null;
    }
  } else {
    pathname = pathname.split(/[?#]/, 1)[0];
  }
  if (!pathname.startsWith("/")) return null;
  const decoded = decodeSlug(pathname).normalize("NFC");
  const withSlash = decoded.endsWith("/") ? decoded : `${decoded}/`;
  const collapsed = withSlash.replace(/\/{2,}/g, "/");
  return collapsed.length <= MAX_PATH_LENGTH ? collapsed : null;
}

/** 記事のスラッグから、正規化したパスを返す(ページのパスと突き合わせるキー)。 */
export function articlePathKey(slug: string): string {
  return `/${decodeSlug(slug).normalize("NFC")}/`;
}

/** パスから記事IDを引く索引を作る。 */
export function buildArticleIndex(articles: { id: string; slug: string }[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const article of articles) index.set(articlePathKey(article.slug), article.id);
  return index;
}

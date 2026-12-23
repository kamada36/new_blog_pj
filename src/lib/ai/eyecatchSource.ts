import { markdownToPlainText } from "./markdown";

// 作成済みの記事から、アイキャッチ画像のプロンプトを作り直すための「記事テーマ」の文章を組み立てる。
// 新規の記事生成では構成案(タイトル・説明・見出し)を渡しているが、作成済みの記事には構成案が残っていないため、
// 本文から同じ情報(タイトル・抜粋・H2見出し)と、本文の冒頭を取り出す。純粋な関数(DB・外部APIは呼ばない)。

/** 本文の冒頭として添える文字数(固有の題材を拾わせる手がかり。長すぎると主題がぼやけるため短くする) */
const BODY_EXCERPT_CHARS = 500;
const MAX_HEADINGS = 12;

export function buildEyecatchSourceFromArticle(article: {
  title: string;
  excerpt: string;
  contentMarkdown: string;
}): string {
  const headings = [...article.contentMarkdown.matchAll(/^##[ \t]+(.+?)[ \t]*$/gm)]
    .map((m) => markdownToPlainText(m[1]))
    .filter(Boolean)
    .slice(0, MAX_HEADINGS);

  // 見出し行(# で始まる行)は後で別項目にするので、冒頭の抜粋は見出しを除いた地の文から取る
  const body = markdownToPlainText(article.contentMarkdown.replace(/^#{1,6}[ \t].*$/gm, " ")).slice(0, BODY_EXCERPT_CHARS);

  return [
    `タイトル: ${article.title.trim()}`,
    article.excerpt.trim() ? `概要: ${article.excerpt.trim()}` : "",
    headings.length ? `見出し: ${headings.join(" / ")}` : "",
    body ? `本文の冒頭: ${body}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

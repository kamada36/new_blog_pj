// 成長のための改善プランの「編集」を、記事の本文(Markdown)に適用する・元に戻す、純粋な関数。
// 編集は3種類。どれも、本文を丸ごと書き換えず、決まった場所へ足すだけ(元に戻せる)。
//   section: 追記する節(「## 見出し」から始まる本文)を、最後の「まとめ」の見出しの前(無ければ末尾)へ足す
//   link:    本文中の語句(anchor)を、内部リンク [anchor](/slug/) にする。見出し・コード・既存のリンク・ショートコード・URLの中は避ける
//   related: 「## 関連記事」の箇条書きへ、リンクを1行足す(語句が本文に見当たらないときの代わり)

export type GrowthOpType = "section" | "link" | "related";
export type GrowthOpState = "pending" | "applied" | "skipped" | "reverted";

export interface GrowthOp {
  id: string;
  type: GrowthOpType;
  /** 編集する記事 */
  articleId: string;
  articleTitle: string;
  articleSlug: string;
  /** section: 追記する本文("## 見出し" から始まる) */
  markdown?: string;
  /** link: リンクにする語句 */
  anchor?: string;
  /** link / related: リンク先の記事 */
  targetSlug?: string;
  targetTitle?: string;
  /** link: 語句の前後の文(画面での確認用) */
  context?: string;
  /** section: 追記の理由 / related: 補足 */
  reason?: string;
  state: GrowthOpState;
  /** 反映できなかった理由など */
  note?: string;
  appliedAt?: string;
}

export const RELATED_HEADING = "## 関連記事";
const LAST_SECTION = /^##\s*(まとめ|おわりに|終わりに|最後に|結論)/;

export const linkUrl = (slug: string) => `/${slug}/`;

function normalize(markdown: string): string {
  return markdown.replace(/\r\n/g, "\n");
}

/** 行の中の、語句を置き換えてはいけない範囲([..](..)・画像・[ショートコード]・<タグ>・URL)。 */
function protectedRanges(line: string): [number, number][] {
  const ranges: [number, number][] = [];
  for (const re of [/!?\[[^\]]*\]\([^)]*\)/g, /\[[^\]]*\]/g, /<[^>]+>/g, /https?:\/\/\S+/g, /`[^`]*`/g]) {
    for (const m of line.matchAll(re)) ranges.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
  }
  return ranges;
}

/** 本文のうち、語句をリンクにしてよい行(見出し・コード・空行・リンクだけの行(ブログカード)・引用・表は除く)。 */
function linkableLines(lines: string[]): boolean[] {
  let fenced = false;
  return lines.map((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      return false;
    }
    if (fenced) return false;
    const t = line.trim();
    if (!t || /^#{1,6}\s/.test(t) || /^>/.test(t) || /^\|/.test(t) || /^https?:\/\/\S+$/.test(t) || /^\[[^\]]*\]\([^)]*\)$/.test(t)) return false;
    return true;
  });
}

/** 語句をリンクにできる場所(行番号・桁)。無ければ null。 */
export function findLinkable(markdown: string, anchor: string): { line: number; col: number } | null {
  if (anchor.trim().length < 2) return null;
  const lines = normalize(markdown).split("\n");
  const ok = linkableLines(lines);
  for (let i = 0; i < lines.length; i++) {
    if (!ok[i]) continue;
    const ranges = protectedRanges(lines[i]);
    let from = 0;
    for (;;) {
      const col = lines[i].indexOf(anchor, from);
      if (col < 0) break;
      const end = col + anchor.length;
      if (!ranges.some(([a, b]) => col < b && end > a)) return { line: i, col };
      from = col + 1;
    }
  }
  return null;
}

/** 語句の前後の文(確認用)。 */
export function contextAround(markdown: string, anchor: string, radius = 28): string | null {
  const at = findLinkable(markdown, anchor);
  if (!at) return null;
  const line = normalize(markdown).split("\n")[at.line];
  const start = Math.max(0, at.col - radius);
  const end = Math.min(line.length, at.col + anchor.length + radius);
  return `${start > 0 ? "…" : ""}${line.slice(start, at.col)}【${anchor}】${line.slice(at.col + anchor.length, end)}${end < line.length ? "…" : ""}`;
}

export function hasLinkTo(markdown: string, slug: string): boolean {
  return markdown.includes(`/${slug}/`) || markdown.includes(`/${encodeURIComponent(slug)}/`);
}

export type EditResult = { ok: true; markdown: string } | { ok: false; reason: string };

export function applyLink(markdown: string, anchor: string, slug: string): EditResult {
  if (hasLinkTo(markdown, slug)) return { ok: false, reason: "すでにこの記事へのリンクがあります。" };
  const at = findLinkable(markdown, anchor);
  if (!at) return { ok: false, reason: `本文に、リンクにできる「${anchor}」が見つかりません。` };
  const lines = normalize(markdown).split("\n");
  lines[at.line] = `${lines[at.line].slice(0, at.col)}[${anchor}](${linkUrl(slug)})${lines[at.line].slice(at.col + anchor.length)}`;
  return { ok: true, markdown: lines.join("\n") };
}

export function undoLink(markdown: string, anchor: string, slug: string): EditResult {
  const tag = `[${anchor}](${linkUrl(slug)})`;
  if (!markdown.includes(tag)) return { ok: false, reason: "追加したリンクが、本文に見つかりません(編集されたようです)。" };
  return { ok: true, markdown: markdown.replace(tag, anchor) };
}

export function applySection(markdown: string, section: string): EditResult {
  const body = normalize(markdown).replace(/\s+$/, "");
  const block = section.trim();
  const heading = block.split("\n")[0].trim();
  if (body.includes(heading)) return { ok: false, reason: `同じ見出し「${heading}」がすでにあります。` };
  const lines = body.split("\n");
  // 最後の「## まとめ」などの見出しの前へ。無ければ末尾へ
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^##\s/.test(lines[i])) {
      if (LAST_SECTION.test(lines[i])) at = i;
      break;
    }
  }
  if (at >= 0) lines.splice(at, 0, block, "");
  else lines.push("", block);
  return { ok: true, markdown: `${lines.join("\n")}\n` };
}

export function undoSection(markdown: string, section: string): EditResult {
  const block = section.trim();
  const body = normalize(markdown);
  if (!body.includes(block)) return { ok: false, reason: "追記した節が、本文に見つかりません(編集されたようです)。" };
  return { ok: true, markdown: body.replace(`${block}\n\n`, "").replace(block, "").replace(/\n{3,}/g, "\n\n") };
}

export function applyRelated(markdown: string, title: string, slug: string): EditResult {
  if (hasLinkTo(markdown, slug)) return { ok: false, reason: "すでにこの記事へのリンクがあります。" };
  const body = normalize(markdown).replace(/\s+$/, "");
  const item = `- [${title}](${linkUrl(slug)})`;
  const lines = body.split("\n");
  const at = lines.findIndex((l) => l.trim() === RELATED_HEADING);
  if (at < 0) return { ok: true, markdown: `${body}\n\n${RELATED_HEADING}\n\n${item}\n` };
  // 見出しのあとの箇条書きの最後へ
  let end = at + 1;
  while (end < lines.length && !/^#{1,6}\s/.test(lines[end])) end++;
  let insertAt = end;
  while (insertAt > at + 1 && lines[insertAt - 1].trim() === "") insertAt--;
  lines.splice(insertAt, 0, item);
  return { ok: true, markdown: `${lines.join("\n")}\n` };
}

export function undoRelated(markdown: string, title: string, slug: string): EditResult {
  const item = `- [${title}](${linkUrl(slug)})`;
  const lines = normalize(markdown).split("\n");
  const at = lines.findIndex((l) => l.trim() === item);
  if (at < 0) return { ok: false, reason: "追加した関連記事のリンクが、本文に見つかりません(編集されたようです)。" };
  lines.splice(at, 1);
  // 見出しだけが残ったら、見出しも消す
  const h = lines.findIndex((l) => l.trim() === RELATED_HEADING);
  if (h >= 0) {
    let end = h + 1;
    while (end < lines.length && !/^#{1,6}\s/.test(lines[end])) end++;
    if (lines.slice(h + 1, end).every((l) => l.trim() === "")) lines.splice(h, end - h);
  }
  return { ok: true, markdown: `${lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "")}\n` };
}

export function applyOp(markdown: string, op: GrowthOp): EditResult {
  if (op.type === "section") return op.markdown ? applySection(markdown, op.markdown) : { ok: false, reason: "追記する本文がありません。" };
  if (op.type === "link") return op.anchor && op.targetSlug ? applyLink(markdown, op.anchor, op.targetSlug) : { ok: false, reason: "リンクの指定が足りません。" };
  return op.targetSlug && op.targetTitle ? applyRelated(markdown, op.targetTitle, op.targetSlug) : { ok: false, reason: "リンクの指定が足りません。" };
}

export function undoOp(markdown: string, op: GrowthOp): EditResult {
  if (op.type === "section") return op.markdown ? undoSection(markdown, op.markdown) : { ok: false, reason: "追記した本文の記録がありません。" };
  if (op.type === "link") return op.anchor && op.targetSlug ? undoLink(markdown, op.anchor, op.targetSlug) : { ok: false, reason: "リンクの記録がありません。" };
  return op.targetSlug && op.targetTitle ? undoRelated(markdown, op.targetTitle, op.targetSlug) : { ok: false, reason: "リンクの記録がありません。" };
}

// SEOコンテキストを、既存のリライトプロンプト(rewritePrompts.ts)へ渡す文章にする。
// あわせて、モデル出力の「===SEO_REPORT===」の切り出しと、収益導線(URL・ショートコード)の保護チェックを持つ。
import { SEO_CONFIG } from "./config";
import type { GscRow, ProtectionCheck, SeoAiReport, SeoChange, SeoContext } from "./types";

const P = SEO_CONFIG.prompt;

/** 変更概要(===SUMMARY===)の後ろに続く、SEOレポート(JSON)の区切り。 */
export const SEO_REPORT_DIVIDER = /\n?===\s*SEO_REPORT\s*===\n?/i;

const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
const gscLine = (r: GscRow) => `- ${r.query}(表示${r.impressions}回・クリック${r.clicks}・CTR ${pct(r.ctr)}・平均${r.position.toFixed(1)}位)`;

/** プロンプトに載せるSEOデータのセクション。件数は config.prompt の上限で絞る。 */
export function buildSeoDataSection(ctx: SeoContext): string {
  const blocks: string[] = [];

  blocks.push(`## 対象キーワード(この記事で狙う検索キーワード)\n${ctx.keywords.map((k) => `- ${k.keyword}`).join("\n")}`);

  const suggests = ctx.suggest.merged.slice(0, P.maxSuggestions);
  if (suggests.length > 0) {
    blocks.push(
      `## 検索ニーズ(Googleサジェスト。★=さらに深掘りの検索が続く=需要が高い)\n${suggests
        .map((s) => `- ${s.demand ? "★ " : ""}${s.text}${s.keywords.length > 1 ? `(${s.keywords.length}キーワード共通)` : ""}`)
        .join("\n")}`
    );
  }

  const pages = ctx.competitors.pages.filter((p) => p.ok).slice(0, P.maxCompetitorPages);
  if (pages.length > 0) {
    const lines = pages.map((p, i) => {
      const outline = p.outline
        .filter((h) => h.level !== 1)
        .slice(0, P.maxHeadingsPerCompetitor)
        .map((h) => `${h.level === 2 ? "  ・" : "    -"} ${h.text}`)
        .join("\n");
      return `### 競合${i + 1}: ${p.title || p.url}\n${outline || "  (見出しなし)"}`;
    });
    blocks.push(
      `## 競合上位記事の見出し構成(網羅すべきトピックの参考。文章・表現・構成をそのまま真似ないこと)\n${lines.join("\n")}`
    );
  }

  const missing = ctx.competitors.cooccurrence.filter((c) => c.missing).slice(0, P.maxCooccurrence);
  if (missing.length > 0) {
    blocks.push(`## 競合に頻出するが、この記事に出てこない語(自然に文脈へ織り込める場合のみ使う)\n${missing.map((c) => c.term).join("、")}`);
  }

  if (ctx.gsc.status === "ok") {
    const parts: string[] = [];
    if (ctx.gsc.nearMiss.length > 0) {
      parts.push(`### 惜しいクエリ(順位${SEO_CONFIG.gsc.positionMin}〜${SEO_CONFIG.gsc.positionMax}位。この検索意図に答える内容・見出しを補強する)\n${ctx.gsc.nearMiss.slice(0, P.maxGscRows).map(gscLine).join("\n")}`);
    }
    if (ctx.gsc.lowCtr.length > 0) {
      parts.push(`### 表示回数は多いがCTRが低いクエリ(タイトル・導入の訴求を見直す材料)\n${ctx.gsc.lowCtr.slice(0, P.maxGscRows).map(gscLine).join("\n")}`);
    }
    if (parts.length === 0) {
      parts.push(`### 上位クエリ(参考)\n${ctx.gsc.top.slice(0, P.maxGscRows).map(gscLine).join("\n")}`);
    }
    blocks.push(`## 自社の検索実績(Google Search Console・過去90日。実際にこの記事が表示されているクエリ)\n${parts.join("\n")}`);
  }

  return blocks.join("\n\n");
}

/** プロンプトの末尾に付ける、SEOリライト用のセクション全体(データ+出力形式の指示)。 */
export function buildSeoPromptSection(ctx: SeoContext): string {
  return `
# SEOデータ(収集済み。リライトで不足している検索意図・見出し・FAQを補うための材料)
${buildSeoDataSection(ctx)}
`;
}

/** SEO連携時にリライトのルールへ追加する項目。既存のルールと矛盾する箇所は、ここで例外として明示する。 */
export function buildSeoRules(hasGsc: boolean): string[] {
  return [
    "【SEOリライト】上記「SEOデータ」の検索ニーズ・競合の見出し・共起語・検索実績をもとに、この記事で「不足している情報」を補うこと。ルール1・システムプロンプトの「構成を変えない」の例外として、不足トピックのための見出し(##・###)の追加、既存セクションへの追記、FAQセクションの追加・拡充を認める。ただし既存の見出しの文言と順序は原則そのまま残し、変更するのは検索意図に明らかにそぐわない場合に限る。",
    "【最重要・ペルソナ維持】筆者の最大の強みは「製造業(工場勤務)からITエンジニアへ転職した実体験」である。既存の体験談のエピソード・具体的な数字・感情表現・口調・吹き出しの台詞は、削除・要約・一般論への置き換えをしないこと。一般論だけのAI臭い文章に書き換えないこと。追記する文章も、このブログの語り口(筆者が読者の隣で語りかけるトーン)で書くこと。",
    "競合記事・サジェストは「何を扱うべきか」を知るための材料であり、事実の出典ではない。競合の記述(料金・数値・サービス内容・資格名・条件など)をそのまま転記しないこと。元記事に無い具体的な事実を追記する場合は、一般に確実な内容か、元記事の記述から言える内容に限り、追記した事実はすべてSEOレポートの factChecks に1件ずつ列挙すること(公開前に筆者が公式情報で確認する)。競合が扱っているサービス・商品が、この記事が扱っているものと同一か別物かを取り違えないこと。",
    "筆者が体験していない具体的なエピソード・数字・固有名詞を創作しないこと。体験談を足すとより強くなる箇所は、本文には書かず、SEOレポートの experienceHints に「どこに、どんな体験を足すとよいか」として提案する。客観的な情報(制度・用語の説明など)は、一般的に知られた正確な内容に限って追記する。",
    "【重複・冗長の防止】複数のキーワードが指定されていても、1つの記事として統合する。同じ趣旨の見出しを複数作らない。既存の本文で既に説明している内容は、言い換えて繰り返さない。競合の文章・見出しをそのままコピーしない。追記の総量は、元の本文の文字数の3割以内に必ず収めること(FAQは最大5問、1問の答えは2〜3文。新しい見出しの追加は、検索ニーズの根拠があるものに絞る)。",
    "【FAQ】検索ニーズの中から疑問の形をしているもの(「〜とは」「〜できる?」「〜きつい?」など)を根拠に、記事の末尾付近に「よくある質問」の見出しとQ&Aを置く(既にFAQがあれば、その形式に合わせて拡充する)。最大5問。答えは簡潔にし、可能なら筆者の立場からの一言を添える。",
    "【収益導線の保護】本文中のURLを含むもの(アフィリエイトのリンク・バナー・計測用の画像、内部リンク、CTA、ブログカード用のリンク行、画像)と、[vc-mylinkbox ...] などのショートコードは、URL・パラメータ・タグ・属性を一字一句変えず、削除せず、順序と位置を保つこと。それらの前後に文章を足すのは構わないが、リンクの行そのものを書き換えない・統合しない・別の位置へ移動しない。新しいURLは作らない(既存の「挿入する内部リンク」の指定を除く)。",
    "タイトルとメタディスクリプションは、本文には書かず、SEOレポートの titleSuggestions / metaDescriptionSuggestions に案(各3〜4案、方向性の異なるもの)として出す。この中から最適なものがプログラムで選ばれ、検索結果の表示にそのまま使われる。タイトル案は、主キーワード(対象キーワードの先頭)を先頭寄りに自然に含め、全角28〜34文字。メタディスクリプション案は、全角110〜130文字で、読者の悩みと記事で得られることを書き、文末は「。」で終える。どちらも、本文に書かれていない事実・数字・効果(「年収〇〇万円アップ」など)や、「絶対」「必ず」「誰でも」といった断定・誇大表現を含めない。" +
      (hasGsc ? "CTRが低いクエリがある場合は、そのクエリの検索意図に応える訴求にする。" : ""),
    `本文の変更概要(===SUMMARY===の次の行〜)の後に、単独の行で "===SEO_REPORT===" と書き、その次の行から、次の形式のJSONだけを出力すること(コードフェンスで囲まない。キーはこの名前のまま):
{"changes":[{"basis":"サジェスト|GSC|競合見出し|共起語|FAQ|その他","reference":"根拠にしたクエリ・見出し・語句","location":"追記した本文の位置(見出し名など)","action":"何を追記・変更したか(1文)"}],"titleSuggestions":["..."],"metaDescriptionSuggestions":["..."],"experienceHints":["..."],"factChecks":["今回追記した事実の一覧(例: 〇〇の受講料は月額△△円と記載)"]}
changes は、今回の追記・変更ごとに1件ずつ、reference には上記「SEOデータ」に実際に載っているクエリ・見出し・語句だけを書き(載っていない競合見出しやクエリを根拠にしない。根拠が無い追記は basis を「その他」にする)、「どのクエリ・競合見出しを補うために、どこに何を追記したか」が分かるように書く。`,
  ];
}

/** SEOレポート(JSON)の続き生成用の指示。継続生成の末尾に付ける。 */
export const SEO_CONTINUATION_SUFFIX =
  '\n本文と変更概要の後に、単独の行で "===SEO_REPORT===" と書き、続けてSEOレポートのJSON(changes / titleSuggestions / metaDescriptionSuggestions / experienceHints / factChecks)を出力すること。';

function strings(value: unknown, max = 5): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim()).slice(0, max)
    : [];
}

/** モデル出力から、SEOレポートのJSON部分を切り離す。JSONが壊れていても本文は失わず、report=null で返す。 */
export function splitSeoReport(text: string): { rest: string; report: SeoAiReport | null; raw: string | null } {
  const match = text.match(SEO_REPORT_DIVIDER);
  if (!match || match.index === undefined) return { rest: text, report: null, raw: null };
  const rest = text.slice(0, match.index);
  const raw = text.slice(match.index + match[0].length).trim();

  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return { rest, report: null, raw };
  try {
    const json = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    const changes: SeoChange[] = Array.isArray(json.changes)
      ? json.changes
          .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null)
          .map((c) => ({
            basis: String(c.basis ?? ""),
            reference: String(c.reference ?? ""),
            location: String(c.location ?? ""),
            action: String(c.action ?? ""),
          }))
          .filter((c) => c.action)
          .slice(0, 40)
      : [];
    return {
      rest,
      raw,
      report: {
        changes,
        titleSuggestions: strings(json.titleSuggestions),
        metaDescriptionSuggestions: strings(json.metaDescriptionSuggestions),
        experienceHints: strings(json.experienceHints, 8),
        factChecks: strings(json.factChecks, 20),
      },
    };
  } catch {
    return { rest, report: null, raw };
  }
}

// ─── 収益導線の保護チェック ────────────────────────────────────────────────

const URL_PATTERN = /https?:\/\/[^\s)\]>"'<]+/g;
/** 記事内の相対パスのリンク/画像(内部リンク・CTA) */
const RELATIVE_LINK_PATTERN = /\]\((\/[^)\s]*)\)/g;
/** ブログカード・商品リンク等のショートコード(吹き出し [sc ...] は台詞を磨くので対象外) */
// 旧形式の吹き出し(「> ![sc-balloon-l](アイコンURL)」の囲み)も、同じくアイコンなので対象外
const BALLOON_PATTERN = /\\?\[sc\s+[^\]]*?\\?\]|!\[sc-balloon[^\]]*\]\([^)]*\)/g;
/** 吹き出しキャラクターのアイコン画像(avatar・easy-peasy_xxx。-150x150 などのサイズ違いを含む)。収益導線ではない。 */
const BALLOON_ICON_URL = /\/(avatar|easy-peasy_[A-Za-z0-9]+)(-\d+x\d+)?\.(png|jpe?g|webp|gif)$/i;
const SHORTCODE_PATTERN =/\[vc-[a-z0-9_-]+[^\]]*\]/gi;

function countMap(items: string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const item of items) map.set(item, (map.get(item) ?? 0) + 1);
  return map;
}

/** 本文から、保護すべき文字列(URL・相対リンク・ショートコード)を出現回数つきで集める。 */
export function collectProtectedTokens(rawMarkdown: string): Map<string, number> {
  // 生HTMLの <a href="...&amp;..."> をMarkdownのリンクへ置き換えても同じURLとして数える。
  // 吹き出し([sc ...])と、そのキャラクターのアイコン画像は、既存のリライトが感情(emotion)に応じて差し替えたり、
  // 「キャラの画像だけの行」を吹き出しへ変換する指示も出せるため、収益導線ではなく保護の対象から外す。
  const markdown = rawMarkdown.replace(/&amp;/g, "&").replace(BALLOON_PATTERN, " ");
  const tokens = [
    ...(markdown.match(URL_PATTERN) ?? []).map((u) => u.replace(/[.,、。]+$/, "")).filter((u) => !BALLOON_ICON_URL.test(u)),
    ...[...markdown.matchAll(RELATIVE_LINK_PATTERN)].map((m) => m[1]),
    ...(markdown.match(SHORTCODE_PATTERN) ?? []),
  ];
  return countMap(tokens);
}

/**
 * リライト後の本文に、元の収益導線(URL・内部リンク・ショートコード)が1つも欠けていないかを確認する。
 * 出現回数も比較する(同じURLが2回あれば、2回以上残っていること)。数字の欠落は警告として返す。
 */
export function checkProtectedElements(original: string, rewritten: string): ProtectionCheck {
  const before = collectProtectedTokens(original);
  const after = collectProtectedTokens(rewritten);
  const missing: string[] = [];
  for (const [token, count] of before) {
    const now = after.get(token) ?? 0;
    if (now < count) missing.push(now === 0 ? token : `${token}(${count}箇所のうち${count - now}箇所が欠落)`);
  }

  // 数字(年収・年数・金額など)は、体験談の説得力の元。URLの中の数字は除いて比較する
  const withoutUrls = (s: string) => s.replace(URL_PATTERN, " ").replace(SHORTCODE_PATTERN, " ");
  const numbers = (s: string) => new Set((withoutUrls(s).normalize("NFKC").match(/\d+(?:[.,]\d+)*/g) ?? []).filter((n) => n.length >= 2 && !/^20\d\d$/.test(n)));
  const afterNumbers = numbers(rewritten);
  const missingNumbers = [...numbers(original)].filter((n) => !afterNumbers.has(n)).slice(0, 30);

  return { ok: missing.length === 0, missing, missingNumbers };
}

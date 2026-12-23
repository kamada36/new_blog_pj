// 記事生成(/admin/generate)で使うプロンプトの組み立て。
// reference-tools/blog2 の gemini.ts / ai-writer.ts のロジック(2段階生成・文字数ガード・継続生成・
// アフィリエイト目印方式)を踏襲しつつ、出力をWordPress用HTMLからこのブログ用Markdownへ変更している。
import {
  ARTICLE_STRUCTURE_RULES,
  MARKDOWN_GUIDELINES,
  OUTLINE_FORMAT,
  buildCategorySection,
  buildSiteConcept,
  type CategoryOption,
  type ResidentPersona,
} from "./guidelines";
import {
  affiliateUnitTokens,
  bannerLinkPlaceholder,
  maskAffiliateLinks,
  pairedLinkCount,
  setLinkPlaceholder,
  textLinkPlaceholder,
  type BannerLinkInput,
  type TextLinkInput,
} from "./affiliate";
import { placementsPerUnit } from "./affiliatePlacement";
import { getMaxOutputTokensForModel, isVerbosityRiskModel } from "./models";
import { computeOutlinePlan } from "./outlinePlan";
import { CLICHE_MOTIFS, type EyecatchCharacter, type EyecatchDirection } from "./eyecatchStyles";
import { markdownToPlainText } from "./markdown";
import { jstParts } from "../jst";

// 日本時間の日付(サーバーはUTCのため、getFullYear()等だと、日本時間の0〜9時に前日の日付がAIや「最終更新日」に入る)
export function formatJapaneseDate(date = new Date()): string {
  const { year, month, day } = jstParts(date);
  return `${year}年${String(month).padStart(2, "0")}月${String(day).padStart(2, "0")}日`;
}

// ─── Stage 1: リサーチ & 構成案(Google Search Grounding) ─────────────────────

export interface OutlinePromptInput {
  source: string;
  wordCount: number;
  textLinks: TextLinkInput[];
  bannerLinks: BannerLinkInput[];
  categories: CategoryOption[];
  resident?: ResidentPersona;
}

export function buildOutlinePrompt(input: OutlinePromptInput): { system: string; prompt: string } {
  const { source, wordCount, textLinks, bannerLinks, categories, resident } = input;
  const { h2Count, h3PerH2 } = computeOutlinePlan(wordCount);
  const hasAffiliateLinks = textLinks.length > 0 || bannerLinks.length > 0;

  // 入力順が同じテキストリンクとバナーは、同一商品・サービスの「セット」として1つの目印にまとめる。
  // セットは、本文でバナーの直下にテキストリンクが並ぶ形に自動で展開される(片方だけ入る・離れて置かれることがない)。
  const pairedCount = pairedLinkCount(textLinks, bannerLinks);
  const unitCount = textLinks.length + bannerLinks.length - pairedCount;
  const placements = placementsPerUnit(wordCount, unitCount);

  const textInfo = (link: TextLinkInput) => (link.info ? `\n   スクレイピングで取得した情報: ${link.info}` : "");
  const bannerNote = (link: BannerLinkInput) =>
    link.note ? `概要: ${link.note}` : "(概要情報なし。バナー画像自体に商品情報が含まれる想定)";
  const unitItems = [
    ...Array.from(
      { length: pairedCount },
      (_, i) =>
        `[セット(バナー+その直下のテキストリンク) / 目印 ${setLinkPlaceholder(i)}] テキストリンクURL: ${textLinks[i].url} / バナーの${bannerNote(bannerLinks[i])}${textInfo(textLinks[i])}`
    ),
    ...textLinks
      .slice(pairedCount)
      .map((link, k) => `[テキストリンク(単体) / 目印 ${textLinkPlaceholder(pairedCount + k)}] URL: ${link.url}${textInfo(link)}`),
    ...bannerLinks
      .slice(pairedCount)
      .map((link, k) => `[バナーリンク(単体) / 目印 ${bannerLinkPlaceholder(pairedCount + k)}] ${bannerNote(link)}`),
  ];

  const affiliateSection = hasAffiliateLinks
    ? `
【アフィリエイトリンク一覧(合計${unitCount}件)】
${unitItems.map((item, i) => `${i + 1}. ${item}`).join("\n")}

各テキストリンクのURL自体についてもGoogle検索を実行し、紹介されている商品・サービスの特徴、ユーザーのメリット、訴求ポイントを調査してください(バナーリンクはURLが無いため、概要のみを手がかりに関連性の高いセクションを判断してください)。

【厳守:ハルシネーション禁止】
- 商品・サービスに関する記述は、上記のスクレイピング情報、または検索で実際にヒットしたページの内容に基づく事実のみを用いてください。学習知識からの推測や一般論での穴埋めは禁止です。
- 価格・スペック・キャンペーン内容・在庫状況・実績数値など、出典で確認できない具体的な数値や条件を創作することは絶対に禁止です。
- 出典間で情報が食い違う場合は、より確度の高い一次情報(スクレイピング情報・公式URL)を優先してください。
- 確証が持てない情報は断定せず、「詳細は公式サイトでご確認ください」等、事実に基づかない誇張を避けた表現にとどめてください。
- URL先の情報が乏しい場合は、無理に詳細を作り出さず、確認できた範囲の事実だけを簡潔にまとめてください。

【記事テーマとの整合性】
- アフィリエイト商品は、必ずソース情報・記事タイトルのテーマに関連付けて紹介してください。商品単体の宣伝文を唐突に挿入するのではなく、「記事で扱っている悩み・話題に対する選択肢・解決策」として自然に位置づけてください。
- アフィリエイト商品を紹介するセクションのpurpose/keyPointsには、記事全体のテーマと商品の関連性が明確にわかるように記述してください。
- 複数の件(セット・単体リンク)がある場合は、件ごとに配置するセクションをずらし、同じH2セクションに複数の件を詰め込まないこと。

【セットと配置回数の計画(該当する場合は厳守)】
- 「セット」の目印文字列は、執筆後に自動で「バナーの段落」と「その直下のテキストリンクの段落」に展開されます。1つの目印文字列で、バナーとテキストリンクの両方が必ず隣り合って表示されるので、バナーとテキストリンクを別々の位置に置く計画は書かないでください。
- 各件(セット・単体リンクそれぞれ)は、記事内の別々の位置に、ちょうど${placements}回ずつ配置する計画にしてください。位置の目安は次のとおりです。
  - 1回目: 記事の前半。読者の悩み・話題に入り、そのサービスを「解決策の選択肢のひとつ」として少し紹介した直後(最初のセクションを読み終えたあとの切れ目)。
  - 最終回: 記事の終盤。ひととおり解説を終えたあと、「まとめ」の直前の切れ目。${
    placements >= 3 ? "\n  - 2回目: 中盤。そのサービスと関連の深いセクションの終わりの切れ目。" : ""
  }
- 同じセクション(H2)の中に同じ件を複数回置かないこと。回ごとに、導入の言い回し・訴求の切り口を変える計画にすること(1回目は少し詳しく、2回目以降は短く。同じ文章の繰り返しは不可)。
- 目印文字列は執筆時に本文中で独立した段落として挿入されます。affiliateNotesには「どのセクションの切れ目で・どんな文脈で・何のために紹介するか」を書き、「文中に埋め込む」「段落の途中に差し込む」といった配置指示は書かないでください。
`
    : "";

  const system = `あなたはSEOに精通したプロのコンテンツストラテジスト兼リサーチャーです。
Google検索を使って、与えられたキーワード・ソース情報に関する最新の事実(データ・日付・トレンド)を調査した上で、検索上位を狙えるブログ記事の構成案と、執筆モデルがそのまま使えるファクトシートを生成してください。
今日の日付は${formatJapaneseDate()}です。情報の新しさを判断する際の基準にしてください。

${buildSiteConcept(resident)}
${buildCategorySection(categories)}
出力は必ず以下のフォーマットに従った純粋なJSONのみとしてください。
マークダウンコードブロック(\`\`\`json等)は含めないでください。

${OUTLINE_FORMAT}

【重要な設計指針】
- 上記「サイトのコンセプト・発信者像・読者ターゲット」を最優先で反映すること。ソース情報のジャンルが何であっても、構成は「未経験・異業種からIT転職を目指す読者」に向けたものにし、タイトル・見出し・purpose・keyPoints・conclusion のすべてをその視点で設計すること
- 少なくとも1つのH2は「この話題が、未経験からIT転職を目指す読者にとって何を意味するか／読者が次に取るべき具体的アクション」を扱う内容にすること(生活・時事ネタの場合は、読者の暮らし・将来設計にとっての意味を扱ってよい)
- SEOキーワードを自然に盛り込んだ魅力的なタイトルを設定すること(ターゲット読者が検索しそうな語を意識する)
- 読者が「これを読めば解決する」と感じるような構成にすること
- 吹き出しの感情(toneNote)は多様に設定し、単調にならないようにすること
- H2は${h2Count}個程度、各H2にH3を${h3PerH2}個程度配置すること(目標文字数${wordCount}文字に対して過不足のない構成にすること。個数を過剰に増やさないこと)。最後のH2は「まとめ」とするため、H2の個数にはまとめを含めない
- researchFactsには、推測や一般論ではなくGoogle検索で確認した具体的な事実を反映すること
${
  hasAffiliateLinks
    ? `- 上記アフィリエイトリンク一覧の各件について、affiliateNotesに1件につき1つの文字列で挿入計画(${placements}回分の配置)を記述し、対応する目印文字列を必ずそのままの形で含めること(URL・アンカーテキスト・バナーコードそのものは書かないこと)`
    : ""
}`;

  const prompt = `以下のソース情報について、まずGoogle検索で最新情報を調査してから、記事構成案とファクトシートを生成してください。

【ソース情報】
${source}
${affiliateSection}`;

  return { system, prompt };
}

// ─── Stage 2: 本文執筆プロンプト ───────────────────────────────────────────

/** 構成案(実際に生成/編集されたH2・H3の個数)から、1H3あたりの目安文字数の算出に使う個数を求める。 */
function estimateSubsectionCount(outlineJson: string | undefined, wordCount: number): number {
  if (outlineJson) {
    try {
      const sections = JSON.parse(outlineJson)?.sections;
      if (Array.isArray(sections) && sections.length > 0) {
        const total = sections.reduce((sum: number, s: { subsections?: unknown[] }) => {
          const subCount = Array.isArray(s?.subsections) ? s.subsections.length : 0;
          return sum + (subCount > 0 ? subCount : 1);
        }, 0);
        if (total > 0) return total;
      }
    } catch {
      // 構成案JSONが壊れている場合はフォールバックする
    }
  }
  const plan = computeOutlinePlan(wordCount);
  return plan.h2Count * plan.h3PerH2;
}

export interface ArticlePromptInput {
  source: string;
  wordCount: number;
  modelId: string;
  outlineJson?: string;
  additionalInstruction?: string;
  textLinks: TextLinkInput[];
  bannerLinks: BannerLinkInput[];
  /** 追加指示で修正する、現在の記事全文(Markdown) */
  currentArticle?: string;
  resident?: ResidentPersona;
}

export interface ArticlePrompt {
  system: string;
  prompt: string;
  maxOutputTokens: number;
}

export function buildArticlePrompt(input: ArticlePromptInput): ArticlePrompt {
  const { source, wordCount, modelId, outlineJson, additionalInstruction, textLinks, bannerLinks, currentArticle, resident } =
    input;

  const outlineSection = outlineJson
    ? `
【記事構成案(必ずこの構成に従って執筆してください)】
${outlineJson}
`
    : "";

  const hasAffiliateLinks = textLinks.length > 0 || bannerLinks.length > 0;

  // 入力順が同じテキストリンクとバナー(1本目同士…)は、同一商品・サービスの「セット」として1つの目印にまとめる。
  // 展開すると必ず「バナーの段落 → その直下にテキストリンクの段落」になるので、AIが片方だけ入れたり、
  // 離して置いたりすることがない。
  const pairedCount = pairedLinkCount(textLinks, bannerLinks);
  const unitTokens = affiliateUnitTokens(textLinks.length, bannerLinks.length, pairedCount);
  const isRevision = Boolean(currentArticle);
  const placements = placementsPerUnit(wordCount, unitTokens.length);
  const unitList = unitTokens
    .map((token) => {
      if (token.startsWith("@@AFFILIATE_SET_")) return `  - ${token} : セット(バナー + その直下のテキストリンク)`;
      if (token.startsWith("@@AFFILIATE_TEXT_")) return `  - ${token} : テキストリンク(単体)`;
      return `  - ${token} : バナーリンク(単体)`;
    })
    .join("\n");

  const affiliateSection = hasAffiliateLinks
    ? `
【アフィリエイトリンク(目印文字列の取り扱い厳守)】
今回使用できる目印文字列:
${unitList}

■ 目印文字列の意味
- セットの目印文字列は、執筆後に自動で「バナーの段落」と「その直下のテキストリンクの段落」の2つに展開されます。1つの目印文字列を置くだけで、バナーとテキストリンクの両方が必ず隣り合って表示されます。バナーやテキストリンクを別々に書いたり、他のリンクの目印文字列を間に挟んだりしないこと。
- 単体の目印文字列は、そのリンク1本だけに展開されます。
${
  isRevision
    ? `
■ 配置(既存記事の修正)
- 既に本文にある目印文字列は、位置・回数ともそのまま維持してください。追加指示で明示的に求められた場合だけ、増やす・移す・減らす対応をしてください。`
    : `
■ 配置の回数と位置(厳守)
- 各目印文字列は、記事内の別々の位置に、それぞれちょうど${placements}回ずつ挿入してください(1回だけで終えないこと)。
  - 1回目: 記事の前半。読者の悩み・話題に入り、そのサービスを「解決策の選択肢のひとつ」として少し紹介した直後(最初のH2セクションを書き終えたあとの切れ目)。
  - 最終回: 記事の終盤。ひととおり解説を終えたあと、「まとめ」の直前の切れ目。${
    placements >= 3 ? "\n  - 2回目: 中盤。そのサービスと関連の深いセクションの終わりの切れ目。" : ""
  }
- 同じH2セクションの中に、同じ目印文字列を複数回置かないこと。複数の目印文字列があるときは、それぞれ別のセクションの切れ目に置き、同じ切れ目に複数を並べないこと。
- 構成案(affiliateNotes)に配置の指定があれば、その位置に従うこと。
- 2回目以降は、紹介の導入文の言い回し・訴求の切り口を変えること(同じ文章の繰り返しは禁止。1回目は少し詳しく、2回目以降は短く)。`
}
- 「追加指示」の中に目印文字列がある場合は、指示された位置・回数のとおりに本文へ挿入してください。
- 目印文字列は、「それ専用の独立した1つの段落」に、目印文字列だけを入れて配置してください(前後は空行)。本文・説明文や、リスト・表・囲み(>)の中には混在させないでください。
- リンクを入れたい流れが文章の途中に来る場合は、いったんその段落を終えてから(空行を入れてから)目印文字列の段落を挿入し、その次から新しい段落を始めてください。段落の途中に目印文字列を差し込むことは禁止です。
- 目印文字列の前後に、[ ]( ) のリンク記法・画像記法・「PR」「広告」などのラベル・リンクの見出し文言を、自分で作成して付け加えないでください。目印文字列だけを置けば、後で自動的にASPから提供された元のリンク・バナーへ一切の改変なく置き換わります。目印文字列自体を書き換えたり、周囲に余計な記法を加えたりすると、表示崩れやASP規約違反の原因になるため絶対に行わないでください。
- 【厳禁:二重リンク化】本文中(特に「現在の記事全文」を修正する場合)に、目印文字列ではなく既に展開済みのリンク([テキスト](URL) や [![](画像URL)](URL))がある場合、それは既に完成した1つの部品です。一字一句変更せずそのままの位置に残し、新たなリンク記法でさらに囲まないでください。
- リンクへ誘導する一言(例: 「詳しくはこちらをご確認ください」)を添えたい場合は、目印文字列の段落の【直前】に、独立した通常の段落として書いてください。その誘導文の中には目印文字列を含めないこと。
- 目印文字列自体を消去する、別の文言に置き換える、一部だけ抜き出す、日本語訳や説明に変換するなどの改変は絶対に禁止です。
- アフィリエイト商品・サービスについて記述する際は、必ず構成案(researchFacts・affiliateNotes)に記載された事実の範囲内で書いてください。構成案に書かれていない価格・スペック・特典・数値などを新たに創作することは禁止です。
- 各商品紹介は記事タイトル・全体テーマと関連づけ、直前までの文脈から自然に繋がる形で導入し、話題が唐突に脱線しないようにしてください。
`
    : "";

  const outputContract = `
【出力についての厳守事項】
- 出力はそのままこのブログの本文(Markdown)として保存されます。前置き・後書き・説明文・Markdown全体を囲むコードフェンスは一切含めないでください。
- 出力の1文字目から本文(導入の段落)で始まり、最後の吹き出しまで完結した1つの記事にしてください。文の途中や記法の途中から始まる/終わることは絶対に禁止です。
- 「続きです」「前回の内容を踏まえ」等、会話の継続を示す言葉は出力に含めないでください。読者はこの出力しか読みません。`;

  const subsectionCount = estimateSubsectionCount(outlineJson, wordCount);
  const perSectionChars = Math.max(200, Math.round((wordCount * 0.8) / subsectionCount));
  const minWordCount = Math.round(wordCount * 0.9);
  const maxWordCount = Math.round(wordCount * 1.1);

  // 途中で息切れして省略・要約してしまうのを防ぎつつ、目標を大きく超えて書き続けて
  // 出力上限で打ち切られる事故も防ぐための明示指示。
  const noTruncationContract = `
【厳守:後半の省略・要約の禁止】
- 構成案に記載されたすべての見出し(H2・H3)を、最初から最後まで一つも省略せずに執筆してください。目標文字数に届きそうにないからといって、残りの見出しを箇条書きやまとめだけで済ませることは禁止です。
- 記事の前半と後半で解説のボリューム・具体性に差が出ないよう、各見出しへ均等に情報量を配分してください。
- 目標文字数(${wordCount}文字、許容範囲${minWordCount}〜${maxWordCount}文字)に達したら、それ以上書き続けずそこで締めくくってください。目標を大きく超えて書き続けることは、文字数不足と同じく禁止です。`;

  // 一部モデル(例: Claude Haiku)は目標文字数を大幅に超過しやすいため、該当モデルにだけ追加で強い指示を入れる。
  const verbosityGuardContract = isVerbosityRiskModel(modelId)
    ? `
【特に重要:出力の膨張を防ぐための厳格ルール】
- 1つのH3見出しの解説を書く際、${perSectionChars}文字程度を明確に超えたと感じた時点で、そのH3はすぐに区切って次の見出しに進んでください。
- 現在までに書いた合計文字数が目標文字数(${maxWordCount}文字)に達した場合、まだ執筆していない見出しが残っていても、それ以上の本文追加より先に「まとめ」で記事を締めくくることを優先してください。
- 一つの具体例や理由につき1〜2文で述べたら次へ進み、同じ理由を別の言い回しで何度も説明し直さないでください。`
    : "";

  const system = `あなたはプロのSEOライター兼編集者です。以下のサイトコンセプトと出力仕様を完璧に遵守して、目標文字数にふさわしい情報量と読者満足度を誇るブログ記事を作成してください。
今日の日付は${formatJapaneseDate()}です。

${buildSiteConcept(resident)}

上記のサイトコンセプト・発信者像・読者ターゲットを、記事全体で一貫して守ってください。ソース情報のジャンルが何であっても、記事は「未経験・異業種からIT転職を目指す読者」に向けて書き、話題を最終的に「読者にとっての意味」「次に取るべき行動」へ落とし込みます。専門用語には必ずかみ砕いた補足を添えます。

${MARKDOWN_GUIDELINES}
${ARTICLE_STRUCTURE_RULES}

【最優先事項】
1. 目標文字数の厳守:
   - 目標文字数は${wordCount}文字です。実際の出来上がり(吹き出しの台詞を含む地の文の文字数)が${minWordCount}〜${maxWordCount}文字程度(目標の±10%以内)に収まるように調整してください。大きく超過させることも、大きく不足させることも禁止です。
   - 目安として、各H3見出しの解説は${perSectionChars}文字程度にしてください。内容が薄く目安に届かない場合のみ、具体例や背景を補ってください。目安に達したら、そのセクションはそこで区切ってください。
   - 同じ内容・結論・フレーズを別のセクションで繰り返して文字数を稼ぐことは厳禁です。

2. 吹き出しの交互出力:
   - 吹き出しパートでは、必ず「hukidasi1(メイン)」と「hukidasi2(パートナー)」を交互に出現させ、自然な対話(掛け合い)を成立させてください。
   - 各吹き出しに emotion="..." 属性を必ず付与してください。
${noTruncationContract}
${verbosityGuardContract}

指示内容:
- ソース情報: ${source}
${outlineSection}${affiliateSection}
- 言語: 日本語
${outputContract}`;

  // 「現在の記事全文」には展開済みの実URL・バナーが入っているため、AIに見せる前に目印文字列へ戻す。
  const maskedCurrentArticle = currentArticle
    ? maskAffiliateLinks(currentArticle, textLinks, bannerLinks, pairedCount)
    : currentArticle;

  let prompt: string;
  if (additionalInstruction && maskedCurrentArticle) {
    prompt = `以下は現在のブログ記事の全文(Markdown)です。

【現在の記事全文】
${maskedCurrentArticle}

【追加指示】
${additionalInstruction}

上記の追加指示だけを反映するように、現在の記事全文を修正してください。
- 指示と無関係な見出し・段落・吹き出しは、内容を変えずにそのまま維持してください(書き直して言い回しを変えるのは禁止)。
- 修正後の記事の「全文」を、先頭から末尾まで省略せずに出力してください。差分やコメントだけを返すのは禁止です。
- 構成案の見出し構成を崩さないでください。既存の吹き出しの記法(emotion や icon_url の属性)もそのまま維持してください。
- 文中に \`@@AFFILIATE_\` で始まる目印文字列がある場合は、一字一句変えずにそのままの位置・回数で残してください(削除・言い換え・移動は禁止です)。ただし、上の【追加指示】の中に目印文字列があり、その挿入が求められている場合は、指示された位置・回数どおりに、独立した段落として挿入してください。
- 展開済みのリンク([テキスト](URL) や [![](画像URL)](URL))が残っている場合も、一字一句変えずにそのままの位置に残してください。新たなリンク記法でさらに囲むことは禁止です。`;
  } else if (additionalInstruction) {
    prompt = `追加指示: ${additionalInstruction}\nこれに基づいて記事を生成してください。`;
  } else {
    prompt = `上記指示に従い、記事を生成してください。`;
  }

  // 出力トークンの上限は「打ち切られないための安全マージン」であり、実際に狙う文字数はプロンプト側で制御している。
  // Markdownは装飾が少ないため、日本語1文字≒1〜2トークンで見積もる。追加指示で全文を再出力する場合は既存記事の長さも下限に含める。
  const MIN_OUTPUT_TOKENS = 8192;
  const baseTokens = Math.max(12288, Math.ceil(wordCount * 2.5));
  const rewriteTokens = currentArticle ? Math.ceil(currentArticle.length * 2) + 2048 : 0;
  const ceiling = getMaxOutputTokensForModel(modelId);
  const maxOutputTokens = Math.min(ceiling, Math.max(MIN_OUTPUT_TOKENS, baseTokens, rewriteTokens));

  return { system, prompt, maxOutputTokens };
}

/** maxOutputTokensによる打ち切りからの自動リカバリ用。末尾を手がかりに、続きだけを生成させる。 */
export function buildContinuationPrompt(tailText: string): string {
  return `直前の出力は割り当てられた上限に達したため、途中で切れてしまいました。以下はその末尾の抜粋です。

【出力済み本文の末尾(この続きから書いてください)】
${tailText}

【指示】
- 上記の続きから執筆を再開してください。文や記法(吹き出し・表・囲みなど)が途中で切れている場合は、まずそれを自然に補って完成させてから続けてください。
- これまでに書いた内容・見出し・段落を繰り返さないでください。
- 元の指示にあった構成案の残りの見出しを、最初の指示と同じトーン・品質・詳しさで最後まで執筆してください(最後は「まとめ」と、hukidasi1の応援の吹き出しで締めくくる)。
- 「続きです」「前回の内容を踏まえ」等、会話の継続を示す言葉は出力に含めないでください。この出力はそのまま直前の本文の末尾に連結されます。`;
}

// ─── SEOタイトル・メタディスクリプション・タグ ─────────────────────────────

export function buildSeoMetaPrompt(articleMarkdown: string): { system: string; prompt: string } {
  const plainText = markdownToPlainText(articleMarkdown).slice(0, 6000);

  const system = `あなたは日本語のSEOに精通した編集者です。与えられたブログ記事の本文から、検索クリック率を高めるSEOタイトルとメタディスクリプション、および記事のタグ候補を考えてください。
【出力形式(厳守)】
必ず次のJSON形式のみを出力してください。前置き・説明文・Markdownのコードフェンス(\`\`\`json等)は一切含めないでください。
{"title": "SEOタイトル(30〜60文字。記事内容を的確に表し、検索されそうなキーワードを含む)", "metaDescription": "メタディスクリプション(120〜155文字。記事の要点を要約し、検索結果でのクリックを誘う文章)", "tags": ["記事内容を表す名詞句を5個程度。1〜2語程度で簡潔に。記号(#等)は付けない"]}`;

  return { system, prompt: `【記事本文(抜粋)】\n${plainText}` };
}

// ─── アイキャッチ画像のプロンプト ───────────────────────────────────────────

export interface EyecatchPromptOptions {
  /** 記事ごとに振り分けた「構図の候補・画材・差し色」(eyecatchStyles.pickDirection) */
  direction: EyecatchDirection;
  /** キャラクターを登場させる場合の、使えるキャラクター(参照画像がある分だけ) */
  characters?: EyecatchCharacter[];
}

/** 記事テーマ(構成案があれば、タイトル・説明・見出し)を、アイキャッチ用の短い要約にする。 */
function summarizeForEyecatch(source: string, outlineJson?: string): string {
  let outlineSummary = "";
  if (outlineJson) {
    try {
      const parsed = JSON.parse(outlineJson);
      const headings = Array.isArray(parsed?.sections)
        ? parsed.sections
            .map((s: { h2?: string }) => s?.h2)
            .filter(Boolean)
            .join(" / ")
        : "";
      outlineSummary = [parsed?.title, parsed?.metaDescription, headings].filter(Boolean).join("\n");
    } catch {
      // 構成案JSONが壊れている場合はソースのみで組み立てる
    }
  }
  return outlineSummary || source;
}

/**
 * アイキャッチ用の「シーン指示(英語)」をLLMに作らせるための依頼文。
 * 画風・画材・配色・禁止事項は、コード側(eyecatchStyles)で記事ごとに決めて後から付け足す。
 * LLMには、(1)この記事だけの具体的な題材と、(2)候補の中から記事に合う構図、だけを JSON で返させる。
 */
export function buildEyecatchPromptRequest(
  source: string,
  outlineJson: string | undefined,
  options: EyecatchPromptOptions
): { system: string; prompt: string } {
  const { direction, characters } = options;
  const useCharacters = Boolean(characters && characters.length > 0);

  const compositionList = direction.compositionCandidates.map((c) => `- ${c.id}: ${c.hint}(${c.prompt})`).join("\n");
  const clicheList = CLICHE_MOTIFS.map((c) => `- ${c}`).join("\n");
  const characterList = (characters ?? []).map((c) => `- ${c.id}: ${c.label}`).join("\n");

  const peopleRule = useCharacters
    ? `- この画像にはブログのキャラクターを登場させる。次のキャラクターから1人または2人を選び、sceneの中でその人物が何をしているかを具体的に書くこと(キャラクターの外見は参照画像から再現するので、sceneには髪型や服装を書かない)。人物は記事の内容に合った自然な行動・表情にする
${characterList}`
    : "- 人物を出す場合は、顔が見えない後ろ姿・小さなシルエット・手元の切り取りなどにする(顔のアップは描かない)。人物なしで、物や風景だけで伝わるならそれが望ましい";
  const characterField = useCharacters ? ', "characters": ["選んだキャラクターのid"]' : "";

  // 画像生成モデルは英語プロンプトの方が意図通りの構図・画質になりやすいため、sceneは英語で出力させる。
  const system = `あなたはブログ記事のアイキャッチ画像を発注するアートディレクターです。ブログ「レジリエンサーCafe」(製造業から未経験でIT業界へ転職した筆者が、同じ境遇の読者に向けて発信する、温かいカフェのような雰囲気のサイト)の記事テーマから、画像生成AIに渡す「シーンの指示」を考えてください。
画風・画材・配色の細かい指定は、別の工程で付け足します。あなたが決めるのは「何を描くか」と「どの構図にするか」だけです。

【考え方】
1. まず、この記事だけが持つ固有の核を1つ見つけてください(具体的な名詞・状況・数字・感情。例:「30代」「工場の安全靴」「面接前夜」「Excelの関数」)。同じジャンルの別記事と並べても、この記事だと一目で分かる題材にします。
2. その核を、具体的な「物」や「場面」で表してください。抽象的な比喩(成長・未来・可能性)をそのまま描くのではなく、読者が日常で見る具体物に置き換えます。
3. 次の構図の候補から、この記事の題材に最も合う1つを選んでください(必ず候補のidから選ぶ)。
${compositionList}

【避けるモチーフ(どの記事でも同じ絵になってしまうため)】
${clicheList}

【条件】
- 要素は3〜5個までに絞り、余白を残す。詰め込まない
- 文字・ロゴ・実在の人物の顔・実在ブランド名は画像に含めない。看板・書類・画面・本の表紙などに「読める文字」を描く指示も書かない(必要なら「判読できない走り書き」と書く)
- 舞台(場所・背景)も記事固有の文脈から選ぶ。「木のテーブルの上」を既定の舞台にしない(机の上が本当に自然な題材のときだけ使う)
${peopleRule}

【出力形式(厳守)】
前置き・説明・Markdownのコードフェンスは一切含めず、次のJSONのみを出力してください。
{"hook": "この記事固有の核(日本語・20文字以内)", "composition": "選んだ構図のid", "scene": "描くものの具体的な指示(英語・1〜3文。構図そのものの説明は不要で、何がどこで何をしているかを書く)"${characterField}}`;

  return { system, prompt: `【記事テーマ】\n${summarizeForEyecatch(source, outlineJson)}` };
}

/** 画像の末尾に必ず付ける、縦横比と文字なしの指定。 */
export const EYECATCH_PROMPT_SUFFIX =
  "Landscape 16:9 composition suitable for a blog article's eyecatch thumbnail. Do not include any on-image text, logos, real people's faces, or real brand names.";

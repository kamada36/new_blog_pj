import "server-only";
import { extractJsonFromText } from "@/lib/ai/json";
import { markdownToPlainText } from "@/lib/ai/markdown";
import { DEFAULT_REWRITE_MODEL } from "@/lib/ai/models";
import { generateShortText } from "@/lib/ai/provider";
import { extractHeadings } from "@/lib/toc";
import { IG_VARIANTS, igSlideTypeForVariant } from "./format";
import { scriptSchema, type InstagramScript } from "./script";

// 記事の紹介投稿(Instagram)の台本をAIで作る。台本はJSON(script.ts)で、画像(render.tsx)とキャプションはそこから決まる。
// 件数が少ない下処理なので、SNS投稿文と同じ安価な標準モデルに固定する。リンク(URL)はAIには書かせない。

const INSTAGRAM_MODEL = DEFAULT_REWRITE_MODEL;
/** 本文の何文字までをAIに渡すか。スライドの材料としては、冒頭と見出しで十分 */
const BODY_CHARS = 5000;
const MAX_ATTEMPTS = 2;

/** 表紙の表情の候補(キャラクターごと)。毎回同じ表情にならないよう、呼び出しのたびに、ここからランダムに数個だけAIへ渡す。 */
const COVER_EMOTION_POOL = {
  resilient: ["normal", "happy", "wink", "worried", "surprised", "exasperated", "blank"],
  aiko: ["normal", "happy", "worried", "surprised", "sad", "blank", "wink", "crying"],
} as const;
const COVER_EMOTION_CHOICES = 3;

function pickRandom<T>(items: readonly T[], count: number): T[] {
  return [...items].sort(() => Math.random() - 0.5).slice(0, count);
}

export interface InstagramArticleSource {
  title: string;
  metaDescription: string;
  excerpt: string;
  contentMarkdown: string;
  /** 内部リンク用の記事索引(あれば使う) */
  summary?: string;
  keywords?: string[];
}

const EMOTION_GUIDE = `normal(ふつう) / happy(うれしい・得意げ) / sad(しょんぼり) / worried(不安・心配) / surprised(おどろき) / crying(泣き) / exasperated(あきれ) / blank(ぽかん) / wink(ウインク・茶目っ気) / annoyed(むっとする)`;

function slideSpec(variant: number): string {
  switch (igSlideTypeForVariant(variant)) {
    case "point":
      return `本編のスライドはすべて type "point"(4〜5枚)。1枚につき、見出し(heading)と、2〜3個の箇条書き(bullets)と、レジサンの一言(line)。
  {"type":"point","heading":"見出し","bullets":["箇条書き1","箇条書き2"],"speaker":"resilient","emotion":"happy","line":"レジサンの一言"}
  - speaker は基本 "resilient"。1〜2枚だけ "aiko"(感想・驚き・つぶやき)にしてもよい
  - 見出しは12文字前後、箇条書き1項目は20文字前後、一言は28文字前後を目安にする(これより短くてよい)`;
    case "compare":
      return `本編のスライドはすべて type "compare"(3〜4枚)。1枚につき、テーマ(heading)と、ありがちな考え方・やりがちなこと(ng)と、記事が勧める考え方・行動(ok)と、一言(line)。
  {"type":"compare","heading":"テーマ","ng":"NGの例","ok":"OKの例","speaker":"resilient","emotion":"wink","line":"一言"}
  - ng・ok はそれぞれ30文字前後を目安にする。ng は、読者が実際にやりがちで、責めすぎない言い方にする
  - 見出しは12文字前後、一言は28文字前後を目安にする`;
    case "qa":
      return `本編のスライドはすべて type "qa"(3〜4枚)。アイコが素朴な疑問(question)を出し、レジサンが答える(answer)。
  {"type":"qa","question":"アイコの質問","questionEmotion":"worried","answer":"レジサンの答え","answerEmotion":"happy"}
  - question は28文字前後、answer は2文以内で50文字前後を目安にする。疑問は、記事の読者が実際に抱きそうなものにする`;
  }
}

function buildPrompts(article: InstagramArticleSource, variant: number, retryNote?: string): { system: string; prompt: string } {
  const spec = IG_VARIANTS.find((v) => v.variant === variant) ?? IG_VARIANTS[0];

  const system = `あなたは、異業種(特に製造業)からIT業界への転職を発信するブログ「レジリエンサーCafe」の、Instagram運用担当です。ブログ記事を、スワイプして読むスライド(カルーセル投稿)にまとめる台本を、日本語のJSONで作ります。
【キャラクター】
- レジサン: 製造業からIT業界へ転職して経験を積んだ先輩。やさしく、わかりやすく教える。得意げな顔や、ウインクもする
- アイコ: ITエンジニアに憧れて勉強中の素直な学習者。素朴な疑問を出し、驚いたり、不安がったりする
- 口調はやわらかい丁寧語を基本に(です・ます、「〜ですよ」「〜ですね」)、堅くしすぎない。レジサンは落ち着いて頼れる感じ、アイコは素直で元気な感じ
【台本の条件】
- 記事に書かれている内容だけを根拠にする。記事に無い数字・実績・体験談・断定を足さない。誇大な表現や、煽りだけの文にしない
- スライドの文字は、スマホで一目で読める短さにする。説明しすぎず、詳しいことは記事に任せる。見出し・箇条書き・NG/OKの例は体言止めでよい
- キャラクターのセリフ(line・question・answer・cta.line)は、必ず、文として言い切る(「〜ですよ」「〜ですね」「〜でしょうか」など)。「〜も」「〜の懸念」のように、途中で終わる形や名詞だけで終えない。長くなりそうなら、内容を絞って短い1文にする
- スライドの文字に、絵文字・ハッシュタグ・URL・「」以外の装飾記号(*、#、- など)・改行は入れない。ASCIIのカンマ(,)は使わず、読点(、)を使う
【表紙(hook)の条件】表紙は、フィードで指を止めさせる1枚。記事の内容をふまえつつ、少しだけ強め・極端な言い切りにして、目を引く。
- title(大見出し): 10〜16文字(17文字以上にしない。短いほど大きく、強く見える)。記事の主張を、一段強い断言・逆説・数字・問いかけにする(例: 「経験ゼロは、思い込みだった」「学歴より、手を動かした人が勝つ」「内定が早い会社ほど、危ない?」)。ただし、記事が言っていないこと(結果の保証、記事に無い数字、特定の人や会社への断定・攻撃)は言わない。煽るだけで中身の無い見出しにしない。落ち着いたカフェの雰囲気に合う、静かな自信のある言い方にする(「!」の連発や、「絶対」「必ず」は使わない)
- title は、文法的に自然な日本語にする(動詞の言い切りに直接「は」を付けた「奪われるは誤解」のような形は避け、「奪われるのは誤解」「奪われるという誤解」など、助詞をととのえて言い切る)。highlight は、見出しの中で一番伝えたい中身(数字・名詞・結論)にし、「〜のは」のような助詞だけの部分は選ばない
- highlight(強調する言葉): titleの中で、最も目を引く言葉(数字・キーワード)を、titleの一部分としてそのまま抜き出す(3〜8文字。10文字を超える長さや、titleに含まれない言葉は不可)
- kicker(表紙の上の一言): 14文字前後。この記事の読者が誰か・どんな状況かを、記事に合わせて書く。毎回同じ言葉(「製造業からIT転職へ」など)にしない。例: 「30代・未経験の方へ」「面接で迷ったら」「AI時代の働き方」
- sub(小見出し): 20文字前後。titleを補い、読むと何がわかるかを伝える
- resilientEmotion・aikoEmotion: 表紙に並ぶレジサンとアイコの表情。【表紙の表情の候補】として渡された、それぞれの候補の中から、titleの気持ちに最も合うものを1つずつ選ぶ(候補に無い表情は選ばない)
- 表情(emotion)は、セリフの気持ちに合うものを選ぶ。使える値: ${EMOTION_GUIDE}。同じ表情を続けすぎない
- 最後のスライドは自動で付く。cta.line には、そこでレジサンが言う、読者への背中を押す一言(24文字前後)を入れる
【切り口】パターン${spec.variant}「${spec.label}」: ${spec.brief}
${slideSpec(variant)}
【キャプションの条件】
- caption は、Instagramの投稿文の本文(ハッシュタグ・URL・記事への案内は含めない。後ろに自動で付く)。400文字以内
- 1行目は、スクロールを止めるフック(表紙の見出しと同じ言い回しにしない)。そのあと、空行を1つ空けて、スライドの内容を2〜4行で要約する。最後に、読者への問いかけや一言を1行添える
- 改行は、JSONの文字列として \\n で表す(空行は \\n\\n)。絵文字は全体で2〜3個まで、文末や文頭に使ってよい
- hashtags は3〜5個。記事の主題に合うものを、先頭の「#」付きで。大きすぎる一般タグ(#仕事 など)だけにせず、「#未経験転職」「#IT転職」のような、読者が探す言葉を入れる
【出力形式(厳守)】
次のJSONだけを出力する。前置き・説明・コードフェンスは付けない。
{"hook":{"kicker":"...","title":"...","highlight":"...","sub":"...","resilientEmotion":"(表情の値)","aikoEmotion":"(表情の値)"},"slides":[...],"cta":{"line":"..."},"caption":"...","hashtags":["#...","#..."]}`;

  const headings = extractHeadings(article.contentMarkdown)
    .filter((h) => h.level === 2)
    .map((h) => h.text)
    .join(" / ");
  const body = markdownToPlainText(article.contentMarkdown).slice(0, BODY_CHARS);

  const prompt = [
    `【記事タイトル】\n${article.title}`,
    article.summary ? `【要約】\n${article.summary}` : "",
    article.keywords?.length ? `【キーワード】\n${article.keywords.join("、")}` : "",
    article.metaDescription || article.excerpt ? `【記事の説明】\n${article.metaDescription || article.excerpt}` : "",
    headings ? `【見出し】\n${headings}` : "",
    `【本文(冒頭)】\n${body}`,
    `【表紙の表情の候補】レジサン: ${pickRandom(COVER_EMOTION_POOL.resilient, COVER_EMOTION_CHOICES).join(" / ")}
アイコ: ${pickRandom(COVER_EMOTION_POOL.aiko, COVER_EMOTION_CHOICES).join(" / ")}`,
    retryNote ?? "",
  ]
    .filter(Boolean)
    .join("\n\n");

  return { system, prompt };
}

/** AIの応答を台本として読む。形が合わなければ、直すべき点を書いた例外を投げる。 */
export function parseScriptText(text: string, variant: number): InstagramScript {
  let json: unknown;
  try {
    json = JSON.parse(extractJsonFromText(text));
  } catch {
    throw new Error("AIの応答をJSONとして読み取れませんでした。");
  }
  const parsed = scriptSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`台本の形式が正しくありません(${issue.path.join(".") || "全体"}: ${issue.message})。`);
  }
  // 切り口と違う種類のスライドが混ざっていたら作り直す(画像のデザインが切り口ごとに決まるため)
  const expected = igSlideTypeForVariant(variant);
  if (parsed.data.slides.some((s) => s.type !== expected)) {
    throw new Error(`スライドの type はすべて "${expected}" にしてください。`);
  }
  return parsed.data;
}

/** 記事から、指定した切り口の台本を作る。形式が合わなければ、直す点を伝えて1度だけ作り直す。 */
export async function generateInstagramScript(article: InstagramArticleSource, variant: number): Promise<InstagramScript> {
  let retryNote: string | undefined;
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { system, prompt } = buildPrompts(article, variant, retryNote);
    const text = await generateShortText(INSTAGRAM_MODEL, system, prompt);
    try {
      return parseScriptText(text, variant);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error("台本を読み取れませんでした。");
      retryNote = `【前回の注意】${lastError.message}指定のJSONの形式と文字数の目安を守って、もう一度作ってください。`;
    }
  }
  throw lastError ?? new Error("AIが台本を返しませんでした。");
}

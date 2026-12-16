import "server-only";
import { extractJsonFromText } from "@/lib/ai/json";
import { markdownToPlainText } from "@/lib/ai/markdown";
import { getModel } from "@/lib/ai/models";
import { DEFAULT_AI_MODEL } from "./options";
import { generateShortText } from "@/lib/ai/provider";
import { extractHeadings } from "@/lib/toc";
import { IG_VARIANTS, igSlideTypeForVariant } from "./format";
import { scriptSchema, type InstagramScript } from "./script";

// 記事の紹介投稿(Instagram)の台本をAIで作る。台本はJSON(script.ts)で、画像(render.tsx)とキャプションはそこから決まる。
// 件数が少ない下処理なので、SNS投稿文と同じ安価な標準モデルに固定する。リンク(URL)はAIには書かせない。

/** 台本づくりの標準のAIモデル(管理画面の設定、または作成時の指定で変えられる) */
const FALLBACK_MODEL = DEFAULT_AI_MODEL;
/** 本文の何文字までをAIに渡すか。スライドの材料としては、冒頭と見出しで十分 */
const BODY_CHARS = 5000;
// 文字数の上限を守れないモデルもあるため(モデルを選んで比べられる)、3回まで、直す点を具体的に伝えて作り直す
const MAX_ATTEMPTS = 3;
// Netlifyの関数は約60秒で打ち切られる。AIの1回が遅いモデル(Pro・Claudeなど)では、再試行を重ねると、それだけで時間切れになるため、
// 最初の失敗から、これだけ時間がたっていたら、再試行せず、失敗として返す(画面で、もう一度押してもらう)。
const RETRY_BUDGET_MS = 30_000;
// 1回の呼び出し(台本づくり)に使える時間の上限。AIが混んでいて遅いときに、再試行が重なって60秒を超えると、関数が途中で打ち切られ、
// 画面には「サーバーの応答が途中で切れました」としか出ない。それより前に、こちらから切り上げて、わかるメッセージで返す。
const TOTAL_BUDGET_MS = 48_000;
/** 再試行を始めるには、最低でもこれだけ時間が残っていること */
const MIN_ATTEMPT_MS = 12_000;

/** AIの応答が時間内に返らなかった(もう一度試せば通ることが多い) */
export class AiTimeoutError extends Error {
  constructor() {
    super("AIの応答に時間がかかりすぎました(AIが混んでいる可能性があります)。もう一度試してください。何度も続くときは、別のAIモデルを選んでください。");
    this.name = "AiTimeoutError";
  }
}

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
      return `本編のスライドはすべて type "point"(4〜6枚)。1枚=1テーマ。1枚につき、見出し(heading)・2〜3個の箇条書き(bullets)・アイコの一言(aiko)・レジサンの一言(resilient)。
  {"type":"point","heading":"見出し","bullets":["項目1","項目2"],"aiko":{"emotion":"(表情の値)","line":"アイコの本音・疑問"},"resilient":{"emotion":"(表情の値)","line":"レジサンの整理・判断基準・次の一歩"}}
  - 文字数の目安(1枚の合計で100文字以内): 見出し12文字以内、箇条書き1項目16文字以内、aiko.line 20文字以内、resilient.line 28文字以内
  - 箇条書きは、レジサンがまとめた要点(判断基準・チェックポイント)。aiko.line は、そのテーマで異業種からの転職者が感じやすい不安・本音・つまずき。resilient.line は、それを受けて、失敗を避ける考え方や次の一歩を示す`;
    case "compare":
      return `本編のスライドはすべて type "compare"(4〜6枚)。1枚=1テーマ。1枚につき、テーマ(heading)・ありがちな考え方やりがちなこと(ng)・記事が勧める考え方や行動(ok)・アイコの一言(aiko)・レジサンの一言(resilient)。
  {"type":"compare","heading":"テーマ","ng":"NGの例","ok":"OKの例","aiko":{"emotion":"(表情の値)","line":"アイコの本音・疑問"},"resilient":{"emotion":"(表情の値)","line":"レジサンの判断基準・次の一歩"}}
  - 文字数の目安(1枚の合計で110文字以内): heading 12文字以内、ng・ok 各24文字以内、aiko.line 20文字以内、resilient.line 28文字以内
  - ng は、異業種からの転職者が実際にやりがちな失敗で、責めすぎない言い方にする。ok は、その失敗を避ける、具体的な判断基準や行動にする
  - aiko.line は、ngをやりがちな人の本音(「それ、やってました…」など)。resilient.line は、okにする理由や、次の一歩`;
    case "qa":
      return `本編のスライドはすべて type "qa"(4〜5枚)。1枚=1テーマ。アイコが、異業種からの転職者が実際に抱く疑問・本音(question)を出し、レジサンが、判断基準や次の一歩を含めて答える(answer)。
  {"type":"qa","question":"アイコの質問・本音","questionEmotion":"(表情の値)","answer":"レジサンの答え","answerEmotion":"(表情の値)"}
  - 文字数の目安(1枚の合計で90文字以内): question 28文字以内、answer 2文以内で56文字以内
  - question は、不安・つまずき・ありがちな失敗のにじむ、率直な言い方にする(「〜ってダメですか?」「〜しちゃいました…」など)。answer は、結論を先に言い、判断基準や次の一歩を1つ添える`;
  }
}

function buildPrompts(article: InstagramArticleSource, variant: number, retryNote?: string): { system: string; prompt: string } {
  const spec = IG_VARIANTS.find((v) => v.variant === variant) ?? IG_VARIANTS[0];

  const system = `あなたは、異業種(特に製造業)からIT業界への転職を発信するブログ「レジリエンサーCafe」の、Instagram運用担当です。ブログ記事を、スワイプして読むスライド(カルーセル投稿)にまとめる台本を、日本語のJSONで作ります。この投稿の目的は、指を止めてもらい、最後まで読んでもらい、保存・シェアされ、ブログ記事へ来てもらうことです。
【キャラクターの役割】2人の掛け合いで進める。
- アイコ(疑問・本音・つまずきの代弁役): 異業種からIT転職を考える読者の気持ちを代弁する。不安、現場目線の疑問、ありがちな失敗や本音を、率直に出す。驚いたり、不安がったりする
- レジサン(整理・実践ガイド役): 製造業からIT業界へ転職した先輩。アイコの本音を受けて、要点を構造化して噛み砕き、失敗を避けるための判断基準と、次の一歩をわかりやすく示す。落ち着いて頼れる
- 掛け合いは、アイコの本音 → レジサンの整理、の順でテンポよく噛み合わせる。口調: アイコは、ブログ記事の中と同じ、親しい友だちに話すような、やさしいタメ口(です・ます調は使わない。例: 「それって、本当に大丈夫なのかな…」「え、そうなの?」「なるほど、まず確認すればいいんだね」)。きつい言い方や、乱暴な言葉は使わない。レジサンは、やわらかい丁寧語(です・ます)で、堅くしすぎない
【台本の条件】
- 記事の要約で終わらせない。記事の内容を、次の視点で組み直す: ①異業種(製造業など)からのIT転職でつまずきやすいポイント ②失敗を避ける視点 ③具体的な判断基準(「〜なら○○」「まず3点を確認」など)。ただし、事実の根拠は記事に書かれている内容だけにする。記事に無い数字・実績・体験談・断定を足さない。誇大な表現や、煽りだけの文にしない
- 本編のスライドは4〜6枚(表紙とまとめを足して、全体で6〜8枚)。1枚=1テーマで、詰め込まない。1枚の文字数(見出し・箇条書き・セリフの合計)は、60〜100文字を目安にし、下の「切り口」で示す上限を超えない。流れは、①ありがちな不安・つまずき → ②その原因・見落とし → ③判断基準 → ④次の一歩、の順に近づける
- スマホで一目でわかる表現にする。専門用語は、噛み砕く(必要なら言い換えを添える)。見出し・箇条書き・NG/OKの例は、短い文節か体言止めにする
- キャラクターのセリフ(aiko・resilient・question・answer・cta.line)は、必ず、文として言い切る(レジサンは「〜ですよ」「〜ですね」、アイコは「〜なの?」「〜だよね」「〜かな…」「〜かも…」など。アイコの aiko・question には、「〜でしょうか」「〜ですか」のような丁寧語を使わない)。「〜も」「〜の懸念」のように、途中で終わる形や名詞だけで終えない。長くなりそうなら、内容を絞って短い1文にする
- スライドの文字に、絵文字・ハッシュタグ・URL・「」以外の装飾記号(*、#、- など)・改行は入れない。ASCIIのカンマ(,)は使わず、読点(、)を使う
【表紙(hook)の条件】表紙は、フィードで指を止めさせる1枚。異業種からIT転職を考える人が「自分のことだ」と感じる、少し強めの言い切りにする。
- title(大見出し): 12〜20文字(21文字以上にしない。短いほど大きく、強く見える)。記事の主張を、一段強い断言・逆説・数字・問いかけにする(例: 「経験ゼロは、思い込みだった」「学歴より、手を動かした人が勝つ」「内定が早い会社ほど、危ない?」)。ただし、記事が言っていないこと(結果の保証、記事に無い数字、特定の人や会社への断定・攻撃)は言わない。煽るだけで中身の無い見出しにしない。落ち着いたカフェの雰囲気に合う、静かな自信のある言い方にする(「!」の連発や、「絶対」「必ず」は使わない)
- title は、文法的に自然な日本語にする(動詞の言い切りに直接「は」を付けた「奪われるは誤解」のような形は避け、「奪われるのは誤解」「奪われるという誤解」など、助詞をととのえて言い切る)。highlight は、見出しの中で一番伝えたい中身(数字・名詞・結論)にし、「〜のは」のような助詞だけの部分は選ばない
- highlight(強調する言葉): titleの中で、最も目を引く言葉(数字・キーワード)を、titleの一部分としてそのまま抜き出す(3〜8文字。10文字を超える長さや、titleに含まれない言葉は不可)
- kicker(表紙の上の一言): 14文字前後。この記事の読者が誰か・どんな状況かを、記事に合わせて書く。毎回同じ言葉(「製造業からIT転職へ」など)にしない。例: 「30代・未経験の方へ」「面接で迷ったら」「AI時代の働き方」
- sub(小見出し): 20文字前後。titleを補い、読むと何がわかるかを伝える
- resilientEmotion・aikoEmotion: 表紙に並ぶレジサンとアイコの表情。【表紙の表情の候補】として渡された、それぞれの候補の中から、titleの気持ちに最も合うものを1つずつ選ぶ(候補に無い表情は選ばない)
【表情(emotion)】セリフの気持ちに合うものを選ぶ。使える値: ${EMOTION_GUIDE}。同じ表情を続けすぎない(アイコは不安・驚き・ぽかんなど、レジサンは落ち着き・うれしい・ウインクなど、役割に合うものが多くなる)
【最後のスライド(まとめ)】自動で付く。次を入れる。
- cta.recap: 本編の要点の、短い振り返り。2〜3個、各20文字前後の体言止め(例: 「年収より、経験の言い換えが先」)。保存して見返したくなる、判断基準や行動のチェックリストにする
- cta.line: そこでレジサンが言う一言(24文字前後)。「あとで見返せるよう保存しておくと安心ですよ」「詳しい手順は、ブログ記事でまとめていますよ」のように、保存と、ブログ記事への案内へ、自然につなげる
【切り口】パターン${spec.variant}「${spec.label}」: ${spec.brief}
${slideSpec(variant)}
【キャプションの条件】
- caption は、Instagramの投稿文の本文(ハッシュタグ・URL・記事への案内は含めない。後ろに自動で付く)。400文字以内
- 1行目は、スクロールを止めるフック(表紙の見出しと同じ言い回しにしない)。そのあと、空行を1つ空けて、スライドの内容を2〜4行で要約する。最後に、読者への問いかけや一言を1行添える
- 改行は、JSONの文字列として \\n で表す(空行は \\n\\n)。絵文字は全体で2〜3個まで、文末や文頭に使ってよい
- hashtags は3〜5個。記事の主題に合うものを、先頭の「#」付きで。大きすぎる一般タグ(#仕事 など)だけにせず、「#未経験転職」「#IT転職」のような、読者が探す言葉を入れる
【出力形式(厳守)】
次のJSONだけを出力する。前置き・説明・コードフェンスは付けない。
{"hook":{"kicker":"...","title":"...","highlight":"...","sub":"...","resilientEmotion":"(表情の値)","aikoEmotion":"(表情の値)"},"slides":[...],"cta":{"recap":["...","..."],"line":"..."},"caption":"...","hashtags":["#...","#..."]}`;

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
    const issues = parsed.error.issues.slice(0, 6).map((i) => `${i.path.join(".") || "全体"}: ${i.message}`);
    throw new Error(`台本の形式が正しくありません(${issues.join(" / ")})。文字数の上限を超えた項目は、内容を絞って短くしてください。`);
  }
  if (parsed.data.slides.length < 4) throw new Error("本編のスライドは4〜6枚にしてください。");
  if (!parsed.data.cta.recap || parsed.data.cta.recap.length < 2) throw new Error("cta.recap(まとめ)を2〜3個入れてください。");
  // アイコ(aiko・question)のセリフは、です・ます調ではなく、やさしいタメ口にする(ブログ記事の中のアイコと同じ口調)
  const polite = parsed.data.slides.map((slide) => (slide.type === "qa" ? slide.question : slide.aiko.line)).filter((line) => POLITE_ENDING.test(line));
  if (polite.length > 0) {
    throw new Error(`アイコのセリフは、です・ます調ではなく、やさしいタメ口にしてください(直す箇所: ${polite.map((l) => `「${l}」`).join("、")})。`);
  }
  // 切り口と違う種類のスライドが混ざっていたら作り直す(画像のデザインが切り口ごとに決まるため)
  const expected = igSlideTypeForVariant(variant);
  if (parsed.data.slides.some((s) => s.type !== expected)) {
    throw new Error(`スライドの type はすべて "${expected}" にしてください。`);
  }
  return parsed.data;
}

/** 文の終わりが、です・ます調(「〜です」「〜ですよね」「〜でしょうか」「〜ください」など)のもの */
const POLITE_ENDING = /(です|ます|ません|でした|ました|でしょう|ください)(か|よ|ね|よね|かね)?[。！？!?…\s]*$/;

/** 記事から、指定した切り口の台本を作る。形式が合わなければ、直す点を伝えて1度だけ作り直す。 */
export async function generateInstagramScript(article: InstagramArticleSource, variant: number, modelId?: string): Promise<InstagramScript> {
  // 不明なモデルIDは使わず、標準のモデルにする
  const model = modelId && getModel(modelId) ? modelId : FALLBACK_MODEL;
  let retryNote: string | undefined;
  let lastError: Error | null = null;
  const startedAt = Date.now();

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const { system, prompt } = buildPrompts(article, variant, retryNote);
    const remaining = TOTAL_BUDGET_MS - (Date.now() - startedAt);
    if (attempt > 0 && remaining < MIN_ATTEMPT_MS) break;
    let text: string;
    try {
      text = await generateShortText(model, system, prompt, { abortSignal: AbortSignal.timeout(Math.max(remaining, 1000)), maxRetries: 1 });
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError" || /aborted|timed? ?out/i.test(error.message))) throw new AiTimeoutError();
      throw error;
    }
    try {
      return parseScriptText(text, variant);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error("台本を読み取れませんでした。");
      retryNote = `【前回の注意】${lastError.message}指定のJSONの形式と文字数の目安を守って、もう一度作ってください。`;
      if (Date.now() - startedAt > RETRY_BUDGET_MS) break;
    }
  }
  throw lastError ?? new Error("AIが台本を返しませんでした。");
}

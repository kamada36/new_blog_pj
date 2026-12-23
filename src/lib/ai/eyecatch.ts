import "server-only";
import { prisma } from "@/lib/prisma";
import { saveUploadedFile } from "@/lib/storage";
import { EYECATCH_PROMPT_SUFFIX, buildEyecatchPromptRequest } from "./articlePrompts";
import { applyPaperGrain } from "./eyecatchPost";
import {
  EYECATCH_AVOID_PROMPT,
  EYECATCH_CHARACTER_MARKER,
  EYECATCH_NO_FACES_PROMPT,
  detectStyleTags,
  findComposition,
  pickDirection,
  type EyecatchCharacter,
  type EyecatchDirection,
  type RecentStyles,
} from "./eyecatchStyles";
import { extractJsonFromText } from "./json";
import { generateShortText, requireGeminiKey } from "./provider";

// Geminiの画像生成(Nano Banana系)によるアイキャッチ画像の生成。
// reference-tools/blog2 の gemini-image.ts を移植したもの。保存先はWordPressのメディアではなく、
// このブログのR2(メディアライブラリ)。
//
// 旧Imagenモデル(predict系)は新規ユーザー不可のため、generateContentで画像を返せるGemini系モデルを使う。
// アスペクト比は generationConfig.imageConfig.aspectRatio で指定する(responseFormat系の項目は実在しない)。
//
// 画像の見た目は「構図×画材×差し色」を記事ごとにコード側で振り分けて決める(eyecatchStyles.ts)。
// LLMは、記事固有の題材(scene)と、候補の中から記事に合う構図を選ぶ役だけを担う。

const DEFAULT_IMAGE_MODEL = "gemini-3.1-flash-image";
const EYECATCH_ASPECT_RATIO = "16:9";

/** キャラクターを登場させる記事の割合(0〜1)。環境変数 EYECATCH_CHARACTER_RATE で変えられる。0でキャラなし。 */
const DEFAULT_CHARACTER_RATE = 0.25;

interface GeneratedImage {
  bytes: Uint8Array<ArrayBuffer>;
  mimeType: string;
}

interface ReferenceImage {
  data: string; // base64
  mimeType: string;
}

// ─── キャラクター(参照画像) ───────────────────────────────────────────────

/** サイト設定のヒーロー画像(レジサン・アイコ)を、アイキャッチに登場させるキャラクターとして読み込む。未設定のキャラは除く。 */
export async function loadEyecatchCharacters(): Promise<EyecatchCharacter[]> {
  const setting = await prisma.siteSetting.findFirst({
    select: { heroCharacterResilientUrl: true, heroCharacterAikoUrl: true },
  });
  const characters: EyecatchCharacter[] = [];
  if (!setting) return characters;
  if (setting.heroCharacterResilientUrl) {
    characters.push({
      id: "resilient",
      label: "レジサン(筆者。製造業からIT業界に転職した先輩。眼鏡をかけた茶髪の男性)",
      prompt: "Resilient-san, a young man with brown hair and round glasses wearing an orange-brown jacket",
      imageUrl: setting.heroCharacterResilientUrl,
    });
  }
  if (setting.heroCharacterAikoUrl) {
    characters.push({
      id: "aiko",
      label: "アイコ(読者目線のパートナー。ITエンジニアに憧れて勉強中の、茶髪ロングの女性)",
      prompt: "Aiko, a young woman with wavy shoulder-length brown hair wearing a pink hoodie",
      imageUrl: setting.heroCharacterAikoUrl,
    });
  }
  return characters;
}

/** 直近のAI生成アイキャッチで使った構図・画材・差し色(新しい順)。取得に失敗したら空(=避けずに選ぶ)。 */
export async function loadRecentStyles(limit = 12): Promise<RecentStyles> {
  try {
    const rows = await prisma.media.findMany({
      where: { eyecatchComposition: { not: null } },
      orderBy: { createdAt: "desc" },
      take: limit,
      select: { eyecatchComposition: true, eyecatchMedium: true, eyecatchAccent: true },
    });
    const compact = (values: (string | null)[]) => values.filter((v): v is string => Boolean(v));
    return {
      compositions: compact(rows.map((r) => r.eyecatchComposition)),
      mediums: compact(rows.map((r) => r.eyecatchMedium)),
      accents: compact(rows.map((r) => r.eyecatchAccent)),
    };
  } catch (error) {
    console.error("[eyecatch] 直近の構図の履歴を読み込めませんでした(避けずに選びます):", error);
    return { compositions: [], mediums: [], accents: [] };
  }
}

const referenceCache = new Map<string, ReferenceImage>();

async function loadReferenceImage(url: string): Promise<ReferenceImage> {
  const cached = referenceCache.get(url);
  if (cached) return cached;
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`キャラクター画像を取得できませんでした: ${response.status} ${url}`);
  const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
  const image = { data: Buffer.from(await response.arrayBuffer()).toString("base64"), mimeType };
  referenceCache.set(url, image);
  return image;
}

/** キャラクターのプロンプトに添える、参照画像の番号付きの説明。画像は characters の順にAPIへ渡す。 */
function describeReferences(characters: EyecatchCharacter[]): string {
  return characters.map((c, i) => `image ${i + 1} is ${c.prompt}`).join("; ");
}

// ─── 画像生成 ─────────────────────────────────────────────────────────────

async function generateEyecatchImage(prompt: string, references: ReferenceImage[] = []): Promise<GeneratedImage> {
  const apiKey = requireGeminiKey();
  const model = process.env.GEMINI_IMAGE_MODEL?.trim() || DEFAULT_IMAGE_MODEL;

  // 参照画像は、テキストより前に並べる(プロンプトの「image 1 / image 2」の順に対応させる)
  const parts = [
    ...references.map((ref) => ({ inlineData: { mimeType: ref.mimeType, data: ref.data } })),
    { text: prompt },
  ];

  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        responseModalities: ["TEXT", "IMAGE"],
        imageConfig: { aspectRatio: EYECATCH_ASPECT_RATIO },
      },
    }),
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "<failed to read error body>");
    throw new Error(`画像生成に失敗しました: ${response.status} ${errorBody.slice(0, 300)}`);
  }

  const data = await response.json();
  const responseParts: { inlineData?: { data?: string; mimeType?: string } }[] | undefined =
    data?.candidates?.[0]?.content?.parts;
  const imagePart = Array.isArray(responseParts) ? responseParts.find((part) => part?.inlineData?.data) : undefined;
  if (!imagePart?.inlineData?.data) {
    throw new Error("画像生成のレスポンスに画像データが含まれていません(安全フィルタ等でブロックされた可能性があります)");
  }

  return {
    bytes: new Uint8Array(Buffer.from(imagePart.inlineData.data, "base64")),
    mimeType: imagePart.inlineData.mimeType || "image/png",
  };
}

/**
 * プロンプトから画像を生成して、バイト列のまま返す(保存はしない)。
 * プロンプトにキャラクターの合図(EYECATCH_CHARACTER_MARKER)が含まれていれば、サイト設定のキャラクター画像を
 * 参照画像として添える。再生成(プロンプトの文字だけが渡される)でも、同じキャラクターが描かれるようにするため。
 */
export async function generateEyecatchBytes(prompt: string): Promise<GeneratedImage> {
  let references: ReferenceImage[] = [];
  if (prompt.includes(EYECATCH_CHARACTER_MARKER)) {
    const characters = await loadEyecatchCharacters();
    // プロンプト中で言及されているキャラクターだけを、プロンプトの番号(image 1, 2…)と同じ順で添える
    const mentioned = orderMentionedCharacters(prompt, characters);
    references = await Promise.all(mentioned.map((c) => loadReferenceImage(c.imageUrl)));
  }
  return generateEyecatchImage(prompt, references);
}

/** プロンプト中の「image N is <キャラ説明>」の並びに合わせて、キャラクターを並べ直す。 */
function orderMentionedCharacters(prompt: string, characters: EyecatchCharacter[]): EyecatchCharacter[] {
  return characters
    .map((c) => ({ c, index: prompt.indexOf(c.prompt) }))
    .filter((x) => x.index >= 0)
    .sort((a, b) => a.index - b.index)
    .map((x) => x.c);
}

// ─── プロンプトの作成 ──────────────────────────────────────────────────────

export interface EyecatchPlan {
  /** 画像生成AIへ渡す、完成した英語のプロンプト */
  prompt: string;
  /** この記事固有の核(日本語。確認・分析用) */
  hook: string;
  compositionId: string;
  mediumId: string;
  accentColor: string;
  characterIds: string[];
}

export interface EyecatchPlanOptions {
  /** 乱数(テスト・検証用)。省略時は Math.random */
  random?: () => number;
  /** 直近に使った構図・画材(省略時はDBのメディアから読む。検証で固定したいときに渡す) */
  recent?: RecentStyles;
  /** キャラクターを出すかどうかを強制する(省略時は EYECATCH_CHARACTER_RATE の確率で決める) */
  withCharacters?: boolean;
}

function characterRate(): number {
  const raw = process.env.EYECATCH_CHARACTER_RATE?.trim();
  if (!raw) return DEFAULT_CHARACTER_RATE;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : DEFAULT_CHARACTER_RATE;
}

interface SceneResponse {
  hook?: string;
  composition?: string;
  scene?: string;
  characters?: string[];
}

function parseSceneResponse(text: string): SceneResponse | null {
  try {
    const parsed = JSON.parse(extractJsonFromText(text));
    return parsed && typeof parsed === "object" ? (parsed as SceneResponse) : null;
  } catch {
    return null;
  }
}

function assemblePrompt(params: {
  scene: string;
  direction: EyecatchDirection;
  compositionPrompt: string;
  characters: EyecatchCharacter[];
}): string {
  const { scene, direction, compositionPrompt, characters } = params;
  const palette = `Color palette: warm cafe tones of beige, brown and orange, with ${direction.accentColor} as the single accent color.`;

  if (characters.length === 0) {
    return [
      scene,
      `Composition: ${compositionPrompt}.`,
      `Medium and texture: ${direction.medium.prompt}.`,
      palette,
      EYECATCH_AVOID_PROMPT,
      EYECATCH_NO_FACES_PROMPT,
      EYECATCH_PROMPT_SUFFIX,
    ].join(" ");
  }

  // キャラクターは参照画像の画風(茶色の輪郭線・フラット塗り)のまま描き、まわりだけ画材の質感にする
  // (全体を同じ画材に揃えると、服の色が変わるなどキャラクターの再現性が落ちたため)
  const styleRule = `Keep the characters in exactly the same flat, cute illustration style and the same colors as the reference (thick brown outlines, flat colors, simple shading), and render everything around them (background, props, floor, wall) with this medium and texture: ${direction.medium.prompt}.`;

  return [
    `${EYECATCH_CHARACTER_MARKER} as the exact character designs (face, hair, glasses, outfit, proportions): ${describeReferences(characters)}.`,
    `Draw them naturally in this scene: ${scene}`,
    `Composition: ${compositionPrompt}. The characters are small to medium in the frame, not a face close-up.`,
    styleRule,
    palette,
    EYECATCH_AVOID_PROMPT.replace("Keep small human imperfections in the lines and fills. ", ""),
    EYECATCH_PROMPT_SUFFIX.replace(" real people's faces,", ""),
  ].join(" ");
}

/**
 * 記事テーマから、画像生成AIへ渡す英語の指示文を作る(構図・画材・差し色は記事ごとに振り分け)。
 * 失敗時はnull(画像生成をスキップするだけ)。
 */
export async function planEyecatch(
  source: string,
  outlineJson: string | undefined,
  modelId: string,
  options: EyecatchPlanOptions = {}
): Promise<EyecatchPlan | null> {
  const random = options.random ?? Math.random;
  try {
    const direction = pickDirection(random, 2, options.recent ?? (await loadRecentStyles()));

    // キャラクターを出すかどうか。参照画像(サイト設定のヒーロー画像)がなければ出さない
    let characters: EyecatchCharacter[] = [];
    const wantCharacters = options.withCharacters ?? random() < characterRate();
    if (wantCharacters) {
      characters = await loadEyecatchCharacters().catch((error) => {
        console.error("[eyecatch] キャラクター画像の設定を読み込めませんでした(キャラなしで続行):", error);
        return [] as EyecatchCharacter[];
      });
    }

    const { system, prompt } = buildEyecatchPromptRequest(source, outlineJson, { direction, characters });
    const text = (await generateShortText(modelId, system, prompt)).trim();
    const parsed = parseSceneResponse(text);

    // JSONで返らなかった場合は、返ってきた文をそのままシーン指示として使う
    const scene = (parsed?.scene ?? text.replace(/^["'`]+|["'`]+$/g, "")).trim();
    if (!scene) return null;

    const composition = findComposition(parsed?.composition, direction.compositionCandidates);
    const chosen = characters.length
      ? characters.filter((c) => parsed?.characters?.includes(c.id))
      : [];
    // キャラクターありの記事で、LLMが人物を選ばなかった場合は、先頭のキャラクターを使う
    const usedCharacters = characters.length ? (chosen.length ? chosen : [characters[0]]) : [];

    return {
      prompt: assemblePrompt({
        scene,
        direction,
        compositionPrompt: composition.prompt,
        characters: usedCharacters,
      }),
      hook: parsed?.hook?.trim() ?? "",
      compositionId: composition.id,
      mediumId: direction.medium.id,
      accentColor: direction.accentColor,
      characterIds: usedCharacters.map((c) => c.id),
    };
  } catch (error) {
    console.error("[eyecatch] アイキャッチ画像のプロンプト作成に失敗しました:", error);
    return null;
  }
}

/** 記事テーマから、画像生成AIへ渡す英語の指示文を作る。失敗時はnull(画像生成をスキップするだけ)。 */
export async function generateEyecatchPrompt(
  source: string,
  outlineJson: string | undefined,
  modelId: string
): Promise<string | null> {
  return (await planEyecatch(source, outlineJson, modelId))?.prompt ?? null;
}

/** プロンプトから画像を生成し、R2(メディアライブラリ)へ保存して公開URLを返す。 */
export async function generateAndStoreEyecatch(prompt: string): Promise<string> {
  const generated = await generateEyecatchBytes(prompt);
  // 紙のような粒子と色合わせをかける(JPEG以外・失敗時は元の画像のまま)
  const image = applyPaperGrain(generated.bytes, generated.mimeType);
  const ext = image.mimeType.split("/")[1]?.replace("jpeg", "jpg") || "png";
  const file = new File([image.bytes], `eyecatch-${Date.now()}.${ext}`, { type: image.mimeType });

  // 使った構図・画材などを、プロンプトの文面から読み取ってメディアに記録する(再生成でも同じ方法で記録できる)
  const characters = prompt.includes(EYECATCH_CHARACTER_MARKER) ? await loadEyecatchCharacters().catch(() => []) : [];
  const tags = detectStyleTags(prompt, characters);
  return saveUploadedFile(file, "articles", "article", {
    eyecatchComposition: tags.composition,
    eyecatchMedium: tags.medium,
    eyecatchAccent: tags.accent,
    eyecatchCharacters: tags.characters,
  });
}

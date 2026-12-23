// アイキャッチ画像の「構図」「画材」「配色」のライブラリと、その選び方。
//
// 画像生成AIに任せきりにすると、記事のジャンルが近いほど似た構図・似た画風(つるっとしたAIらしいイラスト)に
// 収束する。そこで、記事ごとに「構図×画材×アクセント色」の組み合わせをコード側で振り分け、
// LLM には「この記事だけの具体的な題材(hook)」と、候補の中から記事に合う構図を選ぶ役だけを任せる。
//
// このファイルは純粋なデータと関数だけ(外部APIやDBを呼ばない)。

export interface CompositionOption {
  id: string;
  /** 画像生成AIへ渡す英語の構図指示 */
  prompt: string;
  /** LLMが「この記事に合うか」を判断するための日本語の説明 */
  hint: string;
}

export interface MediumOption {
  id: string;
  /** 画像生成AIへ渡す英語の画材・質感の指示 */
  prompt: string;
}

/** 構図の候補。ジャンルとは無関係に、見た目のレイアウトが重ならないように分けてある。 */
export const COMPOSITIONS: CompositionOption[] = [
  {
    id: "flatlay",
    prompt:
      "Top-down flat lay: a few related objects arranged casually on a tabletop, seen straight from above, with uneven spacing and some objects cropped by the edge of the frame",
    hint: "小物を机に並べるのが最も自然な題材だけ(他の構図で表せるなら選ばない)",
  },
  {
    id: "closeup-object",
    prompt:
      "Extreme close-up of ONE single object that symbolizes the topic, filling about half of the frame, with generous empty negative space on the other side",
    hint: "象徴的な1つの物で表せる題材",
  },
  {
    id: "tiny-figure",
    prompt:
      "Wide establishing shot: a very small figure seen from behind, placed off-center in a large environment that takes up most of the frame",
    hint: "挑戦・転機・これからの道のりなど、スケール感や心情を表したい題材",
  },
  {
    id: "split-contrast",
    prompt:
      "Split composition: the frame is divided into two halves (left and right) showing two contrasting states of the same subject, such as before and after, old and new, or expectation and reality",
    hint: "ビフォーアフター・比較・理想と現実・違いを見せたい題材",
  },
  {
    id: "diorama",
    prompt:
      "Miniature diorama or cutaway room: a small cross-section of a building or room seen from the front, with tiny details inside each compartment",
    hint: "職場・家・会社・仕組みなど、場所や構造を見せたい題材",
  },
  {
    id: "through-frame",
    prompt:
      "Seen through a frame: the main subject is visible through a window, doorway, or screen opening in the foreground, so the frame itself becomes part of the composition",
    hint: "のぞき見る・入口・新しい世界の入り口を表したい題材",
  },
  {
    id: "paper-collage",
    prompt:
      "Asymmetrical collage of paper scraps, notes, tickets, sticky notes and small objects overlapping each other, like a scrapbook page",
    hint: "情報・手順・チェックリスト・複数の要素をまとめて見せたい題材",
  },
  {
    id: "low-angle",
    prompt:
      "Low-angle worm's-eye view looking up at a large object that towers over the viewer, with a simple sky or ceiling behind it",
    hint: "大きな壁・目標・存在感のあるものを見上げる印象の題材",
  },
  {
    id: "odd-one-out",
    prompt:
      "A neat row of three to five similar objects where exactly one is different in color or shape, arranged along a horizontal line near the lower third of the frame",
    hint: "選択・比較・差別化・「これだけ違う」ポイントがある題材",
  },
  {
    id: "layered-depth",
    prompt:
      "Layered depth composition: a dark simple foreground shape on one side, the main subject in the middle ground, and soft flat shapes in the background, like stacked sheets",
    hint: "奥行きや段階・ステップを感じさせたい題材",
  },
  {
    id: "cutaway-diagram",
    prompt:
      "Friendly cutaway diagram of a machine, device or system seen from the side, with a few simple labelled-looking parts (but without any actual text)",
    hint: "仕組み・技術・ツール・システムを解説する題材",
  },
  {
    id: "journey-map",
    prompt:
      "Map-like bird's-eye view of a small landscape with a winding trail of dots or footprints leading from one point to another, with the destination placed in a corner of the frame",
    hint: "計画・ロードマップ・時間の流れがある題材",
  },
];

/** 画材・質感の候補。「つるっとしたAIイラスト」を避けるため、紙・インク・筆致などの具体的な質感を持たせる。 */
export const MEDIUMS: MediumOption[] = [
  {
    id: "gouache",
    prompt:
      "Gouache painting on paper with visible flat brush strokes, slightly uneven edges and a matte, chalky finish",
  },
  {
    id: "risograph",
    prompt:
      "Risograph print look using only two or three spot ink colors, with slight misregistration between layers and a fine grainy texture",
  },
  {
    id: "cut-paper",
    prompt:
      "Layered cut-paper collage with visible paper fibers, hand-cut slightly irregular edges and soft, small cast shadows between layers",
  },
  {
    id: "watercolor-pencil",
    prompt:
      "Loose watercolor wash with colored-pencil outlines, visible cold-press paper grain, and uneven pigment pooling at the edges of shapes",
  },
  {
    id: "marker-ink",
    prompt:
      "Felt-tip marker and ink drawing on off-white paper, with slightly wobbly confident lines, hatching, and flat marker fills that do not quite reach the outlines",
  },
  {
    id: "linocut",
    prompt:
      "Linocut block print with bold carved lines, rough ink coverage with small speckles and a limited number of flat colors",
  },
  {
    id: "oil-pastel",
    prompt:
      "Oil pastel and crayon drawing with waxy strokes, visible paper tooth showing through the color, and soft rough outlines",
  },
  {
    id: "pencil-flat",
    prompt:
      "Hand-drawn pencil sketch lines combined with flat muted color fills that are slightly offset from the lines, like a screen-printed zine",
  },
];

/** 配色: ブランドの暖色(ベージュ・ブラウン・オレンジ)を土台に、記事ごとに差し色を1色だけ変える。 */
export const ACCENT_COLORS = [
  "deep teal",
  "sage green",
  "dusty blue",
  "mustard yellow",
  "terracotta red",
  "muted plum",
  "olive green",
  "soft coral pink",
];

/**
 * 画像に必ず添える「やらないこと」。AI画像に出やすい、つるっとした光沢・グラデーション・詰め込み・左右対称を封じる。
 * 顔・手の崩れも目立つため、キャラクターを出さない場合は人物の顔を描かせない。
 */
export const EYECATCH_AVOID_PROMPT =
  "Strictly avoid: gradients, glossy highlights, glow, lens flare, bokeh, 3D render look, plastic or airbrushed skin, perfectly symmetrical layout, and clutter. Never render legible words, letters or numbers anywhere (paper, screens, signs, book covers, price tags, calendars, tickets): show such surfaces only as blank areas or abstract wavy scribble lines. Use at most five main elements and keep generous empty space. Keep small human imperfections in the lines and fills. Use a restrained palette of three to four colors.";

/** 顔を描かない場合に添える指示(キャラクターを出す場合は付けない)。 */
export const EYECATCH_NO_FACES_PROMPT =
  "Do not draw any human faces, hands or fingers; if a person appears, show them from behind or as a small distant silhouette, and keep hands out of the frame.";

/** LLMへ渡す「ありがちで、どの記事も同じ絵になってしまうモチーフ」の禁止リスト。 */
export const CLICHE_MOTIFS = [
  "a person sitting at a laptop or desk (the most overused scene)",
  "floating gears, light bulbs, rockets, magnifying glasses or graph arrows hovering in the air",
  "a handshake",
  "stairs, ladders or a signpost on a road as the only metaphor for growth",
  "a glowing digital brain, circuit board or neon-blue technology background",
  "a coffee mug, notebook, smartphone or wooden table used as filler props (they appear in nearly every image, so only use them when the article is truly about them)",
];

/** キャラクターを登場させるときの、プロンプト内の固定の合図。再生成(プロンプトだけ渡される)でも参照画像を付けられるよう、文面で判定する。 */
export const EYECATCH_CHARACTER_MARKER = "Use the attached reference image(s)";

/** 配列からランダムに1つ選ぶ。 */
function pickOne<T>(items: readonly T[], random: () => number): T {
  return items[Math.floor(random() * items.length)];
}

/** 配列から重複なくn個を選ぶ。 */
function pickMany<T>(items: readonly T[], count: number, random: () => number): T[] {
  const pool = [...items];
  const picked: T[] = [];
  while (picked.length < count && pool.length > 0) {
    picked.push(pool.splice(Math.floor(random() * pool.length), 1)[0]);
  }
  return picked;
}

/** 登場させられるブログのキャラクター(参照画像つき)。 */
export interface EyecatchCharacter {
  id: string;
  /** LLMへ見せる説明(日本語) */
  label: string;
  /** 画像生成AIへ渡す英語の説明(参照画像と合わせて外見を再現させる) */
  prompt: string;
  /** 参照画像のURL */
  imageUrl: string;
}

export interface EyecatchDirection {
  /** LLMに選ばせる構図の候補(記事に合う1つを選ばせる) */
  compositionCandidates: CompositionOption[];
  medium: MediumOption;
  accentColor: string;
}

/** 直近の画像で使った構図・画材・差し色(新しい順)。同じものが続かないよう、振り分けから外すために使う。 */
export interface RecentStyles {
  compositions: string[];
  mediums: string[];
  accents: string[];
}

/** 直近のうち、何件ぶんを避けるか(候補が足りなくなる場合は、避けずに全体から選ぶ) */
const AVOID_RECENT = { compositions: 6, mediums: 4, accents: 3 };

/** 候補から、直近に使ったものを除く。除くと必要数に足りなくなるときは、除かずに全体を返す。 */
function excludeRecent<T>(items: readonly T[], idOf: (item: T) => string, recent: readonly string[], keep: number, need: number): T[] {
  const avoid = new Set(recent.slice(0, keep));
  const rest = items.filter((item) => !avoid.has(idOf(item)));
  return rest.length >= need ? rest : [...items];
}

/** 記事ごとの「構図の候補×画材×差し色」を振り分ける。recent を渡すと、直近に使ったものは避ける。 */
export function pickDirection(
  random: () => number = Math.random,
  candidateCount = 2,
  recent?: RecentStyles
): EyecatchDirection {
  const compositions = excludeRecent(COMPOSITIONS, (c) => c.id, recent?.compositions ?? [], AVOID_RECENT.compositions, candidateCount);
  const mediums = excludeRecent(MEDIUMS, (m) => m.id, recent?.mediums ?? [], AVOID_RECENT.mediums, 1);
  const accents = excludeRecent(ACCENT_COLORS, (a) => a, recent?.accents ?? [], AVOID_RECENT.accents, 1);
  return {
    compositionCandidates: pickMany(compositions, candidateCount, random),
    medium: pickOne(mediums, random),
    accentColor: pickOne(accents, random),
  };
}

/** 画像に使った構図・画材・差し色・キャラクター(メディアに記録して、重複回避と効果の分析に使う) */
export interface StyleTags {
  composition: string | null;
  medium: string | null;
  accent: string | null;
  /** 登場させたキャラクターのid("resilient+aiko" のように+でつなぐ)。登場なしはnull */
  characters: string | null;
}

/**
 * 完成したプロンプトの文面から、使った構図・画材・差し色・キャラクターを読み取る。
 * 再生成(プロンプトの文字だけが渡される)でも、記録できるようにするため。管理画面で文面を書き換えて一致しなくなった項目は、nullになる。
 */
export function detectStyleTags(prompt: string, characters: readonly { id: string; prompt: string }[] = []): StyleTags {
  const composition = COMPOSITIONS.find((c) => prompt.includes(c.prompt))?.id ?? null;
  const medium = MEDIUMS.find((m) => prompt.includes(m.prompt))?.id ?? null;
  const accent = ACCENT_COLORS.find((a) => prompt.includes(`with ${a} as the single accent color`)) ?? null;
  const used = characters
    .map((c) => ({ id: c.id, index: prompt.indexOf(c.prompt) }))
    .filter((x) => x.index >= 0)
    .sort((a, b) => a.index - b.index)
    .map((x) => x.id);
  return { composition, medium, accent, characters: used.length ? used.join("+") : null };
}

export function findComposition(id: string | undefined, candidates: readonly CompositionOption[]): CompositionOption {
  return candidates.find((c) => c.id === id) ?? candidates[0];
}

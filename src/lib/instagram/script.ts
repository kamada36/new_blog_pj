import { z } from "zod";
import { EMOTIONS } from "@/lib/ai/emotions";
import { applyCaptionGuide } from "./options";

// Instagramスライドの「台本」。AIはこのJSONだけを作り、画像(render.tsx)とキャプションはここから決まる。
// 画面(クライアント)とサーバーの両方から使うため、Node固有APIには依存しない。
//
// 文字数の上限は、スライドに収まる量の「ここまで」。プロンプトでは、これより短い目安(*_TARGET)を伝える。
// キャラクターは固定の役割:
//   アイコ(aiko)    = 疑問・本音・つまずきの代弁役(異業種から転職を考える読者の気持ち)
//   レジサン(resilient) = 整理・実践ガイド役(要点を噛み砕き、失敗を避ける判断基準と次の一歩を示す)
// 本編のスライドは、アイコの一言 → レジサンの一言、の掛け合いで進む。

export const SPEAKERS = ["resilient", "aiko"] as const;
export type Speaker = (typeof SPEAKERS)[number];

export const SPEAKER_NAMES: Record<Speaker, string> = { resilient: "レジサン", aiko: "アイコ" };

export const emotionSchema = z.enum(EMOTIONS as [string, ...string[]]);
export const speakerSchema = z.enum(SPEAKERS);

/** 先頭の「#」を補い、空白や記号を除く */
function normalizeHashtag(raw: string): string {
  const body = raw.trim().replace(/^[#＃]+/, "").replace(/[\s#＃]+/g, "");
  return body ? `#${body}` : "";
}

const text = (max: number) => z.string().trim().min(1).max(max);

/** アイコの一言(疑問・本音・つまずき) */
export const aikoSaySchema = z.object({ emotion: emotionSchema, line: text(34) });
/** レジサンの一言(整理・判断基準・次の一歩) */
export const resilientSaySchema = z.object({ emotion: emotionSchema, line: text(46) });

export const pointSlideSchema = z.object({
  type: z.literal("point"),
  heading: text(22),
  bullets: z.array(text(34)).min(2).max(3),
  aiko: aikoSaySchema,
  resilient: resilientSaySchema,
});

export const compareSlideSchema = z.object({
  type: z.literal("compare"),
  heading: text(22),
  ng: text(48),
  ok: text(48),
  aiko: aikoSaySchema,
  resilient: resilientSaySchema,
});

export const qaSlideSchema = z.object({
  type: z.literal("qa"),
  /** アイコの質問 */
  question: text(46),
  questionEmotion: emotionSchema,
  /** レジサンの答え */
  answer: text(76),
  answerEmotion: emotionSchema,
});

export const slideSchema = z.discriminatedUnion("type", [pointSlideSchema, compareSlideSchema, qaSlideSchema]);

export const scriptSchema = z.object({
  hook: z
    .object({
      /** 表紙の上に出す短い一言(誰に向けた話か・どんな状況か) */
      kicker: z.string().trim().max(22).optional(),
      /** 表紙の大見出し(少し強めの言い切り) */
      title: text(26),
      /** 表紙の小見出し */
      sub: text(34),
      /** 大見出しの中で、色をつけて目立たせる言葉(大見出しの一部分) */
      highlight: z.string().trim().max(14).optional(),
      /** 表紙のレジサン・アイコの表情(内容に合わせてAIが選ぶ) */
      resilientEmotion: emotionSchema.default("happy"),
      aikoEmotion: emotionSchema.default("surprised"),
    })
    // 強調する言葉が大見出しに含まれていない(見出しを編集したあとなど)ときや空のときは、強調なしにする
    .transform((hook) => ({
      ...hook,
      kicker: hook.kicker || undefined,
      highlight: hook.highlight && hook.highlight.length <= 10 && hook.title.includes(hook.highlight) ? hook.highlight : undefined,
    })),
  slides: z.array(slideSchema).min(3).max(7),
  cta: z.object({
    /** 最後のスライドの「まとめ」(本編の要点の、短い振り返り。2〜3個) */
    recap: z.array(text(30)).min(2).max(3).optional(),
    /** 最後のスライドで、レジサンが言う一言(保存して見返す・ブログで詳しく、へ誘う) */
    line: text(40),
  }),
  /** キャプションの本文(ハッシュタグは含めない) */
  caption: z.string().trim().min(1).max(1500),
  hashtags: z
    .array(z.string())
    .transform((tags) => [...new Set(tags.map(normalizeHashtag).filter(Boolean))])
    .pipe(z.array(z.string()).min(1).max(8)),
});

export type InstagramScript = z.infer<typeof scriptSchema>;
export type InstagramSlide = z.infer<typeof slideSchema>;
export type PointSlide = z.infer<typeof pointSlideSchema>;
export type CompareSlide = z.infer<typeof compareSlideSchema>;
export type QaSlide = z.infer<typeof qaSlideSchema>;

/** DBのJSONを台本として読む。形が合わなければ null。 */
export function parseScript(value: unknown): InstagramScript | null {
  const parsed = scriptSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * キャプション(本文+記事への案内+ハッシュタグ)の初期値を、台本から組み立てる。
 * Instagramのキャプションのリンクは押せないため、記事へはプロフィールのリンクから行ってもらう案内(管理画面の設定。未設定なら標準の文)を付ける。
 */
export function buildCaption(script: InstagramScript, articleTitle: string, guide?: string | null): string {
  return [script.caption.trim(), applyCaptionGuide(guide, articleTitle), script.hashtags.join(" ")].join("\n\n");
}

/** スライドの総枚数(表紙+本編+最後のまとめ) */
export function slideCount(script: InstagramScript): number {
  return script.slides.length + 2;
}

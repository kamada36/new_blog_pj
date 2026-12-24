import type { ReactNode } from "react";
import { ImageResponse } from "next/og";
import sharp from "sharp";
import type { Emotion } from "@/lib/ai/emotions";
import { withJfifHeader } from "@/lib/ogp/render";
import { getCoverFont, type RenderOptions } from "../options";
import { Avatar, COLOR, Phrases, TITLE_LINE_HEIGHT, allText, fitTitleSize, loadCharacterImage, loadFonts, titleWidth, type SatoriFont } from "../render";
import type { InstagramScript } from "../script";
import { REEL_HEIGHT, REEL_WIDTH } from "./format";
import { OUTRO_AVATAR, OUTRO_HEIGHT, OUTRO_TOP, SUMMARY_WIDTH, SUMMARY_X, TITLE_HEIGHT, TITLE_TOP, em, summaryLayoutOf, type SummaryItem, type SummaryLayout } from "./summary";

/**
 * リール(フィード投稿の内容を、1枚のページにまとめた動画)の部品の絵を描く。配置・文字の大きさは summary.ts で決まる。
 *   cover = すべてが出そろったページ全体(リールの表紙) / bg = 背景だけ / title = 見出しのブロック / item1〜 = 本編の項目(1つずつ) / outro = 最後の一言
 * 動画の組み立て(video.ts)は、bg の上に、title・各項目・outro を、時間をずらして重ねるだけ。
 * 色・形・文言を変えたら、timeline.ts の SUMMARY_DESIGN_VERSION を増やす(増やさないと、作成済みの動画が「最新」のままになる)。
 */

// ─── 素材(フォント・キャラクター) ──────────────────────────────────────

const fontsMemo = new Map<string, Promise<SatoriFont[]>>();

/** フォント。同じ台本の部品を並行して描くとき、同じフォントを何度も取りに行かないよう、1回の取得を共有する */
function fontsFor(script: InstagramScript, options: RenderOptions): Promise<SatoriFont[]> {
  const coverFont = getCoverFont(options.coverFont);
  const text = `${allText(script, options.socials, options.texts)}…OK:Q.`;
  const key = `${coverFont.id}:${text}`;
  let hit = fontsMemo.get(key);
  if (!hit) {
    if (fontsMemo.size > 8) fontsMemo.clear();
    hit = loadFonts(text, { text: script.hook.title, font: coverFont });
    fontsMemo.set(key, hit);
    hit.catch(() => fontsMemo.delete(key));
  }
  return hit;
}

async function toPng(node: ReactNode, width: number, height: number, fonts: SatoriFont[]): Promise<Buffer> {
  return Buffer.from(await new ImageResponse(node as never, { width, height, fonts }).arrayBuffer());
}

// ─── 部品 ───────────────────────────────────────────────────────────────

/** 背景: エスプレッソ色の地に、琥珀色の円(表紙のスライドと同じ雰囲気) */
function Background() {
  return (
    <div style={{ width: REEL_WIDTH, height: REEL_HEIGHT, display: "flex", position: "relative", overflow: "hidden", background: `linear-gradient(165deg, ${COLOR.espresso.top} 0%, ${COLOR.espresso.bottom} 100%)` }}>
      <div style={{ position: "absolute", left: 560, top: -300, width: 980, height: 980, borderRadius: 9999, background: COLOR.amber, opacity: 0.1, display: "flex" }} />
      <div style={{ position: "absolute", left: 610, top: -250, width: 880, height: 880, borderRadius: 9999, border: `4px solid ${COLOR.amber}`, opacity: 0.2, display: "flex" }} />
      <div style={{ position: "absolute", left: -300, top: 1080, width: 820, height: 820, borderRadius: 9999, border: `4px solid ${COLOR.amber}`, opacity: 0.14, display: "flex" }} />
      <div style={{ position: "absolute", left: -120, top: 1240, width: 560, height: 560, borderRadius: 9999, background: COLOR.amber, opacity: 0.06, display: "flex" }} />
    </div>
  );
}

const KIND_LABEL = { point: "要点まとめ", compare: "NG → OK", qa: "Q & A" } as const;

/** 見出しのブロック: 誰に向けた話か(帯)・大見出し・小見出し */
function TitleBlock({ script, options }: { script: InstagramScript; options: RenderOptions }) {
  const { hook } = script;
  const font = getCoverFont(options.coverFont);
  const label = hook.kicker ?? KIND_LABEL[script.slides[0]?.type ?? "point"];
  const subSize = em(hook.sub) <= 20 ? 42 : em(hook.sub) <= 28 ? 38 : 34;
  const subLines = Math.max(1, Math.ceil((em(hook.sub) * subSize) / (SUMMARY_WIDTH * 0.9)));
  // 帯・余白・小見出しを除いた、大見出しに使える高さ
  const pill = 38 + 20 + 8;
  const titleMax = TITLE_HEIGHT - pill - 26 - 22 - subLines * subSize * 1.4 - 24;
  const titleSize = fitTitleSize(hook.title, font.scaleX, titleMax, SUMMARY_WIDTH);
  return (
    <div style={{ width: SUMMARY_WIDTH, height: TITLE_HEIGHT, display: "flex", flexDirection: "column", alignItems: "flex-start", justifyContent: "center" }}>
      <div style={{ display: "flex", padding: "10px 32px", borderRadius: 9999, background: COLOR.amber, color: COLOR.espresso.bottom, fontSize: 38, fontWeight: 900 }}>{label}</div>
      <div style={{ display: "flex", width: "100%", marginTop: 26 }}>
        <Phrases
          text={hook.title}
          fontSize={titleSize}
          weight={font.weight}
          family="Title"
          scaleX={font.scaleX}
          lineHeight={TITLE_LINE_HEIGHT}
          color={COLOR.base}
          balanceWidth={titleWidth(font.scaleX, SUMMARY_WIDTH)}
          mark={{ text: hook.highlight, color: COLOR.amber, band: "rgba(240, 189, 131, 0.3)" }}
        />
      </div>
      <div style={{ display: "flex", width: "100%", marginTop: 22 }}>
        <Phrases text={hook.sub} fontSize={subSize} lineHeight={1.4} color={COLOR.amberSoft} />
      </div>
    </div>
  );
}

/** 本編の項目: 番号の丸・見出し・詳細(ある項目だけ) */
function ItemCard({ item }: { item: SummaryItem }) {
  return (
    <div
      style={{
        width: item.width,
        height: item.height,
        display: "flex",
        alignItems: "center",
        gap: 22,
        padding: "10px 28px",
        background: COLOR.surface,
        border: `4px solid ${COLOR.border}`,
        borderRadius: item.mode === "compact" ? 24 : 32,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", width: item.badgeSize, height: item.badgeSize, borderRadius: 9999, background: COLOR.accent, color: COLOR.surface, fontSize: Math.round(item.badgeSize * 0.62), fontWeight: 900, flexShrink: 0 }}>
        {item.index + 1}
      </div>
      <div style={{ display: "flex", flex: 1, flexDirection: "column", justifyContent: "center", gap: 6 }}>
        <div style={{ display: "flex", width: "100%" }}>
          <Phrases text={item.heading} fontSize={item.headingSize} weight={900} lineHeight={1.25} color={COLOR.foreground} />
        </div>
        {item.detail && (
          <div style={{ display: "flex", width: "100%" }}>
            <Phrases text={item.detail} fontSize={item.detailSize} lineHeight={1.3} color={COLOR.muted} />
          </div>
        )}
      </div>
    </div>
  );
}

/** 最後の一言: レジサンとアイコが、吹き出しをはさんで並ぶ */
function Outro({ script, layout, images }: { script: InstagramScript; layout: SummaryLayout; images: { resilient: string; aiko: string } }) {
  return (
    <div style={{ width: SUMMARY_WIDTH, height: OUTRO_HEIGHT, display: "flex", alignItems: "center", gap: 16 }}>
      <Avatar src={images.resilient} size={OUTRO_AVATAR} />
      <div style={{ display: "flex", flex: 1, alignItems: "center", justifyContent: "center", padding: "16px 40px", background: COLOR.amber, borderRadius: 36, minHeight: 104 }}>
        <Phrases text={script.cta.line} fontSize={layout.outro.textSize} weight={900} lineHeight={1.3} color={COLOR.espresso.bottom} center />
      </div>
      <Avatar src={images.aiko} size={OUTRO_AVATAR} />
    </div>
  );
}

/** すべてが出そろったページ全体(表紙)。各部品を、動画と同じ位置に置く */
function FullPage({ script, options, layout, images }: { script: InstagramScript; options: RenderOptions; layout: SummaryLayout; images: { resilient: string; aiko: string } }) {
  return (
    <div style={{ width: REEL_WIDTH, height: REEL_HEIGHT, display: "flex", position: "relative", fontFamily: "Body" }}>
      <Background />
      <div style={{ position: "absolute", left: SUMMARY_X, top: TITLE_TOP, display: "flex" }}>
        <TitleBlock script={script} options={options} />
      </div>
      {layout.items.map((item) => (
        <div key={item.name} style={{ position: "absolute", left: item.x, top: item.y, display: "flex" }}>
          <ItemCard item={item} />
        </div>
      ))}
      <div style={{ position: "absolute", left: SUMMARY_X, top: OUTRO_TOP, display: "flex" }}>
        <Outro script={script} layout={layout} images={images} />
      </div>
    </div>
  );
}

const page = (children: ReactNode, width: number, height: number) => (
  <div style={{ width, height, display: "flex", fontFamily: "Body" }}>{children}</div>
);

/** 部品を1つ描く。name は、summaryLayoutOf(script).parts の名前 */
export async function renderSummaryPart(script: InstagramScript, options: RenderOptions, name: string): Promise<{ body: Buffer; contentType: string }> {
  const layout = summaryLayoutOf(script);
  const fonts = await fontsFor(script, options);
  const png = async (node: ReactNode, width: number, height: number) => ({ body: await toPng(node, width, height, fonts), contentType: "image/png" });
  const characters = () => Promise.all([loadCharacterImage("resilient", "wink" as Emotion, OUTRO_AVATAR), loadCharacterImage("aiko", "happy" as Emotion, OUTRO_AVATAR)]).then(([resilient, aiko]) => ({ resilient, aiko }));

  if (name === "bg" || name === "cover") {
    const images = name === "cover" ? await characters() : { resilient: "", aiko: "" };
    const node = name === "cover" ? <FullPage script={script} options={options} layout={layout} images={images} /> : page(<Background />, REEL_WIDTH, REEL_HEIGHT);
    const jpeg = await sharp(await toPng(node, REEL_WIDTH, REEL_HEIGHT, fonts)).flatten({ background: COLOR.espresso.bottom }).toColorspace("srgb").jpeg({ quality: 92 }).toBuffer();
    // リールの表紙(cover_url)として、Instagram APIが受け付けるJPEG(JFIFヘッダ付き)にする
    return { body: name === "cover" ? withJfifHeader(jpeg) : jpeg, contentType: "image/jpeg" };
  }
  if (name === "title") return png(page(<TitleBlock script={script} options={options} />, SUMMARY_WIDTH, TITLE_HEIGHT), SUMMARY_WIDTH, TITLE_HEIGHT);
  if (name === "outro") return png(page(<Outro script={script} layout={layout} images={await characters()} />, SUMMARY_WIDTH, OUTRO_HEIGHT), SUMMARY_WIDTH, OUTRO_HEIGHT);
  const item = layout.items.find((i) => i.name === name);
  if (item) return png(page(<ItemCard item={item} />, item.width, item.height), item.width, item.height);
  throw new Error(`部品「reel:${name}」は、ありません。`);
}
